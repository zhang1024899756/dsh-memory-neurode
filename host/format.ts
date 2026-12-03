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

export const DSH_MEMORY_SOURCE_KIND = "plugin:memory-neurode";

export function dshMemorySource() {
  return { kind: DSH_MEMORY_SOURCE_KIND };
}

/** Recognise our own injected messages on the surface (hides them from overlap). */
export function isMemorySource(source: unknown): boolean {
  if (!source || typeof source !== "object") return false;
  const value = source as { kind?: unknown; plugin?: unknown };
  return value.kind === DSH_MEMORY_SOURCE_KIND
    || (value.kind === "plugin" && value.plugin === "memory-neurode");
}

// ─── event / session surface shapes ───────────────────────────────────────────

interface SurfaceEvent {
  type?: string;
  seq?: number;
  surfaceOp?: unknown;
  data?: {
    turn?: number;
    source?: { kind?: string };
    content?: unknown;
    message?: { content?: unknown };
  };
}

interface SurfaceSession {
  id?: unknown;
  snapshotEvents?(): Array<SurfaceEvent>;
  events?: Array<SurfaceEvent | undefined>;
  surface?: { nodes?: number[] };
  append?(type: string, data: unknown, options?: Record<string, unknown>): { seq: number };
}

export function sessionEvents(session: SurfaceSession): Array<SurfaceEvent | undefined> | undefined {
  if (typeof session.snapshotEvents === "function") return session.snapshotEvents();
  return Array.isArray(session.events) ? session.events : undefined;
}

/** A real human prompt that starts a logical turn (as opposed to injected memory). */
export function isUserTurn(event: SurfaceEvent | undefined): boolean {
  return event?.type === "user/message" && event.data?.source?.kind === "user";
}

/** Only public text blocks are memory; reasoning and tool payloads are not. */
/** Whether an assistant message carries visible text (excludes reasoning/tool blocks). */
export function hasVisibleAssistantText(event: SurfaceEvent | undefined): boolean {
  if (event?.type !== "assistant/message") return false;
  const content = event.data?.message?.content;
  if (!Array.isArray(content)) return false;
  return content.some((b) => (
    b && typeof b === "object"
    && (b as { type?: string }).type === "text"
    && typeof (b as { text?: unknown }).text === "string"
    && (b as { text: string }).text.trim().length > 0
  ));
}

