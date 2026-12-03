import type { Db } from "./db.js";
import { type Summarizer } from "./summarize.js";
import type { EdgeRecord, MemKind, NodeRecord, RecallHit, SpreadHit, TurnInput } from "./types.js";
export interface PutNodeInput {
    scope: string;
    kind: MemKind;
    title: string;
    body?: string;
    source?: string;
    sessionId?: string | null;
    turnSeq?: number | null;
}
/** Insert or refresh by content-derived id, so repeated capture does not duplicate. */
export declare function putNode(db: Db, input: PutNodeInput): NodeRecord;
export interface RewriteOutcome {
    node: NodeRecord;
    /** False when the new wording was byte-identical — a no-op records no revision. */
    changed: boolean;
    /** The body that was replaced; null for a no-op. */
    previousBody: string | null;
}
/**
 * Rewrite one memory's body in place, addressed by id.
 *
 * `putNode` can only rewrite a memory the caller can *name* — identity is
 * scope+kind+title, and the id is derived from it. That is useless when the
 * point of the edit is that the wording was wrong: you would have to spell the
 * old (possibly wrong) title exactly. This is the same write, addressed by id.
 *
 * The title cannot change: it is part of the id, so a different title is a
 * different memory, not an edit of this one.
 *
 * The digest is cleared rather than left to age out. `toNode` already hides a
 * digest whose body hash no longer matches, but there is no reason to carry
 * bytes that can never be read again. Vectors are left alone on purpose: they
 * are re-embedded by the backfill, which sees them as stale through
 * `updated_at` (see nodesNeedingVectors).
 */
export declare function rewriteNode(db: Db, id: string, patch: {
    body?: string;
    source?: string;
}): RewriteOutcome | null;
export interface DocumentSource {
    kind: string;
    ref: string;
    mime: string | null;
    hash: string | null;
    bytes: number;
    importedAt: number;
}
export interface ImportDocumentInput {
    /** Display title. The id comes from the ref, not the title: two files with
     *  the same name in different folders are two documents. */
    title: string;
    scope: string;
    /** Overview for the container node — recall injects this, never the whole file. */
    body: string;
    source: {
        kind: string;
        ref: string;
        mime?: string | null;
        hash?: string | null;
        bytes?: number;
    };
    /** Already-split pieces; see src/docs.ts for the splitting rule. */
    chunks: string[];
}
export interface ImportDocumentResult {
    node: NodeRecord;
    chunks: NodeRecord[];
    /** True when an earlier import of the same ref was replaced. */
    replaced: boolean;
}
/** Stable per-ref id, so re-importing a file replaces it instead of copying it. */
export declare function documentId(ref: string): string;
/**
 * Import one document as a container plus its chunks.
 *
 * Re-importing the same `ref` replaces the previous copy (chunks included) in
 * the same transaction, so "the file changed on disk" never leaves two
 * generations of the same text competing in recall.
 *
 * The chunks are ordinary nodes: they carry their own FTS document and are
 * recalled on their own. They deliberately have no edges to the parent — see
 * the schema comment for why.
 */
export declare function importDocument(db: Db, input: ImportDocumentInput): ImportDocumentResult;
/** The file/URL a document came from, or null when the id is not a document. */
export declare function documentSource(db: Db, id: string): DocumentSource | null;
/** A document's pieces, in reading order. */
export declare function chunksOf(db: Db, docId: string): NodeRecord[];
export interface NodeRevision {
    revId: number;
    nodeId: string;
    title: string;
    body: string;
    source: string;
    scope: string;
    kind: MemKind;
    /** When this wording was first written. */
    createdAt: number;
    /** The node version at which this wording was current. */
    updatedAt: number;
    /** When it was replaced. */
    replacedAt: number;
    accessCount: number;
}
/**
 * Prior wordings of one memory, newest first.
 *
 * Reading this does not restore anything. Rolling back is `putNode` with an
 * old body — deliberately, because a rollback is itself a rewrite and must
 * leave its own revision behind: the audit trail must never rewrite itself.
 */
