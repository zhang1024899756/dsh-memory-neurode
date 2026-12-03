/**
 * dsh-memory-neurode — skill distillation.
 *
 * WHY THIS EXISTS
 * ---------------
 * A turn is a transcript; a skill is the procedure inside it. The system
 * already knows which turns matter — `turn_reads` records every injection, so
 * a turn that keeps coming back *across sessions* is the one piece of evidence
 * memory has that its conclusion is reusable. That evidence is what turns a
 * transcript into a card worth carrying.
 *
 * WHAT MAY AND MAY NOT DECIDE
 * ---------------------------
 * The model writes the card. It does not decide whether the card is kept.
 * Graduation is a rule — length, the four sections present, no silent
 * overwrite of an unrelated skill — exactly like the write gate and the digest
 * floor. A model that answers NONE is believed: it is saying "this turn has no
 * reusable procedure", never "delete this turn". Nothing on this path removes
 * a row.
 *
 * This module is host-neutral: it builds the prompt and judges the answer. It
 * never talks to a model; the host supplies a {@link SkillExtractor}.
 */
import { DEFAULT_PROMPT_BODY_CHARS, excerptForPrompt, type Summarizer } from "./summarize.js";

/** The sections a card must carry. Fixed on purpose: a free-form card is not
 *  a procedure, and a reader (human or model) cannot tell what is missing. */
export const SKILL_SECTIONS = ["前置条件", "步骤", "验证", "失败模式"] as const;

export interface SkillLimits {
  /** Below this a card says less than the turn it came from. */
  minChars: number;
  /** Above this it stops being a card and starts being the transcript again. */
  maxChars: number;
  maxTitleChars: number;
}

export const DEFAULT_SKILL_LIMITS: SkillLimits = {
  minChars: 120,
  maxChars: 900,
  maxTitleChars: 40,
};

export interface SkillInput {
  question: string;
  answer: string;
  limits: SkillLimits;
}

/**
 * One-shot extractor. The host implements it (DSH: the same tool-less
 * `llm.stream()` call as distillation; tests: a stub). Kept separate from
 * {@link Summarizer} because a digest and a card are different questions asked
 * of the same turn, and merging them would mean one prompt trying to answer
 * both.
 */
export interface SkillExtractor {
  readonly signature: string;
  extract(input: SkillInput, signal?: AbortSignal): Promise<string>;
}

/** Default extractor for hosts that have a summariser but no llm of their own. */
export function summarizerExtractor(summarizer: Summarizer): SkillExtractor {
  return {
    signature: summarizer.signature,
    async extract(input, signal) {
      // The summariser's prompt is fixed; this adapter exists so a host that
      // can only summarise is still allowed to answer, with the same text.
      return summarizer.summarize({ question: input.question, answer: input.answer }, signal);
    },
  };
}

export function buildSkillPrompt(input: SkillInput): string {
  const { minChars, maxChars, maxTitleChars } = input.limits;
  return [
    "你在把一条被反复用到的对话整理成一张「可复用的操作卡片」。",
    "",
    "规则：",
    "- 只写这条对话里确实成立的做法，不要补充对话里没有的知识。",
    `- 卡片正文要短：${minChars}–${maxChars} 字。它不是对话的缩略版，是把能直接照做的部分留下来。`,
    `- 标题不超过 ${maxTitleChars} 字，说清「什么场景下做什么」，读者只看标题就能判断要不要展开。`,
    `- 严格用下面的格式。四段都不能省；某段确实没有内容就写「无」。`,
    "",
    "TITLE: <标题>",
    `## ${SKILL_SECTIONS[0]}`,
    "<做这件事之前必须满足什么>",
    `## ${SKILL_SECTIONS[1]}`,
    "<编号步骤，每条一句>",
    `## ${SKILL_SECTIONS[2]}`,
    "<怎么确认做对了>",
    `## ${SKILL_SECTIONS[3]}`,
    "<常见错法，以及它表现出来的样子>",
    "",
    "如果这条对话没有可复用的操作步骤（例如只是提问、闲聊、一次性的状态汇报），只输出一行：",
    "NONE",
    "",
    "对话：",
    `Q: ${excerptForPrompt(input.question, 800)}`,
    "",
    `A: ${excerptForPrompt(input.answer)}`,
  ].join("\n");
}

export interface SkillDraft {
  title: string;
  body: string;
}

/**
 * Read the model's answer.
 *
 * `null` means the model declined ("NONE") *or* the answer was unusable — the
 * caller distinguishes the two through {@link judgeSkillDraft}, which is the
 * only place that decides anything.
 */
export function parseSkillDraft(raw: string, limits: SkillLimits): SkillDraft | null {
  const text = raw.trim();
  if (!text) return null;
  // A refusal is one word; anything with a TITLE line is a draft attempt.
  if (/^NONE\b/i.test(text) || /^无可提炼/.test(text)) return null;
  const titleMatch = /^TITLE:\s*(.+)$/m.exec(text);
  if (!titleMatch) return null;
  const title = titleMatch[1].trim().replace(/\s+/g, " ").slice(0, limits.maxTitleChars + 1);
  const body = text.slice(titleMatch.index + titleMatch[0].length).trim();
  if (!body) return null;
  return { title, body };
}

export interface SkillVerdict {
  ok: boolean;
  /** Why it was turned down; the scan ledger records this, a human can read it. */
  reason?: string;
  draft?: SkillDraft;
}

/**
 * The graduation gate: a rule, not a judgement.
 *
 * Everything here is checkable without a model, which is the point — the same
 * answer must graduate on every run, and a human reviewing the ledger must be
 * able to see exactly why a card was kept or dropped.
 */
export function judgeSkillDraft(raw: string, limits: SkillLimits): SkillVerdict {
  const draft = parseSkillDraft(raw, limits);
  if (!draft) return { ok: false, reason: "no reusable procedure (the model declined or gave no TITLE)" };
  if (draft.title.length < 2) return { ok: false, reason: "empty title" };
  if (draft.title.length > limits.maxTitleChars) {
    return { ok: false, reason: `title longer than ${limits.maxTitleChars} characters` };
  }
  const missing = SKILL_SECTIONS.filter((section) => !draft.body.includes(`## ${section}`));
  if (missing.length > 0) return { ok: false, reason: `missing section(s): ${missing.join(", ")}` };
  if (draft.body.length < limits.minChars) {
    return { ok: false, reason: `body shorter than ${limits.minChars} characters` };
  }
  if (draft.body.length > limits.maxChars) {
    return { ok: false, reason: `body longer than ${limits.maxChars} characters` };
  }
  return { ok: true, draft };
}