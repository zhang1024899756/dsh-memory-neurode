/**
 * dsh-memory-neurode — standalone HTTP service (REST + MCP over HTTP).
 *
 * This is the "service" shape of the memory: one process, one port, the same
 * SQLite hot layer. It exists for two consumers that cannot share the DSH
 * process:
 *
 *   1. Anything that speaks HTTP — dashboards, scripts, another agent runtime.
 *   2. MCP clients that prefer streamable HTTP over stdio (POST /mcp).
 *
 * Security is deliberately boring: loopback by default, and the server refuses
 * to bind a non-loopback address unless a token is configured. There is no
 * "remember to secure it later" path.
 *
 * It is transport only. Every operation goes through the shared MemoryApi, so
 * REST, MCP and the DSH tools can never disagree about what recall means.
 */
import { type Server } from "node:http";
import { type MemoryApi } from "../src/api.js";
export interface RestServerOptions {
    api: MemoryApi;
    /** Bind address. Default 127.0.0.1. */
    host?: string;
    /** Port. Default 8787; 0 asks the OS for a free port. */
    port?: number;
    /** Bearer token. Required when binding a non-loopback address. */
    token?: string | null;
    version?: string;
    /** True once the owner is shutting down; every route then answers 503. */
    isClosing?: () => boolean;
    log?: (message: string) => void;
}
export interface RestServerHandle {
    server: Server;
    host: string;
    port: number;
    url: string;
    /** True when requests need an Authorization header. */
    authRequired: boolean;
    close(): Promise<void>;
}
/** Loopback in the forms node accepts: 127.0.0.0/8, localhost, ::1. */
export declare function isLoopbackHost(host: string): boolean;
/**
 * Start the service. Resolves once the socket is actually listening, so the
 * caller can print a real port (relevant for port 0 in tests).
 */
export declare function startRestServer(options: RestServerOptions): Promise<RestServerHandle>;
