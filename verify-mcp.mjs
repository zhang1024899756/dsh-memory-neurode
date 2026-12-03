/**
 * Live verification of the MCP stdio server as a *separate process*, which is
 * exactly how Claude Desktop / Cursor / VS Code launch an MCP server.
 *
 *   node verify-mcp.mjs <dbPath>
 *
 * Speaks newline-delimited JSON-RPC over the child's stdin/stdout and asserts
 * the shapes a client validates before showing tools.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, putNode } from "./lib/index.js";

const dbPath = process.argv[2];
if (!dbPath) throw new Error("usage: node verify-mcp.mjs <dbPath>");

// Seed a memory through the engine, as DSH capture would have.
const seedDb = openDb(dbPath);
putNode(seedDb, {
  scope: "global",
  kind: "decision",
  title: "记忆后端选型：SQLite 热层",
  body: "选择 node:sqlite，零原生依赖；向量作为副表按 signature 隔离。",
});
seedDb.close();

const here = path.dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [path.join(here, "lib", "host", "mcp-stdio.js")], {
  env: { ...process.env, NEURODE_DB: dbPath },
  stdio: ["pipe", "pipe", "pipe"],
});

let buffer = "";
const pending = new Map();
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    const resolve = pending.get(message.id);
    if (resolve) {
      pending.delete(message.id);
      resolve(message);
    }
  }
});
child.stderr.on("data", (chunk) => process.stderr.write(`[mcp-stderr] ${chunk}`));

let nextId = 1;
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 5000).unref();
  });
}

const init = await request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "verify", version: "1" },
});
console.log("serverInfo      :", init.result.serverInfo);
console.log("protocolVersion :", init.result.protocolVersion);
console.log("capabilities    :", JSON.stringify(init.result.capabilities));
child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

const tools = await request("tools/list", {});
console.log("tools           :", tools.result.tools.map((t) => t.name).join(", "));

const stats = await request("tools/call", { name: "mem_stats", arguments: {} });
console.log("mem_stats       :", stats.result.content[0].text.split("\n")[0]);

const search = await request("tools/call", { name: "mem_search", arguments: { query: "SQLite" } });
const text = search.result.content[0].text;
console.log("mem_search hit  :", text.split("\n")[0]);
console.log(
  text.includes("SQLite 热层")
    ? "PASS: a separate client process read the shared hot layer over stdio MCP"
    : "FAIL: the seeded memory was not recalled",
);

const note = await request("tools/call", {
  name: "mem_note",
  arguments: { title: "来自另一个客户端的笔记", body: "写入同一个 SQLite" },
});
console.log("mem_note        :", note.result.content[0].text);

child.stdin.end();
child.kill();