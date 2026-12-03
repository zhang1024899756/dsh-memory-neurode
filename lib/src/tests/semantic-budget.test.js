/**
 * Tests for the semantic-only budget (src/recall.ts: recallHybrid semanticOnlyCap).
 *
 * WHY THE RULE EXISTS
 * -------------------
 * Measured on the live layer, a cosine floor cannot decide relevance here.
 * Across 20 labelled probes the relevant family and the "same field, different
 * subject" family overlap on every scalar tried — absolute cosine, z-score,
 * gap over the query distribution, ratio, and lexical coverage. A query about
 * Rust's borrow checker scores HIGHER than some genuinely answerable ones,
 * because every node and every query is Chinese technical prose and bge-m3
 * encodes topic, not answerability.
 *
 * So the repair is a budget: when the lexical ranker found nothing, semantic
 * similarity is the only and least reliable evidence in play, and it may fill
 * only a few slots. When lexical DID match, semantic hits are corroborated
 * context and the budget does not apply.
 *
 * These tests pin the three properties that makes that safe:
 *   1. without a lexical anchor the semantic path cannot fill the limit;
 *   2. with one, it is not restricted;
 *   3. a dead endpoint still degrades to exactly the lexical answer.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { putNode } from "../store.js";
import { recall, recallHybrid } from "../recall.js";
import { upsertVector } from "../vectors.js";
import { conceptEmbedder, throwingEmbedder } from "./helpers.js";
const DB_PATH = ":memory:";
/**
 * Five notes sharing the "记忆" concept axis. `conceptEmbedder` maps them all
 * to the same direction, so the semantic ranker returns all five at cosine 1 —
 * exactly the over-recall shape the budget bounds.
 *
 * Their titles contain 记忆, so a query of 记忆 matches lexically while a query
 * of "memory" (English) does not: the two tests can therefore pick which path
 * carries the evidence by changing only the query.
 */
async function seedConcept() {
    const db = openDb(DB_PATH, { memory: true });
    const embedder = conceptEmbedder();
    for (let i = 0; i < 5; i++) {
        const node = putNode(db, {
            scope: "global",
            kind: "note",
            title: `记忆条目 ${i}`,
            body: `关于记忆的第 ${i} 条备注`,
        });
        const [vector] = await embedder.embed([node.title]);
        upsertVector(db, {
            nodeId: node.id,
            signature: embedder.signature,
            vec: vector,
            updatedAt: node.updatedAt,
        });
    }
    return { db, embedder };
}
test("semantic-only recall cannot fill the limit", async () => {
    const { db, embedder } = await seedConcept();
    // "memory" shares no token with any Chinese node, so the lexical ranker is
    // empty and the budget applies.
    const capped = await recallHybrid(db, "memory", {
        embedder,
        limit: 5,
        semanticMinScore: 0.2,
        semanticOnlyCap: 2,
    });
    assert.ok(capped.length > 0, "the semantic path must still answer");
    assert.ok(capped.length <= 3, `cap 2 plus one expansion slot, expected <= 3, got ${capped.length}`);
});
test("a lexical anchor lifts the budget", async () => {
    const { db, embedder } = await seedConcept();
    // "记忆" matches the titles, so the lexical ranker provides the anchor and
    // the semantic hits are corroborated context.
    const lexical = await recallHybrid(db, "记忆", {
        embedder: null,
        limit: 5,
    });
    assert.ok(lexical.length > 0, "the lexical path must match these nodes");
    const hybrid = await recallHybrid(db, "记忆", {
        embedder,
        limit: 5,
        semanticMinScore: 0.2,
        semanticOnlyCap: 1,
    });
    assert.equal(hybrid.length, 5, `with a lexical anchor the limit is 5 and cap 1 must not apply, got ${hybrid.length}`);
});
test("cap 0 restores the previous behaviour", async () => {
    const { db, embedder } = await seedConcept();
    const uncapped = await recallHybrid(db, "memory", {
        embedder,
        limit: 5,
        semanticMinScore: 0.2,
        semanticOnlyCap: 0,
    });
    assert.equal(uncapped.length, 5, `cap 0 means no budget, got ${uncapped.length}`);
});
test("the default budget is 2", async () => {
    const { db, embedder } = await seedConcept();
    // No semanticOnlyCap passed: the default must be in force.
    const hits = await recallHybrid(db, "memory", { embedder, limit: 6, semanticMinScore: 0.2 });
    assert.ok(hits.length <= 3, `the default cap is 2, expected <= 3, got ${hits.length}`);
});
/**
 * Regression: the first draft of the budget returned the recency fallback
 * whenever the semantic list was empty, which fired on the "endpoint down but
 * lexical matched" path and replaced real lexical hits with the newest six.
 * Failure-open means falling back is only correct when NOTHING matched.
 */
test("a dead endpoint with a lexical hit returns lexical, never recency", async () => {
    const db = openDb(DB_PATH, { memory: true });
    putNode(db, { scope: "global", kind: "note", title: "记忆锚点", body: "alpha" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Newer node: it is what a recency fallback would surface instead.
    putNode(db, { scope: "global", kind: "note", title: "无关更晚", body: "beta" });
    const hybrid = await recallHybrid(db, "记忆", {
        embedder: throwingEmbedder(),
        limit: 5,
        semanticOnlyCap: 2,
    });
    const lexical = recall(db, "记忆", { limit: 5 });
    assert.deepEqual(hybrid.map((h) => h.node.id), lexical.map((h) => h.node.id));
    assert.ok(hybrid.every((h) => h.via !== "recent"), `a lexical hit must not be replaced by recency, got ${hybrid.map((h) => h.via).join(",")}`);
});