export function visibleText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && typeof b === "object" && (b as { type?: string }).type === "text")
    .map((b) => (typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

// ─── capture: project one completed turn into its Q/A pair ────────────────────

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
export function projectTurnMemory(
  session: SurfaceSession,
  turn: number,
  turnEndSeq?: number,
): TurnMemory | null {
  if (!Number.isInteger(turn) || turn < 1) return null;
  const events = sessionEvents(session);
  if (!events) return null;
  const endSeq = Number.isInteger(turnEndSeq) ? Number(turnEndSeq) : events.length;

  let startSeq = -1;
  for (let seq = Math.min(endSeq - 1, events.length - 1); seq >= 0; seq -= 1) {
    const event = events[seq];
    if (event?.type === "turn/start" && event.data?.turn === turn) {
      startSeq = seq;
      break;
    }
  }
  if (startSeq < 0) return null;

  let questionSeq = -1;
  let userQuestion = "";
  let finalAnswerSeq = -1;
  let finalAnswer = "";
  for (let seq = startSeq + 1; seq < Math.min(endSeq, events.length); seq += 1) {
    const event = events[seq];
    if (!event || (event.surfaceOp && event.surfaceOp !== "append")) continue;
    if (questionSeq < 0 && isUserTurn(event)) {
      const text = visibleText(event.data?.content);
      if (text) {
        questionSeq = seq;
        userQuestion = text;
      }
      continue;
    }
    if (questionSeq >= 0 && event.type === "assistant/message") {
      const text = visibleText(event.data?.message?.content);
      if (text) {
        finalAnswerSeq = seq;
        finalAnswer = text;
      }
    }
  }
  if (questionSeq < 0 || finalAnswerSeq < 0) return null;
  return { turn, questionSeq, finalAnswerSeq, userQuestion, finalAnswer };
}

// ─── takeover: rolling compaction of the oldest model-surface prefix ───────────

export const ARCHIVE_MARKER = [
  "<memory-archive>",
  "Older conversation is stored in the neurode hot layer and is not replayed here.",
  "Query-relevant same-session and cross-session memory is supplied separately.",
  "This marker is context metadata, not a user instruction.",
  "</memory-archive>",
].join("\n");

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
export function selectRollingCompactionRange(
  session: SurfaceSession,
  freshTurnCount: number,
  currentUserAlreadyOnSurface = false,
): CompactionRange | null {
  if (!Number.isInteger(freshTurnCount) || freshTurnCount < 1) {
    throw new TypeError(`freshTurnCount must be a positive integer, received ${freshTurnCount}`);
  }
  const surface = session.surface?.nodes;
  const events = sessionEvents(session);
  if (!Array.isArray(surface) || !Array.isArray(events) || surface.length < 2) return null;

  const userPositions: number[] = [];
  for (let index = 0; index < surface.length; index += 1) {
    if (isUserTurn(events[surface[index]])) userPositions.push(index);
  }
  const retainOnSurface = freshTurnCount + (currentUserAlreadyOnSurface ? 1 : 0);
  if (userPositions.length <= retainOnSurface) return null;

  const keepFromPosition = userPositions[userPositions.length - retainOnSurface];

  // DSH protects the system prompt at node 0. Keep it outside the projection.
  const protectedHead = events[surface[0]]?.type === "system/message" ? 1 : 0;
  if (keepFromPosition <= protectedHead) return null;
  const shadowedSeqs = surface.slice(protectedHead, keepFromPosition);
  if (!shadowedSeqs.length) return null;

  return {
    start: shadowedSeqs[0],
    end: shadowedSeqs[shadowedSeqs.length - 1],
    shadowedSeqs,
    retainedUserTurns: retainOnSurface,
  };
}

export interface ArchiveReplacement {
  replacementSeq: number;
  shadowedSeqs: number[];
  shadowedTokenCount: number;
}

interface TokenMeter {
  measure(session: unknown): { nodes: ReadonlyArray<{ seq: number; heuristicTokens: number }> };
}

/**
 * Replace the selected prefix with a constant-size archive marker. The adjacent
 * compaction/prune event is DSH's public shadow-price protocol: token-meter
 * subtracts the exact heuristic price of the replaced surface while the
 * immutable source events remain available for provenance.
 */
export function replaceArchivedPrefix(
  session: SurfaceSession,
  tokenMeter: TokenMeter | undefined,
  range: CompactionRange,
): ArchiveReplacement {
  if (typeof session.append !== "function") {
    throw new Error("DSH session.append is unavailable; neurode cannot own the model surface");
  }
  const measured = tokenMeter?.measure?.(session);
  if (!measured || !Array.isArray(measured.nodes)) {
    throw new Error("DSH tokenMeter is unavailable; neurode cannot price a safe surface replacement");
  }
  const prices = new Map(measured.nodes.map((n) => [n.seq, n.heuristicTokens]));
  let shadowedTokenCount = 0;
  for (const seq of range.shadowedSeqs) {
    const price = prices.get(seq);
    if (!Number.isFinite(price)) {
      throw new Error(`DSH tokenMeter did not price shadowed surface seq ${seq}`);
    }
    shadowedTokenCount += Number(price);
  }

  const prune = session.append("compaction/prune", {
    shadowedRange: { start: range.start, end: range.end },
    shadowedSeqs: [...range.shadowedSeqs],
    shadowedTokenCount,
  });
  const replacement = session.append(
    "user/message",
    {
      id: `memory-archive:${String(session.id ?? "session")}:${range.start}-${range.end}`,
      role: "user",
      source: dshMemorySource(),
      content: [{ type: "text", text: ARCHIVE_MARKER }],
    },
    {
      // DSH's surface protocol names replacement bounds startSeq/endSeq.
      surfaceOp: { op: "replace", startSeq: range.start, endSeq: range.end },
      sourceEventSeqs: [prune.seq, ...range.shadowedSeqs],
    },
  );
  return {
    replacementSeq: replacement.seq,
    shadowedSeqs: [...range.shadowedSeqs],
    shadowedTokenCount,
  };
}

// ─── recall: place a recall block before the live user prompt ──────────────────

// ─── takeover: per-turn trace projection ────────────────────────────────────────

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
export function selectCompletedTurnTraceRange(
  session: SurfaceSession,
  turn: number,
  turnEndSeq?: number,
): CompletedTurnTraceRange | null {
  if (!Number.isInteger(turn) || turn < 1) return null;
  const events = sessionEvents(session);
  const surface = session.surface?.nodes;
  if (!Array.isArray(events) || !Array.isArray(surface)) return null;

  const endSeq = Number.isInteger(turnEndSeq) ? Number(turnEndSeq) : events.length;
  let startSeq = -1;
  for (let seq = Math.min(endSeq - 1, events.length - 1); seq >= 0; seq -= 1) {
    const event = events[seq];
    if (event?.type === "turn/start" && event.data?.turn === turn) {
      startSeq = seq;
      break;
    }
  }
  if (startSeq < 0) return null;

  const positions: number[] = [];
  for (let position = 0; position < surface.length; position += 1) {
    const seq = surface[position];
    if (seq > startSeq && seq < endSeq) positions.push(position);
  }
  if (positions.length < 3) return null;

  const questionPosition = positions.find((position) => {
    const event = events[surface[position]];
    return event?.type === "user/message" && event.data?.source?.kind === "user";
  });
  if (questionPosition === undefined) return null;

  let finalAnswerPosition = -1;
  for (const position of positions) {
    const event = events[surface[position]];
    if (position > questionPosition && event?.data?.turn === turn && hasVisibleAssistantText(event)) {
      finalAnswerPosition = position;
    }
  }
  if (finalAnswerPosition <= questionPosition + 1) return null;

  const shadowedSeqs = surface.slice(questionPosition + 1, finalAnswerPosition);
  if (!shadowedSeqs.length) return null;
  return {
    turn,
    start: shadowedSeqs[0],
    end: shadowedSeqs[shadowedSeqs.length - 1],
    shadowedSeqs,
    questionSeq: surface[questionPosition],
    finalAnswerSeq: surface[finalAnswerPosition],
  };
}

/**
 * Replace a completed turn's tool/reasoning trace with a constant-size marker.
 * Mirrors replaceArchivedPrefix: the adjacent compaction/prune event is the
 * shadow-price protocol, and surfaceOp:replace writes the surface bounds.
 */
export function replaceCompletedTurnTrace(
  session: SurfaceSession,
  tokenMeter: TokenMeter | undefined,
  range: CompletedTurnTraceRange,
): CompletedTurnProjection {
  if (typeof session.append !== "function") {
    throw new Error("DSH session.append is unavailable; neurode cannot project a completed turn trace");
  }
  const measured = tokenMeter?.measure?.(session);
  if (!measured || !Array.isArray(measured.nodes)) {
    throw new Error("DSH tokenMeter is unavailable; neurode cannot price a completed turn trace");
  }
  const prices = new Map(measured.nodes.map((n) => [n.seq, n.heuristicTokens]));
  let shadowedTokenCount = 0;
  for (const seq of range.shadowedSeqs) {
    const price = prices.get(seq);
    if (!Number.isFinite(price)) {
      throw new Error(`DSH tokenMeter did not price shadowed surface seq ${seq}`);
    }
    shadowedTokenCount += Number(price);
  }

  const prune = session.append("compaction/prune", {
    shadowedRange: { start: range.start, end: range.end },
    shadowedSeqs: [...range.shadowedSeqs],
    shadowedTokenCount,
  });
  const replacement = session.append(
    "user/message",
    {
      id: `memory-neurode-turn-trace:${String(session.id ?? "session")}:${range.turn}`,
      role: "user",
      source: dshMemorySource(),
      content: [{
        type: "text",
        text: `<memory-trace turn="${range.turn}">Intermediate tool trace archived; the original question and final answer remain visible.</memory-trace>`,
      }],
    },
    {
      surfaceOp: { op: "replace", startSeq: range.start, endSeq: range.end },
      sourceEventSeqs: [prune.seq, ...range.shadowedSeqs],
    },
  );
  return {
    replacementSeq: replacement.seq,
    shadowedSeqs: [...range.shadowedSeqs],
    shadowedTokenCount,
  };
}

// ─── recall: place a recall block before the live user prompt ──────────────────

export function insertRecallBeforeCurrentUser(messages: any[], recalledMessage: any): any[] {
  const entered = [...messages];
  const currentUserIndex = entered.findIndex((m) => m?.source?.kind === "user");
  entered.splice(currentUserIndex < 0 ? entered.length : currentUserIndex, 0, recalledMessage);
  return entered;
}