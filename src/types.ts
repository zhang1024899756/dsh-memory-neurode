/**
 * dsh-memory-neurode — shared vocabulary.
 *
 * Everything here is host-neutral on purpose: no Cordis types, no DSH types,
 * no OpenClaw types. The engine must run under a bare Node process with only
 * `node:sqlite`, which is what makes the multi-host adapters (DSH / MCP / REST)
 * thin.
 */

/**
 * Memory kinds. These are the "what did we learn" axis, not the storage axis.
 *
 * `doc` and `chunk` are the knowledge-base pair: a document is a container
 * whose body is an overview, and each chunk is one piece of it with
 * `parentId` pointing back. Neither is written by hand — they come from
 * `importDoc` — which is why the `mem_note` tool's enum stops at the five
 * hand-written kinds.
 */
export type MemKind = "note" | "decision" | "skill" | "project" | "event" | "turn" | "doc" | "chunk";

/** Capability scopes that actually need each other. */
export type MemScope = "session" | "project" | "global";

/**
 * Relation tag for a synapse inferred from *vector similarity* rather than
 * from co-activation.
 *
 * It is deliberately a separate relation instead of a weight on
 * "coactivated", because the two carry different evidence:
 *
 *   coactivated  "these two were actually recalled together"  (behavioural)
 *   semantic     "these two mean similar things"               (inferred)
 *
 * Behavioural evidence is earned; inference is a hypothesis. Keeping the tag
 * lets recall explain which one it used, lets the viewer draw them
 * differently, and lets a semantic edge that is later reinforced by genuine
 * co-activation graduate into a normal synapse without losing its history.
 */
export const SEMANTIC_RELATION = "semantic";

export interface NodeRecord {
  id: string;
  scope: string;
  kind: MemKind;
  title: string;
  body: string;
  source: string;
  sessionId: string | null;
  turnSeq: number | null;
  /** The document this node is a chunk of; null for everything else. */
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
  accessCount: number;
  lastAccessAt: number | null;
  /**
   * The memory condensed to its usable content, written by a model (or the
   * rule fallback). The injector renders this instead of `body` when present;
   * the transcript in `body` is never replaced.
   */
  digest: string | null;
  /** Hash of the body this digest was written from; mismatch means stale. */
  digestOf: string | null;
  /**
   * The turn this node was distilled from, when it was one. Set on graduated
   * skills: it is both the provenance a human can check and the reason a
   * second sweep over the same ledger asks nothing.
   */
  derivedFrom: string | null;
}

export interface EdgeRecord {
  fromId: string;
  toId: string;
  relation: string;
  weight: number;
  createdAt: number;
}

export interface TurnInput {
  sessionId: string;
  turnSeq: number;
  question: string;
  answer: string;
  /** Rough size of intermediate events that were archived, for takeover accounting. */
  archivedTokens?: number;
  toolCalls?: number;
  workingDir?: string;
}

export interface RecallHit {
  node: NodeRecord;
  score: number;
  /** Why this hit exists: 'fts' | 'like' | 'recent' | 'graph'. */
  via: string;
  /** Set when reached through expansion. */
  hop?: number;
  /** Decayed memory strength at recall time (see store.strength). */
  strength?: number;
}

/** A node reached by weighted spreading activation. */
export interface SpreadHit {
  id: string;
  hop: number;
  score: number;
  /**
   * The relation that carried the strongest activation to this node.
   * `"semantic"` means the arrival was inferred from vector similarity, not
   * from a co-activation history — callers render and rank those differently.
   */
  relation?: string;
}

export interface MemoryConfig {
  enabled: boolean;
  captureEnabled: boolean;
  takeoverEnabled: boolean;
  freshTurnCount: number;
  recallMaxNodes: number;
  expandDepth: number;
  retentionDays: number;
  minTurnChars: number;
  dbPath: string;
  projectRoot: string | null;
  embedding: { provider: string | null; model: string | null };
  /**
   * Hebbian plasticity: nodes recalled together get their connecting edge
   * strengthened. Off = the graph topology never changes after creation.
   */
  hebbianEnabled: boolean;
  /** Activation decay per hop during graph expansion, in (0, 1]. */
  spreadDecay: number;
  /**
   * Forget a node once its decayed strength falls below this. 0 disables
   * strength-based forgetting entirely, leaving retentionDays as the only cap.
   */
  strengthFloor: number;
  /**
   * Strength floor for turn nodes; unset shares `strengthFloor`. Turns are a
   * record of one exchange and may forget faster than distilled knowledge.
   */
  turnStrengthFloor?: number;
}

export const DEFAULT_CONFIG: Omit<MemoryConfig, "dbPath"> & { dbPath?: string } = {
  enabled: true,
  captureEnabled: true,
  takeoverEnabled: true,
  freshTurnCount: 5,
  recallMaxNodes: 6,
  expandDepth: 1,
  retentionDays: 0,
  /**
   * Write-side value gate: a turn is archived only when its question carries at
   * least this much content after particles and status verbs are stripped.
   * 3 keeps 「点击会话按钮，还是退出了团队工作台」(13) and 「还是404」(3), and
   * drops 「已经重启了」(0) and 「继续，刚才重启了下」(1).
   */
  minTurnChars: 3,
  projectRoot: null,
  embedding: { provider: null, model: null },
  hebbianEnabled: true,
  spreadDecay: 0.5,
  /** 0 disables the curve. At 0.05 an unrecalled memory survives ≈133 days. */
  strengthFloor: 0.05,
  /** Turns forget faster: an unrecalled turn is gone after ≈30 days. */
  turnStrengthFloor: 0.19,
};