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
export declare const DEFAULT_DISTILL_MIN_CHARS = 600;
export declare function shouldDistill(body: string, minChars?: number): boolean;
/** The instruction half of the prompt. Kept separate so tests can assert it. */
export declare const DISTILL_INSTRUCTION: string;
/**
 * How much of the answer goes into the prompt.
 *
 * The tail of a long answer is where the conclusion usually is, but a middle
 * cut loses the cause; taking head and tail keeps both the setup and the
 * ending under a bounded budget. `maxTokens` bounds the reply, not the input,
 * so the input is bounded here.
 */
export declare const DEFAULT_PROMPT_BODY_CHARS = 2400;
/**
 * Head + tail excerpt of a long text, under a bounded budget.
 *
 * A middle cut loses the cause; the tail is where a conclusion usually is.
 * Shared with skill extraction, which asks a different question of the same
 * turn and must be bounded the same way: an unbounded prompt is a call that
 * can only fail, and a failed call is retried.
 */
export declare function excerptForPrompt(text: string, bodyChars?: number): string;
export declare function buildDistillPrompt(input: SummarizeInput, bodyChars?: number): string;
/**
 * Turn a model reply into a digest, or null when there is nothing worth
 * storing.
 *
 * Every rejection here is "no digest", never "no memory": a garbled reply, a
 * refusal, or an over-long dump all fall back to injecting the full turn,
 * which is exactly what happened before this feature existed.
 */
export declare function cleanDigest(raw: string, maxChars?: number): string | null;
/**
 * A cheap, deterministic stand-in used when no model is configured.
 *
 * It is not a summary — it is the first and last sentences, which is where a
 * written answer usually states the conclusion. It exists so the injection
 * path can be exercised (and tuned) without a provider, and so "no model
 * configured" degrades to slightly-shorter text instead of to a dead feature.
 */
export declare function ruleDigest(input: SummarizeInput, maxChars?: number): string | null;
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
export declare function needsDigest(node: {
    kind: string;
    body: string;
    digest?: string | null;
}, minChars?: number): boolean;
/**
 * Split an archived turn back into its question and answer.
 *
 * The body is written by `archiveTurn` as `Q: …\n\nA: …`. Anything that does
 * not parse is treated as all-answer: a digest of the whole text is still a
 * faithful compression, while guessing at a boundary would invent structure.
 */
export declare function splitTurnBody(body: string): SummarizeInput;
/** Kept for callers that want the same "does this carry content" judgement. */
export { questionContentLength };
