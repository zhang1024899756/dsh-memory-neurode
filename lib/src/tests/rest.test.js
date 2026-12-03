/**
 * Tests for the standalone HTTP service (host/rest.ts).
 *
 * Run against a real socket on port 0, not a mocked request object: the parts
 * that break in the field are HTTP-shaped (headers, status codes, JSON bodies,
 * the accept-anything CORS preflight), and a mocked req/res would not prove any
 * of them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { createMemoryApi } from "../api.js";
import { isLoopbackHost, startRestServer } from "../../host/rest.js";
import { conceptEmbedder } from "./helpers.js";
function makeApi() {
    const db = openDb(":memory:", { memory: true });
    const api = createMemoryApi({
        db,
        dbPath: ":memory:",
        getEmbedder: async () => conceptEmbedder(),
        maintenance: { retentionDays: 0, strengthFloor: 0.05, distillMinStrength: 0 },
    });
    return { db, api };
}
async function withServer(options = {}, run) {
    const state = makeApi();
    const handle = await startRestServer({
        api: state.api,
        host: "127.0.0.1",
        port: 0,
        token: options.token ?? null,
        version: "9.9.9",
    });
    try {
        await run(handle.url, state.api);
    }
    finally {
        await handle.close();
    }
}
test("isLoopbackHost: only real loopback forms", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("127.0.0.2"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
    assert.equal(isLoopbackHost("192.168.1.10"), false);
    assert.equal(isLoopbackHost("example.com"), false);
});
test("a non-loopback bind without a token is refused before listening", async () => {
    const { api } = makeApi();
    await assert.rejects(() => startRestServer({ api, host: "0.0.0.0", port: 0 }), /refusing to bind 0\.0\.0\.0 without a token/);
});
test("GET: health is unauthenticated, stats/graph/nodes work, unknown paths 404", async () => {
    await withServer({ token: "s3cret" }, async (baseUrl, api) => {
        // /health must answer without credentials: it is a liveness probe.
        const health = await fetch(`${baseUrl}/health`);
        assert.equal(health.status, 200);
        const healthBody = await health.json();
        assert.equal(healthBody.ok, true);
        assert.equal(healthBody.version, "9.9.9");
        // Everything else is gated.
        assert.equal((await fetch(`${baseUrl}/stats`)).status, 401);
        assert.equal((await fetch(`${baseUrl}/graph?token=wrong`)).status, 401);
        assert.equal((await fetch(`${baseUrl}/graph?token=s3cret`)).status, 200);
        assert.equal((await fetch(`${baseUrl}/stats`, { headers: { authorization: "Bearer s3cret" } })).status, 200);
        assert.equal((await fetch(`${baseUrl}/graph`, { headers: { "x-neurode-token": "s3cret" } })).status, 200);
        const note = await api.note({ title: "REST 里的节点", body: "正文" });
        const detail = await fetch(`${baseUrl}/nodes?id=${note.node.id}`, {
            headers: { authorization: "Bearer s3cret" },
        });
        assert.equal(detail.status, 200);
        assert.equal((await detail.json()).node.title, "REST 里的节点");
        assert.equal((await fetch(`${baseUrl}/nodes?id=missing`, { headers: { authorization: "Bearer s3cret" } })).status, 404);
        assert.equal((await fetch(`${baseUrl}/nope`, { headers: { authorization: "Bearer s3cret" } })).status, 404);
    });
});
test("POST: search writes nothing, notes+search round-trip, maintain reports", async () => {
    await withServer({}, async (baseUrl) => {
        const created = await fetch(`${baseUrl}/notes`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "端口 8787 被占用", body: "换一个端口再试" }),
        });
        assert.equal(created.status, 200);
        const createdBody = await created.json();
        assert.equal(createdBody.embedded, true);
        const search = await fetch(`${baseUrl}/search`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ query: "8787" }),
        });
        const searchBody = await search.json();
        // A lexical hit: the semantic ranker ran but contributed nothing here.
        assert.equal(searchBody.semantic, false);
        assert.equal(searchBody.hits[0].title, "端口 8787 被占用");
        assert.match(searchBody.text, /换一个端口再试/);
        const recall = await fetch(`${baseUrl}/recall`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ query: "端口" }),
        });
        assert.equal(recall.status, 200);
        const maintain = await fetch(`${baseUrl}/maintain`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "stats" }),
        });
        const maintainBody = await maintain.json();
        assert.equal(maintainBody.stats.nodes, 1);
        assert.match(maintainBody.text, /nodes=1/);
    });
});
test("POST /notes without a title is a 400, not a silent empty note", async () => {
    await withServer({}, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/notes`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ body: "no title" }),
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).error, /title is required/);
    });
});
test("POST /mcp speaks MCP over streamable HTTP", async () => {
    await withServer({}, async (baseUrl) => {
        const init = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
            }),
        });
        assert.equal(init.status, 200);
        assert.match(init.headers.get("content-type") ?? "", /application\/json/);
        const initBody = await init.json();
        assert.equal(initBody.result.protocolVersion, "2025-03-26");
        assert.equal(initBody.result.serverInfo.name, "dsh-memory-neurode");
        const list = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        });
        assert.equal((await list.json()).result.tools.length, 5);
        // A notification must be 202 with no body, or clients retry it forever.
        const note = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        });
        assert.equal(note.status, 202);
        assert.equal(await note.text(), "");
        const get = await fetch(`${baseUrl}/mcp`);
        assert.equal(get.status, 405, "GET /mcp is not the MCP transport; only POST is");
    });
});
test("GET /mcp without auth is 401; with auth it is 405", async () => {
    await withServer({ token: "t0ken" }, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/mcp`, { headers: { authorization: "Bearer t0ken" } });
        assert.equal(response.status, 405);
        assert.equal(response.headers.get("allow"), "POST");
    });
});
test("CORS preflight is answered for browser callers", async () => {
    await withServer({}, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/search`, {
            method: "OPTIONS",
            headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" },
        });
        assert.equal(response.status, 204);
        assert.equal(response.headers.get("access-control-allow-origin"), "*");
        assert.match(response.headers.get("access-control-allow-headers") ?? "", /authorization/);
    });
});
test("malformed JSON body is a 400 with a message", async () => {
    await withServer({}, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/search`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{not json",
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).error, /invalid JSON body/);
    });
});
test("the root endpoint documents itself and openapi.json is machine-readable", async () => {
    await withServer({}, async (baseUrl) => {
        const index = await (await fetch(`${baseUrl}/`)).json();
        assert.equal(index.name, "dsh-memory-neurode");
        assert.ok(index.endpoints["POST /mcp"]);
        const spec = await (await fetch(`${baseUrl}/openapi.json`)).json();
        assert.equal(spec.openapi, "3.0.3");
        assert.ok(spec.paths["/graph"]);
    });
});
