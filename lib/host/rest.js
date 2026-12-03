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
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { formatMaintain } from "../src/api.js";
import { createMcpHandler } from "../src/mcp.js";
const BODY_LIMIT_BYTES = 1_048_576;
/** Loopback in the forms node accepts: 127.0.0.0/8, localhost, ::1. */
export function isLoopbackHost(host) {
    const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "::1" || h === "127.0.0.1" || /^127\./.test(h);
}
class HttpError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
const CORS_HEADERS = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization, x-neurode-token, mcp-session-id, mcp-protocol-version",
    "access-control-max-age": "86400",
};
function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(text),
        ...CORS_HEADERS,
    });
    res.end(text);
}
function sendEmpty(res, status) {
    res.writeHead(status, CORS_HEADERS);
    res.end();
}
async function readJsonBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const buf = chunk;
        size += buf.length;
        if (size > BODY_LIMIT_BYTES)
            throw new HttpError(413, "request body too large");
        chunks.push(buf);
    }
    if (size === 0)
        return {};
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    catch {
        throw new HttpError(400, "invalid JSON body");
    }
}
function safeEqual(a, b) {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    if (left.length !== right.length)
        return false;
    return timingSafeEqual(left, right);
}
function authorized(req, url, token) {
    if (!token)
        return true;
    const header = req.headers.authorization;
    if (typeof header === "string" && header.toLowerCase().startsWith("bearer ")) {
        if (safeEqual(header.slice(7).trim(), token))
            return true;
    }
    const alt = req.headers["x-neurode-token"];
    if (typeof alt === "string" && safeEqual(alt, token))
        return true;
    const queryToken = url.searchParams.get("token");
    return Boolean(queryToken && safeEqual(queryToken, token));
}
function asStringArray(value) {
    if (Array.isArray(value)) {
        const list = value.filter((v) => typeof v === "string" && v.trim() !== "");
        return list.length ? list : undefined;
    }
    if (typeof value === "string" && value.trim() !== "") {
        return value.split(",").map((s) => s.trim()).filter(Boolean);
    }
    return undefined;
}
function asLimit(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}
/**
 * Start the service. Resolves once the socket is actually listening, so the
 * caller can print a real port (relevant for port 0 in tests).
 */
