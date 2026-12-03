import { buildGraph, nodeDetail } from "../src/graph.js";
export { buildGraph, nodeDetail } from "../src/graph.js";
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
/**
 * Register the graph routes on the shared `/api` channel.
 *
 * Uses `ctx.inject(['connection'], …)` so registration waits for the service
 * on web compositions and never fires on headless ones. Returns false when the
 * host context cannot wait on services at all (then no routes are mounted).
 */
export function registerGraphRoutes(ctx, deps) {
    if (typeof ctx.inject !== "function")
        return false;
    ctx.inject(["connection"], (scope) => {
        // The route registry validates every path *synchronously* against the
        // channel prefix (`endpointFromPath` requires `startsWith('/api/')`) and
        // throws on a violation. That throw would surface inside a Cordis service
        // callback, where it is swallowed and the only visible symptom is a 404 on
        // an otherwise healthy install — so a bad path must be reported here.
        try {
            const connection = scope?.connection ?? (typeof scope?.get === "function" ? scope.get("connection") : undefined);
            if (!connection?.fetch?.register) {
                deps.log?.("[memory-neurode] graph routes skipped: no connection.fetch service");
                return;
            }
            registerRoutes(connection.fetch, scope, deps);
        }
        catch (error) {
            deps.log?.(`[memory-neurode] graph routes FAILED to mount: ${String(error)}`);
        }
    });
    return true;
}
function registerRoutes(fetchService, scope, deps) {
    const guard = (build) => async (request) => {
        if (deps.isClosing())
            return new Response("memory-neurode: shutting down", { status: 503 });
        try {
            return await build(request);
        }
        catch (error) {
            return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
        }
    };
    const disposers = [];
    disposers.push(fetchService.register({
        path: GRAPH_ROUTE_PATH,
        methods: ["GET"],
        requestBody: "buffered",
        fetch: guard(() => Response.json(buildGraph(deps.db, deps.dbPath))),
    }));
    disposers.push(fetchService.register({
        path: NODE_ROUTE_PATH,
        methods: ["GET"],
        requestBody: "buffered",
        fetch: guard((request) => {
            const id = new URL(request.url).searchParams.get("id") ?? "";
            const detail = id ? nodeDetail(deps.db, id) : null;
            if (!detail)
                return Response.json({ node: null }, { status: 404 });
            return Response.json({ node: detail });
        }),
    }));
    if (typeof scope?.effect === "function") {
        scope.effect(() => async () => {
            await Promise.all(disposers.map((dispose) => dispose().catch(() => undefined)));
        }, "memory-neurode.graph-routes");
    }
    deps.log?.(`[memory-neurode] graph routes mounted: ${GRAPH_ROUTE_PATH}, ${NODE_ROUTE_PATH}`);
}
