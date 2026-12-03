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
import { makeId, withTransaction, type Db } from "./db.js";
import { buildDocumentOverview, chunkText, MAX_DOCUMENT_CHUNKS, readTextDocument } from "./docs.js";
import { distill, type DistillResult } from "./distill.js";
import type { Embedder } from "./embed.js";
import { buildGraph, nodeDetail, type GraphPayload, type NodeDetailView } from "./graph.js";
import { recall, recallHybrid, fuseRankings } from "./recall.js";
import { chunksOf, deleteNode, documentSource, getNode, gc, importDocument, putNode, recordSkillScan, revisionsOf, rewriteNode, search, setDerivedFrom, skillSources, stats, distillTurns, type DistillTurnsResult, type DocumentSource, type NodeRevision, type RewriteOutcome, type Stats } from "./store.js";
import { splitTurnBody, type Summarizer } from "./summarize.js";
import {
  DEFAULT_SKILL_LIMITS,
  judgeSkillDraft,
  type SkillExtractor,
  type SkillLimits,
} from "./skills.js";
import { buildSemanticEdges, type SemanticSynapseResult } from "./synapses.js";
import type { MemKind, NodeRecord, RecallHit } from "./types.js";
import { backfillVectors, embedNode, semanticSearch, vectorStats, type BackfillResult } from "./vectors.js";

// ─── wire shapes ─────────────────────────────────────────────────────────────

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
  rewrite(id: string, patch: { body?: string; source?: string }): Promise<RewriteOutcome | null>;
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
  buildSynapses(options?: { rebuild?: boolean; limit?: number }): Promise<SemanticSynapseResult | null>;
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

// ─── rendering ───────────────────────────────────────────────────────────────

export function toHitView(hit: RecallHit): HitView {
  const n = hit.node;
  const view: HitView = {
    id: n.id,
    scope: n.scope,
    kind: n.kind,
    title: n.title,
    body: n.body,
    score: hit.score,
    via: hit.via,
    sessionId: n.sessionId,
    turnSeq: n.turnSeq,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    accessCount: n.accessCount,
    lastAccessAt: n.lastAccessAt,
  };
  if (hit.hop !== undefined) view.hop = hit.hop;
  if (hit.strength !== undefined) view.strength = hit.strength;
  return view;
}

/**
 * One hit as text. `[via semantic]` is printed on purpose: an agent reading
 * this block should know whether a hit came from literal tokens or from
 * meaning, because the two deserve different amounts of trust.
 *
 * `semantic` (a hop over an inferred synapse) is spelled out separately from
 * `vector` (a direct similarity to the query): the first is a neighbour's
 * guess, the second is evidence about this query.
 */
export function formatHit(hit: HitView): string {
  const strength = hit.strength === undefined ? "" : ` strength=${hit.strength.toFixed(2)}`;
  const via =
    hit.via === "graph"
      ? ` [via graph hop=${hit.hop ?? "?"}]`
      : hit.via === "vector"
        ? " [via semantic]"
        : hit.via === "semantic"
          ? ` [via semantic-synapse hop=${hit.hop ?? "?"}]`
          : "";
  return `[${hit.scope}/${hit.kind}] ${hit.title}${strength}${via}\n${hit.body}`;
}

export function formatHits(hits: HitView[]): string {
  if (hits.length === 0) return "No matching memory.";
  return hits.map(formatHit).join("\n\n");
}

export function formatStats(s: Stats): string {
  const kind = Object.entries(s.byKind).map(([k, c]) => `${k}=${c}`).join(" ");
  const scope = Object.entries(s.byScope).map(([k, c]) => `${k}=${c}`).join(" ");
  return [
    `nodes=${s.nodes} (${kind})`,
    `edges=${s.edges}`,
    `scopes: ${scope}`,
    `turns=${s.turns} archivedTokens=${s.archivedTokens}`,
    `recall=${s.reads.passes} passes, ${s.reads.entries} entries, ${s.reads.chars} chars (${s.reads.charsPerPass}/pass)`,
    `dbBytes=${s.dbBytes}`,
  ].join("\n");
}

