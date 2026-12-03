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
import { getNode, recent, reinforceCoactivation, search, spread, strength, touch } from "./store.js";
import type { MemKind, RecallHit } from "./types.js";
import { SEMANTIC_RELATION } from "./types.js";
import { semanticSearch } from "./vectors.js";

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

/**
 * Fold decayed strength into the rank so a well-used memory outranks an
 * equally-relevant but ignored one, without letting a strong memory drown out
 * a relevant new one.
 *
 *   strength 0     -> factor 0.5  (a nearly-forgotten hit is discounted)
 *   strength >= 1  -> factor 1.0  (a healthy hit is taken at face value)
 */
function strengthFactor(strengthValue: number): number {
  return 0.5 + Math.min(1, strengthValue) * 0.5;
}

interface FinalizeOptions {
  hebbian: boolean;
  boost: boolean;
  limit?: number;
  demotedSessions?: ReadonlySet<string>;
  demoteFactor?: number;
}

/**
 * Is this hit a turn whose source conversation no longer exists?
 *
 * Scoped to `turn` on purpose — a decision or note carries a sessionId only as
 * provenance, and provenance ending is not relevance ending.
 */
function isDemoted(hit: RecallHit, demoted: ReadonlySet<string> | undefined): boolean {
  if (!demoted || demoted.size === 0) return false;
  if (hit.node.kind !== "turn") return false;
  const sid = hit.node.sessionId;
  return sid !== null && demoted.has(sid);
}

/**
 * Expansion results are speculation, not evidence, whatever carried them.
 *
 * Two distinct `via` values reach this bucket:
 *   - "graph"    a co-activated hop (these two were recalled together before)
 *   - "semantic" a hop over an inferred semantic synapse (these two mean
 *                similar things) — one remove further from observation
 * `"vector"` is *not* here: that is a direct similarity between the query and
 * the node, which is evidence about this query, not a guess from a neighbour.
 */
function isSpeculative(via: string): boolean {
  return via === "graph" || via === "semantic";
}

/** Rank, bucket (direct before graph), and apply the learn path (touch + Hebbian). */
export function finalizeRecall(db: Db, hits: RecallHit[], options: FinalizeOptions): RecallHit[] {
  const limit = options.limit ?? hits.length;
  const demoteFactor = Math.max(0, Math.min(1, options.demoteFactor ?? 0.7));

  const ranked = hits.map((h) => {
    const s = strength(h.node);
    const factor = options.boost ? strengthFactor(s) : 1;
    // A demoted turn still competes on its own merits, at a discount: it
    // reaches the surface when nothing better matches. Going quiet is the
    // goal, not disappearing.
    const demotion = isDemoted(h, options.demotedSessions) ? demoteFactor : 1;
    return { hit: { ...h, strength: s }, rank: h.score * factor * demotion };
  });

  const byRank = (a: (typeof ranked)[number], b: (typeof ranked)[number]) => b.rank - a.rank;
  const direct = ranked.filter((r) => !isSpeculative(r.hit.via)).sort(byRank);
  const graph = ranked.filter((r) => isSpeculative(r.hit.via)).sort(byRank);

  // Direct relevance first, speculation only to fill the remainder.
  const top = [...direct, ...graph].slice(0, limit).map((r) => r.hit);

  // Recalling is learning: whatever reached the surface was just used.
  const ids = top.map((h) => h.node.id);
  touch(db, ids);
  // A document's pieces are found through the container, never through each
  // other: wiring chunks together would let one match drag the whole file into
  // the injection budget, and those edges would never be collected (gc skips
  // documents on purpose). See the v9 schema comment in db.ts.
  const associable = top
    .filter((h) => h.node.kind !== "doc" && h.node.kind !== "chunk")
    .map((h) => h.node.id);
  if (options.hebbian) reinforceCoactivation(db, associable);

  return top;
}

