/**
 * Tests for the DSH model-surface protocol in host/format.ts.
 *
 * These functions read DSH's public immutable-log + surface shapes but stay
 * pure, so they are exercised with plain object doubles — no DSH SDK import
 * and no live session.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { hasVisibleAssistantText, insertRecallBeforeCurrentUser, projectTurnMemory, replaceArchivedPrefix, replaceCompletedTurnTrace, selectCompletedTurnTraceRange, selectRollingCompactionRange, visibleText, } from "../../host/format.js";
function turnSession(events, surfaceNodes) {
    return {
        id: "s1",
        snapshotEvents: () => events,
        surface: { nodes: surfaceNodes ?? events.map((_, i) => i) },
        append: undefined,
    };
}
// ─── capture projection ─────────────────────────────────────────────────────
test("projectTurnMemory extracts the question and final answer, skipping tools", () => {
    const events = [
        { seq: 0, type: "turn/start", data: { turn: 1 } },
        { seq: 1, type: "user/message", surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "text", text: "how do I X?" }] } },
        { seq: 2, type: "tool/result", data: {} },
        { seq: 3, type: "assistant/message", surfaceOp: "append", data: { message: { content: [{ type: "text", text: "do Y" }] } } },
    ];
    const m = projectTurnMemory(turnSession(events), 1, 4);
    assert.ok(m);
    assert.equal(m.userQuestion, "how do I X?");
    assert.equal(m.finalAnswer, "do Y");
    assert.equal(m.questionSeq, 1);
    assert.equal(m.finalAnswerSeq, 3);
});
test("projectTurnMemory isolates the requested turn from its neighbours", () => {
    const events = [
        { seq: 0, type: "turn/start", data: { turn: 1 } },
        { seq: 1, type: "user/message", surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "text", text: "q1" }] } },
        { seq: 2, type: "assistant/message", surfaceOp: "append", data: { message: { content: [{ type: "text", text: "a1" }] } } },
        { seq: 3, type: "turn/end", data: { turn: 1 } },
        { seq: 4, type: "turn/start", data: { turn: 2 } },
        { seq: 5, type: "user/message", surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "text", text: "q2" }] } },
        { seq: 6, type: "assistant/message", surfaceOp: "append", data: { message: { content: [{ type: "text", text: "a2" }] } } },
        { seq: 7, type: "turn/end", data: { turn: 2 } },
    ];
    const m = projectTurnMemory(turnSession(events), 2, 8);
    assert.ok(m);
    assert.equal(m.userQuestion, "q2");
    assert.equal(m.finalAnswer, "a2");
});
test("projectTurnMemory skips non-append surface ops", () => {
    const events = [
        { seq: 0, type: "turn/start", data: { turn: 1 } },
        { seq: 1, type: "user/message", surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "text", text: "q" }] } },
        { seq: 2, type: "assistant/message", surfaceOp: { op: "replace", startSeq: 1, endSeq: 1 }, data: { message: { content: [{ type: "text", text: "replaced" }] } } },
        { seq: 3, type: "assistant/message", surfaceOp: "append", data: { message: { content: [{ type: "text", text: "real answer" }] } } },
    ];
    const m = projectTurnMemory(turnSession(events), 1, 4);
    assert.ok(m);
    assert.equal(m.finalAnswer, "real answer");
});
test("projectTurnMemory returns null without a visible assistant answer", () => {
    const events = [
        { seq: 0, type: "turn/start", data: { turn: 1 } },
        { seq: 1, type: "user/message", surfaceOp: "append", data: { source: { kind: "user" }, content: [{ type: "text", text: "q" }] } },
        // no assistant/message
    ];
    assert.equal(projectTurnMemory(turnSession(events), 1, 2), null);
});
// ─── rolling compaction selection ───────────────────────────────────────────
function surfaceEvents() {
    return [
        { seq: 0, type: "system/message", data: {} },
        { seq: 1, type: "user/message", data: { source: { kind: "user" } } },
        { seq: 2, type: "assistant/message", data: { message: {} } },
        { seq: 3, type: "user/message", data: { source: { kind: "user" } } },
        { seq: 4, type: "assistant/message", data: { message: {} } },
        { seq: 5, type: "user/message", data: { source: { kind: "user" } } },
        { seq: 6, type: "assistant/message", data: { message: {} } },
    ];
}
test("selectRollingCompactionRange archives the oldest prefix beyond fresh turns", () => {
    const events = surfaceEvents();
    const session = turnSession(events, [0, 1, 2, 3, 4, 5, 6]);
    const range = selectRollingCompactionRange(session, 2, false);
    assert.ok(range);
    // three user turns, keep 2 → shadow the first turn (seq 1) and its assistant (seq 2),
    // while the protected system head at seq 0 stays outside the projection.
    assert.deepEqual(range.shadowedSeqs, [1, 2]);
    assert.equal(range.start, 1);
    assert.equal(range.end, 2);
    assert.equal(range.retainedUserTurns, 2);
});
test("selectRollingCompactionRange returns null when fresh turns cover everything", () => {
    const events = surfaceEvents();
    const session = turnSession(events, [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(selectRollingCompactionRange(session, 5, false), null);
});
// ─── replacement + shadow pricing ───────────────────────────────────────────
test("replaceArchivedPrefix writes prune + replace with startSeq/endSeq bounds", () => {
    const events = surfaceEvents();
    const calls = [];
    let next = 100;
    const session = {
        id: "s1",
        snapshotEvents: () => events,
        surface: { nodes: [0, 1, 2, 3, 4, 5, 6] },
        append: (type, data, opts) => {
            calls.push({ type, data, opts });
            return { seq: next++ };
        },
    };
    const tokenMeter = {
        measure: () => ({ nodes: [1, 2].map((seq) => ({ seq, heuristicTokens: 37 })) }),
    };
    const range = selectRollingCompactionRange(session, 2, false);
    const replacement = replaceArchivedPrefix(session, tokenMeter, range);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].type, "compaction/prune");
    // The replacement bounds must be startSeq/endSeq — the DSH surface contract
    // rejects start/end (writes the audit event but drops the replace).
    assert.equal(calls[1].type, "user/message");
    assert.deepEqual(calls[1].opts.surfaceOp, { op: "replace", startSeq: 1, endSeq: 2 });
    assert.equal(replacement.shadowedTokenCount, 74);
});
test("replaceArchivedPrefix throws without a pricing tokenMeter", () => {
    const session = {
        id: "s1",
        snapshotEvents: () => [],
        surface: { nodes: [] },
        append: () => ({ seq: 1 }),
    };
    assert.throws(() => replaceArchivedPrefix(session, undefined, { start: 1, end: 1, shadowedSeqs: [1], retainedUserTurns: 2 }), /tokenMeter/);
});
// ─── recall placement ───────────────────────────────────────────────────────
test("insertRecallBeforeCurrentUser keeps the live user prompt last", () => {
    const messages = [
        { role: "assistant", source: { kind: "assistant" }, content: [{ type: "text", text: "prev" }] },
        { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "now" }] },
    ];
    const recalled = { role: "user", source: { kind: "plugin:memory-neurode" }, content: [{ type: "text", text: "MEM" }] };
    const entered = insertRecallBeforeCurrentUser(messages, recalled);
    assert.equal(entered.length, 3);
    assert.equal(entered[1].content[0].text, "MEM");
    assert.equal(entered[2].content[0].text, "now");
});
test("visibleText joins only text blocks", () => {
    assert.equal(visibleText([{ type: "text", text: "a" }, { type: "tool", text: "b" }, { type: "text", text: "c" }]), "a\nc");
});
// ─── per-turn trace projection ──────────────────────────────────────────────
test("hasVisibleAssistantText requires an assistant text block", () => {
    assert.equal(hasVisibleAssistantText({ type: "assistant/message", data: { message: { content: [{ type: "text", text: "hi" }] } } }), true);
    assert.equal(hasVisibleAssistantText({ type: "assistant/message", data: { message: { content: [{ type: "tool", text: "x" }] } } }), false);
    assert.equal(hasVisibleAssistantText({ type: "tool/result", data: {} }), false);
});
function turnTraceEvents() {
    return [
        { seq: 0, type: "turn/start", data: { turn: 3 } },
        { seq: 1, type: "user/message", surfaceOp: "append", data: { turn: 3, source: { kind: "user" }, content: [{ type: "text", text: "q" }] } },
        { seq: 2, type: "tool/call", data: { turn: 3 } },
        { seq: 3, type: "tool/result", data: { turn: 3 } },
        { seq: 4, type: "assistant/message", surfaceOp: "append", data: { turn: 3, message: { content: [{ type: "text", text: "mid" }] } } },
        { seq: 5, type: "assistant/message", surfaceOp: "append", data: { turn: 3, message: { content: [{ type: "text", text: "final" }] } } },
        { seq: 6, type: "turn/end", data: { turn: 3 } },
    ];
}
test("selectCompletedTurnTraceRange selects the trace between question and final answer", () => {
    const events = turnTraceEvents();
    const range = selectCompletedTurnTraceRange(turnSession(events), 3, 6);
    assert.ok(range);
    assert.deepEqual(range.shadowedSeqs, [2, 3, 4]);
    assert.equal(range.questionSeq, 1);
    assert.equal(range.finalAnswerSeq, 5);
});
test("selectCompletedTurnTraceRange returns null when Q and A are adjacent", () => {
    const events = [
        { seq: 0, type: "turn/start", data: { turn: 1 } },
        { seq: 1, type: "user/message", surfaceOp: "append", data: { turn: 1, source: { kind: "user" }, content: [{ type: "text", text: "q" }] } },
        { seq: 2, type: "assistant/message", surfaceOp: "append", data: { turn: 1, message: { content: [{ type: "text", text: "a" }] } } },
        { seq: 3, type: "turn/end", data: { turn: 1 } },
    ];
    assert.equal(selectCompletedTurnTraceRange(turnSession(events), 1, 3), null);
});
test("replaceCompletedTurnTrace writes prune + replace with bounded surfaceOp", () => {
    const events = turnTraceEvents();
    const calls = [];
    let next = 100;
    const session = {
        id: "s1",
        snapshotEvents: () => events,
        surface: { nodes: [0, 1, 2, 3, 4, 5, 6] },
        append: (type, data, opts) => {
            calls.push({ type, data, opts });
            return { seq: next++ };
        },
    };
    const tokenMeter = { measure: () => ({ nodes: [2, 3, 4].map((seq) => ({ seq, heuristicTokens: 10 })) }) };
    const range = selectCompletedTurnTraceRange(session, 3, 6);
    const result = replaceCompletedTurnTrace(session, tokenMeter, range);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].type, "compaction/prune");
    assert.equal(calls[1].type, "user/message");
    assert.deepEqual(calls[1].opts.surfaceOp, { op: "replace", startSeq: 2, endSeq: 4 });
    assert.equal(result.shadowedTokenCount, 30);
    assert.match(calls[1].data.content[0].text, /memory-trace turn="3"/);
});
