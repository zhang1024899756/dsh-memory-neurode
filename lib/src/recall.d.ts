/**
 * dsh-memory-neurode — recall orchestration.
 *
 * store.ts keeps the atomic operations (search, spread, touch, strength,
 * reinforceCoactivation); recall wires them into the single path an agent
 * actually uses. This is the first consumer of the plasticity mechanisms,
 * and the turning point from "static index" to "memory that changes with use":
 *
 *   spreadDecay    -> spread's per-hop activation decay
 *   hebbianEnabled -> whether recalling strengthens synapses
 *   strength       -> folds decayed memory strength into the rank
 *                     (strengthFloor then drives gc-based forgetting)
 *
 * The path:
 *
 *   1. search()   FTS5 + LIKE hybrid for direct relevance.
 *   2. spread()   weighted activation over the graph to recover misses.
 *                 Only runs when search found an anchor — a query that
 *                 matches nothing has no relevance to spread from.
 *   3. recent()   OPTIONAL footing (recentFallback), off by default. A query
 *                 that matched nothing now returns NOTHING: six unrelated
 *                 memories are not evidence, and presenting them as recall
 *                 results implies a relevance that does not exist.
 *   4. strength() decays into the rank so a well-used memory outranks an
 *                 equally-relevant but ignored one.
 *   5. touch()    recalling IS learning: bump access counts so strength rises.
 *   6. reinforceCoactivation()  co-recalled nodes strengthen their synapse.
 *
 * Direct hits and graph hits are ranked in two buckets, direct first. Graph
 * expansion is speculation ("this node is historically associated with a
 * relevant node"); speculation must fill in after certainty, never outrank it.
 * Graph scores are additionally compressed with tanh so that unbounded synapse
 * weights cannot produce pathological activation values inside their bucket.
 */
import type { Db } from "./db.js";
import type { Embedder } from "./embed.js";
import type { MemKind, RecallHit } from "./types.js";
export interface RecallOptions {
    /** Restrict recall to these scopes (session/project/global). Empty = all. */
    scopes?: string[];
    /** Restrict recall to these kinds. Empty = all. */
    kinds?: MemKind[];
    /** Final number of hits returned — the prompt block's upper bound. */
    limit?: number;
    /** Candidate pool size handed to search before expansion. */
    searchLimit?: number;
    /** Graph expansion depth. 0 disables expansion. */
    expandDepth?: number;
    /** Activation retained per hop during expansion, in (0, 1]. */
    spreadDecay?: number;
    /** Whether recalled nodes strengthen their synapses (Hebbian learning). */
    hebbian?: boolean;
    /** Fold decayed memory strength into the ranking. */
    boostByStrength?: boolean;
    /**
     * Whether to serve the newest nodes when NOTHING matched.
     *
     * Default false, and that is a deliberate contract change. "The six most
     * recent memories" is not evidence about the current query — it is evidence
     * about the past, injected into a turn that asked about something else. It
     * costs tokens on every hitless turn AND implies a relevance that does not
     * exist, which is worse than silence: a model reading six unrelated memories
     * has no way to tell they were a consolation prize rather than a match.
     *
     * Failure-open is about not LOSING a turn when the embedder is down; it was
     * never about manufacturing six hits out of nothing. Callers that genuinely
     * want a chronological view (an explicit "what did I store lately") opt in.
     */
    recentFallback?: boolean;
    /**
     * Source sessions whose conversation is gone from disk: deleted, and not in
     * the trash either. Turn nodes from them are DEMOTED in ranking, never
     * dropped and never deleted.
     *
     * Why demotion and not removal: session liveness is a filesystem fact, and a
     * filesystem fact is a bad proxy for relevance. `~/.dsh/sessions` can be
     * synchronised, migrated, pruned or pointing at another drive; one bad sweep
     * would classify every turn as orphaned at once. If that sweep could delete,
     * it would be a data-loss event; as a demotion it costs ranking, and an
     * explicit mem_recall still returns everything.
     *
     * Only `turn` nodes are affected. A note/decision/skill is knowledge the
     * agent distilled out of a conversation; it belongs to the user, not to the
     * session it was born in, and must not weaken because that session was
     * tidied away.
     */
    demotedSessions?: ReadonlySet<string>;
    /**
     * Multiplier applied to a demoted turn's rank score, in [0, 1]. 0.7 keeps a
     * clearly stronger orphan above a weak live hit while letting a comparable
     * live hit win. 1 disables demotion.
     */
    demoteFactor?: number;
}
interface FinalizeOptions {
    hebbian: boolean;
    boost: boolean;
    limit?: number;
    demotedSessions?: ReadonlySet<string>;
    demoteFactor?: number;
}
/** Rank, bucket (direct before graph), and apply the learn path (touch + Hebbian). */
export declare function finalizeRecall(db: Db, hits: RecallHit[], options: FinalizeOptions): RecallHit[];
export declare function recall(db: Db, query: string, options?: RecallOptions): RecallHit[];
/**
 * Reciprocal Rank Fusion.
 *
 * The two rankers produce scores on incomparable scales: a token-coverage
 * ratio in [0,1] and a cosine similarity whose useful band for real embeddings
 * is narrow. Averaging those scores is the classic mistake; RRF uses only the
 * *order* on each list, the one thing both rankers agree on. k=60 is the value
 * from the original TREC work and damps each list's head, so a ranker that is
 * confidently wrong about one node cannot dominate the result.
 */
