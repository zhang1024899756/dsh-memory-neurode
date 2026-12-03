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
import { type AutostartConfig } from "./autostart.js";
export type EmbeddingProviderId = "none" | "hash" | "http" | "onnx";
export interface EmbeddingConfig {
    /** none | hash | http | onnx. Unset or unknown resolves to none. */
    provider?: string | null;
    /** Model name for http/onnx (e.g. "bge-m3", "Xenova/all-MiniLM-L6-v2"). */
    model?: string | null;
    /** OpenAI-compatible base URL; "/v1" is appended when missing. */
    baseUrl?: string | null;
    /** Bearer token for the http provider. Never logged. */
    apiKey?: string | null;
    /** Dimensions requested from providers that support it (OpenAI "dimensions"). */
    dimensions?: number | null;
    /** Per-request timeout in ms. Recall must degrade, not hang. */
    timeoutMs?: number;
    /** Texts per HTTP request / ONNX batch. */
    batchSize?: number;
    /** Characters of a node kept when building its embedding text. */
    maxChars?: number;
    /**
     * Lazy lifecycle for a LOCAL server behind `baseUrl` (Ollama). When enabled,
     * the server is spawned on the first semantic request that finds it down and
     * stopped after it has been idle; nothing is registered to run at login.
     * Ignored for non-loopback endpoints, which the plugin must never manage.
     */
    autostart?: AutostartConfig | null;
}
/** Optional side-channel so the host can surface lifecycle lines in its log. */
export interface EmbedderHooks {
    onLog?: (message: string) => void;
}
export interface Embedder {
    readonly provider: EmbeddingProviderId;
    /**
     * Identity of the vector space ("http:bge-m3"). Stored next to every vector;
     * vectors from another signature are not searched, so switching model can
     * never silently mix incomparable spaces.
     */
    readonly signature: string;
    /** Null until a provider that discovers dimensions on first use has run. */
    dimensions: number | null;
    embed(texts: string[]): Promise<Float32Array[]>;
    /** Release anything the provider owns (e.g. a lazily spawned local server). */
    dispose?(): void;
}
/** Default vector width for the dependency-free hash provider. */
export declare const HASH_DIMENSIONS = 256;
/** Body characters fed to an embedding model; turn nodes can be long. */
export declare const DEFAULT_MAX_CHARS = 4000;
export declare function l2Normalize(vec: Float32Array): Float32Array;
/**
 * Cosine similarity. Both sides are normally normalised already, so this is a
 * dot product; the norms are still computed because a hand-written test vector
 * or a third-party provider response may not be.
 */
export declare function cosine(a: Float32Array, b: Float32Array): number;
/** Float32Array -> bytes for a SQLite BLOB. Copies, so the input can be reused. */
export declare function encodeVector(vec: Float32Array): Uint8Array;
/**
 * bytes -> Float32Array for a SQLite BLOB.
 *
 * The copy is not optional: a Uint8Array returned by node:sqlite sits at an
 * arbitrary byte offset inside a pooled ArrayBuffer, and constructing a
 * Float32Array view over an unaligned offset throws RangeError.
 */
export declare function decodeVector(blob: Uint8Array): Float32Array;
/** The text a node is embedded from: the title matters, the body carries context. */
export declare function embedText(input: {
    title: string;
    body: string;
}, maxChars?: number): string;
/** "http://127.0.0.1:11434" and ".../v1" both resolve to ".../v1/embeddings". */
export declare function embeddingsUrl(baseUrl: string): string;
/**
 * Build the configured embedder, or null when semantic recall is off.
 *
 * Throws only on *misconfiguration* (http without a URL/model, onnx without the
 * optional package). Callers log once and continue lexically — a broken
 * embedding endpoint must degrade recall, never break it.
 */
export declare function createEmbedder(config?: EmbeddingConfig, hooks?: EmbedderHooks): Promise<Embedder | null>;
/** True when a config would produce vectors at all — used for startup logs. */
export declare function semanticEnabled(config?: EmbeddingConfig): boolean;
