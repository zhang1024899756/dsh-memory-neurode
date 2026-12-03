/**
 * Tests for the human-viewable graph view (host/graphview.ts).
 *
 * buildGraph/nodeDetail are pure functions over the engine store, so they are
 * tested against an in-memory DB like the rest of the suite. registerGraphRoutes
 * needs a DSH connection service and is verified by integration (browser).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { addEdge, deleteNode, putNode } from "../store.js";
import { buildGraph, nodeDetail, registerGraphRoutes, GRAPH_ROUTE_PATH, NODE_ROUTE_PATH } from "../../host/graphview.js";

const DB_PATH = ":memory:";

test("buildGraph: nodes carry decayed strength, links keep weights", () => {
  const db = openDb(DB_PATH, { memory: true });
  const a = putNode(db, { scope: "global", kind: "note", title: "alpha", body: "first memory" });
  const b = putNode(db, { scope: "session", kind: "turn", title: "beta", body: "second memory", sessionId: "s1" });
  addEdge(db, a.id, b.id, "coactivated", 3, { accumulate: true });

  const payload = buildGraph(db, DB_PATH);
  assert.equal(payload.nodes.length, 2);
  assert.equal(payload.links.length, 1);
  assert.equal(payload.links[0].source, a.id);
  assert.equal(payload.links[0].target, b.id);
  assert.equal(payload.links[0].weight, 3);

  const alpha = payload.nodes.find((n) => n.id === a.id)!;
  // Fresh, never-accessed node: strength = (1 + ln(1)) / (1 + 0) = 1.
  assert.ok(alpha.strength > 0.9 && alpha.strength <= 1.01, `unexpected strength ${alpha.strength}`);
  assert.equal(alpha.preview, "first memory");
  assert.equal(payload.stats.nodes, 2);
  assert.equal(payload.stats.edges, 1);
  db.close();
});

test("buildGraph: dangling edges (deleted endpoint) are dropped", () => {
  const db = openDb(DB_PATH, { memory: true });
  const a = putNode(db, { scope: "global", kind: "note", title: "keeper" });
  const b = putNode(db, { scope: "global", kind: "note", title: "gone" });
  addEdge(db, a.id, b.id, "coactivated", 1);
  // deleteNode removes its own edges; simulate a stale edge instead.
  db.prepare("INSERT INTO edges (from_id, to_id, relation, weight, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(a.id, "missing-node", "coactivated", 1, Date.now());
  deleteNode(db, b.id);

  const payload = buildGraph(db, DB_PATH);
  assert.equal(payload.nodes.length, 1);
  assert.equal(payload.links.length, 0, "edges with a missing endpoint must not reach the client");
  db.close();
});

test("buildGraph: long bodies are previewed, not inlined", () => {
  const db = openDb(DB_PATH, { memory: true });
  const long = "x".repeat(2000);
  const n = putNode(db, { scope: "global", kind: "note", title: "long", body: long });
  const payload = buildGraph(db, DB_PATH);
  const view = payload.nodes.find((x) => x.id === n.id)!;
  assert.ok(view.preview.length <= 161, `preview too long: ${view.preview.length}`);
  assert.ok(view.preview.endsWith("…"));
  db.close();
});

test("nodeDetail: returns full body and null for unknown ids", () => {
  const db = openDb(DB_PATH, { memory: true });
  const body = "line1\nline2 决策记录".repeat(10);
  const n = putNode(db, { scope: "project", kind: "decision", title: "detail", body, source: "test" });

  const detail = nodeDetail(db, n.id);
  assert.ok(detail);
  assert.equal(detail!.body, body);
  assert.equal(detail!.truncated, false);
  assert.equal(detail!.kind, "decision");
  assert.equal(detail!.scope, "project");

  assert.equal(nodeDetail(db, "does-not-exist"), null);
  db.close();
});

test("nodeDetail: oversized bodies are truncated with a marker", () => {
  const db = openDb(DB_PATH, { memory: true });
  const huge = "y".repeat(30000);
  const n = putNode(db, { scope: "global", kind: "note", title: "huge", body: huge });
  const detail = nodeDetail(db, n.id)!;
  assert.equal(detail.truncated, true);
  assert.ok(detail.body.length <= 20001);
  assert.ok(detail.body.endsWith("…"));
  db.close();
});

/**
 * The exact-route rule replicated from the DSH connection host
 * (packages/client/connection/src/rpc-host.ts, `endpointFromPath`). `register`
 * throws when a path does not satisfy it, and that throw is swallowed inside a
 * Cordis service callback — the only symptom is a 404 on a healthy plugin. This
 * copy exists so the suite fails loudly if a path ever loses its `/api` prefix.
 */
