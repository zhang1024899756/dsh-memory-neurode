import { type AutostartConfig, type RecallHit } from "../index.js";
export declare const name = "memory-neurode";
export declare const inject: string[];
export interface Config {
    /** Master switch. false unmounts the tool surface and leaves stored data untouched. */
    enabled?: boolean;
    /** Auto-capture completed turns into the hot layer. Purely local. */
    captureEnabled?: boolean;
    /** Replace the older surface prefix with an archive marker and inject recall. */
    takeoverEnabled?: boolean;
    /** How many newest completed user turns stay verbatim on the model surface. */
    freshTurnCount?: number;
    /** Skip capturing a turn whose Q/A combined text is shorter than this. */
    minTurnChars?: number;
    /** Path to the SQLite hot layer. `~` and relative paths are resolved. */
    dbPath?: string;
    /** Upper bound of nodes one recall returns (the prompt block's cap). */
    recallMaxNodes?: number;
    /**
     * Max characters of one recalled body before it is cut at a natural
     * boundary. 0 disables truncation. recallMaxNodes only bounds the COUNT;
     * this bounds the volume of a single long turn.
     */
    injectBodyChars?: number;
    /**
     * Max characters of the whole injected block; entries past it are dropped.
     * Bounds the case the per-body limit cannot: six mid-sized turns still
     * adding up to more than a page.
     */
    injectBlockChars?: number;
    /**
     * Condense each captured turn into a short digest and inject that instead of
     * the full Q/A transcript. On by default: the digest is what actually lowers
     * the cost of every prompt, and the call is tool-less with a small budget.
     *
     * This targets the actual cost driver: the injectable unit is a whole turn,
     * and an answer is mostly narration around one conclusion. The transcript is
     * never replaced — only what the prompt sees. Requires a model; when none is
     * reachable injection falls back to the full text. Set false to disable.
     */
    distillEnabled?: boolean;
    /** Provider for distillation. Omitted = reuse the session's own route. */
    distillProvider?: string | null;
    /** Model for distillation. Omitted = reuse the session's own route. */
    distillModel?: string | null;
    /**
     * Reply budget for one digest. Deliberately small: the whole point is not to
     * spend a large model on a small job.
     */
    distillMaxTokens?: number;
    /** Turns shorter than this keep their body — compressing them saves nothing. */
    distillMinChars?: number;
    /** Turns distilled per automatic pass. */
    distillLimit?: number;
    /**
     * Distil turns that recall keeps re-injecting across sessions into skill
     * cards. On unless disabled, but only ever runs from
     * `mem_maintain action=skills` — never in the turn path, so enabling it
     * costs nothing until it is asked for.
     */
    skills?: {
        enabled?: boolean;
        /** Injections required before a turn is considered at all. */
        minTimes?: number;
        /** Distinct sessions required — separates reuse from repetition. */
        minSessions?: number;
        /** Candidate turns asked about per sweep. */
        limit?: number;
        /** A card shorter than this says less than the turn it came from. */
        minChars?: number;
        /** A card longer than this is the transcript again. */
        maxChars?: number;
        maxTitleChars?: number;
        /** Reply budget for one card. */
        maxTokens?: number;
    };
    /**
     * Drop a recalled turn that merely hands the model back the question it was
     * just asked. The capture key and the injection query are both the user's own
     * words, so a repeated instruction matches its stored copy at maximum lexical
     * confidence — a structural echo no relevance threshold can remove. Only
     * contentless instructions are dropped; a re-asked *question* keeps its
     * history. On by default.
     */
    suppressSelfMatch?: boolean;
    /** Titles at or below this length count as contentless when they echo. */
    selfMatchMaxTitleChars?: number;
    /** Graph expansion depth; 0 disables expansion. */
    expandDepth?: number;
    /** Hard age cap for non-turn nodes, in days. 0 = no age cap (safety net only). */
    retentionDays?: number;
    /** Forget a node once its decayed strength falls below this. 0 disables the curve. */
    strengthFloor?: number;
    /**
     * Strength floor for turn nodes only; unset shares `strengthFloor`.
     *
     * A turn is the record of one exchange and its useful life is the
     * conversation's, so it forgets on a faster clock: 0.19 reaches the floor
     * after ≈30 days without a recall. Hand-written memory (note / decision /
     * project) keeps the slower general floor at 0.05 — knowledge is expected to
     * outlive the chat that produced it.
     */
    turnStrengthFloor?: number;
    /**
     * Forget a turn that asked nothing and has not been recalled for this many
     * days. 0 disables turn collection entirely.
     *
     * Contentless turns must NOT be collected by strength: measured on this
     * profile's 64 turns, the emptiest ones (「继续」/「重启了」) average 38.9
     * recalls and strength 4.34 — more than any real question — because they are
     * injected as filler. A strength-based collector would protect the noise
     * forever, so the rule is content + idle instead.
     */
    turnIdleDays?: number;
    /**
     * Run one forgetting pass (`gc`) shortly after the plugin loads. On by
     * default.
     *
     * The curve is enforced by gc() and by nothing else: with no startup pass and
     * no scheduled task, a profile that never calls `mem_maintain` never forgets
     * anything, so `strengthFloor` would be a documented property that never
     * actually runs. Deferred a few seconds and skipped while shutting down, so
     * plugin load is never blocked and a reload cannot race the close hook.
     */
    gcOnStartup?: boolean;
    /**
     * Rank multiplier for a turn whose source session is gone from disk, in
     * [0, 1]. Default 0.7; 1 or `false` disables the demotion.
     *
     * DEMOTION, NEVER DELETION, and that distinction is the whole design. Session
     * liveness is a filesystem fact; relevance is not. `~/.dsh/sessions` can be
     * synchronised, migrated to another drive or pruned wholesale, and any of
     * those turns every stored turn into an orphan in one sweep. If that sweep
     * could delete, it would be a data-loss event driven by a directory listing.
     * As a demotion it costs ranking; an explicit mem_recall still returns
     * everything, and restoring the session restores the weight.
     *
     * A session sitting in `~/.dsh/session-trash` is NOT gone — that is a soft
     * delete the user can undo, so its turns keep full weight.
     */
    orphanDemoteFactor?: number | false;
    /** Hebbian plasticity: co-recalled nodes strengthen their synapse. */
    hebbianEnabled?: boolean;
    /** Activation retained per hop during expansion, in (0, 1]. */
    spreadDecay?: number;
    /** Project scope root; null = skip project-scope distillation until set. */
    projectRoot?: string | null;
    /** Where global-scope memories are promoted to Markdown. Defaults to ~/.dsh/memory-neurode/notes. */
    globalDir?: string;
    /** Only promote a memory whose decayed strength is >= this. */
    distillMinStrength?: number;
    /**
     * Semantic recall (the vector half of the hybrid ranker). Off unless a
     * provider is named: `none` keeps the hot path at zero network cost.
     */
    semantic?: SemanticConfig;
    /**
     * Semantic synapses — the bridge between the vector space and the graph.
     *
     * Off by default, and only meaningful when `semantic` is configured: an edge
     * is inferred from the cosine similarity of two stored vectors, so without a
     * vector space there is nothing to infer from.
     */
    synapses?: SynapseConfig;
    /**
     * Standalone REST + MCP-over-HTTP service. Off by default; loopback-only
     * unless a token is configured.
     */
    rest?: RestConfig;
}
export interface SemanticConfig {
    /** none | hash | http | onnx (see src/embed.ts for the trade-offs). */
    provider?: string | null;
    /** Model name for http/onnx, e.g. "bge-m3" or "Xenova/all-MiniLM-L6-v2". */
    model?: string | null;
    /** OpenAI-compatible base URL, e.g. http://127.0.0.1:11434/v1 (Ollama). */
    baseUrl?: string | null;
    /** Bearer token for that endpoint; never logged. */
    apiKey?: string | null;
    dimensions?: number | null;
    timeoutMs?: number;
    batchSize?: number;
    maxChars?: number;
    /** Weight of the semantic ranking in the RRF fusion (lexical is 1). */
    weight?: number;
    /** Drop semantic hits below this cosine similarity. */
    minScore?: number;
    /**
     * How many slots semantic similarity may fill when the lexical ranker found
     * nothing. Measured: no cosine floor separates relevant from same-field
     * unrelated queries on this corpus (see recall.ts semanticOnlyCap), so the
     * defence is a budget rather than a threshold. 0 disables the budget.
     */
    semanticOnlyCap?: number;
    /**
     * Minimum lexical coverage (fraction of the query's 3-grams found) for a
     * hit to count as an anchor, i.e. for the query to count as lexically
     * matched at all. 0.25 is where relevant queries (0.42 median) separate from
     * same-field-unrelated ones (0.20 max) on the probe set.
     */
    lexicalAnchorFloor?: number;
    /** RRF damping constant. */
    rrfK?: number;
    /** Embed history in the background at startup. */
    backfill?: boolean;
    /** Upper bound of nodes one background backfill run may embed. */
    backfillLimit?: number;
    /**
     * Lazy lifecycle for the local server behind `baseUrl` (Ollama). When
     * enabled the plugin starts it on the first semantic request that finds it
     * down, and stops it after it has been idle. No startup entry is installed,
     * so an idle machine keeps nothing resident.
     */
    autostart?: AutostartConfig | null;
}
/**
 * Semantic synapse inference settings.
 *
 * The defaults come from src/synapses.ts, which documents why the threshold
 * alone cannot bound degree and why K has to do the work.
 */