export function recall(db: Db, query: string, options: RecallOptions = {}): RecallHit[] {
  const limit = options.limit ?? 6;
  const expandDepth = options.expandDepth ?? 1;
  const decay = options.spreadDecay ?? 0.5;
  const hebbian = options.hebbian ?? true;
  const boost = options.boostByStrength ?? true;
  const searchLimit = options.searchLimit ?? Math.max(limit, limit * 2);

  const direct = search(db, query, {
    scopes: options.scopes,
    kinds: options.kinds,
    limit: searchLimit,
  });

  // No relevance anchor -> nothing to spread from.
  // "Recent by luck" is not co-activation, so it must not be wired together
  // like a genuinely co-recalled set: hebbian is forced off here.
  if (direct.length === 0) {
    if (!(options.recentFallback ?? false)) return [];
    const fallback = recent(db, options.scopes ?? [], limit);
    return finalizeRecall(db, fallback, {
      hebbian: false,
      boost,
      demotedSessions: options.demotedSessions,
      demoteFactor: options.demoteFactor,
    });
  }

  const merged = new Map<string, RecallHit>();
  for (const h of direct) merged.set(h.node.id, h);

  if (expandDepth > 0) {
    const seeds = direct.map((h) => ({ id: h.node.id, score: h.score }));
    const expanded = spread(db, seeds, { depth: expandDepth, decay });
    for (const x of expanded) {
      if (x.hop <= 0 || merged.has(x.id)) continue;
      const node = getNode(db, x.id);
      if (!node) continue;
      merged.set(x.id, {
        node,
        score: Math.tanh(x.score),
        via: x.relation === SEMANTIC_RELATION ? "semantic" : "graph",
        hop: x.hop,
      });
    }
  }

  return finalizeRecall(db, [...merged.values()], {
    hebbian,
    boost,
    limit,
    demotedSessions: options.demotedSessions,
    demoteFactor: options.demoteFactor,
  });
}

// ─── semantic fusion ─────────────────────────────────────────────────────────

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

