/**
 * Tests for recall orchestration — the single path that wires search, graph
 * expansion, strength ranking, touch, and Hebbian reinforcement together.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { finalizeRecall, recall } from "../recall.js";
import { addEdge, getNode, listEdges, putNode } from "../store.js";
const DAY = 86_400_000;
function fresh() {
    return openDb(":memory:", { memory: true });
}
/** Move a node's history back in time so decays are observable. */
function ageNode(db, id, opts) {
    const now = Date.now();
    db.prepare("UPDATE nodes SET created_at = ?, last_access_at = ?, access_count = ? WHERE id = ?").run(now - opts.createdDaysAgo * DAY, opts.lastAccessDaysAgo === undefined ? null : now - opts.lastAccessDaysAgo * DAY, opts.accessCount ?? 0, id);
}
test("recall: direct hits increment access_count", () => {
    const db = fresh();
    const n = putNode(db, { scope: "global", kind: "note", title: "pnpm config", body: "store-dir" });
    const hits = recall(db, "pnpm");
    assert.equal(hits.length, 1);
    assert.equal(getNode(db, n.id)?.accessCount, 1, "recalling is learning — access must be counted");
});
test("recall: co-recalled nodes wire a synapse", () => {
    const db = fresh();
    putNode(db, { scope: "global", kind: "skill", title: "rust build", body: "cargo build" });
    putNode(db, { scope: "global", kind: "skill", title: "rust test", body: "cargo test" });
    const hits = recall(db, "cargo");
    assert.equal(hits.length, 2);
    assert.equal(listEdges(db).length, 1, "two co-recalled memories must link");
});
test("recall: graph expansion recovers a neighbour the query missed", () => {
    const db = fresh();
    const seed = putNode(db, { scope: "global", kind: "note", title: "taffy layout", body: "layout solver" });
    const neighbor = putNode(db, { scope: "global", kind: "note", title: "atom widgets", body: "27 widgets" });
    addEdge(db, seed.id, neighbor.id, "related", 1);
    const hits = recall(db, "taffy");
    assert.ok(hits.some((h) => h.node.id === seed.id), "direct seed must be present");
    const n = hits.find((h) => h.node.id === neighbor.id);
    assert.ok(n, "neighbour must be reached through expansion");
    assert.equal(n?.via, "graph");
});
test("recall: direct hit stays above a graph hit even with a huge edge weight", () => {
    const db = fresh();
    const direct = putNode(db, { scope: "global", kind: "note", title: "needle phrase", body: "the needle" });
    const indirect = putNode(db, { scope: "global", kind: "note", title: "unrelated", body: "no match" });
    addEdge(db, direct.id, indirect.id, "related", 1000);
    const hits = recall(db, "needle phrase");
    assert.equal(hits[0]?.node.id, direct.id, "speculation must never outrank a direct relevance match");
    assert.ok(hits.some((h) => h.node.id === indirect.id && h.via === "graph"));
});
test("recall: a query that matches nothing returns NOTHING", () => {
    const db = fresh();
    putNode(db, { scope: "global", kind: "note", title: "alpha" });
    putNode(db, { scope: "global", kind: "note", title: "beta" });
    putNode(db, { scope: "global", kind: "note", title: "gamma" });
    // The old contract served the newest three here. Six chronologically recent
    // memories are not evidence about the current query — they cost tokens on
    // every hitless turn and imply a relevance that does not exist, which is
    // worse than silence. Failure-open is about not losing a turn when the
    // embedder is down, not about manufacturing hits out of nothing.
    const hits = recall(db, "zzz-no-match-qqq");
    assert.deepEqual(hits, [], "no match must mean no injection");
    assert.equal(listEdges(db).length, 0, "and nothing to wire");
});
test("recall: recentFallback opts into the chronological view, without wiring", () => {
    const db = fresh();
    putNode(db, { scope: "global", kind: "note", title: "alpha" });
    putNode(db, { scope: "global", kind: "note", title: "beta" });
    putNode(db, { scope: "global", kind: "note", title: "gamma" });
    const hits = recall(db, "zzz-no-match-qqq", { recentFallback: true });
    assert.equal(hits.length, 3, "the opt-in footing must serve all recent nodes");
    assert.ok(hits.every((h) => h.via === "recent"));
    assert.equal(listEdges(db).length, 0, "recent-by-luck is not co-activation — no wires");
});
test("recall: a decayed memory ranks below a fresh one at equal relevance", () => {
    const db = fresh();
    const freshNode = putNode(db, { scope: "global", kind: "note", title: "ab fresh" });
    const decayed = putNode(db, { scope: "global", kind: "note", title: "ab decayed" });
    ageNode(db, decayed.id, { createdDaysAgo: 30, accessCount: 0 });
    // "ab" is too short for the trigram tokenizer, so both go through LIKE with
    // equal title scores (0.6) — the ranking difference is strength alone.
    const hits = recall(db, "ab");
    assert.equal(hits[0]?.node.id, freshNode.id, "fresh memory must outrank the decayed one");
    assert.equal(hits[1]?.node.id, decayed.id);
});
test("recall: hebbian=false leaves the graph untouched", () => {
    const db = fresh();
    putNode(db, { scope: "global", kind: "note", title: "hello world a" });
    putNode(db, { scope: "global", kind: "note", title: "hello world b" });
    recall(db, "hello world", { hebbian: false });
    assert.equal(listEdges(db).length, 0);
});
test("recall: multi-word query matches non-adjacent words", () => {
    const db = fresh();
    const both = putNode(db, { scope: "global", kind: "skill", title: "rust toolchain", body: "the engine compiles code" });
    const partial = putNode(db, { scope: "global", kind: "skill", title: "rust only", body: "nothing else" });
    const hits = recall(db, "rust engine");
    assert.equal(hits[0]?.node.id, both.id, "node hitting both tokens must outrank the one-token hit");
    assert.ok(hits.some((h) => h.node.id === both.id), "non-adjacent words must still match");
    assert.ok(hits.length >= 2, "both candidates should surface");
});
// ─── orphan demotion ────────────────────────────────────────────────────────
test("recall: a turn from a gone session is demoted, never dropped", () => {
    const db = fresh();
    const live = putNode(db, { scope: "session", kind: "turn", title: "live question", body: "x", sessionId: "alive" });
    const orphan = putNode(db, { scope: "session", kind: "turn", title: "orphan question", body: "x", sessionId: "gone" });
    const hits = [
        { node: orphan, score: 1.0, via: "fts" },
        { node: live, score: 0.8, via: "fts" },
    ];
    const plain = finalizeRecall(db, hits, { hebbian: false, boost: false });
    assert.equal(plain[0]?.node.id, orphan.id, "without demotion the stronger hit wins");
    const demoted = finalizeRecall(db, hits, {
        hebbian: false,
        boost: false,
        demotedSessions: new Set(["gone"]),
        demoteFactor: 0.7, // 1.0 * 0.7 = 0.7 < 0.8
    });
    assert.equal(demoted.length, 2, "a demoted turn still reaches the surface");
    assert.equal(demoted[0]?.node.id, live.id, "the live hit takes the slot");
});
test("recall: demotion is scoped to turns — a distilled decision keeps its weight", () => {
    const db = fresh();
    const decision = putNode(db, { scope: "project", kind: "decision", title: "结论", body: "x", sessionId: "gone" });
    const turn = putNode(db, { scope: "session", kind: "turn", title: "问题", body: "x", sessionId: "gone" });
    const hits = [
        { node: decision, score: 0.8, via: "fts" },
        { node: turn, score: 1.0, via: "fts" },
    ];
    const demoted = finalizeRecall(db, hits, {
        hebbian: false,
        boost: false,
        demotedSessions: new Set(["gone"]),
        demoteFactor: 0.5, // 1.0 * 0.5 = 0.5 < 0.8 — only the turn is discounted
    });
    assert.equal(demoted[0]?.node.id, decision.id, "a decision is knowledge, not a session artefact");
});
test("recall: sessionless and live-session hits are untouched by demotion", () => {
    const db = fresh();
    const note = putNode(db, { scope: "global", kind: "note", title: "no session", body: "x" });
    const liveTurn = putNode(db, { scope: "session", kind: "turn", title: "live", body: "x", sessionId: "alive" });
    const hits = [
        { node: note, score: 1.0, via: "fts" },
        { node: liveTurn, score: 0.9, via: "fts" },
    ];
    const out = finalizeRecall(db, hits, {
        hebbian: false,
        boost: false,
        demotedSessions: new Set(["gone"]),
        demoteFactor: 0.5,
    });
    assert.deepEqual(out.map((h) => h.node.id), [note.id, liveTurn.id], "order must be unchanged");
});
