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
import { type Summarizer } from "./summarize.js";
/** The sections a card must carry. Fixed on purpose: a free-form card is not
 *  a procedure, and a reader (human or model) cannot tell what is missing. */
export declare const SKILL_SECTIONS: readonly ["前置条件", "步骤", "验证", "失败模式"];
export interface SkillLimits {
    /** Below this a card says less than the turn it came from. */
    minChars: number;
    /** Above this it stops being a card and starts being the transcript again. */
    maxChars: number;
    maxTitleChars: number;
}
export declare const DEFAULT_SKILL_LIMITS: SkillLimits;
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
export declare function summarizerExtractor(summarizer: Summarizer): SkillExtractor;
export declare function buildSkillPrompt(input: SkillInput): string;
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
export declare function parseSkillDraft(raw: string, limits: SkillLimits): SkillDraft | null;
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
export declare function judgeSkillDraft(raw: string, limits: SkillLimits): SkillVerdict;