export function fuseRankings(
  lists: RankedList[],
  options: { limit?: number; k?: number } = {},
): RecallHit[] {
  const k = Math.max(1, options.k ?? 60);
  const merged = new Map<string, { hit: RecallHit; score: number; best: number }>();
  for (const list of lists) {
    const weight = list.weight ?? 1;
    if (weight <= 0) continue;
    list.hits.forEach((hit, rank) => {
      const contribution = weight / (k + rank + 1);
      const existing = merged.get(hit.node.id);
      if (existing) {
        existing.score += contribution;
        if (contribution > existing.best) {
          existing.best = contribution;
          // The winning list decides `via`, which downstream uses to gate
          // cross-session hits and to explain where a hit came from.
          existing.hit = { ...hit };
        }
      } else {
        merged.set(hit.node.id, { hit: { ...hit }, score: contribution, best: contribution });
      }
    });
  }
  const out = [...merged.values()]
    .map((entry) => ({ ...entry.hit, score: entry.score }))
    .sort((a, b) => b.score - a.score);
  return options.limit === undefined ? out : out.slice(0, options.limit);
}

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
export async function recallHybrid(
  db: Db,
  query: string,
  options: HybridRecallOptions = {},
): Promise<RecallHit[]> {
  const limit = options.limit ?? 6;
  const expandDepth = options.expandDepth ?? 1;
  const decay = options.spreadDecay ?? 0.5;
  const hebbian = options.hebbian ?? true;
  const boost = options.boostByStrength ?? true;
  const searchLimit = options.searchLimit ?? Math.max(limit, limit * 2);
  const rrfK = options.rrfK ?? 60;
  const semanticWeight = options.semanticWeight ?? 0.6;
  const semanticMinScore = options.semanticMinScore ?? 0.2;

  const lexicalFloor = Math.max(0, options.lexicalAnchorFloor ?? 0.25);
  const lexical = search(db, query, {
    scopes: options.scopes,
    kinds: options.kinds,
    limit: searchLimit,
  }).filter((h) => h.score >= lexicalFloor);

  const semantic: RecallHit[] = [];
  if (options.embedder) {
    try {
      const [vector] = await options.embedder.embed([query]);
      if (vector && vector.length > 0) {
        const matches = semanticSearch(db, vector, {
          signature: options.embedder.signature,
          scopes: options.scopes,
          kinds: options.kinds,
          limit: searchLimit,
          minScore: semanticMinScore,
        });
        for (const match of matches) {
          const node = getNode(db, match.id);
          if (node) semantic.push({ node, score: match.score, via: "vector" });
        }
      }
    } catch (error) {
      options.onWarn?.(`semantic recall degraded to lexical: ${String(error)}`);
    }
  }

  // No direct evidence at all -> nothing to spread from.
  if (lexical.length === 0 && semantic.length === 0) {
    if (!(options.recentFallback ?? false)) return [];
    return finalizeRecall(db, recent(db, options.scopes ?? [], limit), {
      hebbian: false,
      boost,
      demotedSessions: options.demotedSessions,
      demoteFactor: options.demoteFactor,
    });
  }

  /**
   * Semantic-only budget.
   *
   * With no lexical anchor, similarity is the only evidence and the least
   * trustworthy kind (see semanticOnlyCap for the measurements). Give it a
   * fixed number of slots instead of the whole limit. The graph expansion is
   * capped too: expanding from speculative seeds produces more speculation,
   * and leaving that uncapped would silently restore the full injection the
   * direct cap just removed.
   */
  const semanticOnlyCap = Math.max(0, options.semanticOnlyCap ?? 2);
  /**
   * A title hit is a SUBJECT match: the node is about this. A body-only hit is
   * usually a citation — a memory that quotes the question as an example — so
   * it proves the string exists, not that the memory answers it. Only the
   * former may lift the budget.
   *
   * This is not hypothetical: the probe 「今天天气怎么样」 scored 1.00 coverage
   * against a decision whose body quoted that very query as a benchmark
   * example, which lifted the budget and let semantic noise refill the block.
   * store.ts already encodes the distinction in `via` (title hit = "fts",
   * body-only = "like") precisely because a title is a claim about the whole
   * node.
   */
  const hasLexicalAnchor = lexical.some((h) => h.via === "fts");
  const semanticOnly = !hasLexicalAnchor && semanticOnlyCap > 0;
  const usableSemantic = semanticOnly ? semantic.slice(0, semanticOnlyCap) : semantic;
  const effectiveLimit = semanticOnly ? Math.min(limit, semanticOnlyCap + 1) : limit;

  const direct = fuseRankings(
    [{ hits: lexical }, { hits: usableSemantic, weight: semanticWeight }],
    {
      k: rrfK,
    },
  );

  const merged = new Map<string, RecallHit>();
  for (const hit of direct) merged.set(hit.node.id, hit);

  // Graph expansion seeds from the fused head: the strongest direct evidence,
  // whether it came from tokens or from meaning.
  if (expandDepth > 0 && direct.length > 0) {
    const seeds = direct.slice(0, Math.max(limit, 4)).map((h) => ({ id: h.node.id, score: h.score }));
    for (const expanded of spread(db, seeds, { depth: expandDepth, decay })) {
      if (expanded.hop <= 0 || merged.has(expanded.id)) continue;
      const node = getNode(db, expanded.id);
      if (!node) continue;
      merged.set(expanded.id, {
        node,
        score: Math.tanh(expanded.score),
        via: expanded.relation === SEMANTIC_RELATION ? "semantic" : "graph",
        hop: expanded.hop,
      });
    }
  }

  return finalizeRecall(db, [...merged.values()], {
    hebbian,
    boost,
    limit: effectiveLimit,
    demotedSessions: options.demotedSessions,
    demoteFactor: options.demoteFactor,
  });
}