export interface SynapseConfig {
    /** Infer weak edges between memories that mean similar things. Default true. */
    enabled?: boolean;
    /** Minimum cosine similarity for an inferred edge. */
    minScore?: number;
    /** Maximum inferred edges per node. */
    maxPerNode?: number;
    /** Weight ceiling — must stay below the weakest co-activated edge. */
    weightCeiling?: number;
    /** Nodes (re)wired per pass. */
    limit?: number;
    /** Re-wire every neighbourhood once at startup instead of only the stale ones. */
    rebuildOnStart?: boolean;
}
export interface RestConfig {
    enabled?: boolean;
    host?: string;
    port?: number;
    /** Required for a non-loopback bind; optional on loopback. */
    token?: string | null;
}
/** Minimal Cordis surface this adapter uses. Declared here to stay dependency-free. */
interface Logger {
    info(message: unknown, ...args: unknown[]): void;
    warn(message: unknown, ...args: unknown[]): void;
    error(message: unknown, ...args: unknown[]): void;
}
interface ToolDefinition {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    output: {
        schema: Record<string, unknown>;
        render(args: unknown, value: string): Array<{
            type: string;
            text: string;
        }>;
        presentationMeta(): {
            title: string;
        };
    };
    execute(args: Record<string, unknown>, exec?: unknown): Promise<string> | string;
}
interface TokenMeter {
    measure(session: unknown): {
        nodes: ReadonlyArray<{
            seq: number;
            heuristicTokens: number;
        }>;
    };
}
interface Ctx {
    logger: Logger;
    tools: {
        register(definition: ToolDefinition): () => void;
    };
    systemPrompt: {
        section(options: {
            name: string;
            order: number;
            text: string;
        }): unknown;
    };
    effect(register: () => (() => void | Promise<void>), label?: string): unknown;
    on?(event: string, listener: (...args: any[]) => any, options?: Record<string, unknown>): () => void;
    /** Cordis service wait: fires the callback once every named service is up. */
    inject?(names: string[], callback: (scope: any) => unknown): unknown;
    agents?: {
        get(id: unknown): any;
        list?(): any[];
    };
    tokenMeter?: TokenMeter;
    get?(name: string): any;
}
/** A node that belongs to a different session than the one recalling it. */
export declare function isCrossSession(nodeSessionId: string | null | undefined, currentSessionId: string | undefined): boolean;
export interface FormatLimits {
    /**
     * Max characters of one hit's body; 0/undefined means no limit.
     *
     * A recalled memory is a POINTER, not a document. The model needs the claim
     * and enough surrounding evidence to trust it, not the full transcript that
     * produced it. Un-truncated bodies cost real tokens — one measured block was
     * 10,191 characters — and the tail of a long answer is usually worked
     * detail already summarised by the title.
     */
    bodyChars?: number;
    /**
     * Max characters of the whole block; entries past it are dropped.
     *
     * recallMaxNodes only bounds the COUNT, so six long turns could legally
     * inject 18k+ characters. This bounds the volume, which is what actually
     * costs tokens. At least one entry always survives: an empty block would be
     * worse than an oversized one.
     */
    blockChars?: number;
}
export declare function formatHit(hit: RecallHit, currentSessionId?: string, bodyChars?: number): string;
/**
 * Gate cross-session hits at a higher relevance threshold. A same-session hit
 * (or a sessionless note/decision) always passes; a hit from another session
 * only passes when it is a title-level match ("fts"), a graph expansion, or a
 * semantic ("vector") match — a body-only LIKE match or the no-hit recency
 * fallback is noise in another session and is dropped. This is the recall
 * "compromise": cross-session memory survives, but only when it is genuinely
 * worth surfacing, and it is flagged so the model can tell it apart from
 * same-session memory.
 */
export declare function filterRecallHits(hits: RecallHit[], currentSessionId: string | undefined): RecallHit[];
export interface RenderedHit {
    nodeId: string;
    rank: number;
    chars: number;
}
export interface RenderedBlock {
    text: string;
    entries: RenderedHit[];
}
/**
 * Render the hits and report what each one actually cost.
 *
 * `formatHits` stays a string-returning wrapper so every existing caller is
 * unchanged; the ledger needs the per-entry lengths, and re-deriving them
 * afterwards would mean guessing at truncation that already happened here.
 */
export declare function selectHits(hits: RecallHit[], currentSessionId?: string, limits?: FormatLimits): RenderedBlock;
export declare function formatHits(hits: RecallHit[], currentSessionId?: string, limits?: FormatLimits): string;
export declare function apply(ctx: Ctx, config?: Config): void;
export {};
