/**
 * dsh-memory-neurode — embedding boundary.
 *
 * Semantic recall is optional, and it must never be the reason a recall
 * fails. So this module is deliberately boring: one small interface, four
 * providers, and a factory that fails closed (returns null) when the
 * configured space is unusable.
 *
 * Providers
 *
 *   none  (default)  no vectors at all; FTS5 + graph expansion, exactly the
 *                    behaviour of v0.1. Nothing about the plugin changes.
 *   hash             zero-dependency hashed character n-gram vectors. Works
 *                    offline, needs no model, costs nothing — but it models
 *                    *surface* overlap, not meaning. It survives word order,
 *                    punctuation, spacing and partial repetition; it cannot
 *                    bridge true synonyms. Honest name for it: fuzzy lexical.
 *   http             any OpenAI-compatible POST /v1/embeddings. This is the
 *                    recommended way to get real semantics: point it at Ollama
 *                    (http://127.0.0.1:11434/v1 with nomic-embed-text or
 *                    bge-m3), LM Studio, vLLM, or a hosted endpoint. Nothing
 *                    is bundled, nothing is installed, nothing calls a model
 *                    unless the user configured one.
 *   onnx             optional, fully local model through @huggingface/
 *                    transformers when (and only when) the user installed it
 *                    themselves. Imported lazily, so this package still loads
 *                    with zero runtime dependencies.
 *
 * Every vector leaves this module L2-normalised, which makes cosine similarity
 * a plain dot product for every consumer downstream.
 */
import { LocalServerKeeper } from "./autostart.js";
/** Default vector width for the dependency-free hash provider. */
export const HASH_DIMENSIONS = 256;
/** Longest character n-gram the hash provider accumulates. */
const HASH_MAX_N = 4;
/** Body characters fed to an embedding model; turn nodes can be long. */
export const DEFAULT_MAX_CHARS = 4000;
// ─── vector maths ────────────────────────────────────────────────────────────
export function l2Normalize(vec) {
    let sum = 0;
    for (let i = 0; i < vec.length; i++)
        sum += vec[i] * vec[i];
    if (sum === 0)
        return vec;
    const inv = 1 / Math.sqrt(sum);
    for (let i = 0; i < vec.length; i++)
        vec[i] *= inv;
    return vec;
}
/**
 * Cosine similarity. Both sides are normally normalised already, so this is a
 * dot product; the norms are still computed because a hand-written test vector
 * or a third-party provider response may not be.
 */