function endpointFromPath(channel: string, pathname: string): string | undefined {
  if (!pathname.startsWith(`${channel}/`)) return undefined;
  const endpoint = pathname.slice(channel.length + 1);
  const segments = endpoint.split("/");
  if (segments.some((s) => s === "" || s === "." || s === ".." || !/^[\w.~-]+$/.test(s))) {
    return undefined;
  }
  return endpoint;
}

interface FakeRoute {
  path: string;
  methods: string[];
  requestBody: string;
  fetch(request: Request): Promise<Response>;
}

function fakeCtx() {
  const routes: FakeRoute[] = [];
  const connection = {
    fetch: {
      register(route: FakeRoute) {
        routes.push(route);
        return async () => undefined;
      },
    },
  };
  // Mirrors Cordis: the callback receives a scope carrying the awaited service.
  const ctx = {
    inject(_names: string[], callback: (scope: unknown) => unknown) {
      return callback({ connection });
    },
  };
  return { ctx, routes };
}

function register(db: ReturnType<typeof openDb>, isClosing: () => boolean = () => false) {
  const { ctx, routes } = fakeCtx();
  const ok = registerGraphRoutes(ctx as never, { db, dbPath: DB_PATH, isClosing });
  return { ok, routes };
}

test("registerGraphRoutes: both paths carry the /api channel prefix", () => {
  const db = openDb(DB_PATH, { memory: true });
  const { ok, routes } = register(db);

  assert.equal(ok, true, "routes should mount once the connection service is available");
  assert.deepEqual(
    routes.map((r) => r.path),
    [GRAPH_ROUTE_PATH, NODE_ROUTE_PATH],
  );
  for (const route of routes) {
    // The regression that shipped a 404: '/neurode/graph' without '/api'.
    assert.ok(route.path.startsWith("/api/"), `${route.path} must include the /api prefix`);
    assert.notEqual(
      endpointFromPath("/api", route.path),
      undefined,
      `${route.path} would be rejected by the DSH route registry`,
    );
    assert.deepEqual(route.methods, ["GET"]);
    assert.equal(route.requestBody, "buffered");
  }
  db.close();
});

test("registerGraphRoutes: GET graph answers with the JSON payload", async () => {
  const db = openDb(DB_PATH, { memory: true });
  putNode(db, { scope: "global", kind: "note", title: "served", body: "hello" });
  const { routes } = register(db);

  const response = await routes[0].fetch(new Request("http://local/api/neurode/graph"));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { nodes: Array<{ title: string }>; stats: { nodes: number } };
  assert.equal(body.nodes.length, 1);
  assert.equal(body.nodes[0].title, "served");
  assert.equal(body.stats.nodes, 1);
  db.close();
});

test("registerGraphRoutes: node route serves detail and 404s on a miss", async () => {
  const db = openDb(DB_PATH, { memory: true });
  const n = putNode(db, { scope: "global", kind: "note", title: "target", body: "full body" });
  const { routes } = register(db);
  const route = routes.find((r) => r.path === NODE_ROUTE_PATH)!;

  const hit = await route.fetch(new Request(`http://local${NODE_ROUTE_PATH}?id=${encodeURIComponent(n.id)}`));
  assert.equal(hit.status, 200);
  const body = (await hit.json()) as { node: { title: string; body: string } | null };
  assert.equal(body.node?.title, "target");
  assert.equal(body.node?.body, "full body");

  const miss = await route.fetch(new Request(`http://local${NODE_ROUTE_PATH}?id=nope`));
  assert.equal(miss.status, 404);

  // No id at all must not throw — it is a plain miss.
  const empty = await route.fetch(new Request(`http://local${NODE_ROUTE_PATH}`));
  assert.equal(empty.status, 404);
  db.close();
});

test("registerGraphRoutes: a closing database answers 503, not a crash", async () => {
  const db = openDb(DB_PATH, { memory: true });
  const { routes } = register(db, () => true);

  for (const route of routes) {
    const response = await route.fetch(new Request(`http://local${route.path}`));
    assert.equal(response.status, 503);
  }
  db.close();
});

test("registerGraphRoutes: degrades to a no-op without ctx.inject", () => {
  const db = openDb(DB_PATH, { memory: true });
  assert.equal(registerGraphRoutes({} as never, { db, dbPath: DB_PATH, isClosing: () => false }), false);
  db.close();
});
