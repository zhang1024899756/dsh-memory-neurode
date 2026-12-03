/**
 * dsh-memory-neurode — DSH model-surface operations.
 *
 * DSH keeps the immutable event log as the source of truth and exposes a
 * replaceable model-facing surface. This file owns that surface protocol:
 * projecting one completed turn into its question/final-answer pair (capture),
 * selecting an archived prefix and replacing it with a constant-size marker
 * (takeover), and placing a recall block before the live user prompt.
 *
 * Everything here is pure and makes no LLM call and no DSH SDK import. It reads
 * DSH's public session surface shape; the types are declared locally so the
 * plugin stays dependency-free, and `any` boundaries match the untrusted
 * runtime shapes exactly like the reference implementation.
 */
export declare const DSH_MEMORY_SOURCE_KIND = "plugin:memory-neurode";
export declare function dshMemorySource(): {
    kind: string;
};
/** Recognise our own injected messages on the surface (hides them from overlap). */
export declare function isMemorySource(source: unknown): boolean;
interface SurfaceEvent {
    type?: string;
    seq?: number;
    surfaceOp?: unknown;
    data?: {
        turn?: number;
        source?: {
            kind?: string;
        };
        content?: unknown;
        message?: {
            content?: unknown;
        };
    };
}
interface SurfaceSession {
    id?: unknown;
    snapshotEvents?(): Array<SurfaceEvent>;
    events?: Array<SurfaceEvent | undefined>;
    surface?: {
        nodes?: number[];
    };
    append?(type: string, data: unknown, options?: Record<string, unknown>): {
        seq: number;
    };
}
export declare function sessionEvents(session: SurfaceSession): Array<SurfaceEvent | undefined> | undefined;
/** A real human prompt that starts a logical turn (as opposed to injected memory). */
export declare function isUserTurn(event: SurfaceEvent | undefined): boolean;
/** Only public text blocks are memory; reasoning and tool payloads are not. */
/** Whether an assistant message carries visible text (excludes reasoning/tool blocks). */
export declare function hasVisibleAssistantText(event: SurfaceEvent | undefined): boolean;
export declare function visibleText(content: unknown): string;
export interface TurnMemory {
    turn: number;
    questionSeq: number;
    finalAnswerSeq: number;
    userQuestion: string;
    finalAnswer: string;
}
/**
 * Fold one committed turn into its semantic source pair: the first real user
 * prompt and the newest text-bearing assistant response. Intermediate assistant
 * steps, reasoning and tool traffic are deliberately excluded.
 */
/**
 * Project one committed turn into its question/final-answer pair.
 *
 * Legacy: capture no longer calls this. DSH deprecated synchronous reads of
 * session event history (`Session.snapshotEvents()` — "禁止新增调用"), and it
 * is what silently stopped capture after a restart. Live capture folds events
 * incrementally in `src/turnbuffer.ts`. Retained because its question/answer
 * selection rules are still the reference for what a turn means; tests pin it.
 */
export declare function projectTurnMemory(session: SurfaceSession, turn: number, turnEndSeq?: number): TurnMemory | null;
export declare const ARCHIVE_MARKER: string;
export interface CompactionRange {
    start: number;
    end: number;
    shadowedSeqs: number[];
    retainedUserTurns: number;
}
/**
 * Select the oldest complete surface prefix while retaining the newest N real
 * user turns. Injected memory snapshots and the system prompt do not count as
 * turns.
 */
export declare function selectRollingCompactionRange(session: SurfaceSession, freshTurnCount: number, currentUserAlreadyOnSurface?: boolean): CompactionRange | null;
export interface ArchiveReplacement {
    replacementSeq: number;
    shadowedSeqs: number[];
    shadowedTokenCount: number;
}
interface TokenMeter {
    measure(session: unknown): {
        nodes: ReadonlyArray<{
            seq: number;
            heuristicTokens: number;
        }>;
    };
}
/**
 * Replace the selected prefix with a constant-size archive marker. The adjacent
 * compaction/prune event is DSH's public shadow-price protocol: token-meter
 * subtracts the exact heuristic price of the replaced surface while the
 * immutable source events remain available for provenance.
 */
export declare function replaceArchivedPrefix(session: SurfaceSession, tokenMeter: TokenMeter | undefined, range: CompactionRange): ArchiveReplacement;
export interface CompletedTurnTraceRange {
    turn: number;
    start: number;
    end: number;
    shadowedSeqs: number[];
    questionSeq: number;
    finalAnswerSeq: number;
}
export interface CompletedTurnProjection {
    replacementSeq: number;
    shadowedSeqs: number[];
    shadowedTokenCount: number;
}
/**
 * Select only the middle trace of one completed turn — everything between the
 * user question and the final visible assistant answer. Both endpoints stay
 * native on the model surface; the hidden tool/reasoning trace stays in the
 * durable log.
 */
export declare function selectCompletedTurnTraceRange(session: SurfaceSession, turn: number, turnEndSeq?: number): CompletedTurnTraceRange | null;
/**
 * Replace a completed turn's tool/reasoning trace with a constant-size marker.
 * Mirrors replaceArchivedPrefix: the adjacent compaction/prune event is the
 * shadow-price protocol, and surfaceOp:replace writes the surface bounds.
 */
export declare function replaceCompletedTurnTrace(session: SurfaceSession, tokenMeter: TokenMeter | undefined, range: CompletedTurnTraceRange): CompletedTurnProjection;
export declare function insertRecallBeforeCurrentUser(messages: any[], recalledMessage: any): any[];
export {};