export declare function revisionsOf(db: Db, nodeId: string, limit?: number): NodeRevision[];
export declare function getNode(db: Db, id: string): NodeRecord | null;
export declare function deleteNode(db: Db, id: string): void;
export interface AddEdgeOptions {
    /**
     * Add to the existing weight instead of replacing it. This is the Hebbian
     * path: repeated co-activation must strengthen a synapse, not reset it.
     */
    accumulate?: boolean;
}
export declare function addEdge(db: Db, fromId: string, toId: string, relation?: string, weight?: number, options?: AddEdgeOptions): void;
export declare function neighbours(db: Db, ids: string[], depth?: number): {
    id: string;
    hop: number;
}[];
/**
 * Decayed memory strength — the forgetting curve.
 *
 *   strength = (1 + ln(1 + accessCount)) / (1 + daysSinceLastAccess / 7)
 *
 * The constant 1 in the numerator matters: `ln(1 + 0)` would give every fresh
 * memory zero strength, so a strength-based GC would delete the newest
 * knowledge first — the exact opposite of what forgetting should do. With the
 * +1, a memory touched ten times and then left alone for a month
 * (base ≈ 3.40, decay ≈ 5.29, strength ≈ 0.64) outlives a never-touched note
 * from last week (base = 1, decay ≈ 2.0, strength ≈ 0.50).
 */
export declare function strength(node: Pick<NodeRecord, "accessCount" | "lastAccessAt" | "createdAt">, now?: number): number;
export interface CoactivationOptions {
    relation?: string;
    /** Cap on how many recalled nodes get wired together; keeps the work O(k^2) bounded. */
    maxNodes?: number;
    weight?: number;
}
export declare function reinforceCoactivation(db: Db, ids: string[], options?: CoactivationOptions): number;
export interface SpreadOptions {
    depth?: number;
    /** Activation retained per hop, in (0, 1]. */
    decay?: number;
}
/**
 * Weighted spreading activation.
 *
 * `neighbours` answers "what is connected"; this answers "how strongly does it
 * light up". Score propagates as
 *
 *   child = parent * edgeWeight * decay^hop
 *
 * so a synapse reinforced by repeated co-activation carries activation several
 * hops, while a one-off edge fades out on arrival. Each node is reported once,
 * at its best hop; a later arrival with a lower score is discarded.
 */
export declare function spread(db: Db, seeds: {
    id: string;
    score: number;
}[], options?: SpreadOptions): SpreadHit[];
export interface SearchOptions {
    scopes?: string[];
    limit?: number;
    /** Restrict to these kinds. Empty = all. */
    kinds?: MemKind[];
    /** Include LIKE fallback even when FTS returned hits. */
    alwaysLike?: boolean;
}
/**
 * Token-level keyword search.
 *
 * The query is split into tokens and each is matched independently, so "rust
 * engine" matches a node that mentions both words even when they are not
 * adjacent — the old phrase path returned nothing for non-contiguous
 * multi-word queries and recall silently fell back to recency.
 *
 * A >=3-char token goes through the FTS5 trigram index (substring-equivalent
 * at that length); a shorter token — two-character CJK words being common —
 * uses LIKE, which trigram cannot serve. Relevance is coverage, not an
 * engine's internal rank: hitting more of the query's tokens ranks higher,
 * and a title hit weighs twice a body hit. No dependence on bm25's sign.
 *
 * THREE ROUTES, ONE PER QUERY SHAPE
 * ---------------------------------
 *   >= 3 chars   FTS5 trigram, which is substring-equivalent at that length.
 *   = 2 CJK      the node_terms bigram index.
 *   everything   LIKE, for one-character words and short Latin identifiers
 *   else         where a leading-wildcard substring is what is wanted.
 *
 * The middle route exists because a two-character Chinese word is the most
 * common short query there is and the one shape the trigram index cannot
 * answer at all. `LIKE '%配置%'` was the fallback, and a leading wildcard
 * means no index: every such query read every row. Bigrams are an exact
 * stand-in — a text contains "配置" iff it contains the bigram "配置" — so the
 * same hits come back, from a B-tree seek instead of a scan.
 */
