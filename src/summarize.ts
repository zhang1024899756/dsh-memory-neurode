/**
 * dsh-memory-neurode — turn distillation.
 *
 * WHY THIS EXISTS
 * ---------------
 * The minimum injectable unit is a whole turn (`Q: … A: …`, truncated to
 * `injectBodyChars`), and an answer is routinely thousands of characters of
 * narration wrapped around one usable conclusion. Recall cost is therefore
 * driven by *granularity*, not by how many memories are recalled: injecting
 * four well-chosen turns can still cost 1500 tokens because each turn carries
 * its own transcript.
 *
 * A digest is that same memory at the size of its actual content — the
 * conclusion, the command, the path, the number, and the reason. The turn is
 * still stored in full (audit trail, `mem_recall`, future re-distillation);
 * only what gets injected changes.
 *
 * WHAT MAY AND MAY NOT DECIDE
 * ---------------------------
 * The model may decide what a turn *means*. It may not decide whether the turn
 * is *kept* — that stays a rule: the write gate plus "is the body long enough
 * that compressing it is worth a call". A "NONE" answer means "this turn has
 * no reusable conclusion, do not produce a digest", never "delete the turn".
 * Visible noise can be deleted by a human; silently dropped memories cannot be
 * recovered, so nothing on this path removes a row.
 *
 * This module is host-neutral: it builds prompts and judges results, but never
 * talks to a model. The host supplies a {@link Summarizer}, exactly the way it
 * supplies an embedder.
 */
import { questionContentLength } from "./text.js";

export interface SummarizeInput {
  question: string;
  answer: string;
}

/**
 * One-shot summariser. The host implements it (DSH: a tool-less
 * `llm.stream()` call; tests: a stub).
 */
export interface Summarizer {
  /** `provider:model` — lets a caller tell which model wrote a digest. */
  readonly signature: string;
  summarize(input: SummarizeInput, signal?: AbortSignal): Promise<string>;
}

/**
 * Would compressing this turn actually save anything?
 *
 * Below the floor a digest saves a handful of characters and costs a model
 * call, which is the wrong trade: it also makes the injected text differ from
 * what the user wrote for no benefit. The floor is a *rule*, not a model
 * judgement, so it is deterministic and testable.
 */
export const DEFAULT_DISTILL_MIN_CHARS = 600;

export function shouldDistill(body: string, minChars = DEFAULT_DISTILL_MIN_CHARS): boolean {
  const text = String(body ?? "");
  if (text.trim().length < minChars) return false;
  // A turn whose question carried no content is process narration; its answer
  // has nothing reusable to distil. Same judgement the write gate already
  // makes, applied to the part that actually holds the conclusion.
  return text.length > 0;
}

/** The instruction half of the prompt. Kept separate so tests can assert it. */
export const DISTILL_INSTRUCTION = [
  "把下面这段对话提炼成一条可复用的记忆。",
  "",
  "结构（按顺序，很重要）：",
  "1. 第一句必须是结论——一句话说清这条记忆的核心。",
  "2. 后面只补关键细节：决定、路径/命令/数值、代码位置，以及为什么这样做。",
  "3. 删掉寒暄、过程叙述（「我先…然后…」）、重复内容、与结论无关的调试细节。",
  "",
  "长度：不超过 300 字，一段话。",
  "如果这段对话没有可复用的结论，只输出 NONE。",
].join("\n");

/**
 * How much of the answer goes into the prompt.
 *
 * The tail of a long answer is where the conclusion usually is, but a middle
 * cut loses the cause; taking head and tail keeps both the setup and the
 * ending under a bounded budget. `maxTokens` bounds the reply, not the input,
 * so the input is bounded here.
 */
export const DEFAULT_PROMPT_BODY_CHARS = 2400;

/**
 * Head + tail excerpt of a long text, under a bounded budget.
 *
 * A middle cut loses the cause; the tail is where a conclusion usually is.
 * Shared with skill extraction, which asks a different question of the same
 * turn and must be bounded the same way: an unbounded prompt is a call that
 * can only fail, and a failed call is retried.
 */
export function excerptForPrompt(text: string, bodyChars = DEFAULT_PROMPT_BODY_CHARS): string {
  const source = String(text ?? "");
  const head = source.slice(0, Math.max(0, bodyChars - 400));
  const tail = bodyChars > 400 && source.length > bodyChars ? source.slice(-400) : "";
  return tail ? `${head}\n…\n${tail}` : source.slice(0, bodyChars);
}

export function buildDistillPrompt(
  input: SummarizeInput,
  bodyChars = DEFAULT_PROMPT_BODY_CHARS,
): string {
  const excerpt = excerptForPrompt(input.answer, bodyChars);
  return [
    DISTILL_INSTRUCTION,
    "",
    "问题：",
    String(input.question ?? "").trim().slice(0, 800),
    "",
    "回答：",
    excerpt.trim(),
  ].join("\n");
}

