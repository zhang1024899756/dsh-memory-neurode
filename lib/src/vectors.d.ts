/**
 * dsh-memory-neurode — vector layer.
 *
 * A side table, not a rebuild: nodes stay the source of truth and vectors are
 * derived rows that can be deleted and recomputed at any time. That keeps the
 * hot layer readable by plain SQL and keeps a model change a one-column
 * problem instead of a migration.
 *
 *   node_vectors(node_id PK, signature, dim, vec BLOB, updated_at)
 *
 * `signature` is the vector space ("http:bge-m3", "hash:256"). Search only
 * reads rows of the *current* signature, so switching models silently parks
 * the old vectors instead of comparing apples to oranges; a backfill then
 * re-embeds lazily in the background.
 */
import type { Db } from "./db.js";
import { type Embedder } from "./embed.js";
import type { MemKind, NodeRecord } from "./types.js";
export interface VectorRecord {
    nodeId: string;
    signature: string;
    dim: number;
    vec: Float32Array;
}
export interface SemanticHit {
    id: string;
    score: number;
}
/**
 * Insert or replace one node's vector. Idempotent per (node, signature).
 *
 * `updatedAt` is the *node version* the vector was computed from, not the wall
 * clock: comparing it against nodes.updated_at is what makes an edited node
 * show up as "needs re-embedding" in nodesNeedingVectors().
 */
export declare function upsertVector(db: Db, input: {
    nodeId: string;
    signature: string;
    vec: Float32Array;
    updatedAt?: number;
}): void;
export declare function getVector(db: Db, nodeId: string): VectorRecord | null;
export declare function deleteVector(db: Db, nodeId: string): void;
/** How many vectors exist for a space (or in total when signature is omitted). */
export declare function countVectors(db: Db, signature?: string): number;
export interface SemanticSearchOptions {
    /** The vector space to search; rows from other spaces are invisible. */
    signature: string;
    scopes?: string[];
    kinds?: MemKind[];
    limit?: number;
    /** Drop hits below this cosine similarity. */
    minScore?: number;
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
export declare function semanticSearch(db: Db, query: Float32Array, options: SemanticSearchOptions): SemanticHit[];
export interface VectorBacklogOptions {
    signature: string;
    limit?: number;
}
/**
 * Nodes whose vector is missing or older than the node itself.
 *
 * Deliberately expressed as a SQL anti-join rather than a counter: the answer
 * must survive a crash between "node written" and "vector written", and a node
 * edited since it was embedded must come back.
 */
export declare function nodesNeedingVectors(db: Db, options: VectorBacklogOptions): NodeRecord[];
export interface BackfillOptions {
    /** Upper bound of nodes to embed in this call. */
    limit?: number;
    /** Texts per provider request. */
    batchSize?: number;
    maxChars?: number;
    /** Called after each batch, for progress logs. */
    onBatch?: (done: number, remaining: number) => void;
    /** Cooperative cancellation, e.g. plugin shutdown. */
    shouldStop?: () => boolean;
}
export interface BackfillResult {
    embedded: number;
    failed: number;
    /** Nodes still missing a vector when the call returned. */
    remaining: number;
}
/**
 * Embed whatever the hot layer is missing, in batches.
 *
 * Failure is per batch, not fatal: a flaky endpoint must not throw away the
 * vectors already computed, and the anti-join above makes the next run pick up
 * exactly where this one stopped.
 */
export declare function backfillVectors(db: Db, embedder: Embedder, options?: BackfillOptions): Promise<BackfillResult>;
/** Count nodes still lacking a vector for this signature. */
export declare function countMissing(db: Db, signature: string): number;
/**
 * Embed one node right away (the capture path), swallowing provider failures.
 *
 * Returns whether a vector was written. Callers treat this as best-effort: the
 * backfill anti-join is the safety net, so a failed write costs latency later,
 * never correctness now.
 */
export declare function embedNode(db: Db, embedder: Embedder, node: NodeRecord, maxChars?: number): Promise<boolean>;
/** Per-signature vector counts, for stats output. */
export declare function vectorStats(db: Db): Record<string, number>;
