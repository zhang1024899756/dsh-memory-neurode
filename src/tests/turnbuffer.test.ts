/**
 * Turn projection is now event-driven (see src/turnbuffer.ts). These tests pin
 * the two behaviours that made the old history walk wrong: a restart mid-turn
 * must skip instead of inventing a turn, and only a genuine human prompt counts
 * as the question.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyTurnEvent,
  createTurnProjection,
  takeTurn,
  type TurnEventLike,
} from "../turnbuffer.js";

const user = (turn: number, text: string): TurnEventLike => ({
  type: "user/message",
  data: { turn, source: { kind: "user" }, content: [{ type: "text", text }] },
});

const injected = (turn: number, text: string): TurnEventLike => ({
  type: "user/message",
  data: { turn, source: { kind: "plugin" }, content: [{ type: "text", text }] },
});

const assistant = (turn: number, text: string): TurnEventLike => ({
  type: "assistant/message",
  data: { turn, message: { content: [{ type: "text", text }] } },
});

const start = (turn: number): TurnEventLike => ({ type: "turn/start", data: { turn } });
const end = (turn: number): TurnEventLike => ({ type: "turn/end", data: { turn } });

function fold(sessionId: string, events: TurnEventLike[]): ReturnType<typeof createTurnProjection> {
  const projection = createTurnProjection();
  for (const event of events) applyTurnEvent(projection, sessionId, event);
  return projection;
}

test("a complete turn yields its question and final answer", () => {
  const projection = fold("s1", [start(1), user(1, "问题一"), assistant(1, "回答一"), end(1)]);
  const memory = takeTurn(projection, "s1", 1);
  assert.ok(memory);
  assert.equal(memory.turn, 1);
  assert.equal(memory.question, "问题一");
  assert.equal(memory.answer, "回答一");
});

test("the last assistant message of a turn is the final answer", () => {
  const projection = fold("s1", [
    start(1),
    user(1, "问题"),
    assistant(1, "中间步骤"),
    assistant(1, "最终回答"),
    end(1),
  ]);
  assert.equal(takeTurn(projection, "s1", 1)?.answer, "最终回答");
});

test("a turn whose start predates the process is skipped, not guessed", () => {
  // A restart mid-turn streams only the tail; there is no turn/start to anchor
  // the question, so nothing may be archived.
  const projection = fold("s1", [assistant(3, "半个回答"), end(3)]);
  assert.equal(takeTurn(projection, "s1", 3), null);
});

test("a turn without an assistant answer is skipped", () => {
  const projection = fold("s1", [start(1), user(1, "问题"), end(1)]);
  assert.equal(takeTurn(projection, "s1", 1), null);
});

test("injected context is never mistaken for the user's question", () => {
  const projection = fold("s1", [
    start(1),
    injected(1, "AGENTS.md 内容"),
    user(1, "真正的问题"),
    assistant(1, "回答"),
    end(1),
  ]);
  assert.equal(takeTurn(projection, "s1", 1)?.question, "真正的问题");
});

test("turns are isolated per session and each is consumed once", () => {
  const projection = createTurnProjection();
  for (const event of [start(1), user(1, "A问题"), assistant(1, "A回答")]) applyTurnEvent(projection, "a", event);
  for (const event of [start(1), user(1, "B问题"), assistant(1, "B回答")]) applyTurnEvent(projection, "b", event);

  assert.equal(takeTurn(projection, "a", 1)?.question, "A问题");
  assert.equal(takeTurn(projection, "b", 1)?.question, "B问题");
  // Consumed once: a duplicate turn/end must not archive the same turn twice.
  assert.equal(takeTurn(projection, "a", 1), null);
});

test("a finished turn does not leak into the next one", () => {
  const projection = createTurnProjection();
  for (const event of [start(1), user(1, "第一轮"), assistant(1, "第一答"), end(1)]) {
    applyTurnEvent(projection, "s1", event);
  }
  takeTurn(projection, "s1", 1);
  for (const event of [start(2), user(2, "第二轮"), assistant(2, "第二答")]) {
    applyTurnEvent(projection, "s1", event);
  }
  const second = takeTurn(projection, "s1", 2);
  assert.equal(second?.question, "第二轮");
  assert.equal(second?.answer, "第二答");
});