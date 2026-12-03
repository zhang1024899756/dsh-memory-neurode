/**
 * Tests for semantic synapses (src/synapses.ts) — the join between the vector
 * space and the graph.
 *
 * These assertions are all about *restraint*, because the failure mode of this
 * feature is not "an edge is missing", it is "the graph turned into a
 * near-complete graph and the picture stopped meaning anything". So each test
 * pins one of the rules from the module header: inference ranks below
 * observation, K is a hard degree cap, a symmetric relation is written once,
 * and an edge stops being an inference once it has been confirmed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { recall } from "../recall.js";
import { addEdge, edgeBetween, getNode, putNode, spread } from "../store.js";
import { buildSemanticEdges, SEMANTIC_DEFAULTS, semanticNeighbours } from "../synapses.js";
import { SEMANTIC_RELATION } from "../types.js";
import { upsertVector } from "../vectors.js";
import { conceptEmbedder } from "./helpers.js";
function degreeOf(db, nodeId) {
    const row = db
        .prepare("SELECT count(*) c FROM edges WHERE relation = ? AND (from_id = ? OR to_id = ?)")
        .get(SEMANTIC_RELATION, nodeId, nodeId);
    return row.c;
}
function semanticEdges(db) {
    return db
        .prepare("SELECT from_id, to_id, weight, node_version FROM edges WHERE relation = ?")
        .all(SEMANTIC_RELATION);
}
/** Create nodes and give each a vector from the concept embedder. */
async function seed(db, titles) {
    const emb = conceptEmbedder();
    const nodes = titles.map((title) => putNode(db, { scope: "global", kind: "note", title, body: "" }));
    for (const node of nodes) {
        const [vec] = await emb.embed([node.title]);
        upsertVector(db, { nodeId: node.id, signature: emb.signature, vec, updatedAt: node.updatedAt });
    }
    return { nodes, signature: emb.signature };
}
test("synapses: only memories with similar meaning are wired", async () => {
    const db = openDb(":memory:", { memory: true });
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展", "天气散步"]);
    const result = buildSemanticEdges(db, { signature });
    assert.equal(result.linked, 1, "the two 'reload' memories connect, the weather one does not");
    // Only nodes without a *current* neighbourhood are compared, so this is not
    // N*(N-1)=6: whichever candidate wires the pair first also makes the second
    // node current, and the isolated one is evaluated once (2 comparisons).
    assert.equal(result.pairs, 4, "one candidate ranks against the other two, the isolated one likewise");
    // "重启插件" and "重载扩展" share a concept direction, so cosine is 1.0.
    assert.ok(result.maxScore > 0.99, `expected a near-identical match, got ${result.maxScore}`);
    const link = edgeBetween(db, nodes[0].id, nodes[1].id);
    assert.equal(link?.relation, SEMANTIC_RELATION);
    assert.equal(edgeBetween(db, nodes[0].id, nodes[2].id), null, "unrelated memories stay islands");
});
test("synapses: an inferred edge never outweighs the weakest co-activated one", async () => {
    const db = openDb(":memory:", { memory: true });
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展"]);
    buildSemanticEdges(db, { signature });
    const link = edgeBetween(db, nodes[0].id, nodes[1].id);
    // Even a cosine of exactly 1.0 must stay below the floor of observed
    // evidence (Hebbian starts at 1), otherwise inference would outrank what was
    // actually seen.
    assert.ok(link.weight <= SEMANTIC_DEFAULTS.weightCeiling);
    assert.ok(link.weight < 1);
});
test("synapses: maxPerNode is a hard degree cap on both endpoints", async () => {
    const db = openDb(":memory:", { memory: true });
    // Four memories on the same concept direction: without a cap this is a
    // complete graph of six edges.
    const { nodes, signature } = await seed(db, ["重启插件", "重载插件", "重载扩展", "重启扩展", "天气散步"]);
    const result = buildSemanticEdges(db, { signature, maxPerNode: 1 });
    assert.ok(result.linked > 0, "some wiring still happens");
    for (const node of nodes) {
        assert.ok(degreeOf(db, node.id) <= 1, `node ${node.id} exceeded the cap with degree ${degreeOf(db, node.id)}`);
    }
});
test("synapses: a symmetric relation is written once, in canonical direction", async () => {
    const db = openDb(":memory:", { memory: true });
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展"]);
    buildSemanticEdges(db, { signature });
    const edges = semanticEdges(db);
    assert.equal(edges.length, 1, "no (a,b) plus (b,a) duplicate");
    assert.ok(edges[0].from_id < edges[0].to_id, "direction is canonical so the pair cannot be written twice");
    assert.equal(degreeOf(db, nodes[0].id), 1);
    assert.equal(degreeOf(db, nodes[1].id), 1);
});
test("synapses: an observed connection is never replaced by an inferred one", async () => {
    const db = openDb(":memory:", { memory: true });
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展"]);
    // The pair already fired together — strictly better evidence than similarity.
    addEdge(db, nodes[0].id, nodes[1].id, "coactivated", 3);
    const result = buildSemanticEdges(db, { signature });
    assert.equal(result.linked, 0, "the inference is skipped, not stacked on top");
    assert.equal(edgeBetween(db, nodes[0].id, nodes[1].id)?.relation, "coactivated");
});
test("synapses: a second pass is incremental and writes nothing twice", async () => {
    const db = openDb(":memory:", { memory: true });
    const { signature } = await seed(db, ["重启插件", "重载扩展", "天气散步"]);
    const first = buildSemanticEdges(db, { signature });
    assert.equal(first.linked, 1);
    const second = buildSemanticEdges(db, { signature });
    assert.equal(second.considered, 0, "current neighbourhoods are not recomputed");
    assert.equal(second.linked, 0);
    assert.equal(second.remaining, 0);
    assert.equal(semanticEdges(db).length, 1);
});
test("synapses: editing a memory makes its inferred edges stale and drops them", async () => {
    const db = openDb(":memory:", { memory: true });
    const emb = conceptEmbedder();
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展"]);
    buildSemanticEdges(db, { signature });
    assert.equal(semanticEdges(db).length, 1);
    // Rewrite the first memory into a different topic, as an edit would.
    const later = Date.now() + 60_000;
    db.prepare("UPDATE nodes SET body = ?, updated_at = ? WHERE id = ?").run("天气散步", later, nodes[0].id);
    const [vec] = await emb.embed(["天气散步"]);
    upsertVector(db, { nodeId: nodes[0].id, signature, vec, updatedAt: later });
    const result = buildSemanticEdges(db, { signature });
    assert.equal(result.considered, 1, "only the edited node is requeued");
    assert.equal(edgeBetween(db, nodes[0].id, nodes[1].id), null, "the stale inference is gone, not merely flagged");
});
test("synapses: a reinforced edge graduates and the inference pass stops managing it", async () => {
    const db = openDb(":memory:", { memory: true });
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展"]);
    buildSemanticEdges(db, { signature });
    // Genuine co-activation pushed it past the inference ceiling.
    db.prepare("UPDATE edges SET weight = ? WHERE relation = ?").run(5, SEMANTIC_RELATION);
    const result = buildSemanticEdges(db, { signature, rebuild: true });
    assert.equal(result.pruned, 0, "a confirmed edge is not deleted by a rebuild");
    const link = edgeBetween(db, nodes[0].id, nodes[1].id);
    assert.equal(link?.relation, SEMANTIC_RELATION);
    assert.equal(link?.weight, 5, "its learned weight survives");
});
test("synapses: rebuild clears the managed layer but keeps graduated edges", async () => {
    const db = openDb(":memory:", { memory: true });
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展", "重载插件"]);
    buildSemanticEdges(db, { signature });
    const before = semanticEdges(db).length;
    assert.ok(before > 0);
    const result = buildSemanticEdges(db, { signature, rebuild: true });
    assert.equal(result.pruned, before, "every managed edge is rebuilt from scratch");
    assert.ok(result.linked > 0, "and the neighbourhoods are re-derived");
    assert.equal(result.remaining, 0);
    assert.equal(edgeBetween(db, nodes[0].id, nodes[1].id)?.relation, SEMANTIC_RELATION);
});
test("spread: arriving over a semantic synapse reports which relation carried it", async () => {
    const db = openDb(":memory:", { memory: true });
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展"]);
    buildSemanticEdges(db, { signature });
    const hits = spread(db, [{ id: nodes[0].id, score: 1 }], { depth: 1 });
    const arrived = hits.find((h) => h.id === nodes[1].id);
    assert.ok(arrived, "the neighbour lit up");
    assert.equal(arrived.relation, SEMANTIC_RELATION, "callers can tell inference from co-activation");
});
test("recall: a hit reached over a semantic synapse is marked semantic, not graph", async () => {
    const db = openDb(":memory:", { memory: true });
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展"]);
    buildSemanticEdges(db, { signature });
    // Lexical search matches the first memory only ("重启"/"插件"); the second
    // shares no literal token with the query.
    const hits = recall(db, "重启插件", { limit: 5, expandDepth: 1 });
    const arrived = hits.find((h) => h.node.id === nodes[1].id);
    assert.ok(arrived, "the semantic neighbour is reachable by recall");
    assert.equal(arrived.via, "semantic");
    assert.equal(arrived.hop, 1);
});
test("semanticNeighbours: reports a node's inferred neighbours, strongest first", async () => {
    const db = openDb(":memory:", { memory: true });
    const { nodes, signature } = await seed(db, ["重启插件", "重载扩展"]);
    buildSemanticEdges(db, { signature });
    const neighbours = semanticNeighbours(db, nodes[0].id);
    assert.equal(neighbours.length, 1);
    assert.equal(neighbours[0].id, nodes[1].id);
    assert.ok(neighbours[0].weight > 0);
});
test("synapses: no vectors means no inference, and no error", async () => {
    const db = openDb(":memory:", { memory: true });
    putNode(db, { scope: "global", kind: "note", title: "重启插件" });
    const result = buildSemanticEdges(db, { signature: "absent:model" });
    assert.equal(result.linked, 0);
    assert.equal(result.considered, 0);
    assert.equal(semanticEdges(db).length, 0);
});
test("synapses: a threshold below the corpus baseline still respects the degree cap", async () => {
    const db = openDb(":memory:", { memory: true });
    // Same-concept memories are cosine 1.0; an unrelated one is 0. With a low
    // threshold every similar pair is eligible, so only K can bound the result.
    const { nodes, signature } = await seed(db, ["重启插件", "重载插件", "重载扩展", "重启扩展"]);
    const result = buildSemanticEdges(db, { signature, minScore: 0.1, maxPerNode: 2 });
    for (const node of nodes) {
        assert.ok(degreeOf(db, node.id) <= 2);
    }
    assert.ok(result.linked <= nodes.length, "K*N is the structural ceiling");
    // A dirty read guard: every written edge really is a semantic edge.
    assert.equal(semanticEdges(db).length, result.linked);
    assert.ok(getNode(db, nodes[0].id), "no node was harmed by the pass");
});
