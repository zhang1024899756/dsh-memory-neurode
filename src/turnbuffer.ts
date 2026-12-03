/**
 * dsh-memory-neurode — incremental turn projection.
 *
 * DSH deprecated every synchronous read of session event history
 * (`Session.snapshotEvents()`, `eventAt()`, `ownEvents()`): "现有逻辑可以暂不
 * 迁移，但禁止新增调用". A resumed session hands a consumer a log it must not
 * re-scan, and storage is moving away from keeping the whole sequence in memory.
 * Re-deriving a turn by walking back over `turn/start` was exactly that pattern,
 * and it is what silently broke capture after a restart.
 *
 * Capture therefore folds the events it is already streamed: one open turn per
 * session, filled by the `user/message` that names the question and the last
 * `assistant/message` of the turn, then consumed at `turn/end`.
 *
 * A turn whose `turn/start` predates the process (a restart mid-turn) has no
 * open buffer and is skipped. That is the honest outcome: the question half is
 * unrecoverable without the history read this design removes, and storing a
 * turn with half its pair would poison the hot layer.
 */
import { visibleText } from "../host/format.js";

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
    source?: { kind?: string };
    content?: unknown;
    message?: { content?: unknown };
  };
}

export function createTurnProjection(): TurnProjection {
  return { open: new Map() };
}

/**
 * Fold one streamed event into the projection.
 *
 * `user/message` only counts when `source.kind === "user"`: injected memory,
 * AGENTS.md content and goal continuations all project user-role content, and
 * treating those as the question would archive our own recall block as a turn.
 */
export function applyTurnEvent(
  projection: TurnProjection,
  sessionId: string,
  event: TurnEventLike | undefined,
): void {
  const data = event?.data;
  switch (event?.type) {
    case "turn/start": {
      const turn = Number(data?.turn);
      if (!Number.isInteger(turn) || turn < 1) return;
      projection.open.set(sessionId, { turn, question: "", answer: "" });
      return;
    }
    case "user/message": {
      const open = projection.open.get(sessionId);
      if (!open || data?.source?.kind !== "user") return;
      if (open.question) return;
      const text = visibleText(data?.content);
      if (text) open.question = text;
      return;
    }
    case "assistant/message": {
      const open = projection.open.get(sessionId);
      if (!open) return;
      // The last assistant message of the turn is its final answer: intermediate
      // steps are tool-calling rounds whose text is not what the user keeps.
      const text = visibleText(data?.message?.content);
      if (text) open.answer = text;
      return;
    }
    default:
      return;
  }
}

/**
 * Close the projection entry for `turn` and return its pair, or null when the
 * turn was never opened (a restart mid-turn) or lacks either half.
 * The entry is dropped either way so a session cannot accumulate dead buffers.
 */
export function takeTurn(
  projection: TurnProjection,
  sessionId: string,
  turn: number,
): OpenTurn | null {
  const open = projection.open.get(sessionId);
  if (!open || open.turn !== turn) return null;
  projection.open.delete(sessionId);
  return open.question && open.answer ? open : null;
}