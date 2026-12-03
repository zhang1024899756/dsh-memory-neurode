/**
 * dsh-memory-neurode — human-viewable graph view (host half).
 *
 * Serves the synapse graph to the browser client through two exact Fetch
 * routes on DSH's shared `/api` channel (registered via the `connection`
 * service). The web carrier applies Host/Origin trust and browser-cookie
 * authentication *before* these handlers run, so only the owner peer ever
 * reaches them — no auth code lives here.
 *
 *   GET /api/neurode/graph      full graph: nodes (with decayed strength)
 *                               + links (with Hebbian weights) + hot-layer stats
 *   GET /api/neurode/node?id=…  one node with its full body
 *
 * The projection itself (buildGraph/nodeDetail) lives in src/graph.ts, because
 * the standalone REST service serves exactly the same payload. This file is
 * only transport.
 */
import type { Db } from "../index.js";
export { buildGraph, nodeDetail } from "../src/graph.js";
export type { GraphLinkView, GraphNodeView, GraphPayload, GraphStatsView, NodeDetailView, } from "../src/graph.js";
/**
 * Exact-route paths on the shared `/api` channel.
 *
 * These MUST carry the `/api` prefix themselves: `endpointFromPath` in the
 * connection host rejects anything that does not `startsWith('/api/')`, and the
 * rejection is a synchronous throw from `register()`. Omitting the prefix is
 * therefore fatal to the route and completely silent — the plugin stays
 * healthy and every request 404s.
 */
export declare const GRAPH_ROUTE_PATH = "/api/neurode/graph";
export declare const NODE_ROUTE_PATH = "/api/neurode/node";
/** Minimal Cordis surface used here, matching the adapter's dependency-free style. */
interface CtxLike {
    inject?(names: string[], callback: (scope: any) => unknown): unknown;
    get?(name: string): any;
}
export interface GraphRouteDeps {
    db: Db;
    dbPath: string;
    /** True once the SQLite connection is closing; routes answer 503. */
    isClosing(): boolean;
    log?(message: string): void;
}
/**
 * Register the graph routes on the shared `/api` channel.
 *
 * Uses `ctx.inject(['connection'], …)` so registration waits for the service
 * on web compositions and never fires on headless ones. Returns false when the
 * host context cannot wait on services at all (then no routes are mounted).
 */
export declare function registerGraphRoutes(ctx: CtxLike, deps: GraphRouteDeps): boolean;
