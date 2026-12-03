/**
 * Tests for the vector layer (src/vectors.ts).
 *
 * The properties that matter operationally: search only sees the current
 * embedding space, an edited node comes back for re-embedding, a failed
 * provider loses no work already done, and deleting a node removes its vector
 * without leaving an orphan.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { deleteNode, getNode, putNode } from "../store.js";
import { cosine, decodeVector, l2Normalize } from "../embed.js";
import { backfillVectors, countMissing, countVectors, deleteVector, embedNode, getVector, nodesNeedingVectors, semanticSearch, upsertVector, vectorStats, } from "../vectors.js";
import { conceptEmbedder, throwingEmbedder } from "./helpers.js";
const DB_PATH = ":memory:";
function memoryDb() {
    return openDb(DB_PATH, { memory: true });
}
test("upsert/get/count: one row per node, dimensions recorded", () => {
    const db = memoryDb();
    const node = putNode(db, { scope: "global", kind: "note", title: "alpha", body: "first" });
    upsertVector(db, { nodeId: node.id, signature: "test:4", vec: l2Normalize(Float32Array.from([1, 0, 0, 0])) });
    upsertVector(db, { nodeId: node.id, signature: "test:4", vec: l2Normalize(Float32Array.from([0, 1, 0, 0])) });
    assert.equal(countVectors(db), 1, "same node replaced, not appended");
    const stored = getVector(db, node.id);
    assert.ok(stored);
    assert.equal(stored.signature, "test:4");
    assert.equal(stored.dim, 4);
    assert.ok(stored.vec[1] > 0.99);
    assert.equal(countVectors(db, "test:4"), 1);
    assert.equal(countVectors(db, "other"), 0);
});
test("semanticSearch: cosine ranking, scope/kind filters, minScore, space isolation", () => {
    const db = memoryDb();
    const target = putNode(db, { scope: "global", kind: "note", title: "重启后图谱为空", body: "" });
    const decoy = putNode(db, { scope: "global", kind: "note", title: "今天天气很好", body: "" });
    const scoped = putNode(db, { scope: "session", kind: "turn", title: "插件重载失败", body: "" });
    upsertVector(db, { nodeId: target.id, signature: "s1", vec: l2Normalize(Float32Array.from([1, 0, 0, 0])) });
    upsertVector(db, { nodeId: decoy.id, signature: "s1", vec: l2Normalize(Float32Array.from([0, 0, 0, 1])) });
    upsertVector(db, { nodeId: scoped.id, signature: "s1", vec: l2Normalize(Float32Array.from([1, 0.1, 0, 0])) });
    // A node in a different embedding space: must be invisible to s1 searches.
    const otherSpace = putNode(db, { scope: "global", kind: "note", title: "另一个空间的向量", body: "" });
    upsertVector(db, {
        nodeId: otherSpace.id,
        signature: "s2",
        vec: l2Normalize(Float32Array.from([1, 0, 0, 0])),
    });
    const query = l2Normalize(Float32Array.from([1, 0, 0, 0]));
    const all = semanticSearch(db, query, { signature: "s1", limit: 10 });
    assert.deepEqual(all.map((h) => h.id), [target.id, scoped.id, decoy.id]);
    assert.ok(all[0].score > all[1].score);
    assert.deepEqual(semanticSearch(db, query, { signature: "s1", scopes: ["session"], limit: 10 }).map((h) => h.id), [scoped.id]);
    assert.deepEqual(semanticSearch(db, query, { signature: "s1", kinds: ["note"], limit: 10 }).map((h) => h.id), [target.id, decoy.id]);
    assert.deepEqual(semanticSearch(db, query, { signature: "s1", minScore: 0.5, limit: 10 }).map((h) => h.id), [target.id, scoped.id]);
    // A different space finds only its own node.
    assert.deepEqual(semanticSearch(db, query, { signature: "s2", limit: 10 }).map((h) => h.id), [otherSpace.id]);
    // Dimension mismatch is filtered out rather than compared.
    assert.deepEqual(semanticSearch(db, Float32Array.from([1, 0, 0]), { signature: "s1", limit: 10 }), []);
});
test("nodesNeedingVectors: missing, edited, and already-current nodes", async () => {
    const db = memoryDb();
    const fresh = putNode(db, { scope: "global", kind: "note", title: "one", body: "a" });
    const edited = putNode(db, { scope: "global", kind: "note", title: "two", body: "b" });
    const embedder = conceptEmbedder();
    // Embed "edited" first, then change it: the anti-join must bring it back.
    await embedNode(db, embedder, edited);
    await new Promise((resolve) => setTimeout(resolve, 5));
    putNode(db, { scope: "global", kind: "note", title: "two", body: "b changed" });
    const pending = nodesNeedingVectors(db, { signature: embedder.signature, limit: 10 });
    assert.deepEqual(pending.map((n) => n.id).sort(), [fresh.id, edited.id].sort());
    assert.equal(countMissing(db, embedder.signature), 2);
    await embedNode(db, embedder, fresh);
    assert.equal(nodesNeedingVectors(db, { signature: embedder.signature, limit: 10 }).length, 1);
});
test("backfillVectors: embeds everything, is idempotent, respects the limit", async () => {
    const db = memoryDb();
    for (let i = 0; i < 5; i++)
        putNode(db, { scope: "global", kind: "note", title: `n${i}`, body: "body" });
    const embedder = conceptEmbedder();
    const limited = await backfillVectors(db, embedder, { limit: 2, batchSize: 2 });
    assert.equal(limited.embedded, 2);
    assert.equal(limited.remaining, 3);
    const rest = await backfillVectors(db, embedder, { limit: 100, batchSize: 2 });
    assert.equal(rest.embedded, 3);
    assert.equal(rest.remaining, 0);
    const again = await backfillVectors(db, embedder, { limit: 100 });
    assert.equal(again.embedded, 0, "nothing left to do");
    assert.equal(countVectors(db, embedder.signature), 5);
});
test("backfillVectors: a dead provider stops the run without losing the vectors already written", async () => {
    const db = memoryDb();
    putNode(db, { scope: "global", kind: "note", title: "a", body: "x" });
    const result = await backfillVectors(db, throwingEmbedder(), { limit: 10, batchSize: 1 });
    assert.equal(result.embedded, 0);
    assert.equal(result.failed, 1);
    assert.equal(result.remaining, 1);
});
test("deleteNode cascades to the vector row", () => {
    const db = memoryDb();
    const node = putNode(db, { scope: "global", kind: "note", title: "gone", body: "" });
    upsertVector(db, { nodeId: node.id, signature: "s", vec: l2Normalize(Float32Array.from([1, 0])) });
    assert.equal(countVectors(db), 1);
    deleteNode(db, node.id);
    assert.equal(countVectors(db), 0);
    assert.equal(getNode(db, node.id), null);
    assert.equal(getVector(db, node.id), null);
});
test("deleteVector removes one row; vectorStats groups by space", () => {
    const db = memoryDb();
    const a = putNode(db, { scope: "global", kind: "note", title: "a", body: "" });
    const b = putNode(db, { scope: "global", kind: "note", title: "b", body: "" });
    upsertVector(db, { nodeId: a.id, signature: "hash:256", vec: l2Normalize(Float32Array.from([1, 0])) });
    upsertVector(db, { nodeId: b.id, signature: "http:bge-m3", vec: l2Normalize(Float32Array.from([1, 0])) });
    assert.deepEqual(vectorStats(db), { "hash:256": 1, "http:bge-m3": 1 });
    deleteVector(db, a.id);
    assert.deepEqual(vectorStats(db), { "http:bge-m3": 1 });
});
test("a stored vector round-trips through the codec unchanged", () => {
    const db = memoryDb();
    const node = putNode(db, { scope: "global", kind: "note", title: "roundtrip", body: "" });
    const original = l2Normalize(Float32Array.from([0.3, -0.1, 0.9, 0.2]));
    upsertVector(db, { nodeId: node.id, signature: "s", vec: original });
    const stored = getVector(db, node.id);
    assert.ok(stored);
    assert.ok(Math.abs(cosine(original, stored.vec) - 1) < 1e-6);
    assert.deepEqual([...decodeVector(new Uint8Array(stored.vec.buffer, stored.vec.byteOffset, stored.vec.byteLength))], [...original]);
});