export declare function search(db: Db, query: string, options?: SearchOptions): RecallHit[];
/**
 * Newest nodes, used to give a session some footing before any query exists.
 *
 * Empty scopes means "all scopes", matching search()'s convention that an
 * absent filter is no filter at all — otherwise an unfiltered recall fallback
 * would have nothing to stand on.
 */
export declare function recent(db: Db, scopes: string[], limit?: number): RecallHit[];
export declare function touch(db: Db, ids: string[]): void;
export declare function listEdges(db: Db, limit?: number): EdgeRecord[];
/**
 * The strongest synapse between two nodes, whichever direction it runs in, or
 * null when they are not connected at all.
 *
 * Used by the semantic builder to avoid laying a second edge beside one the
 * graph already has: a pair that already co-activated is *more* connected than
 * an inferred similarity, so the inference adds nothing but clutter.
 */
export declare function edgeBetween(db: Db, a: string, b: string): {
    relation: string;
    weight: number;
} | null;
/** Edge counts per relation — the viewer's "how much of this graph is inferred?" stat. */
export declare function countEdgesByRelation(db: Db): Record<string, number>;
/**
 * Delete the edges of one relation whose weight never rose above `maxWeight`.
 *
 * This is how the semantic layer is rebuilt without destroying what the graph
 * learned: a semantic edge that Hebbian reinforcement has pushed past the
 * builder's own ceiling is no longer an inference — it has been confirmed by
 * actual co-activation — so it is left alone and simply stops being managed by
 * the inference pass.
 */
export declare function deleteWeakEdges(db: Db, relation: string, maxWeight: number): number;
export interface ListNodesOptions {
    kinds?: MemKind[];
    scopes?: string[];
    limit?: number;
}
/**
 * Enumerate nodes, newest first. Both filters are optional and additive — an
 * absent filter is no filter at all, matching search()/recent(). This is the
 * read path distill() walks to promote hot-layer knowledge to human-readable
 * Markdown.
 */
export declare function listNodes(db: Db, options?: ListNodesOptions): NodeRecord[];
export interface Stats {
    nodes: number;
    edges: number;
    byKind: Record<string, number>;
    byScope: Record<string, number>;
    turns: number;
    archivedTokens: number;
    /**
     * What the recall path spent. `charsPerPass` is the controllable number: it
     * moves with the injection budget, while the raw total only moves with
     * usage.
     */
    reads: {
        passes: number;
        entries: number;
        chars: number;
        charsPerPass: number;
    };
    dbBytes: number;
}
export declare function stats(db: Db, dbPath: string): Stats;
/** One injected memory, as it was actually rendered into the prompt. */
export interface ReadEntry {
    nodeId: string;
    /** 1 = the strongest hit of that injection. */
    rank: number;
    /** Characters this entry contributed to the injected block. */
    chars: number;
}
/**
 * Record one injection.
 *
 * Called after the block has been rendered, so `chars` is what the prompt
 * really received (post-truncation), not what the node contains. That
 * distinction is the whole point: a 4000-character memory truncated to
 * `injectBodyChars` costs the truncated amount, and a ledger of full body
 * sizes would report every hit at the ceiling.
 *
 * A null session id is stored as the empty string rather than dropped: an
 * injection with no session still cost tokens, and silently discarding it
 * would make the totals disagree with reality.
 */
export declare function recordReads(db: Db, sessionId: string | null, entries: ReadEntry[]): number;
export interface ReadStats {
    /** Number of injections recorded. */
    reads: number;
    /** Number of memory-injections summed over those passes. */
    entries: number;
    /** Total characters injected. */
    chars: number;
    /** Characters per injection — the number the injection budget controls. */
    charsPerRead: number;
    /** How often a single memory was re-injected, most first. */
    topNodes: {
        id: string;
        title: string;
        times: number;
    }[];
    /** The most recent injections, newest first. */
    recent: {
        id: number;
        seq: number;
        entries: number;
        chars: number;
        at: number;
    }[];
}
/**
 * Aggregate the ledger.
 *
 * `charsPerRead` is the headline: it is what rises when the block budget is
 * loosened and falls when the write-side gate gets stricter, independent of
 * how many turns happened. Raw totals move with usage and say little.
 */
