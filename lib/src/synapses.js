import { nowMs } from "./db.js";
import { cosine, decodeVector } from "./embed.js";
import { edgeBetween } from "./store.js";
import { SEMANTIC_RELATION } from "./types.js";
/**
 * Defaults, calibrated against a real hot layer rather than taste.
 *
 * `minScore` 0.6 sits just under the measured p90 of pairwise similarity, so
 * only the top decile of the corpus is even eligible; `maxPerNode` 3 then caps
 * degree independently of the corpus, which is the part that stays sane when a
 * different embedding model reports a different baseline.
 *
 * The weight band is [0.45, 0.9]. It has to clear two opposing constraints:
 *
 *   below 1.0   so inference never outranks the weakest *observed* edge
 *               (Hebbian starts at one), which is the whole point of tagging
 *               these separately;
 *   near 1.0    because spreading activation multiplies by the edge weight and
 *               then by the per-hop decay. A first attempt used [0.15, 0.75],
 *               and measured on the live layer a typical inference reached only
 *               0.075 activation — two orders of magnitude below a learned hop
 *               — so it could never survive the result limit. The edge would
 *               have been drawn but never actually used by recall.
 */
export const SEMANTIC_DEFAULTS = {
    minScore: 0.6,
    maxPerNode: 3,
    weightFloor: 0.45,
    weightCeiling: 0.9,
    limit: 200,
};
/** Map each node with a vector in this space to its (already L2-normalised) vector. */
function loadVectors(db, signature) {
    const rows = db
        .prepare("SELECT node_id, vec FROM node_vectors WHERE signature = ?")
        .all(signature);
    const out = new Map();
    for (const row of rows) {
        const vec = decodeVector(row.vec);
        if (vec.length > 0)
            out.set(row.node_id, vec);
    }
    return out;
}
/**
 * Node versions, needed to stamp each edge with the state it was inferred from.
 * Read in one pass so the builder does not issue a SELECT per candidate.
 */
function loadVersions(db) {
    const rows = db.prepare("SELECT id, updated_at FROM nodes").all();
    const out = new Map();
    for (const row of rows)
        out.set(row.id, row.updated_at);
    return out;
}
/**
 * Candidate neighbourhoods for this pass.
 *
 * A neighbourhood is current only when the node has at least one *managed*
 * semantic edge (weight at or below the ceiling) whose `node_version` is no
 * older than the node itself. Anything else — no edges, only graduated edges
 * that were reinforced past the ceiling, or edges inferred from an older
 * version of the text — is due for recomputation.
 *
 * Edges are stamped with the *newest* of their two endpoints' versions, so
 * "current for me" is simply `stamp >= my version`. When either endpoint is
 * edited, its version moves past the stamp and exactly that node re-enters
 * the queue.
 *
 * The `semantic_scans` half of the condition is what makes an *empty*
 * neighbourhood cacheable: a memory with no similar neighbour produces no
 * edges, and without a record of "this was evaluated at version V" it would
 * look unwired forever and be rescanned against the whole layer on every pass.
 */
function candidateIds(db, signature, ceiling, limit) {
    const rows = db
        .prepare(`SELECT n.id AS id
       FROM nodes n
       JOIN node_vectors v ON v.node_id = n.id AND v.signature = ?
       WHERE n.kind NOT IN ('doc', 'chunk')
         AND COALESCE((
         SELECT MAX(e.node_version) FROM edges e
         WHERE e.relation = ? AND e.weight <= ?
           AND (e.from_id = n.id OR e.to_id = n.id)
       ), -1) < n.updated_at
       AND COALESCE((
         SELECT s.node_version FROM semantic_scans s WHERE s.node_id = n.id
       ), -1) < n.updated_at
       ORDER BY n.updated_at DESC
       LIMIT ?`)
        .all(signature, SEMANTIC_RELATION, ceiling, limit);
    return rows.map((r) => r.id);
}
/** How many nodes are still due, for the backlog figure in the result. */
function remainingCount(db, signature, ceiling) {
    const row = db
        .prepare(`SELECT count(*) c FROM nodes n
       JOIN node_vectors v ON v.node_id = n.id AND v.signature = ?
       WHERE n.kind NOT IN ('doc', 'chunk')
         AND COALESCE((
         SELECT MAX(e.node_version) FROM edges e
         WHERE e.relation = ? AND e.weight <= ?
           AND (e.from_id = n.id OR e.to_id = n.id)
       ), -1) < n.updated_at
       AND COALESCE((
         SELECT s.node_version FROM semantic_scans s WHERE s.node_id = n.id
       ), -1) < n.updated_at`)
        .get(signature, SEMANTIC_RELATION, ceiling);
    return row.c;
}
/**
 * Record that a node's neighbourhood was evaluated at this version.
 *
 * Written even when the answer was "no neighbour qualifies" — that negative
 * result is the whole point, and it is invalidated automatically because the
 * node's `updated_at` moves past the recorded version on the next edit.
 */