export function cosine(a, b) {
    const n = Math.min(a.length, b.length);
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < n; i++) {
        const x = a[i];
        const y = b[i];
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if (na === 0 || nb === 0)
        return 0;
    return dot / Math.sqrt(na * nb);
}
/** Float32Array -> bytes for a SQLite BLOB. Copies, so the input can be reused. */
export function encodeVector(vec) {
    const copy = new Uint8Array(vec.length * 4);
    copy.set(new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
    return copy;
}
/**
 * bytes -> Float32Array for a SQLite BLOB.
 *
 * The copy is not optional: a Uint8Array returned by node:sqlite sits at an
 * arbitrary byte offset inside a pooled ArrayBuffer, and constructing a
 * Float32Array view over an unaligned offset throws RangeError.
 */
export function decodeVector(blob) {
    const copy = new ArrayBuffer(blob.byteLength);
    new Uint8Array(copy).set(blob);
    return new Float32Array(copy);
}
/** The text a node is embedded from: the title matters, the body carries context. */
export function embedText(input, maxChars = DEFAULT_MAX_CHARS) {
    const title = input.title.trim();
    const body = input.body.trim();
    const combined = body ? `${title}\n${body}` : title;
    return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
}
// ─── hash provider (zero dependency) ─────────────────────────────────────────
function fnv1a(text, seed) {
    let h = (0x811c9dc5 ^ seed) >>> 0;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
}
/**
 * Hashed character n-grams with the signed hashing trick.
 *
 * Character n-grams are the right unit for CJK: there are no word boundaries to
 * tokenise on, and two-character words are the dominant semantic unit. Longer
 * grams get a smaller weight so a 4-gram cannot outvote the words it contains.
 */
function hashEmbedOne(text, dimensions) {
    const vec = new Float32Array(dimensions);
    const normalized = text.toLowerCase().normalize("NFKC");
    if (!normalized.trim())
        return vec;
    for (let n = 1; n <= HASH_MAX_N; n++) {
        const weight = 1 / n;
        for (let i = 0; i + n <= normalized.length; i++) {
            const gram = normalized.slice(i, i + n);
            if (!gram.trim())
                continue; // never let whitespace dominate the vector
            const h = fnv1a(gram, n);
            const index = h % dimensions;
            vec[index] += ((h >>> 31) === 1 ? -1 : 1) * weight;
        }
    }
    return l2Normalize(vec);
}
function hashEmbedder(config) {
    const dimensions = Math.max(32, Math.trunc(config.dimensions ?? HASH_DIMENSIONS));
    const maxChars = config.maxChars ?? DEFAULT_MAX_CHARS;
    return {
        provider: "hash",
        signature: `hash:${dimensions}`,
        dimensions,
        async embed(texts) {
            return texts.map((t) => hashEmbedOne(t.slice(0, maxChars), dimensions));
        },
    };
}
// ─── http provider (OpenAI-compatible) ───────────────────────────────────────
/** "http://127.0.0.1:11434" and ".../v1" both resolve to ".../v1/embeddings". */
export function embeddingsUrl(baseUrl) {
    const base = baseUrl.trim().replace(/\/+$/, "");
    if (/\/v1$/i.test(base))
        return `${base}/embeddings`;
    if (/\/v1\/embeddings$/i.test(base))
        return base;
    return `${base}/v1/embeddings`;
}
function httpEmbedder(config, hooks = {}) {
    const baseUrl = String(config.baseUrl ?? "").trim();
    if (!baseUrl)
        throw new Error("embedding.provider is http but embedding.baseUrl is unset");
    const model = String(config.model ?? "").trim();
    if (!model)
        throw new Error("embedding.provider is http but embedding.model is unset");
    const keeper = config.autostart && config.autostart.enabled
        ? new LocalServerKeeper(config.autostart, baseUrl, (message) => hooks.onLog?.(message))
        : null;
    const url = embeddingsUrl(baseUrl);
    const timeoutMs = Math.max(250, config.timeoutMs ?? 5000);
    const batchSize = Math.max(1, Math.trunc(config.batchSize ?? 32));
    const maxChars = config.maxChars ?? DEFAULT_MAX_CHARS;
    const dimensions = config.dimensions ? Math.trunc(config.dimensions) : null;
    const apiKey = config.apiKey ?? null;
    const embedder = {
        provider: "http",
        signature: `http:${model}${dimensions ? `@${dimensions}` : ""}`,
        dimensions,
        async embed(texts) {
            // Bring a local server up on demand. A failure here degrades the caller
            // to lexical recall; it never becomes a hard error in the turn path.
            if (keeper) {
                const ready = await keeper.ensureReady();
                if (!ready) {
                    throw new Error(`local embedding server at ${baseUrl} is down and could not be started`);
                }
            }
            const out = [];
            for (let start = 0; start < texts.length; start += batchSize) {
                const batch = texts.slice(start, start + batchSize).map((t) => t.slice(0, maxChars));
                const request = () => fetch(url, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
                    },
                    body: JSON.stringify({
                        model,
                        input: batch,
                        ...(dimensions ? { dimensions } : {}),
                    }),
                    signal: AbortSignal.timeout(timeoutMs),
                });
                let response;
                try {
                    response = await request();
                }
                catch (error) {
                    // The server may have died since our last successful probe. Drop the
                    // cached "ready" belief so the keeper may restart it, then retry ONCE.
                    if (!keeper)
                        throw error;
                    keeper.invalidate();
                    if (!(await keeper.ensureReady()))
                        throw error;
                    response = await request();
                }
                if (!response.ok) {
                    const detail = await response.text().catch(() => "");
                    throw new Error(`${url} returned ${response.status} ${response.statusText}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
                }
                const json = (await response.json());
                keeper?.touch();
                // OpenAI shape: {data:[{embedding}]}. Ollama's native shape: {embeddings:[[...]]}.
                const rows = Array.isArray(json.data)
                    ? json.data.map((d) => d.embedding)
                    : Array.isArray(json.embeddings)
                        ? json.embeddings
                        : null;
                if (!rows || rows.length !== batch.length) {
                    throw new Error(`${url} returned ${rows?.length ?? 0} embeddings for ${batch.length} inputs`);
                }
                for (const row of rows) {
                    if (!Array.isArray(row) || row.length === 0)
                        throw new Error(`${url} returned an empty embedding`);
                    const vec = l2Normalize(Float32Array.from(row));
                    embedder.dimensions = vec.length;
                    out.push(vec);
                }
            }
            return out;
        },
        dispose() {
            keeper?.dispose();
        },
    };
    return embedder;
}
// ─── onnx provider (optional, user-installed) ────────────────────────────────
/**
 * Full local model through @huggingface/transformers (WASM backend).
 *
 * The specifier is a variable on purpose: TypeScript still resolves a literal
 * `import("@huggingface/transformers")` at build time, which would make the
 * package a hard build dependency. Through a variable it stays a runtime,
 * optional import and the engine still compiles and loads with nothing
 * installed.
 */
async function onnxEmbedder(config) {
    const specifier = "@huggingface/transformers";
    let transformers;
    try {
        transformers = await import(specifier);
    }
    catch {
        return null; // optional dependency absent — caller logs and stays lexical
    }
    const model = String(config.model ?? "Xenova/all-MiniLM-L6-v2").trim();
    const maxChars = config.maxChars ?? DEFAULT_MAX_CHARS;
    const extractor = await transformers.pipeline("feature-extraction", model, { dtype: "q8" });
    const embedder = {
        provider: "onnx",
        signature: `onnx:${model}`,
        dimensions: null,
        async embed(texts) {
            const out = await extractor(texts.map((t) => t.slice(0, maxChars)), { pooling: "mean", normalize: true });
            const rows = typeof out?.tolist === "function" ? out.tolist() : out;
            const vecs = rows.map((row) => l2Normalize(Float32Array.from(row)));
            if (vecs.length > 0)
                embedder.dimensions = vecs[0].length;
            return vecs;
        },
    };
    return embedder;
}
// ─── factory ─────────────────────────────────────────────────────────────────
/**
 * Build the configured embedder, or null when semantic recall is off.
 *
 * Throws only on *misconfiguration* (http without a URL/model, onnx without the
 * optional package). Callers log once and continue lexically — a broken
 * embedding endpoint must degrade recall, never break it.
 */
export async function createEmbedder(config = {}, hooks = {}) {
    const provider = String(config.provider ?? "none").trim().toLowerCase();
    switch (provider) {
        case "hash":
            return hashEmbedder(config);
        case "http":
            return httpEmbedder(config, hooks);
        case "onnx": {
            const embedder = await onnxEmbedder(config);
            if (!embedder) {
                throw new Error('embedding.provider is onnx but "@huggingface/transformers" is not installed; ' +
                    "install it in the plugin directory or switch to provider=hash/http");
            }
            return embedder;
        }
        case "":
        case "none":
        case "off":
        case "disabled":
            return null;
        default:
            throw new Error(`unknown embedding.provider "${provider}" (expected none|hash|http|onnx)`);
    }
}
/** True when a config would produce vectors at all — used for startup logs. */
export function semanticEnabled(config = {}) {
    const provider = String(config.provider ?? "none").trim().toLowerCase();
    return provider !== "" && provider !== "none" && provider !== "off" && provider !== "disabled";
}
