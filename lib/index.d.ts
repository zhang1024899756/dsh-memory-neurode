/**
 * dsh-memory-neurode — engine entry.
 *
 * The engine is host-neutral: every symbol below runs under a bare Node
 * process with only node:sqlite. Host adapters import from here and add
 * nothing but their transport:
 *
 *   host/dsh.ts        DeepSeek Harness (tools + auto-capture + takeover)
 *   host/mcp-stdio.ts  MCP stdio (Claude Desktop, Cursor, VS Code, Zed, ...)
 *   host/serve.ts      REST + MCP over streamable HTTP, as its own process
 *
 * Keeping this surface free of any host SDK import is what lets the same hot
 * layer take three shapes.
 */
export * from "./src/db.js";
export * from "./src/liveness.js";
export * from "./src/types.js";
export * from "./src/store.js";
export * from "./src/recall.js";
export * from "./src/distill.js";
export * from "./src/summarize.js";
export * from "./src/skills.js";
export * from "./src/docs.js";
export * from "./src/embed.js";
export * from "./src/autostart.js";
export * from "./src/vectors.js";
export * from "./src/synapses.js";
export * from "./src/graph.js";
export * from "./src/api.js";
export * from "./src/mcp.js";