export async function startRestServer(options) {
    const { api } = options;
    const host = options.host ?? "127.0.0.1";
    const port = options.port ?? 8787;
    const token = options.token && options.token.trim() !== "" ? options.token.trim() : null;
    const log = options.log ?? (() => undefined);
    if (!token && !isLoopbackHost(host)) {
        throw new Error(`refusing to bind ${host} without a token: set rest.token or bind 127.0.0.1`);
    }
    const startedAt = Date.now();
    const mcp = createMcpHandler(api, {
        name: "dsh-memory-neurode",
        version: options.version ?? "0.0.0",
    });
    async function route(req, res) {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
        const pathname = url.pathname.replace(/\/+$/, "") || "/";
        const method = (req.method ?? "GET").toUpperCase();
        if (method === "OPTIONS") {
            sendEmpty(res, 204);
            return;
        }
        if (options.isClosing?.()) {
            sendJson(res, 503, { error: "memory-neurode is shutting down" });
            return;
        }
        // /health is unauthenticated on purpose: it exposes liveness, not memory.
        if (pathname === "/health") {
            const s = api.stats();
            sendJson(res, 200, {
                ok: true,
                name: "dsh-memory-neurode",
                version: options.version ?? "0.0.0",
                uptimeMs: Date.now() - startedAt,
                nodes: s.nodes,
                edges: s.edges,
                turns: s.turns,
                vectors: api.vectorCounts(),
            });
            return;
        }
        if (!authorized(req, url, token)) {
            sendJson(res, 401, { error: "unauthorized: send Authorization: Bearer <token>" });
            return;
        }
        // ── MCP over streamable HTTP ────────────────────────────────────────────
        if (pathname === "/mcp") {
            if (method !== "POST") {
                res.writeHead(405, { allow: "POST", ...CORS_HEADERS });
                res.end(JSON.stringify({ error: "use POST /mcp" }));
                return;
            }
            const message = await readJsonBody(req);
            const response = await mcp.handle(message);
            if (response === null) {
                // Notification: must answer 202 with no body, or clients retry.
                sendEmpty(res, 202);
                return;
            }
            sendJson(res, 200, response);
            return;
        }
        if (method === "GET") {
            switch (pathname) {
                case "/": {
                    sendJson(res, 200, {
                        name: "dsh-memory-neurode",
                        version: options.version ?? "0.0.0",
                        endpoints: {
                            "GET /health": "liveness + counts (no auth)",
                            "GET /stats": "hot-layer stats",
                            "GET /graph": "full synapse graph (nodes, links, stats)",
                            "GET /nodes?id=<id>": "one node with its full body",
                            "GET /revisions?id=<id>&limit=<n>": "prior wordings of one memory, newest first",
                            "POST /search": "{query, scope?, kind?, limit?, semantic?}",
                            "POST /recall": "{query, scope?, kind?, limit?} — bumps access counts",
                            "POST /notes": "{title, body?, kind?, scope?} — write a note",
                            "POST /maintain": "{action?: gc|distill|stats|vectors|synapses|all, limit?, rebuild?}",
                            "POST /mcp": "MCP JSON-RPC 2.0 (streamable HTTP)",
                            "GET /openapi.json": "machine-readable endpoint list",
                        },
                    });
                    return;
                }
                case "/openapi.json": {
                    sendJson(res, 200, openapiDocument(options.version ?? "0.0.0", Boolean(token)));
                    return;
                }
                case "/stats": {
                    const s = api.stats();
                    sendJson(res, 200, { stats: s, vectors: api.vectorCounts() });
                    return;
                }
                case "/graph": {
                    sendJson(res, 200, api.graph());
                    return;
                }
                case "/nodes": {
                    const id = url.searchParams.get("id") ?? "";
                    const node = id ? api.node(id) : null;
                    if (!node) {
                        sendJson(res, 404, { node: null });
                        return;
                    }
                    sendJson(res, 200, { node });
                    return;
                }
                case "/revisions": {
                    const id = (url.searchParams.get("id") ?? "").trim();
                    if (!id)
                        throw new HttpError(400, "id is required");
                    const limit = asLimit(Number(url.searchParams.get("limit")), 20);
                    sendJson(res, 200, { id, revisions: api.revisions(id, limit) });
                    return;
                }
                default:
                    break;
            }
            // /nodes/<id> is the same detail route in path form.
            const nodeMatch = /^\/nodes\/(.+)$/.exec(pathname);
            if (nodeMatch) {
                const node = api.node(decodeURIComponent(nodeMatch[1]));
                if (!node) {
                    sendJson(res, 404, { node: null });
                    return;
                }
                sendJson(res, 200, { node });
                return;
            }
            sendJson(res, 404, { error: `no route for GET ${pathname}` });
            return;
        }
        if (method === "POST") {
            switch (pathname) {
                case "/search": {
                    const body = (await readJsonBody(req));
                    const result = await api.search({
                        query: String(body.query ?? ""),
                        scopes: asStringArray(body.scope ?? body.scopes),
                        kinds: asStringArray(body.kind ?? body.kinds) ?? undefined,
                        limit: asLimit(body.limit, 8),
                        semantic: body.semantic === false ? false : undefined,
                    });
                    sendJson(res, 200, result);
                    return;
                }
                case "/recall": {
                    const body = (await readJsonBody(req));
                    const result = await api.recall({
                        query: String(body.query ?? ""),
                        scopes: asStringArray(body.scope ?? body.scopes),
                        kinds: asStringArray(body.kind ?? body.kinds) ?? undefined,
                        limit: asLimit(body.limit, 6),
                        semantic: body.semantic === false ? false : undefined,
                    });
                    sendJson(res, 200, result);
                    return;
                }
                case "/notes": {
                    const body = (await readJsonBody(req));
                    const title = String(body.title ?? "").trim();
                    if (!title)
                        throw new HttpError(400, "title is required");
                    const result = await api.note({
                        title,
                        body: typeof body.body === "string" ? body.body : "",
                        kind: typeof body.kind === "string" ? body.kind : "note",
                        scope: typeof body.scope === "string" ? body.scope : "global",
                        sessionId: typeof body.sessionId === "string" ? body.sessionId : null,
                    });
                    sendJson(res, 200, { node: result.node, embedded: result.embedded });
                    return;
                }
                case "/maintain": {
                    const body = (await readJsonBody(req));
                    const action = body.action === "gc" ||
                        body.action === "distill" ||
                        body.action === "stats" ||
                        body.action === "vectors" ||
                        body.action === "synapses"
                        ? body.action
                        : "all";
                    const result = await api.maintain({
                        action,
                        limit: asLimit(body.limit, 500),
                        rebuild: body.rebuild === true,
                    });
                    sendJson(res, 200, { ...result, text: formatMaintain(result, api.vectorCounts()) });
                    return;
                }
                default:
                    sendJson(res, 404, { error: `no route for POST ${pathname}` });
                    return;
            }
        }
        sendJson(res, 405, { error: `method ${method} not allowed on ${pathname}` });
    }
    const server = createServer((req, res) => {
        void (async () => {
            try {
                await route(req, res);
            }
            catch (error) {
                const status = error instanceof HttpError ? error.status : 500;
                const message = error instanceof Error ? error.message : String(error);
                if (status >= 500)
                    log(`[memory-neurode] ${req.method} ${req.url} failed: ${message}`);
                if (!res.headersSent)
                    sendJson(res, status, { error: message });
                else
                    res.end();
            }
        })();
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
            server.removeListener("error", reject);
            resolve();
        });
    });
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    const url = `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
    log(`[memory-neurode] REST+MCP listening on ${url}${token ? " (token required)" : " (loopback, no auth)"}`);
    return {
        server,
        host,
        port: actualPort,
        url,
        authRequired: Boolean(token),
        close: async () => {
            await new Promise((resolve) => {
                server.close(() => resolve());
                // Keep-alive sockets would otherwise hold close() open forever.
                server.closeAllConnections?.();
            });
        },
    };
}
function openapiDocument(version, authRequired) {
    return {
        openapi: "3.0.3",
        info: { title: "dsh-memory-neurode", version },
        ...(authRequired
            ? { components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } }, security: [{ bearer: [] }] }
            : {}),
        paths: {
            "/health": { get: { summary: "Liveness and hot-layer counts (no auth)" } },
            "/stats": { get: { summary: "Hot-layer statistics" } },
            "/graph": { get: { summary: "Full synapse graph" } },
            "/nodes": { get: { summary: "One node with its full body", parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }] } },
            "/revisions": { get: { summary: "Prior wordings of one memory, newest first", parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }, { name: "limit", in: "query", required: false, schema: { type: "integer" } }] } },
            "/search": { post: { summary: "Read-only search (lexical + optional semantic)" } },
            "/recall": { post: { summary: "Full recall; bumps access counts and strengthens synapses" } },
            "/notes": { post: { summary: "Write a note into the hot layer" } },
            "/maintain": { post: { summary: "gc / distill / vectors / stats" } },
            "/mcp": { post: { summary: "MCP JSON-RPC 2.0 over streamable HTTP" } },
        },
    };
}
