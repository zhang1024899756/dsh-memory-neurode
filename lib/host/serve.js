#!/usr/bin/env node
/**
 * dsh-memory-neurode — standalone service entry.
 *
 *   node lib/host/serve.js [options]
 *
 * Runs the memory as its own process: REST on a port plus MCP over streamable
 * HTTP at POST /mcp. Useful when a client should reach the memory without DSH
 * running, or when a dashboard needs the graph over plain HTTP.
 *
 *   --db <path>          database file (default ~/.dsh/memory-neurode/memory.db)
 *   --port <n>           listen port (default 8787, 0 = OS-assigned)
 *   --host <addr>        bind address (default 127.0.0.1; non-loopback needs a token)
 *   --token <secret>     require Authorization: Bearer <secret>
 *   --semantic <mode>    none | hash | http | onnx   (default none)
 *   --model <name>       embedding model for http/onnx
 *   --base-url <url>     OpenAI-compatible endpoint, e.g. http://127.0.0.1:11434/v1
 *   --api-key <key>      bearer token for that endpoint
 *   --help
 *
 * Everything above also reads the matching NEURODE_* environment variable, so a
 * container or a service manager can configure it without argv.
 */
import os from "node:os";
import path from "node:path";
import { createMemoryApi } from "../src/api.js";
import { openDb, resolveDbPath } from "../src/db.js";
import { createEmbedder, semanticEnabled } from "../src/embed.js";
import { startRestServer } from "./rest.js";
import { packageVersion } from "./version.js";
function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (!token.startsWith("--"))
            continue;
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
            out[key] = true;
        }
        else {
            out[key] = next;
            i++;
        }
    }
    return out;
}
function pick(args, key, env) {
    const fromArgs = args[key];
    if (typeof fromArgs === "string" && fromArgs.trim() !== "")
        return fromArgs.trim();
    const fromEnv = process.env[env];
    return fromEnv && fromEnv.trim() !== "" ? fromEnv.trim() : undefined;
}
const args = parseArgs(process.argv.slice(2));
if (args.help) {
    process.stderr.write([
        "dsh-memory-neurode standalone service",
        "",
        "  --db <path>        database file (default ~/.dsh/memory-neurode/memory.db)",
        "  --port <n>         listen port (default 8787, 0 = OS-assigned)",
        "  --host <addr>      bind address (default 127.0.0.1)",
        "  --token <secret>   require Authorization: Bearer <secret>",
        "  --semantic <mode>  none | hash | http | onnx (default none)",
        "  --model <name>     embedding model",
        "  --base-url <url>   OpenAI-compatible endpoint",
        "  --api-key <key>    bearer token for the endpoint",
        "",
        "Env: NEURODE_DB, NEURODE_PORT, NEURODE_HOST, NEURODE_TOKEN,",
        "     NEURODE_EMBED_PROVIDER, NEURODE_EMBED_MODEL, NEURODE_EMBED_BASE_URL,",
        "     NEURODE_EMBED_API_KEY, NEURODE_EMBED_DIMENSIONS, NEURODE_EMBED_TIMEOUT_MS",
        "",
    ].join("\n"));
    process.exit(0);
}
const dbPath = pick(args, "db", "NEURODE_DB") ?? path.join(os.homedir(), ".dsh", "memory-neurode", "memory.db");
const resolvedDbPath = resolveDbPath(dbPath);
const port = Number(pick(args, "port", "NEURODE_PORT") ?? 8787);
const host = pick(args, "host", "NEURODE_HOST") ?? "127.0.0.1";
const token = pick(args, "token", "NEURODE_TOKEN") ?? null;
const embeddingConfig = {
    provider: pick(args, "semantic", "NEURODE_EMBED_PROVIDER") ?? "none",
    model: pick(args, "model", "NEURODE_EMBED_MODEL") ?? null,
    baseUrl: pick(args, "base-url", "NEURODE_EMBED_BASE_URL") ?? null,
    apiKey: pick(args, "api-key", "NEURODE_EMBED_API_KEY") ?? null,
    dimensions: pick(args, "dimensions", "NEURODE_EMBED_DIMENSIONS")
        ? Number(pick(args, "dimensions", "NEURODE_EMBED_DIMENSIONS"))
        : null,
    timeoutMs: pick(args, "timeout", "NEURODE_EMBED_TIMEOUT_MS")
        ? Number(pick(args, "timeout", "NEURODE_EMBED_TIMEOUT_MS"))
        : undefined,
};
function log(message) {
    process.stderr.write(`[memory-neurode] ${message}\n`);
}
const db = openDb(resolvedDbPath, { busyTimeoutMs: 8000 });
let embedderPromise = null;
function getEmbedder() {
    embedderPromise ??= createEmbedder(embeddingConfig).catch((error) => {
        log(`embedder unavailable, falling back to lexical recall: ${String(error)}`);
        return null;
    });
    return embedderPromise;
}
const api = createMemoryApi({
    db,
    dbPath: resolvedDbPath,
    getEmbedder,
    semantic: { weight: 0.6, minScore: 0.55, semanticOnlyCap: 2, lexicalAnchorFloor: 0.25, rrfK: 60 },
    recall: { limit: 6, expandDepth: 1, spreadDecay: 0.5, hebbian: true },
    maintenance: {
        retentionDays: 0,
        strengthFloor: 0.05,
        turnStrengthFloor: 0.19,
        turnIdleDays: 3,
        distillMinStrength: 0.05,
        globalDir: path.join(os.homedir(), ".dsh", "memory-neurode", "notes"),
        projectDir: process.env.NEURODE_PROJECT_ROOT
            ? path.join(resolveDbPath(process.env.NEURODE_PROJECT_ROOT), "notes")
            : path.join(os.homedir(), ".dsh", "memory-neurode", "notes", "project"),
    },
    onWarn: (message) => log(message),
});
let closing = false;
const handle = await startRestServer({
    api,
    host,
    port,
    token,
    version: packageVersion(),
    isClosing: () => closing,
    log,
});
if (semanticEnabled(embeddingConfig)) {
    const signature = await api.semanticSignature();
    log(`semantic recall: ${signature ?? "unavailable"}`);
    void api
        .backfill(2000)
        .then((result) => log(`vector backfill: embedded ${result.embedded}, remaining ${result.remaining}`))
        .catch((error) => log(`vector backfill failed: ${String(error)}`));
}
// A machine-readable line, so a supervisor or the DSH adapter can find the port
// when it asked for 0.
process.stdout.write(`${JSON.stringify({
    url: handle.url,
    host: handle.host,
    port: handle.port,
    db: resolvedDbPath,
    auth: handle.authRequired,
    version: packageVersion(),
})}\n`);
async function shutdown(signal) {
    if (closing)
        return;
    closing = true;
    log(`shutting down (${signal})`);
    try {
        await handle.close();
    }
    catch {
        /* already closed */
    }
    try {
        db.close();
    }
    catch {
        /* already closed */
    }
    process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
