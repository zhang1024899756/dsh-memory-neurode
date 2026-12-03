/**
 * Tests for archiveTurn — the write half of the agent loop.
 *
 * Unlike putNode (content-derived id), archiveTurn keys a turn by its
 * (session, turn) identity so two identical questions in one session stay two
 * distinct records, and a re-observed turn/end never duplicates the node.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { archiveTurn, gc, getNode, listNodes, stats } from "../store.js";
const DAY = 86_400_000;
function fresh() {
    return openDb(":memory:", { memory: true });
}
test("archiveTurn creates a session-scoped turn node with the Q/A body", () => {
    const db = fresh();
    const { node, created } = archiveTurn(db, {
        sessionId: "s1",
        turnSeq: 3,
        question: "How does recall work?",
        answer: "search, then spread, then touch",
    });
    assert.equal(created, true);
    assert.equal(node.kind, "turn");
    assert.equal(node.scope, "session");
    assert.equal(node.source, "capture");
    assert.equal(node.sessionId, "s1");
    assert.equal(node.turnSeq, 3);
    assert.match(node.body, /How does recall work\?/);
    assert.match(node.body, /search, then spread, then touch/);
});
test("archiveTurn is idempotent per (session, turn)", () => {
    const db = fresh();
    const a = archiveTurn(db, { sessionId: "s1", turnSeq: 1, question: "q", answer: "a" });
    const b = archiveTurn(db, { sessionId: "s1", turnSeq: 1, question: "q", answer: "a" });
    assert.equal(a.created, true);
    assert.equal(b.created, false);
    assert.equal(b.node.id, a.node.id);
    assert.equal(listNodes(db, { kinds: ["turn"] }).length, 1);
});
test("same question in a later turn stays a distinct record", () => {
    const db = fresh();
    const a = archiveTurn(db, { sessionId: "s1", turnSeq: 1, question: "do it", answer: "x" });
    const b = archiveTurn(db, { sessionId: "s1", turnSeq: 2, question: "do it", answer: "y" });
    assert.notEqual(a.node.id, b.node.id);
    assert.equal(listNodes(db, { kinds: ["turn"] }).length, 2);
});
test("archived_tokens is recorded and summed by stats", () => {
    const db = fresh();
    archiveTurn(db, { sessionId: "s1", turnSeq: 1, question: "q1", answer: "a1", archivedTokens: 42 });
    archiveTurn(db, { sessionId: "s1", turnSeq: 2, question: "q2", answer: "a2" });
    const s = stats(db, ":memory:");
    assert.equal(s.turns, 2);
    assert.equal(s.archivedTokens, 42);
});
test("turn nodes ignore retentionDays — they are collected by their own rule", () => {
    // The age cap is a blunt instrument for hand-writes. Turn has a separate
    // rule (contentless + idle, see gc), so turning on retentionDays must not
    // start silently deleting the audit trail.
    const db = fresh();
    const { node } = archiveTurn(db, { sessionId: "s1", turnSeq: 1, question: "q", answer: "a" });
    db.prepare("UPDATE nodes SET created_at = ? WHERE id = ?").run(Date.now() - 30 * DAY, node.id);
    const removed = gc(db, { retentionDays: 1, strengthFloor: 0 });
    assert.equal(removed, 0);
    assert.notEqual(getNode(db, node.id), null);
});
