/**
 * dsh-memory-neurode — MCP server (host-neutral).
 *
 * The Model Context Protocol is the one shape every other client understands
 * (Claude Desktop, Cursor, VS Code, Zed, ...), so this is what makes the hot
 * layer shared *across clients* rather than only across DSH sessions: they all
 * open the same SQLite file through the same engine, and whichever client
 * writes a turn or a note, the others can recall it.
 *
 * The transport is not decided here. `handle()` takes one decoded JSON-RPC
 * message and returns one response (or null for a notification), which is
 * exactly what both stdio (host/mcp-stdio.ts) and streamable HTTP
 * (POST /mcp on the REST server) need.
 *
 * Protocol: JSON-RPC 2.0, MCP revisions 2024-11-05 through 2025-06-18.
 * Only the `tools` capability is advertised; resources/prompts are listed as
 * empty rather than unimplemented, because some clients probe them anyway.
 */
import { type MemoryApi } from "./api.js";
export declare const SUPPORTED_PROTOCOL_VERSIONS: readonly ["2025-06-18", "2025-03-26", "2024-11-05"];
export declare const LATEST_PROTOCOL_VERSION: "2025-06-18";
/** MCP tool definitions, in the JSON Schema dialect MCP clients expect. */
export interface McpToolDefinition {
    name: string;
    description: string;
    inputSchema: {
        type: "object";
        properties: Record<string, unknown>;
        required?: string[];
        additionalProperties?: boolean;
    };
}
export interface McpServerOptions {
    name?: string;
    version?: string;
    instructions?: string;
}
export interface JsonRpcError {
    code: number;
    message: string;
    data?: unknown;
}
export interface McpHandler {
    /** Decode one message; resolves null for notifications. */
    handle(message: unknown): Promise<unknown | null>;
    tools: McpToolDefinition[];
}
export declare const MCP_TOOLS: McpToolDefinition[];
export declare function createMcpHandler(api: MemoryApi, options?: McpServerOptions): McpHandler;
