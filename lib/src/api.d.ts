/**
 * dsh-memory-neurode — transport-neutral memory API.
 *
 * Every transport (DSH tools, REST, MCP) needs the same operations over the
 * same hot layer. Putting them here — above the engine, below the transports —
 * is what keeps the three adapters thin and, more importantly, what keeps them
 * from drifting apart: there is one definition of "recall", one of "search",
 * one of "note".
 *
 * Nothing in this file knows about HTTP, JSON-RPC or Cordis.
 */
import { type Db } from "./db.js";
import { type DistillResult } from "./distill.js";
import type { Embedder } from "./embed.js";
import { type GraphPayload, type NodeDetailView } from "./graph.js";
import { type DistillTurnsResult, type DocumentSource, type NodeRevision, type RewriteOutcome, type Stats } from "./store.js";
import { type Summarizer } from "./summarize.js";
import { type SkillExtractor, type SkillLimits } from "./skills.js";
import { type SemanticSynapseResult } from "./synapses.js";
import type { MemKind, NodeRecord, RecallHit } from "./types.js";
import { type BackfillResult } from "./vectors.js";
/** What a hit looks like on the wire: a plain, JSON-safe projection. */
export interface HitView {
    id: string;
    scope: string;
    kind: string;
    title: string;
    body: string;
    score: number;
    /** 'fts' | 'like' | 'recent' | 'graph' | 'vector' — where this hit came from. */
    via: string;
    hop?: number;
    /** Decayed strength at recall time. */
    strength?: number;
    sessionId: string | null;
    turnSeq: number | null;
    createdAt: number;
    updatedAt: number;
    accessCount: number;
    lastAccessAt: number | null;
}
export interface QueryInput {
    query: string;
    /** Restrict to these scopes (session/project/global). */
    scopes?: string[];
    /** Restrict to these kinds. */
    kinds?: MemKind[];
    limit?: number;
    /** Try the semantic ranking too when an embedder is configured. */
    semantic?: boolean;
}
export interface QueryResult {
    query: string;
    /** True only when the semantic ranking actually contributed. */
    semantic: boolean;
    hits: HitView[];
    /** The same hits rendered as one block of text, for tool output. */
    text: string;
}
export interface NoteInput {
    title: string;
    body?: string;
    kind?: MemKind;
    scope?: string;
    sessionId?: string | null;
}
export interface NoteResult {
    node: NodeRecord;
    /** False when no embedder is configured, or the provider failed. */
    embedded: boolean;
}
export interface ImportDocInput {
    /** Local UTF-8 text file. Relative paths use the host process's cwd. */
    path: string;
    title?: string;
    scope?: string;
    /** Characters per chunk; the splitter's default (800) suits prose. */
    chunkChars?: number;
}
export interface ImportDocResult {
    node: NodeRecord;
    chunkCount: number;
    bytes: number;
    /** True when an earlier import of the same path was replaced. */
    replaced: boolean;
}
export interface SkillSweepInput {
    /** How many candidate turns to ask about in one sweep. */
    limit?: number;
    /** Injections required before a turn is considered at all. */
    minTimes?: number;
    /** Distinct sessions required — the signal that separates reuse from repetition. */
    minSessions?: number;
    limits?: SkillLimits;
}
export interface SkillSweepResult {
    /** Candidate turns the ledger offered. */
    considered: number;
    /** Cards written. */
    promoted: number;
    /** Turns judged not worth a card (declined, malformed, or a title clash). */
    rejected: number;
    /** Turns whose model call threw; they stay eligible for the next sweep. */
    failed: number;
}
export interface MaintainAction {
    action?: "gc" | "distill" | "stats" | "vectors" | "synapses" | "digests" | "skills" | "all";
    /** Upper bound of nodes to embed, (re)wire, or distil. */
    limit?: number;
    /**
     * Recompute every semantic neighbourhood instead of only the stale ones.
     * Needed after changing the similarity threshold or the degree cap, because
     * neighbours derived under the old settings would otherwise survive.
     */
    rebuild?: boolean;
}
export interface MaintainResult {
    gc?: number;
    distill?: DistillResult;
    stats?: Stats;
    vectors?: BackfillResult;
    synapses?: SemanticSynapseResult;
    /** Turn digests written by `action=digests`. */
    digests?: DistillTurnsResult;
    /** Skill cards graduated by `action=skills`. */
    skills?: SkillSweepResult;
}
export interface MemoryApi {
    search(input: QueryInput): Promise<QueryResult>;
    recall(input: QueryInput): Promise<QueryResult>;
    note(input: NoteInput): Promise<NoteResult>;
    maintain(input?: MaintainAction): Promise<MaintainResult>;
    stats(): Stats;
    graph(): GraphPayload;
    node(id: string): NodeDetailView | null;
    /**
     * Prior wordings of one memory, newest first.
     *
     * Empty for a node that was never rewritten. Reading history does not
     * restore anything; a rollback is `note(...)` with an old body, so it also
     * produces its own revision.
     */
    revisions(id: string, limit?: number): NodeRevision[];
    /**
     * Delete one memory by id, together with its edges and its search entries.
     *
     * Returns the memory that was removed, or null when no memory had that id.
     * Vectors and semantic-scan rows cascade with the row; prior wordings
     * (node_revisions) and the read ledger (turn_reads) are kept on purpose —
     * deleting a memory is a statement about the present, and the audit trail
     * must not rewrite itself.
     */
    forget(id: string): NodeRecord | null;
    /**
     * Rewrite one memory's body by id, keeping the replaced wording in history.
     *
     * Returns null when no memory has that id. A rewrite whose text is
     * identical is a no-op and records no revision — history is a record of
     * changes, not of writes.
     */
    rewrite(id: string, patch: {
        body?: string;
        source?: string;
    }): Promise<RewriteOutcome | null>;
    /**
     * Import a local UTF-8 text file as a document plus chunks.
     *
     * Re-importing the same path replaces the previous copy (chunks included), so
     * a file that changed on disk never leaves two generations in recall. Only
     * text formats are accepted — see src/docs.ts for why a PDF is refused
     * rather than half-read.
     */
    importDoc(input: ImportDocInput): Promise<ImportDocResult>;
    /** The file/URL a document came from, or null when the id is not a document. */
    documentSource(id: string): DocumentSource | null;
    /** A document's pieces, in reading order. */
    documentChunks(id: string): NodeRecord[];
    /** Distil turns that recall keeps re-injecting into skill cards.
     *
     * Graduation is a rule (see judgeSkillDraft), not a model choice: the model
     * writes the card and may decline, but it never decides whether a card is
     * kept. A turn the ledger has already judged is never asked about twice.
     */
    skills(input?: SkillSweepInput): Promise<SkillSweepResult>;
    /** Embed whatever the hot layer is missing. Best-effort. */
    backfill(limit?: number): Promise<BackfillResult>;
    /**
     * Lay / refresh the semantic synapses from stored vectors.
     *
     * Returns null when no embedder is configured — inference needs a vector
     * space, and the caller (usually a maintenance run) should not fail just
     * because semantic recall is off.
     */
    buildSynapses(options?: {
        rebuild?: boolean;
        limit?: number;
    }): Promise<SemanticSynapseResult | null>;
    /** The embedder signature in use, or null when semantic recall is off. */
    semanticSignature(): Promise<string | null>;
    /** Vectors present per embedder signature. */
    vectorCounts(): Record<string, number>;
}
export interface MemoryApiOptions {
    db: Db;
    dbPath: string;
    /** Lazily resolves the embedder; null/absent means lexical recall only. */
    getEmbedder?: () => Promise<Embedder | null>;
    /**
     * Lazily resolves the turn summariser; null/absent means no digests, and
     * injection falls back to full transcripts. Only the `digests` maintenance
     * action uses it — capture-time distillation is driven by the host.
     */
    getSummarizer?: () => Promise<Summarizer | null>;
    /**
     * Lazily resolves the skill extractor. Deliberately separate from the
     * summariser: a digest and a card ask different questions of the same turn,
     * and a host may route them to different models.
     */
    getSkillExtractor?: () => Promise<SkillExtractor | null>;
    /**
     * Defaults for a skill sweep. The thresholds live here rather than in the
     * call site so that "what counts as re-used" is one decision, made where the
     * profile is configured.
     */
    skills?: SkillSweepInput;
    /** Turn-digest tuning shared with the host's capture-time path. */
    distill?: {
        /** Bodies shorter than this are not worth a model call. */
        minChars?: number;
    };
    semantic?: {
        /** Weight of the semantic ranking in the RRF fusion (lexical is 1). */
        weight?: number;
        minScore?: number;
        /**
         * Slots semantic similarity may fill when the lexical ranker found nothing.
         * Deliberately NOT applied to `search()`: an explicit search is the caller
         * asking for matches, so it gets the full limit.
         */
        semanticOnlyCap?: number;
        /**
         * Minimum lexical coverage for a hit to count as an anchor. Also gates the
         * semantic-only budget: a query whose lexical hits all fall below this is
         * treated as having no anchor.
         */
        lexicalAnchorFloor?: number;
        rrfK?: number;
    };
    /** Semantic synapse inference (vectors -> graph edges). */
    synapses?: {
        /** Minimum cosine similarity for an inferred edge. */
        minScore?: number;
        /** Maximum inferred edges per node. */
        maxPerNode?: number;
        /** Weight ceiling — must stay below the weakest co-activated edge. */
        weightCeiling?: number;
        /** Nodes to (re)wire per pass. */
        limit?: number;
    };
    recall?: {
        limit?: number;
        expandDepth?: number;
        spreadDecay?: number;
        hebbian?: boolean;
    };
    maintenance?: {
        retentionDays?: number;
        strengthFloor?: number;
        /** Strength floor for turn nodes only; unset shares strengthFloor. */
        turnStrengthFloor?: number;
        /** Forget a contentless turn idle for this many days. 0 disables. */
        turnIdleDays?: number;
        distillMinStrength?: number;
        globalDir?: string | null;
        projectDir?: string | null;
    };
    /** Diagnostics sink; never throws. */
    onWarn?: (message: string) => void;
}
export declare function toHitView(hit: RecallHit): HitView;
/**
 * One hit as text. `[via semantic]` is printed on purpose: an agent reading
 * this block should know whether a hit came from literal tokens or from
 * meaning, because the two deserve different amounts of trust.
 *
 * `semantic` (a hop over an inferred synapse) is spelled out separately from
 * `vector` (a direct similarity to the query): the first is a neighbour's
 * guess, the second is evidence about this query.
 */
export declare function formatHit(hit: HitView): string;
export declare function formatHits(hits: HitView[]): string;
export declare function formatStats(s: Stats): string;
/**
 * Build the shared memory API.
 *
 * The embedder is resolved through a callback rather than a value because
 * building one can be expensive (an optional ONNX model loads lazily) and
 * because a failed provider must not be retried on every single call: the
 * host owns that caching policy.
 */
export declare function createMemoryApi(options: MemoryApiOptions): MemoryApi;
/** Text block for maintain results, shared by REST/MCP tool output. */
export declare function formatMaintain(result: MaintainResult, vectors: Record<string, number>): string;
/** Vector counts by signature, for stats surfaces. */
export declare function vectorCounts(db: Db): Record<string, number>;