/** Sentence terminators: CJK and ASCII full stops, question/exclamation, semicolon, ellipsis. */
const SENTENCE_END = /[。！？!?…；;]/;

/** Index of the last sentence end at or before `limit`, or -1 when there is none. */
function lastSentenceEnd(text: string, limit: number): number {
  const cap = Math.min(text.length, Math.max(0, limit));
  for (let i = cap - 1; i >= 0; i--) {
    if (SENTENCE_END.test(text[i]!)) return i;
  }
  return -1;
}

/**
 * Drop a trailing fragment — the half-sentence a reply stops on when it runs
 * into the token budget.
 *
 * Measured on real replies: three of six digests ended on "…新增 revisions",
 * "…SCHEMA_VERSION =" and "…最该补两点：". Nothing after the colon had been
 * generated, and the reader cannot tell a truncated tail from a finished one.
 * A short fragment carries no information on its own, so it goes; a long one
 * means the final sentence is the substance and only lacks punctuation, so it
 * stays.
 */
function dropTrailingFragment(text: string, maxFragment = 30): string {
  const end = lastSentenceEnd(text, text.length);
  if (end < 0) return text;
  const rest = text.slice(end + 1).trim();
  if (rest.length === 0) return text;
  if (rest.length <= maxFragment) return text.slice(0, end + 1).trim();
  return text;
}

/**
 * Turn a model reply into a digest, or null when there is nothing worth
 * storing.
 *
 * Every rejection here is "no digest", never "no memory": a garbled reply, a
 * refusal, or an over-long dump all fall back to injecting the full turn,
 * which is exactly what happened before this feature existed.
 */
export function cleanDigest(raw: string, maxChars = 600): string | null {
  let text = String(raw ?? "").trim();
  if (!text) return null;
  // Models like to wrap a one-paragraph answer in a fence or a heading; that is
  // presentation, not content, and it would render oddly inside the injected
  // block.
  text = text.replace(/^```[a-zA-Z]*\s*\n?/, "").replace(/\n?```\s*$/, "");
  text = text.replace(/^#+\s*/gm, "").trim();
  if (/^none$/i.test(text) || /^none[.。!！]?$/i.test(text)) return null;
  // Over budget: cut at a sentence boundary rather than mid-word. One sentence
  // short beats half a sentence, which reads as a finished thought.
  if (text.length > maxChars) {
    const end = lastSentenceEnd(text, maxChars);
    text = end >= 0 ? text.slice(0, end + 1).trim() : `${text.slice(0, maxChars - 1)}…`;
  }
  text = dropTrailingFragment(text);
  if (text.length < 10) return null;
  return text;
}

/**
 * A cheap, deterministic stand-in used when no model is configured.
 *
 * It is not a summary — it is the first and last sentences, which is where a
 * written answer usually states the conclusion. It exists so the injection
 * path can be exercised (and tuned) without a provider, and so "no model
 * configured" degrades to slightly-shorter text instead of to a dead feature.
 */
export function ruleDigest(input: SummarizeInput, maxChars = 600): string | null {
  const raw = String(input.answer ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (raw.length <= maxChars) return null;
  const sentences = raw.split(/(?<=[。！？.!?])\s*/).filter((s) => s.trim().length > 0);
  if (sentences.length <= 1) return cleanDigest(raw.slice(0, maxChars), maxChars);
  const picked = [sentences[0], ...sentences.slice(-2)];
  const joined = picked.join(" ").trim();
  return cleanDigest(joined.length > maxChars ? joined.slice(0, maxChars) : joined, maxChars);
}

/**
 * Is this turn worth a model call, given what is already stored?
 *
 * Three states, and the difference matters:
 *   null  never attempted — distil it
 *   ""    attempted, the model said NONE — do not spend the same call again
 *   text  a current digest — nothing to do
 *
 * Staleness is not checked here: `toNode` already reports a digest that no
 * longer matches its body as absent, so "has a digest" means "has a current
 * one" everywhere above the storage layer.
 */
export function needsDigest(
  node: { kind: string; body: string; digest?: string | null },
  minChars = DEFAULT_DISTILL_MIN_CHARS,
): boolean {
  if (node.kind !== "turn") return false;
  if (!shouldDistill(node.body, minChars)) return false;
  return node.digest === null || node.digest === undefined;
}

/**
 * Split an archived turn back into its question and answer.
 *
 * The body is written by `archiveTurn` as `Q: …\n\nA: …`. Anything that does
 * not parse is treated as all-answer: a digest of the whole text is still a
 * faithful compression, while guessing at a boundary would invent structure.
 */
export function splitTurnBody(body: string): SummarizeInput {
  const text = String(body ?? "");
  const match = text.match(/^Q:[ \t]*([\s\S]*?)\r?\n\r?\nA:[ \t]*([\s\S]*)$/);
  if (match) return { question: match[1].trim(), answer: match[2].trim() };
  return { question: "", answer: text.trim() };
}

/** Kept for callers that want the same "does this carry content" judgement. */
export { questionContentLength };