/**
 * dsh-memory-neurode — semantic synapses: the join between the vector space
 * and the graph.
 *
 * Before this module the two halves were independent. Embeddings only
 * reordered recall hits; the graph only knew about co-activation. A memory
 * that *meant* the same thing as another but had never been recalled beside it
 * stayed an island — visible in the viewer as two glowing neurons that never
 * touched, even though the engine knew they were neighbours.
 *
 * This module lays that edge. Three rules keep the inference honest:
 *
 *   1. Inference ranks below evidence. A semantic edge's weight is capped
 *      strictly below the weakest co-activated edge, so spreading activation
 *      always prefers something that was actually observed. Weight tracks
 *      similarity, so a near-duplicate still outranks a loose paraphrase.
 *
 *   2. Never beside an existing edge. If the pair already co-activated, the
 *      observation is strictly better evidence and the inference is skipped —
 *      adding it would only double-count the same pair in expansion.
 *
 *   3. Top-K bounds the degree; the threshold only cuts noise. Similarity
 *      baselines are corpus-specific. Measured on the real hot layer (44
 *      same-domain turns, bge-m3), the pairwise cosine distribution was
 *      min 0.365 / median 0.566 / p90 0.673 / max 0.862 — i.e. *every* pair
 *      looked "similar". A threshold alone would carpet the graph with a
 *      near-complete graph; K is what actually decides how many edges exist.
 *
 * Edges carry their own `node_version` (the older of the two nodes' versions).
 * When either endpoint is edited, the edge is stale by construction, and the
 * next pass recomputes that neighbourhood instead of leaving a connection that
 * was only true of the old text.
 *
 * A semantic edge is not permanent. When genuine co-activation reinforces it
 * past the builder's weight ceiling, it graduates: Hebbian evidence has
 * confirmed an inference, so the edge is left to the learned graph and the
 * inference pass stops managing it (`deleteWeakEdges` only removes edges that
 * never rose above the ceiling).
 */
import type { Db } from "./db.js";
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
export declare const SEMANTIC_DEFAULTS: {
    readonly minScore: 0.6;
    readonly maxPerNode: 3;
    readonly weightFloor: 0.45;
    readonly weightCeiling: 0.9;
    readonly limit: 200;
};
export interface SemanticSynapseOptions {
    /** Vector space to read ("http:bge-m3"). Edges are never built across spaces. */
    signature: string;
    /** Minimum cosine similarity for an edge to be laid. */
    minScore?: number;
    /** Maximum semantic edges one node may have. */
    maxPerNode?: number;
    /** Maximum number of nodes to (re)compute in this call. */
    limit?: number;
    /** Weight of the weakest eligible similarity. */
    weightFloor?: number;
    /** Weight of a similarity of 1.0 — must stay below the weakest co-activated edge. */
    weightCeiling?: number;
    /**
     * Recompute every neighbourhood from scratch. Without it the pass is
     * incremental: it only touches nodes whose managed semantic edges are
     * missing or stale. Use it after changing `minScore`/`maxPerNode`, since
     * neighbours derived under the old settings would otherwise survive.
     */
    rebuild?: boolean;
}
export interface SemanticSynapseResult {
    /** Nodes whose neighbourhood was computed in this run. */
    considered: number;
    /** Candidate nodes that had no vector in the current space. */
    skipped: number;
    /** Semantic edges written. */
    linked: number;
    /** Managed semantic edges removed because their node changed (or a rebuild). */
    pruned: number;
    /** Pairs compared. */
    pairs: number;
    /** Highest similarity among the edges actually written (0 when none). */
    maxScore: number;
    /** Lowest similarity among the edges actually written (0 when none). */
    minScore: number;
    /** Nodes still missing a current semantic edge when the call returned. */
    remaining: number;
}
/**
 * Build (or refresh) semantic synapses from the current vectors.
 *
 * Synchronous and network-free: it reads vectors that are already stored, so
 * it can run from a maintenance action, from the CLI, or from a test without
 * an embedding endpoint being reachable.
 */
export declare function buildSemanticEdges(db: Db, options: SemanticSynapseOptions): SemanticSynapseResult;
/** Semantic neighbours of one node, strongest first — for the detail panel. */
export declare function semanticNeighbours(db: Db, nodeId: string, limit?: number): Array<{
    id: string;
    weight: number;
}>;