export interface RankedList {
    hits: RecallHit[];
    weight?: number;
}
export declare function fuseRankings(lists: RankedList[], options?: {
    limit?: number;
    k?: number;
}): RecallHit[];
export interface HybridRecallOptions extends RecallOptions {
    /** Embedder; when null/omitted this degrades to the lexical recall path. */
    embedder?: Embedder | null;
    /** Weight of the semantic ranking in the fusion (lexical is 1). */
    semanticWeight?: number;
    /** Drop semantic hits below this cosine similarity. */
    semanticMinScore?: number;
    /**
     * Ceiling on semantic-ONLY injection.
     *
     * Measured on the live layer, a cosine floor cannot decide relevance here:
     * across 20 labelled probes the relevant and "same field, different subject"
     * (grey) families overlap on every scalar tried — absolute cosine, z-score,
     * gap over the query distribution, ratio, and lexical coverage. A Rust
     * question scores higher than some genuinely answerable ones because every
     * node and every query is Chinese technical prose.
     *
     * So the repair is not a better threshold but a budget. When the lexical
     * ranker found nothing, semantic similarity is the ONLY evidence in play,
     * and it is the least reliable kind — so it may fill at most this many
     * slots. When lexical DID find something, semantic hits are corroborated
     * context and the cap does not apply.
     *
     * 0 disables the cap (the pre-existing behaviour).
     */
    semanticOnlyCap?: number;
    /**
     * Minimum lexical coverage for a hit to count as an ANCHOR.
     *
     * Coverage is the fraction of the query's 3-grams a node contains. Measured
     * on the probe set: relevant queries put their best hit at a 0.42 median
     * (range 0.14–0.64), while "same field, corpus has no answer" peaks at 0.20
     * and off-topic at 0.21. So 0.25 is where the two distributions separate,
     * and it is used for two things at once:
     *
     *   1. it filters the lexical list before fusion, because RRF reads ORDER,
     *      not score — an unfiltered 0.04-coverage coincidence would take rank 0
     *      and earn the same contribution as a real match;
     *   2. an empty filtered list is what makes a query "semantic only", which
     *      is what triggers semanticOnlyCap.
     */
    lexicalAnchorFloor?: number;
    /** RRF damping constant. */
    rrfK?: number;
    /** Called when embedding fails; recall still returns lexical results. */
    onWarn?: (message: string) => void;
}
/**
 * Recall over both spaces, fused.
 *
 * Failure isolation is the design constraint: the embedding call is the only
 * await in the path, it is wrapped, and any failure falls back to the exact
 * lexical behaviour of recall(). Semantic recall can therefore be switched on
 * on a machine whose endpoint is down without risking a lost turn.
 */
export declare function recallHybrid(db: Db, query: string, options?: HybridRecallOptions): Promise<RecallHit[]>;
/**
 * Content-value judgements now live in text.ts.
 *
 * They moved because the COLLECTOR needs them too: store.ts must tell a
 * contentless turn from a real question when deciding what to forget, and
 * store.ts sits below recall.ts in the dependency graph — importing back would
 * be a cycle. Re-exported here so existing callers keep their import path.
 */
export { questionContentLength, passesWriteGate } from "./text.js";
export interface SelfMatchOptions {
    /** Turn suppression off entirely. */
    enabled?: boolean;
    /** Titles at or below this length count as contentless when they echo. */
    maxTitleChars?: number;
}
/** Would this hit merely hand the model back the question it was just asked? */
export declare function isSelfMatchEcho(query: string, hit: RecallHit, options?: SelfMatchOptions): boolean;
/**
 * Apply the suppression to an injection candidate list.
 *
 * Called on the *injection* path only (host adapter), never on `mem_recall`:
 * an explicit recall is the user asking to see their history, so it must not
 * be second-guessed by a heuristic.
 */
export declare function suppressSelfMatch(hits: RecallHit[], query: string, options?: SelfMatchOptions): RecallHit[];
