/**
 * Tests for hybrid recall (src/recall.ts: fuseRankings + recallHybrid).
 *
 * The claim under test is narrow and important: semantic ranking can surface a
 * memory that shares *no tokens* with the query, and the lexical path stays
 * exactly as it was when no embedder is configured or the endpoint is down.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { addEdge, putNode } from "../store.js";
import { recall, recallHybrid, fuseRankings } from "../recall.js";
import { conceptEmbedder, throwingEmbedder } from "./helpers.js";
const DB_PATH = ":memory:";
function fakeNode(id) {
    return {
        id,
        scope: "global",
        kind: "note",
        title: id,
        body: id,
        source: "test",
        sessionId: null,
        turnSeq: null,
        createdAt: 0,
        updatedAt: 0,
        accessCount: 0,
        lastAccessAt: null,
        digest: null,
        digestOf: null,
        derivedFrom: null,
        parentId: null,
    };
}
function hit(id, via) {
    return { node: fakeNode(id), score: 1, via };
}
test("fuseRankings: RRF ranks agreement above a single strong signal", () => {
    const fused = fuseRankings([
        { hits: [hit("a", "fts"), hit("b", "fts")] },
        { hits: [hit("b", "vector"), hit("c", "vector")], weight: 1 },
    ]);
    assert.deepEqual(fused.map((h) => h.node.id), ["b", "a", "c"]);
    // The winner's provenance is the list that contributed most, so the caller
    // can still tell whether a hit came from tokens or meaning.
    assert.equal(fused[0].via, "vector");
    assert.equal(fused[1].via, "fts");
});
test("fuseRankings: weight and limit are honoured; zero weight drops a list", () => {
    const weighted = fuseRankings([
        { hits: [hit("a", "fts")] },
        { hits: [hit("b", "vector")], weight: 3 },
    ], { k: 1 });
    assert.deepEqual(weighted.map((h) => h.node.id), ["b", "a"]);
    const dropped = fuseRankings([
        { hits: [hit("a", "fts")] },
        { hits: [hit("b", "vector")], weight: 0 },
    ]);
    assert.deepEqual(dropped.map((h) => h.node.id), ["a"]);
    const limited = fuseRankings([{ hits: [hit("a", "fts"), hit("b", "fts")] }], { limit: 1 });
    assert.equal(limited.length, 1);
});
test("recallHybrid: finds a memory that shares no token with the query", async () => {
    const db = openDb(DB_PATH, { memory: true });
    // Deliberately no shared token with the query "重启": the title says 重载 and
    // the body says 重新加载, so only the semantic path can reach this node.
    const target = putNode(db, {
        scope: "global",
        kind: "note",
        title: "插件重载之后生效",
        body: "需要重新加载 dsh web 进程",
    });
    // Newer decoy: the lexical no-hit fallback returns recency, so this proves
    // the hybrid answer did not come from the fallback.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const decoy = putNode(db, { scope: "global", kind: "note", title: "今天天气很好", body: "适合出门散步" });
    const query = "重启";
    const lexical = recall(db, query);
    // No token overlap at all: whatever recall() returns is the recency footing,
    // never a lexical match.
    assert.ok(lexical.every((h) => h.via === "recent"), `lexical recall must not match on its own, got ${lexical.map((h) => h.via).join(",")}`);
    const embedder = conceptEmbedder();
    const semanticNodes = [target, decoy];
    for (const node of semanticNodes) {
        const [vector] = await embedder.embed([node.title]);
        const { upsertVector } = await import("../vectors.js");
        upsertVector(db, { nodeId: node.id, signature: embedder.signature, vec: vector, updatedAt: node.updatedAt });
    }
    const hybrid = await recallHybrid(db, query, { embedder, limit: 5, semanticMinScore: 0.2 });
    assert.ok(hybrid.length > 0);
    assert.equal(hybrid[0].node.id, target.id);
    assert.equal(hybrid[0].via, "vector");
    assert.ok(!hybrid.some((h) => h.node.id === decoy.id), "the unrelated note stays out");
});
test("recallHybrid: a dead endpoint degrades to exactly the lexical answer", async () => {
    const db = openDb(DB_PATH, { memory: true });
    putNode(db, { scope: "global", kind: "note", title: "alpha beta", body: "gamma" });
    putNode(db, { scope: "global", kind: "note", title: "delta", body: "epsilon" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    putNode(db, { scope: "global", kind: "note", title: "zeta", body: "eta" });
    const warnings = [];
    const hybrid = await recallHybrid(db, "alpha", {
        embedder: throwingEmbedder(),
        limit: 5,
        onWarn: (message) => warnings.push(message),
    });
    const lexical = recall(db, "alpha", { limit: 5 });
    assert.deepEqual(hybrid.map((h) => h.node.id), lexical.map((h) => h.node.id));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /degraded to lexical/);
});
test("recallHybrid: no embedder behaves like recall()", async () => {
    const db = openDb(DB_PATH, { memory: true });
    putNode(db, { scope: "global", kind: "note", title: "rust engine", body: "borrow checker" });
    const hybrid = await recallHybrid(db, "rust", { limit: 5 });
    const lexical = recall(db, "rust", { limit: 5 });
    assert.deepEqual(hybrid.map((h) => h.node.id), lexical.map((h) => h.node.id));
});
test("recallHybrid: scope and kind filters still gate the semantic ranking", async () => {
    const db = openDb(DB_PATH, { memory: true });
    const global = putNode(db, { scope: "global", kind: "note", title: "重启说明", body: "" });
    const session = putNode(db, { scope: "session", kind: "turn", title: "重启日志", body: "", sessionId: "s1" });
    const embedder = conceptEmbedder();
    const { upsertVector } = await import("../vectors.js");
    for (const node of [global, session]) {
        const [vector] = await embedder.embed([node.title]);
        upsertVector(db, { nodeId: node.id, signature: embedder.signature, vec: vector, updatedAt: node.updatedAt });
    }
    const onlyGlobal = await recallHybrid(db, "重启", { embedder, scopes: ["global"], limit: 5 });
    assert.deepEqual(onlyGlobal.map((h) => h.node.id), [global.id]);
    const onlyTurn = await recallHybrid(db, "重启", { embedder, kinds: ["turn"], limit: 5 });
    assert.deepEqual(onlyTurn.map((h) => h.node.id), [session.id]);
});
test("recallHybrid: graph expansion still contributes after fusion", async () => {
    const db = openDb(DB_PATH, { memory: true });
    const seed = putNode(db, { scope: "global", kind: "note", title: "重启插件", body: "" });
    const neighbour = putNode(db, { scope: "global", kind: "note", title: "无关的手册页", body: "完全不同的内容" });
    addEdge(db, seed.id, neighbour.id, "coactivated", 5, { accumulate: true });
    const embedder = conceptEmbedder();
    const { upsertVector } = await import("../vectors.js");
    const [vector] = await embedder.embed([seed.title]);
    upsertVector(db, { nodeId: seed.id, signature: embedder.signature, vec: vector, updatedAt: seed.updatedAt });
    const hits = await recallHybrid(db, "重启", { embedder, expandDepth: 1, limit: 5 });
    const graphHit = hits.find((h) => h.node.id === neighbour.id);
    assert.ok(graphHit, "the synapse neighbour is reached by expansion");
    assert.equal(graphHit.via, "graph");
    assert.equal(graphHit.hop, 1);
});