function markScanned(db, nodeId, nodeVersion) {
    db.prepare(`INSERT INTO semantic_scans (node_id, node_version) VALUES (?, ?)
     ON CONFLICT(node_id) DO UPDATE SET node_version = excluded.node_version`).run(nodeId, nodeVersion);
}
/**
 * Is this node's managed neighbourhood out of date?
 *
 * An edge is current for a node when the version stamp (the *newest* of the
 * two endpoints it was derived from) is at or past the node's own version.
 * Stamping with the newest is what makes the check converge: with the oldest,
 * the newer endpoint of every pair would look stale forever and the pass would
 * rebuild the same neighbourhoods on every run.
 */
function isStale(db, nodeId, nodeVersion, ceiling) {
    const row = db
        .prepare(`SELECT COALESCE(MAX(node_version), -1) AS v FROM edges
       WHERE relation = ? AND weight <= ? AND (from_id = ? OR to_id = ?)`)
        .get(SEMANTIC_RELATION, ceiling, nodeId, nodeId);
    return row.v < nodeVersion;
}
/**
 * Similarity -> weight.
 *
 * Linear from `minScore` (weightFloor) to 1.0 (weightCeiling). Linear rather
 * than squared because the useful band of a real embedding is narrow: on the
 * measured corpus everything eligible sat between 0.6 and 0.86, and squaring
 * that range would compress it into weights almost indistinguishable from one
 * another, making the synapse picture flat.
 */
function weightOf(score, minScore, floor, ceiling) {
    const span = Math.max(1e-6, 1 - minScore);
    const t = Math.min(1, Math.max(0, (score - minScore) / span));
    return floor + (ceiling - floor) * t;
}
/**
 * How many semantic edges a node currently has (graduated ones included).
 *
 * Read from the table rather than tracked in a local counter on purpose: a
 * counter that only counts this pass would let two nodes that are each other's
 * neighbours both spend their K slots on the same edges, and the published
 * degree cap would not actually bound anything. The count is a single indexed
 * lookup and this pass touches at most `limit` nodes, so the correctness is
 * cheap.
 */
function semanticDegree(db, nodeId) {
    const row = db
        .prepare(`SELECT count(*) c FROM edges
       WHERE relation = ? AND (from_id = ? OR to_id = ?)`)
        .get(SEMANTIC_RELATION, nodeId, nodeId);
    return row.c;
}
/**
 * Build (or refresh) semantic synapses from the current vectors.
 *
 * Synchronous and network-free: it reads vectors that are already stored, so
 * it can run from a maintenance action, from the CLI, or from a test without
 * an embedding endpoint being reachable.
 */
