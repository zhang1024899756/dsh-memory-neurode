/** The fields capture needs from one open turn. */
export interface OpenTurn {
    turn: number;
    question: string;
    answer: string;
}
/** Per-session open turn, keyed by session id. At most one turn is open at a time. */
export interface TurnProjection {
    open: Map<string, OpenTurn>;
}
/** The subset of a DSH `SessionEvent` this module reads. */
export interface TurnEventLike {
    type?: string;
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
export declare function createTurnProjection(): TurnProjection;
/**
 * Fold one streamed event into the projection.
 *
 * `user/message` only counts when `source.kind === "user"`: injected memory,
 * AGENTS.md content and goal continuations all project user-role content, and
 * treating those as the question would archive our own recall block as a turn.
 */
export declare function applyTurnEvent(projection: TurnProjection, sessionId: string, event: TurnEventLike | undefined): void;
/**
 * Close the projection entry for `turn` and return its pair, or null when the
 * turn was never opened (a restart mid-turn) or lacks either half.
 * The entry is dropped either way so a session cannot accumulate dead buffers.
 */
export declare function takeTurn(projection: TurnProjection, sessionId: string, turn: number): OpenTurn | null;
