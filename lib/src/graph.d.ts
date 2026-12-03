/**
 * dsh-memory-neurode — graph projection (host-neutral).
 *
 * Turns the hot layer into the JSON shape the browser view, the REST service
 * and the MCP tools all consume. Deliberately free of host types: the DSH
 * adapter only registers routes over it, and the standalone server only serves
 * it, so there is exactly one definition of "the graph".
 */
import type { Db } from "./db.js";
/** Body preview carried inline in the graph payload (tooltips, list rows). */
export declare const PREVIEW_CHARS = 160;
/** Hard cap on the full body returned by the detail route. */
export declare const DETAIL_BODY_CHARS = 20000;
/** Safety cap so a huge hot layer cannot produce an unbounded payload. */
export declare const MAX_GRAPH_NODES = 5000;
export interface GraphNodeView {
    id: string;
    kind: string;
    scope: string;
    title: string;
    /** Decayed memory strength at generation time — the neuron's "aliveness". */
    strength: number;
    accessCount: number;
    createdAt: number;
    updatedAt: number;
    lastAccessAt: number | null;
    sessionId: string | null;
    turnSeq: number | null;
    source: string;
    preview: string;
}
export interface GraphLinkView {
    /** Node ids; the client-side force layout replaces them with node refs. */
    source: string;
    target: string;
    relation: string;
    weight: number;
}
export interface GraphStatsView {
    nodes: number;
    edges: number;
    byKind: Record<string, number>;
    byScope: Record<string, number>;
    turns: number;
    archivedTokens: number;
    dbBytes: number;
    /** Vectors present, per embedder signature. Empty when semantic recall is off. */
    vectors?: Record<string, number>;
    /**
     * Edge counts per relation. The viewer reads this to say how much of the
     * picture is learned (`coactivated`) versus inferred (`semantic`) — a graph
     * that is mostly inference should look like one.
     */
    byRelation?: Record<string, number>;
}
export interface GraphPayload {
    generatedAt: number;
    nodes: GraphNodeView[];
    links: GraphLinkView[];
    stats: GraphStatsView;
}
export interface NodeDetailView extends GraphNodeView {
    body: string;
    truncated: boolean;
    /** The turn this node was distilled from, when it was one (skills). */
    derivedFrom: string | null;
}
export declare function truncate(text: string, max: number): {
    text: string;
    truncated: boolean;
};
/**
 * Snapshot the whole hot layer as a JSON-safe graph payload.
 *
 * Links whose endpoint vanished (e.g. a GC'd node) are dropped so the client
 * never receives a dangling reference.
 */
export declare function buildGraph(db: Db, dbPath: string, maxNodes?: number): GraphPayload;
/** Full detail for one node, or null when the id does not exist. */
export declare function nodeDetail(db: Db, id: string): NodeDetailView | null;