export function buildSemanticEdges(db, options) {
    const minScore = options.minScore ?? SEMANTIC_DEFAULTS.minScore;
    const maxPerNode = Math.max(1, Math.trunc(options.maxPerNode ?? SEMANTIC_DEFAULTS.maxPerNode));
    const limit = Math.max(1, Math.trunc(options.limit ?? SEMANTIC_DEFAULTS.limit));
    const floor = options.weightFloor ?? SEMANTIC_DEFAULTS.weightFloor;
    const ceiling = options.weightCeiling ?? SEMANTIC_DEFAULTS.weightCeiling;
    const rebuild = options.rebuild === true;
    const result = {
        considered: 0,
        skipped: 0,
        linked: 0,
        pruned: 0,
        pairs: 0,
        maxScore: 0,
        minScore: 0,
        remaining: 0,
    };
    const vectors = loadVectors(db, options.signature);
    if (vectors.size < 2) {
        result.remaining = 0;
        return result;
    }
    const versions = loadVersions(db);
    // A rebuild clears the whole managed layer up front and from then on each
    // node only *lays* edges, so an edge created moments ago by an earlier
    // candidate is never deleted and re-created by a later one. The incremental
    // path instead drops each candidate's own stale edges just before
    // re-deriving them.
    if (rebuild) {
        result.pruned += pruneManaged(db, ceiling, null, null);
        // The scan ledger records *this* pass's settings. A rebuild means the
        // threshold or the degree cap changed, so every earlier judgement — most
        // importantly every earlier "nothing was similar" — has to be re-earned.
        db.exec("DELETE FROM semantic_scans");
    }
    const ids = candidateIds(db, options.signature, ceiling, limit);
    const ts = nowMs();
    const insert = db.prepare(`INSERT INTO edges (from_id, to_id, relation, weight, created_at, node_version)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(from_id, to_id, relation) DO UPDATE SET
       weight = excluded.weight,
       node_version = excluded.node_version`);
    let linkedMin = Number.POSITIVE_INFINITY;
    let linkedMax = 0;
    for (const id of ids) {
        const own = vectors.get(id);
        if (!own) {
            result.skipped++;
            continue;
        }
        const ownVersion = versions.get(id) ?? 0;
        // The candidate list is a snapshot taken before anything was written. An
        // earlier candidate may already have repaired this node by wiring a strong
        // neighbour to it, and rewriting it would delete and recreate a perfectly
        // current edge (inflating the counters and thrashing created_at).
        if (!rebuild && !isStale(db, id, ownVersion, ceiling))
            continue;
        result.considered++;
        // Every managed edge touching this node is stale by the time it is a
        // candidate; drop them so a similarity that has fallen below the threshold
        // actually removes the connection instead of lingering.
        if (!rebuild)
            result.pruned += pruneManaged(db, ceiling, id, ownVersion);
        // Rank every other node in this space by similarity.
        const best = [];
        for (const [otherId, vec] of vectors) {
            if (otherId === id)
                continue;
            result.pairs++;
            const score = cosine(own, vec);
            if (!(score >= minScore))
                continue;
            best.push({ otherId, score });
        }
        if (best.length === 0) {
            // No neighbour clears the threshold. Record the negative result so the
            // next pass does not rescan an isolated memory against the whole layer.
            markScanned(db, id, ownVersion);
            continue;
        }
        best.sort((a, b) => b.score - a.score);
        let laidForThisNode = 0;
        for (const edge of best) {
            if (laidForThisNode >= maxPerNode)
                break;
            // Rule 2: an observed connection beats an inferred one. Skip pairs the
            // graph already explains, and keep looking down the ranking so the
            // node's K slots are not wasted on duplicates.
            if (edgeBetween(db, id, edge.otherId))
                continue;
            // Canonical direction, so a symmetric relation cannot be written twice
            // as (a,b) and (b,a) under the (from_id, to_id, relation) primary key.
            const [from, to] = id < edge.otherId ? [id, edge.otherId] : [edge.otherId, id];
            // The degree cap is a property of the *node*, not of this pass. Checking
            // both ends is what makes it real: otherwise whichever node is processed
            // first spends its K slots on shared neighbours and the later one is left
            // with a degree it never agreed to.
            if (semanticDegree(db, from) >= maxPerNode)
                continue;
            if (semanticDegree(db, to) >= maxPerNode)
                continue;
            const weight = weightOf(edge.score, minScore, floor, ceiling);
            // The edge is only valid while neither endpoint has changed since it was
            // derived, so the stamp is the *newest* of the two versions: any later
            // edit to either side pushes that node's own version past the stamp and
            // requeues exactly it.
            const stamp = Math.max(versions.get(from) ?? 0, versions.get(to) ?? 0);
            insert.run(from, to, SEMANTIC_RELATION, weight, ts, stamp);
            result.linked++;
            laidForThisNode++;
            if (edge.score > linkedMax)
                linkedMax = edge.score;
            if (edge.score < linkedMin)
                linkedMin = edge.score;
        }
        markScanned(db, id, ownVersion);
    }
    result.maxScore = linkedMax;
    result.minScore = Number.isFinite(linkedMin) ? linkedMin : 0;
    result.remaining = remainingCount(db, options.signature, ceiling);
    return result;
}
/**
 * Remove semantic edges that never graduated.
 *
 * With `nodeId` and `staleBefore` set, only that node's *stale* edges are
 * removed (`node_version` older than the node) — an edge written moments ago
 * by this same pass is current and must survive. With both null, the whole
 * managed layer is cleared, which is what a rebuild starts from.
 *
 * The weight test is what protects learned structure: reinforcement pushes a
 * semantic edge past `ceiling`, and from then on it is a normal synapse that
 * the inference pass must not delete.
 */
function pruneManaged(db, ceiling, nodeId, staleBefore) {
    if (nodeId === null || staleBefore === null) {
        const info = db.prepare(`DELETE FROM edges WHERE relation = ? AND weight <= ?`).run(SEMANTIC_RELATION, ceiling);
        return Number(info.changes ?? 0);
    }
    const info = db
        .prepare(`DELETE FROM edges
       WHERE relation = ? AND weight <= ? AND (from_id = ? OR to_id = ?) AND node_version < ?`)
        .run(SEMANTIC_RELATION, ceiling, nodeId, nodeId, staleBefore);
    return Number(info.changes ?? 0);
}
/** Semantic neighbours of one node, strongest first — for the detail panel. */
export function semanticNeighbours(db, nodeId, limit = 10) {
    const rows = db
        .prepare(`SELECT CASE WHEN from_id = ? THEN to_id ELSE from_id END AS other, weight
       FROM edges
       WHERE relation = ? AND (from_id = ? OR to_id = ?)
       ORDER BY weight DESC
       LIMIT ?`)
        .all(nodeId, SEMANTIC_RELATION, nodeId, nodeId, limit);
    return rows.map((r) => ({ id: r.other, weight: r.weight }));
}
