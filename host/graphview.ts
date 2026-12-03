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
import { buildGraph, nodeDetail } from "../src/graph.js";

export { buildGraph, nodeDetail } from "../src/graph.js";
export type {
  GraphLinkView,
  GraphNodeView,
  GraphPayload,
  GraphStatsView,
  NodeDetailView,
} from "../src/graph.js";

/**
 * Exact-route paths on the shared `/api` channel.
 *
 * These MUST carry the `/api` prefix themselves: `endpointFromPath` in the
 * connection host rejects anything that does not `startsWith('/api/')`, and the
 * rejection is a synchronous throw from `register()`. Omitting the prefix is
 * therefore fatal to the route and completely silent — the plugin stays
 * healthy and every request 404s.
 */
export const GRAPH_ROUTE_PATH = "/api/neurode/graph";
export const NODE_ROUTE_PATH = "/api/neurode/node";

/** The slice of the DSH connection service this adapter touches. */
interface ConnectionLike {
  fetch?: {
    register(route: {
      /** Exact route path; MUST include the `/api` channel prefix. */
      path: string;
      methods: ("GET" | "HEAD" | "POST")[];
      requestBody: "buffered" | "streaming";
      fetch(request: Request): Promise<Response> | Response;
    }): () => Promise<void>;
  };
}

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
export function registerGraphRoutes(ctx: CtxLike, deps: GraphRouteDeps): boolean {
  if (typeof ctx.inject !== "function") return false;

  ctx.inject(["connection"], (scope: any) => {
    // The route registry validates every path *synchronously* against the
    // channel prefix (`endpointFromPath` requires `startsWith('/api/')`) and
    // throws on a violation. That throw would surface inside a Cordis service
    // callback, where it is swallowed and the only visible symptom is a 404 on
    // an otherwise healthy install — so a bad path must be reported here.
    try {
      const connection: ConnectionLike | undefined =
        scope?.connection ?? (typeof scope?.get === "function" ? scope.get("connection") : undefined);
      if (!connection?.fetch?.register) {
        deps.log?.("[memory-neurode] graph routes skipped: no connection.fetch service");
        return;
      }

      registerRoutes(connection.fetch, scope, deps);
    } catch (error) {
      deps.log?.(`[memory-neurode] graph routes FAILED to mount: ${String(error)}`);
    }
  });
  return true;
}

function registerRoutes(
  fetchService: NonNullable<ConnectionLike["fetch"]>,
  scope: any,
  deps: GraphRouteDeps,
): void {
  const guard =
    (build: (request: Request) => Response | Promise<Response>) =>
    async (request: Request): Promise<Response> => {
      if (deps.isClosing()) return new Response("memory-neurode: shutting down", { status: 503 });
      try {
        return await build(request);
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 },
        );
      }
    };

  const disposers: Array<() => Promise<void>> = [];
  disposers.push(
    fetchService.register({
      path: GRAPH_ROUTE_PATH,
      methods: ["GET"],
      requestBody: "buffered",
      fetch: guard(() => Response.json(buildGraph(deps.db, deps.dbPath))),
    }),
  );
  disposers.push(
    fetchService.register({
      path: NODE_ROUTE_PATH,
      methods: ["GET"],
      requestBody: "buffered",
      fetch: guard((request) => {
        const id = new URL(request.url).searchParams.get("id") ?? "";
        const detail = id ? nodeDetail(deps.db, id) : null;
        if (!detail) return Response.json({ node: null }, { status: 404 });
        return Response.json({ node: detail });
      }),
    }),
  );

  if (typeof scope?.effect === "function") {
    scope.effect(
      () => async () => {
        await Promise.all(disposers.map((dispose) => dispose().catch(() => undefined)));
      },
      "memory-neurode.graph-routes",
    );
  }
  deps.log?.(`[memory-neurode] graph routes mounted: ${GRAPH_ROUTE_PATH}, ${NODE_ROUTE_PATH}`);
}