function formatVectors(vectors: Record<string, number>): string {
  const entries = Object.entries(vectors);
  if (entries.length === 0) return "vectors: none (semantic recall off, or not backfilled yet)";
  return `vectors: ${entries.map(([sig, count]) => `${sig}=${count}`).join(" ")}`;
}

// ─── factory ─────────────────────────────────────────────────────────────────

function noopWarn(): void {
  /* default: silent. Hosts pass their logger. */
}

/**
 * Build the shared memory API.
 *
 * The embedder is resolved through a callback rather than a value because
 * building one can be expensive (an optional ONNX model loads lazily) and
 * because a failed provider must not be retried on every single call: the
 * host owns that caching policy.
 */
export function createMemoryApi(options: MemoryApiOptions): MemoryApi {
  const { db, dbPath } = options;
  const warn = options.onWarn ?? noopWarn;

  const recallLimit = options.recall?.limit ?? 6;
  const expandDepth = options.recall?.expandDepth ?? 1;
  const spreadDecay = options.recall?.spreadDecay ?? 0.5;
  const hebbian = options.recall?.hebbian ?? true;
  const semanticWeight = options.semantic?.weight ?? 0.6;
  const semanticMinScore = options.semantic?.minScore ?? 0.55;
  const semanticOnlyCap = Math.max(0, options.semantic?.semanticOnlyCap ?? 2);
  const lexicalAnchorFloor = Math.max(0, options.semantic?.lexicalAnchorFloor ?? 0.25);
  const rrfK = options.semantic?.rrfK ?? 60;
  const synapseConfig = options.synapses ?? {};

  const maintenance = options.maintenance ?? {};

  async function embedder(): Promise<Embedder | null> {
    if (!options.getEmbedder) return null;
    try {
      return await options.getEmbedder();
    } catch (error) {
      warn(`embedder unavailable: ${String(error)}`);
      return null;
    }
  }

  /**
   * Lay semantic synapses over whatever vectors already exist.
   *
   * Deliberately does not embed anything: vectors are a prerequisite (the
   * backfill owns them), and inference over a half-embedded graph would wire
   * only the nodes that happened to be processed first. Returns null when
   * there is no vector space at all, which `maintain` treats as "skip", not
   * "error" — a maintenance sweep must survive semantic recall being off.
   */
  async function synapsesFor(rebuild: boolean, limit: number): Promise<SemanticSynapseResult | null> {
    const emb = await embedder();
    if (!emb) return null;
    return buildSemanticEdges(db, {
      signature: emb.signature,
      minScore: synapseConfig.minScore,
      maxPerNode: synapseConfig.maxPerNode,
      weightCeiling: synapseConfig.weightCeiling,
      limit,
      rebuild,
    });
  }

  /**
   * One sweep: ledger → candidates → cards.
   *
   * The ordering is the design. The ledger decides which turns are worth
   * asking about (recorded behaviour, not a guess); the model decides what the
   * card says; the rules in judgeSkillDraft decide whether it is kept. A turn
   * that failed stays eligible — a dead provider is not a verdict.
   */
  async function sweepSkills(input: SkillSweepInput = {}): Promise<SkillSweepResult> {
    const extractor = options.getSkillExtractor ? await options.getSkillExtractor() : null;
    if (!extractor) throw new Error("skill distillation is not configured (no extractor available)");
    // Cards are project-scoped: reuse across sessions proves it outgrew one
    // conversation, but "true everywhere" is a human call, not a model's.
    const skillScope = "project";
    const defaults = options.skills ?? {};
    const limits = input.limits ?? defaults.limits ?? DEFAULT_SKILL_LIMITS;
    const sources = skillSources(db, {
      minTimes: input.minTimes ?? defaults.minTimes ?? 3,
      minSessions: input.minSessions ?? defaults.minSessions ?? 2,
      limit: input.limit ?? defaults.limit ?? 5,
    });
    const result: SkillSweepResult = { considered: sources.length, promoted: 0, rejected: 0, failed: 0 };
    for (const source of sources) {
      try {
        const { question, answer } = splitTurnBody(source.body);
        const raw = await extractor.extract({ question, answer, limits });
        const verdict = judgeSkillDraft(raw, limits);
        if (!verdict.ok || !verdict.draft) {
          recordSkillScan(db, source.id, "rejected", null);
          result.rejected++;
          if (verdict.reason) warn(`skill: ${source.id} rejected — ${verdict.reason}`);
          continue;
        }
        // A card already carrying this title belongs to another turn. Writing
        // would overwrite it, silently merging two different procedures.
        // Narrow once: control-flow analysis does not follow into the
        // transaction callback below.
        const draft = verdict.draft;
        const clash = getNode(db, makeId(skillScope, "skill", draft.title));
        if (clash && clash.derivedFrom !== source.id) {
          recordSkillScan(db, source.id, "rejected", clash.id);
          result.rejected++;
          warn(`skill: ${source.id} rejected — title clash with ${clash.id}`);
          continue;
        }
        // Card, provenance and ledger land together. A crash between them would
        // leave a card whose derived_from is null, and the next sweep would read
        // that as a title clash and refuse the turn forever — provenance lost,
        // and lost silently. All three writes are synchronous, so one
        // transaction costs nothing.
        const node = withTransaction(db, () => {
          const card = putNode(db, {
            scope: skillScope,
            kind: "skill",
            title: draft.title,
            body: draft.body,
            source: "skill",
          });
          setDerivedFrom(db, card.id, source.id);
          recordSkillScan(db, source.id, "promoted", card.id);
          return card;
        });
        const emb = await embedder();
        if (emb) {
          try {
            await embedNode(db, emb, node);
          } catch (error) {
            warn(`skill: embedding failed, card is saved: ${String(error)}`);
          }
        }
        result.promoted++;
      } catch (error) {
        recordSkillScan(db, source.id, "failed", null);
        result.failed++;
        warn(`skill: ${source.id} failed — ${String(error)}`);
      }
    }
    return result;
  }

  function semanticHits(queryVector: Float32Array, signature: string, input: QueryInput, limit: number): RecallHit[] {
    return semanticSearch(db, queryVector, {
      signature,
      scopes: input.scopes,
      kinds: input.kinds,
      limit,
      minScore: semanticMinScore,
    })
      .map((m): RecallHit | null => {
        const node = getNode(db, m.id);
        return node ? { node, score: m.score, via: "vector" } : null;
      })
      .filter((h): h is RecallHit => h !== null);
  }

  return {
    async search(input) {
      const limit = input.limit && input.limit > 0 ? input.limit : 8;
      const lexical = search(db, input.query, {
        scopes: input.scopes,
        kinds: input.kinds,
        limit,
      });
      const hits = lexical.map(toHitView);
      let semanticUsed = false;

      // Read-only search: a semantic pass is allowed, but it must not touch
      // access counts or strengthen synapses (that is mem_recall's job).
      if (input.semantic !== false && options.getEmbedder) {
        const emb = await embedder();
        if (emb) {
          try {
            const [vector] = await emb.embed([input.query]);
            if (vector && vector.length > 0) {
              const semantic = semanticHits(vector, emb.signature, input, limit);
              if (semantic.length > 0) {
                semanticUsed = true;
                const fused = fuseRankings([{ hits: lexical }, { hits: semantic, weight: semanticWeight }], {
                  k: rrfK,
                  limit,
                });
                hits.splice(0, hits.length, ...fused.map(toHitView));
              }
            }
          } catch (error) {
            warn(`semantic search degraded to lexical: ${String(error)}`);
          }
        }
      }

      return { query: input.query, semantic: semanticUsed, hits, text: formatHits(hits) };
    },

    async recall(input) {
      const limit = input.limit && input.limit > 0 ? input.limit : recallLimit;
      const emb = input.semantic === false ? null : await embedder();
      if (!emb) {
        const hits = recall(db, input.query, {
          scopes: input.scopes,
          kinds: input.kinds,
          limit,
          expandDepth,
          spreadDecay,
          hebbian,
          boostByStrength: true,
        });
        const views = hits.map(toHitView);
        return { query: input.query, semantic: false, hits: views, text: formatHits(views) };
      }
      const hits = await recallHybrid(db, input.query, {
        scopes: input.scopes,
        kinds: input.kinds,
        limit,
        expandDepth,
        spreadDecay,
        hebbian,
        boostByStrength: true,
        embedder: emb,
        semanticWeight,
        semanticMinScore,
        semanticOnlyCap,
        lexicalAnchorFloor,
        rrfK,
        onWarn: warn,
      });
      const views = hits.map(toHitView);
      // `semantic` counts here as well: a hop over an inferred synapse is still
      // the semantic layer doing the work, even when no direct vector hit fired.
      const semanticUsed = views.some((h) => h.via === "vector" || h.via === "semantic");
      return { query: input.query, semantic: semanticUsed, hits: views, text: formatHits(views) };
    },

    async note(input) {
      const node = putNode(db, {
        scope: input.scope ?? "global",
        kind: input.kind ?? "note",
        title: input.title,
        body: input.body ?? "",
        source: "note",
        sessionId: input.sessionId ?? null,
      });
      const emb = await embedder();
      const embedded = emb ? await embedNode(db, emb, node) : false;
      return { node, embedded };
    },

    async maintain(input = {}) {
      const action = input.action ?? "all";
      const result: MaintainResult = {};
      if (action === "gc" || action === "all") {
        result.gc = gc(db, {
          retentionDays: maintenance.retentionDays ?? 0,
          strengthFloor: maintenance.strengthFloor ?? 0,
          turnStrengthFloor: maintenance.turnStrengthFloor,
          turnIdleDays: maintenance.turnIdleDays ?? 0,
        });
      }
      if (action === "distill" || action === "all") {
        result.distill = distill(db, {
          projectDir: maintenance.projectDir ?? null,
          globalDir: maintenance.globalDir ?? null,
          minStrength: maintenance.distillMinStrength ?? 0,
        });
      }
      if (action === "vectors") {
        const emb = await embedder();
        if (!emb) throw new Error("semantic recall is not configured (embedding.provider is none)");
        result.vectors = await backfillVectors(db, emb, { limit: input.limit ?? 500 });
      }
      if (action === "synapses" || action === "all") {
        // Runs after the (optional) vector pass so edges are inferred from the
        // freshest vectors available. An explicit `synapses` request with no
        // vector space is a caller error; inside `all` it is simply skipped.
        const built = await synapsesFor(input.rebuild === true, input.limit ?? synapseConfig.limit ?? 500);
        if (built) result.synapses = built;
        else if (action === "synapses") {
          throw new Error("semantic synapses require an embedding provider (semantic.provider is none)");
        }
      }
      if (action === "stats" || action === "all") {
        result.stats = stats(db, dbPath);
      }
      if (action === "digests") {
        const summarizer = options.getSummarizer ? await options.getSummarizer() : null;
        if (!summarizer) throw new Error("turn distillation is not configured (no summariser available)");
        result.digests = await distillTurns(db, summarizer, {
          limit: input.limit ?? 10,
          minChars: options.distill?.minChars,
          onError: (error) => warn(`distill: ${String(error)}`),
        });
      }
      if (action === "skills") {
        result.skills = await sweepSkills({ limit: input.limit ?? 5 });
      }
      return result;
    },

    stats() {
      return stats(db, dbPath);
    },

    graph() {
      return buildGraph(db, dbPath);
    },

    node(id) {
      return nodeDetail(db, id);
    },

    revisions(id, limit = 20) {
      return revisionsOf(db, id, limit);
    },

    forget(id) {
      const node = getNode(db, id);
      if (!node) return null;
      deleteNode(db, id);
      return node;
    },

    async rewrite(id, patch) {
      const outcome = rewriteNode(db, id, patch);
      if (!outcome || !outcome.changed) return outcome;
      // A document's text no longer matches the file it was imported from.
      // Clearing the recorded hash is what keeps a future "the file did not
      // change, skip the import" shortcut from silently discarding this
      // correction. The row still says where the text originally came from.
      if (outcome.node.kind === "doc" || outcome.node.kind === "chunk") {
        const docId = outcome.node.kind === "doc" ? outcome.node.id : outcome.node.parentId;
        if (docId) {
          db.prepare("UPDATE doc_source SET content_hash = NULL WHERE node_id = ?").run(docId);
        }
      }
      // The text is already saved and revisioned at this point; a dead
      // embedder degrades semantic recall for this node, it does not undo
      // the correction the user asked for.
      const emb = await embedder();
      if (emb) {
        try {
          await embedNode(db, emb, outcome.node);
        } catch (error) {
          warn(`rewrite: embedding failed, text is saved: ${String(error)}`);
        }
      }
      return outcome;
    },

    documentSource(id) {
      return documentSource(db, id);
    },

    documentChunks(id) {
      return chunksOf(db, id);
    },

    async importDoc(input) {
      const doc = readTextDocument(input.path);
      const chunks = chunkText(doc.text, { chunkChars: input.chunkChars });
      if (chunks.length === 0) throw new Error(`cannot import ${doc.path}: no readable text after trimming`);
      if (chunks.length > MAX_DOCUMENT_CHUNKS) {
        throw new Error(
          `cannot import ${doc.path}: ${chunks.length} chunks exceeds the ${MAX_DOCUMENT_CHUNKS}-chunk limit`,
        );
      }
      const title = (input.title ?? doc.name).trim() || doc.name;
      const imported = importDocument(db, {
        title,
        scope: input.scope ?? "project",
        body: buildDocumentOverview(doc.text, { chunks: chunks.length, bytes: doc.bytes, ref: doc.path }),
        source: { kind: "file", ref: doc.path, mime: doc.ext.replace(/^\./, ""), hash: doc.hash, bytes: doc.bytes },
        chunks: chunks.map((chunk) => chunk.text),
      });
      // Vectorising is the backfill's job: importing a 2000-chunk file must not
      // become 2000 provider calls. The backlog embeds what it can right away,
      // which keeps a note-sized file searchable immediately.
      const emb = await embedder();
      if (emb) {
        try {
          await backfillVectors(db, emb, { limit: imported.chunks.length + 1 });
        } catch (error) {
          warn(`importDoc: embedding failed, text is saved: ${String(error)}`);
        }
      }
      return {
        node: imported.node,
        chunkCount: imported.chunks.length,
        bytes: doc.bytes,
        replaced: imported.replaced,
      };
    },

    skills(input = {}) {
      return sweepSkills(input);
    },

    async backfill(limit = 500) {
      const emb = await embedder();
      if (!emb) {
        return { embedded: 0, failed: 0, remaining: 0 };
      }
      return backfillVectors(db, emb, { limit });
    },

    buildSynapses(synapseOptions = {}) {
      return synapsesFor(synapseOptions.rebuild === true, synapseOptions.limit ?? synapseConfig.limit ?? 500);
    },

    async semanticSignature() {
      const emb = await embedder();
      return emb ? emb.signature : null;
    },

    vectorCounts() {
      return vectorStats(db);
    },
  };
}

/** Text block for maintain results, shared by REST/MCP tool output. */
export function formatMaintain(result: MaintainResult, vectors: Record<string, number>): string {
  const lines: string[] = [];
  if (result.gc !== undefined) lines.push(`gc: forgotten ${result.gc} node(s)`);
  if (result.distill) lines.push(`distill: written ${result.distill.written}, skipped ${result.distill.skipped}`);
  if (result.vectors) {
    lines.push(
      `vectors: embedded ${result.vectors.embedded}, failed ${result.vectors.failed}, remaining ${result.vectors.remaining}`,
    );
  }
  if (result.synapses) {
    const s = result.synapses;
    const scores = s.linked > 0 ? `, similarity ${s.minScore.toFixed(2)}..${s.maxScore.toFixed(2)}` : "";
    lines.push(
      `synapses: considered ${s.considered}, linked ${s.linked}, pruned ${s.pruned}${scores}, remaining ${s.remaining}`,
    );
  }
  if (result.stats) {
    lines.push(`stats:\n${formatStats(result.stats)}`);
    lines.push(formatVectors(vectors));
  }
  return lines.join("\n");
}

/** Vector counts by signature, for stats surfaces. */
export function vectorCounts(db: Db): Record<string, number> {
  return vectorStats(db);
}