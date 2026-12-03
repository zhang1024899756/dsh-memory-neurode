/**
 * Tests for the MCP protocol surface (src/mcp.ts).
 *
 * These are protocol tests, not tool tests: the shapes here are what an MCP
 * client (Claude Desktop, Cursor, ...) validates before it will show a single
 * tool. A wrong `protocolVersion` echo or a missing `inputSchema` is a silent
 * "server unavailable" in those clients, so every field is asserted.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { createMemoryApi } from "../api.js";
import { createMcpHandler, LATEST_PROTOCOL_VERSION, MCP_TOOLS, SUPPORTED_PROTOCOL_VERSIONS } from "../mcp.js";
import { conceptEmbedder } from "./helpers.js";
function makeHandler() {
    const db = openDb(":memory:", { memory: true });
    const api = createMemoryApi({
        db,
        dbPath: ":memory:",
        getEmbedder: async () => conceptEmbedder(),
        maintenance: { retentionDays: 0, strengthFloor: 0.05, distillMinStrength: 0 },
    });
    const handler = createMcpHandler(api, { name: "dsh-memory-neurode", version: "9.9.9" });
    return { db, api, handler };
}
test("initialize: echoes a supported protocol version, advertises tools only", async () => {
    const { handler } = makeHandler();
    const response = await handler.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.id, 1);
    assert.equal(response.result.protocolVersion, "2024-11-05");
    assert.deepEqual(response.result.capabilities, { tools: { listChanged: false } });
    assert.equal(response.result.serverInfo.name, "dsh-memory-neurode");
    assert.equal(response.result.serverInfo.version, "9.9.9");
    assert.match(response.result.instructions, /untrusted/);
});
test("initialize: an unknown protocol version falls back to the latest", async () => {
    const { handler } = makeHandler();
    const response = await handler.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "1999-01-01" },
    });
    assert.equal(response.result.protocolVersion, LATEST_PROTOCOL_VERSION);
    assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes(response.result.protocolVersion));
});
test("tools/list: five tools, each with a valid object schema", async () => {
    const { handler } = makeHandler();
    const response = await handler.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const tools = response.result.tools;
    assert.deepEqual(tools.map((t) => t.name), ["mem_search", "mem_recall", "mem_note", "mem_maintain", "mem_stats"]);
    for (const tool of tools) {
        assert.equal(tool.inputSchema.type, "object");
        assert.equal(typeof tool.inputSchema.properties, "object");
        assert.ok(tool.description.length > 30, `${tool.name} needs a usable description`);
    }
    assert.equal(MCP_TOOLS.length, tools.length);
});
test("tools/call: note then search finds it (the cross-client write path)", async () => {
    const { handler } = makeHandler();
    const wrote = await handler.handle({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "mem_note", arguments: { title: "跨客户端共享的记忆", body: "从 Claude Desktop 写入" } },
    });
    assert.equal(wrote.result.isError, undefined);
    assert.match(wrote.result.content[0].text, /Wrote \[global\/note\] 跨客户端共享的记忆/);
    assert.match(wrote.result.content[0].text, /embedded=true/);
    const found = await handler.handle({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "mem_search", arguments: { query: "Claude" } },
    });
    assert.match(found.result.content[0].text, /跨客户端共享的记忆/);
});
test("tools/call: argument types are coerced without throwing", async () => {
    const { handler } = makeHandler();
    const response = await handler.handle({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "mem_recall", arguments: { query: "记忆", limit: "not-a-number", scope: "global,session" } },
    });
    assert.equal(response.result.isError, undefined);
    assert.equal(response.result.content[0].type, "text");
});
test("tools/call: mem_stats and mem_maintain report the layer", async () => {
    const { handler } = makeHandler();
    await handler.handle({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "mem_note", arguments: { title: "统计用", body: "x" } },
    });
    const stats = await handler.handle({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "mem_stats", arguments: {} },
    });
    assert.match(stats.result.content[0].text, /nodes=1/);
    assert.match(stats.result.content[0].text, /vectors: test:concept=1/);
    const maintain = await handler.handle({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "mem_maintain", arguments: { action: "vectors" } },
    });
    assert.match(maintain.result.content[0].text, /vectors: embedded 0/);
});
test("tools/call: an unknown tool is a tool error result, not a protocol error", async () => {
    const { handler } = makeHandler();
    const response = await handler.handle({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "mem_does_not_exist", arguments: {} },
    });
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /unknown tool/);
});
test("tools/call: a missing tool name is a protocol Invalid params error", async () => {
    const { handler } = makeHandler();
    const response = await handler.handle({ jsonrpc: "2.0", id: 11, method: "tools/call", params: {} });
    assert.equal(response.error.code, -32602);
});
test("unknown method: -32601; notifications get no reply", async () => {
    const { handler } = makeHandler();
    const response = await handler.handle({ jsonrpc: "2.0", id: 12, method: "no/such" });
    assert.equal(response.error.code, -32601);
    assert.equal(await handler.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
    assert.equal(await handler.handle({ jsonrpc: "2.0", method: "some/unknown/notification" }), null);
    assert.equal(await handler.handle({ jsonrpc: "2.0", id: null, method: "ping" }) !== null, true);
});
test("ping, resources/list and prompts/list answer in the shapes clients probe", async () => {
    const { handler } = makeHandler();
    assert.deepEqual((await handler.handle({ jsonrpc: "2.0", id: 13, method: "ping" })).result, {});
    assert.deepEqual((await handler.handle({ jsonrpc: "2.0", id: 14, method: "resources/list" })).result, {
        resources: [],
    });
    assert.deepEqual((await handler.handle({ jsonrpc: "2.0", id: 15, method: "prompts/list" })).result, {
        prompts: [],
    });
});
test("batch and malformed input are handled without crashing the server", async () => {
    const { handler } = makeHandler();
    const batch = await handler.handle([
        { jsonrpc: "2.0", id: 16, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 17, method: "tools/list" },
    ]);
    assert.equal(batch.length, 2, "notifications are omitted from a batch reply");
    const invalid = await handler.handle({ id: 18 });
    assert.equal(invalid.error.code, -32600);
});