// ─── self-match suppression ─────────────────────────────────────────────────

/**
 * The capture key IS the user's question ("继续，刚才重启了下") and the injection
 * query IS the user's next question. Both come from the same distribution, and
 * lexical recall is literal substring matching — so a repeated instruction
 * matches its own stored copy with maximum confidence. That is not a ranking
 * bug; it is a structural echo, and no relevance threshold can remove it.
 *
 * Measured on the live layer: seven copies of one instruction absorbed 300 of
 * 1019 historical recalls (29%), and `继续，刚才重启了下` alone returned six
 * self-matches costing 1482 tokens on a single injection.
 *
 * THE ASYMMETRY THAT MATTERS
 * --------------------------
 * Dropping every echo would be wrong. When the user re-asks a *substantive*
 * question the previous answer is frequently exactly what they need — "插件报
 * service unavailable 的真正根因" asked twice should reach the first answer.
 * Only a *contentless* instruction is worthless to repeat, because its stored
 * answer records that work continued rather than what was learned.
 *
 * So suppression requires BOTH: a literal echo, AND a title that is imperative
 * or vanishingly short.
 */

/** Split-free normalisation: "继续，刚才重启了下" and "继续刚才重启了下" compare equal. */
function normalizeForEcho(text: string): string {
  return String(text).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

/** Character bigrams — language agnostic, needs no CJK tokenizer. */
function echoBigrams(text: string): Set<string> {
  const t = normalizeForEcho(text);
  const out = new Set<string>();
  if (t.length === 1) out.add(t);
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  return out;
}

function echoJaccard(a: string, b: string): number {
  const A = echoBigrams(a);
  const B = echoBigrams(b);
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * Instruction-only openers. A turn titled this way carries no reusable answer.
 * Kept deliberately narrow: it must not swallow questions that merely start
 * with a common word.
 */
const IMPERATIVE_RE = /^(继续|已经|重启|好了|成功了|嗯|可以|谢谢|更新进度|更新一下|我重启|失败|折中|没问题|收到|ok)/;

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

/**
 * Surface similarity at which two strings count as the same utterance.
 *
 * 0.6, not 0.7, because users rephrase marginally: 「继续，刚才重启了下」 vs
 * 「继续，刚才重启了一下」 scores 0.667 — the same instruction typed twice, but
 * just under a 0.7 cut. Lowering it is safe because this is only the FIRST of
 * two gates; a candidate must also be imperative or very short, so long
 * questions retain their history however similar they are.
 */
const ECHO_JACCARD = 0.6;

/** Would this hit merely hand the model back the question it was just asked? */
export function isSelfMatchEcho(query: string, hit: RecallHit, options: SelfMatchOptions = {}): boolean {
  const maxChars = options.maxTitleChars ?? 6;
  const q = normalizeForEcho(query);
  const t = normalizeForEcho(hit.node.title);
  if (!q || !t) return false;

  const identical = q === t;
  const containsTitle = t.length >= 2 && q.includes(t);
  if (!identical && !containsTitle && echoJaccard(q, t) < ECHO_JACCARD) return false;

  // Echo confirmed. A substantive re-ask keeps its history; only a
  // contentless instruction is dropped.
  return IMPERATIVE_RE.test(t.slice(0, 10)) || t.length <= maxChars;
}

/**
 * Apply the suppression to an injection candidate list.
 *
 * Called on the *injection* path only (host adapter), never on `mem_recall`:
 * an explicit recall is the user asking to see their history, so it must not
 * be second-guessed by a heuristic.
 */
export function suppressSelfMatch(
  hits: RecallHit[],
  query: string,
  options: SelfMatchOptions = {},
): RecallHit[] {
  if (options.enabled === false) return hits;
  return hits.filter((hit) => !isSelfMatchEcho(query, hit, options));
}