export declare function readStats(db: Db, sessionId?: string, limit?: number): ReadStats;
export interface SkillSource {
    /** The turn node that keeps being re-injected. */
    id: string;
    title: string;
    body: string;
    scope: string;
    /** Injections recorded for it. */
    times: number;
    /** Distinct sessions it was injected into — the real signal. */
    sessions: number;
    /** Characters it has cost across those injections. */
    chars: number;
}
export interface SkillSourceOptions {
    minTimes?: number;
    minSessions?: number;
    limit?: number;
    /** How long a failed extraction stays out of the queue. */
    retryAfterMs?: number;
}
/**
 * Turns that recall keeps paying for, strongest evidence first.
 *
 * Two thresholds, not one. `times` alone is satisfied by a single long
 * conversation repeating itself; `sessions` is what separates "this keeps
 * coming back" from "this was discussed once". The ledger is also why a
 * judged turn is never offered again: `skill_scan` remembers the verdict, so
 * a refusal costs one model call ever, not one per maintenance run.
 */
export declare function skillSources(db: Db, options?: SkillSourceOptions): SkillSource[];
export type SkillOutcome = "promoted" | "rejected" | "failed";
/** Remember what a sweep decided about one turn, so no sweep asks twice. */
export declare function recordSkillScan(db: Db, turnId: string, outcome: SkillOutcome, skillId?: string | null): void;
/** Point a node at the turn it was distilled from. */
export declare function setDerivedFrom(db: Db, id: string, turnId: string): void;
/**
 * Store a digest for a turn.
 *
 * `digestOf` records the body hash so a later rewrite invalidates the digest
 * instead of leaving a summary of text that no longer exists. Passing null
 * clears both, which is how a "NONE" answer is recorded.
 */
export declare function setDigest(db: Db, id: string, digest: string | null, body: string): void;
/** Turns that would benefit from a digest and do not have a current one. */
export declare function nodesNeedingDigest(db: Db, limit?: number, minChars?: number): NodeRecord[];
export interface DistillTurnsResult {
    /** Digests written. */
    distilled: number;
    /** Model answered NONE, or the reply was unusable — the turn keeps its body. */
    skipped: number;
    /** The summariser threw. Counted, never fatal. */
    failed: number;
    /** Characters the injection path stops paying for. */
    charsSaved: number;
}
export interface DistillTurnsOptions {
    limit?: number;
    minChars?: number;
    signal?: AbortSignal;
    /** Called for each summariser failure; a dead provider must not abort a batch. */
    onError?: (error: unknown, node: NodeRecord) => void;
}
export type DistillOutcome = "distilled" | "skipped" | "failed";
export interface DistillOneResult {
    outcome: DistillOutcome;
    /** Characters the injection path stops paying for. */
    saved: number;
    error?: unknown;
}
/**
 * Distil one turn.
 *
 * Split out so the capture path can distil exactly the turn it just archived
 * instead of asking for "the newest N" and hoping the ordering was right.
 */
export declare function distillTurn(db: Db, summarizer: Summarizer, node: NodeRecord, signal?: AbortSignal): Promise<DistillOneResult>;
/**
 * Distil turns into digests, one model call each.
 *
 * Sequential on purpose: a burst of parallel calls is not worth the provider
 * rate-limit handling, and this runs off the hot path. Every failure mode is
 * "keep the full turn", never "drop the memory" — see src/summarize.ts for why
 * that boundary is not negotiable.
 */
