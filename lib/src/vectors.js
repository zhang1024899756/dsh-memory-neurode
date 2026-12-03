import { nowMs } from "./db.js";
import { cosine, decodeVector, embedText, encodeVector, DEFAULT_MAX_CHARS, } from "./embed.js";
import { getNode } from "./store.js";
/**
 * Insert or replace one node's vector. Idempotent per (node, signature).
 *
 * `updatedAt` is the *node version* the vector was computed from, not the wall
 * clock: comparing it against nodes.updated_at is what makes an edited node
 * show up as "needs re-embedding" in nodesNeedingVectors().
 */
export function upsertVector(db, input) {
    db.prepare(`INSERT INTO node_vectors (node_id, signature, dim, vec, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET
       signature = excluded.signature,
       dim = excluded.dim,
       vec = excluded.vec,
       updated_at = excluded.updated_at`).run(input.nodeId, input.signature, input.vec.length, encodeVector(input.vec), input.updatedAt ?? nowMs());
}
export function getVector(db, nodeId) {
    const row = db
        .prepare("SELECT node_id, signature, dim, vec, updated_at FROM node_vectors WHERE node_id = ?")
        .get(nodeId);
    if (!row)
        return null;
    return { nodeId: row.node_id, signature: row.signature, dim: row.dim, vec: decodeVector(row.vec) };
}
export function deleteVector(db, nodeId) {
    db.prepare("DELETE FROM node_vectors WHERE node_id = ?").run(nodeId);
}
/** How many vectors exist for a space (or in total when signature is omitted). */
export function countVectors(db, signature) {
    const row = signature
        ? db.prepare("SELECT count(*) c FROM node_vectors WHERE signature = ?").get(signature)
        : db.prepare("SELECT count(*) c FROM node_vectors").get();
    return row.c;
}
/**
 * Exact k-nearest-neighbour scan over the hot layer.
 *
 * Exact, not approximate: the hot layer is a personal memory (thousands of
 * rows, not millions), and at that size a brute-force dot product is faster
 * than maintaining an ANN index and far easier to reason about. The scan reads
 * only (node_id, vec) for the current signature and resolves full records for
 * the winners only.
 */
export function semanticSearch(db, query, options) {
    const limit = options.limit ?? 10;
    const minScore = options.minScore ?? 0;
    if (query.length === 0)
        return [];
    const where = ["v.signature = ?", "v.dim = ?"];
    const args = [options.signature, query.length];
    if (options.scopes?.length) {
        where.push(`n.scope IN (${options.scopes.map(() => "?").join(",")})`);
        args.push(...options.scopes);
    }
    if (options.kinds?.length) {
        where.push(`n.kind IN (${options.kinds.map(() => "?").join(",")})`);
        args.push(...options.kinds);
    }
    const rows = db
        .prepare(`SELECT v.node_id AS id, v.vec AS vec
       FROM node_vectors v JOIN nodes n ON n.id = v.node_id
       WHERE ${where.join(" AND ")}`)
        .all(...args);
    const scored = [];
    for (const row of rows) {
        const score = cosine(query, decodeVector(row.vec));
        if (score >= minScore)
            scored.push({ id: row.id, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
}
/**
 * Nodes whose vector is missing or older than the node itself.
 *
 * Deliberately expressed as a SQL anti-join rather than a counter: the answer
 * must survive a crash between "node written" and "vector written", and a node
 * edited since it was embedded must come back.
 */
export function nodesNeedingVectors(db, options) {
    const limit = options.limit ?? 100;
    const rows = db
        .prepare(`SELECT n.id AS id
       FROM nodes n LEFT JOIN node_vectors v
         ON v.node_id = n.id AND v.signature = ?
       WHERE v.node_id IS NULL OR v.updated_at < n.updated_at
       ORDER BY n.updated_at DESC
       LIMIT ?`)
        .all(options.signature, limit);
    const out = [];
    for (const row of rows) {
        const node = getNode(db, row.id);
        if (node)
            out.push(node);
    }
    return out;
}
/**
 * Embed whatever the hot layer is missing, in batches.
 *
 * Failure is per batch, not fatal: a flaky endpoint must not throw away the
 * vectors already computed, and the anti-join above makes the next run pick up
 * exactly where this one stopped.
 */
export async function backfillVectors(db, embedder, options = {}) {
    const limit = Math.max(1, Math.trunc(options.limit ?? 500));
    const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 16));
    const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
    const result = { embedded: 0, failed: 0, remaining: 0 };
    if (embedder.dimensions === 0)
        return result;
    let done = 0;
    while (done < limit) {
        if (options.shouldStop?.())
            break;
        const take = Math.min(batchSize, limit - done);
        const nodes = nodesNeedingVectors(db, { signature: embedder.signature, limit: take });
        if (nodes.length === 0)
            break;
        let vectors;
        try {
            vectors = await embedder.embed(nodes.map((n) => embedText(n, maxChars)));
        }
        catch {
            result.failed += nodes.length;
            break; // the endpoint is unhappy; stop this run, retry on the next one
        }
        const write = db.prepare(`INSERT INTO node_vectors (node_id, signature, dim, vec, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         signature = excluded.signature, dim = excluded.dim,
         vec = excluded.vec, updated_at = excluded.updated_at`);
        for (let i = 0; i < nodes.length; i++) {
            const vec = vectors[i];
            if (!vec || vec.length === 0) {
                result.failed++;
                continue;
            }
            // Record the node version, not "now": an edit that lands during the
            // backfill must still be detected as stale on the next run.
            write.run(nodes[i].id, embedder.signature, vec.length, encodeVector(vec), nodes[i].updatedAt);
            result.embedded++;
            done++;
        }
        options.onBatch?.(result.embedded, countMissing(db, embedder.signature));
        if (vectors.length < nodes.length)
            break;
    }
    result.remaining = countMissing(db, embedder.signature);
    return result;
}
/** Count nodes still lacking a vector for this signature. */
export function countMissing(db, signature) {
    const row = db
        .prepare(`SELECT count(*) c FROM nodes n LEFT JOIN node_vectors v
         ON v.node_id = n.id AND v.signature = ?
       WHERE v.node_id IS NULL OR v.updated_at < n.updated_at`)
        .get(signature);
    return row.c;
}
/**
 * Embed one node right away (the capture path), swallowing provider failures.
 *
 * Returns whether a vector was written. Callers treat this as best-effort: the
 * backfill anti-join is the safety net, so a failed write costs latency later,
 * never correctness now.
 */
export async function embedNode(db, embedder, node, maxChars = DEFAULT_MAX_CHARS) {
    try {
        const [vec] = await embedder.embed([embedText(node, maxChars)]);
        if (!vec || vec.length === 0)
            return false;
        upsertVector(db, { nodeId: node.id, signature: embedder.signature, vec, updatedAt: node.updatedAt });
        return true;
    }
    catch {
        return false;
    }
}
/** Per-signature vector counts, for stats output. */
export function vectorStats(db) {
    const out = {};
    for (const row of db
        .prepare("SELECT signature, count(*) c FROM node_vectors GROUP BY signature")
        .all()) {
        out[row.signature] = row.c;
    }
    return out;
}