export declare function distillTurns(db: Db, summarizer: Summarizer, options?: DistillTurnsOptions): Promise<DistillTurnsResult>;
export interface GcOptions {
    /** Hard age cap in days. 0 disables the age cap. */
    retentionDays?: number;
    /** Forget once decayed strength falls below this. 0 disables the curve. */
    strengthFloor?: number;
    /**
     * Strength floor applied to turn nodes instead of `strengthFloor`. Unset
     * means they share the general floor.
     *
     * Turns are the one kind tied to a conversation, so their useful life is the
     * session's: 0.19 puts an unrecalled turn at the floor after ≈30 days, while
     * a hand-written decision or project fact keeps the slower general curve.
     * A hand-written memory is knowledge; a turn is a record of one exchange.
     */
    turnStrengthFloor?: number;
    /** Never consider a node younger than this, so fresh writes are always safe. */
    minAgeDays?: number;
    /**
     * Forget a turn that asked nothing and has not been recalled for this many
     * days. 0 disables turn collection.
     *
     * Deliberately NOT strength-based: contentless turns score HIGHEST on
     * strength (they are injected as filler and recalled constantly), so the
     * forgetting curve would protect them forever. See gc() for the measurement.
     */
    turnIdleDays?: number;
}
/**
 * Forgetting.
 *
 * Two independent triggers, and the distinction is the whole point:
 *
 *   - `retentionDays` is a hard age cap. It is kept as a safety net for
 *     callers that still want a blunt instrument, but on its own it is
 *     wrong — it forgets an old memory that is recalled every week and keeps
 *     a week-old memory nobody ever touched again.
 *   - `strengthFloor` is the forgetting curve: a node is forgotten because it
 *     has been neither created recently nor recalled recently.
 *
 * Turn nodes are collected by their OWN rule, because the forgetting curve is
 * actively wrong for them. Measured on this profile's 64 turns:
 *
 *   question content length    nodes   mean recalls   mean strength
 *   empty                      10        10.8           3.32
 *   1–2 chars (继续/重启了)      8        38.9           4.34
 *   real questions              9        16.0           3.32
 *   rich (16+ chars)           36        14.0           3.06
 *
 * The emptiest instructions are recalled MORE than substantive questions, so
 * strength protects exactly the noise: 「继续，刚才重启了下」was recalled 43
 * times and outranks real questions on every strength-based ranking. Admitting
 * turn to gc without changing the criterion would therefore delete nothing
 * that matters while leaving the noise untouched.
 *
 * So a turn is forgotten when it is BOTH contentless (no question worth
 * remembering) AND idle (nobody has recalled it recently). Contentless turns
 * age out on `turnIdleDays` regardless of strength — their high access count
 * is an artefact of being injected as filler, not evidence of value.
 *
 * A turn that asked something real is NOT exempt: it keeps its audit trail and
 * participates in strength-based forgetting — on the TURN clock, through
 * `turnStrengthFloor`. A turn is the record of one exchange, so it may forget
 * on a faster curve than distilled knowledge, which is why the floor is a
 * separate knob rather than a shared one. That is also what lets a conversation
 * that was deleted go quiet on its own — its turns stop being reused by the
 * session that produced them, so they decay — without anyone having to inspect
 * which session directories still exist. It still does not inherit
 * `retentionDays`: a calendar cap would delete a genuinely reused turn merely
 * for being old, and age alone is not evidence of irrelevance.
 */
export declare function gc(db: Db, options?: GcOptions): number;
export interface ArchiveTurnResult {
    node: NodeRecord;
    /** false when this (session, turn) was already captured — the write was a no-op. */
    created: boolean;
}
/**
 * Capture one completed turn into the hot layer.
 *
 * This is the *write half* of the agent loop: a turn's user question and final
 * answer are archived as a `session`-scoped, `turn`-kind node, keyed by a
 * stable per-(session, turn) id rather than the content-derived id putNode
 * uses. Two identical questions in the same session stay two distinct turns.
 *
 * Idempotency comes from turn_log's (session_id, turn_seq) primary key: a
 * session/event observer may see the same committed turn/end more than once,
 * and the second capture must not duplicate the node. Turn nodes are never GC'd
 * (see gc) — they are the audit trail of what the agent actually saw.
 */
export declare function archiveTurn(db: Db, input: TurnInput): ArchiveTurnResult;
/** Record how many surface tokens a per-turn trace projection hid, for stats. */
export declare function updateTurnArchivedTokens(db: Db, sessionId: string, turnSeq: number, archivedTokens: number): void;
