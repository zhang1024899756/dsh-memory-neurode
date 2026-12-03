/**
 * dsh-memory-neurode — graph projection (host-neutral).
 *
 * Turns the hot layer into the JSON shape the browser view, the REST service
 * and the MCP tools all consume. Deliberately free of host types: the DSH
 * adapter only registers routes over it, and the standalone server only serves
 * it, so there is exactly one definition of "the graph".
 */
import type { Db } from "./db.js";
import { countEdgesByRelation, getNode, listEdges, listNodes, stats, strength } from "./store.js";
import { vectorStats } from "./vectors.js";

/** Body preview carried inline in the graph payload (tooltips, list rows). */
export const PREVIEW_CHARS = 160;
/** Hard cap on the full body returned by the detail route. */
export const DETAIL_BODY_CHARS = 20000;
/** Safety cap so a huge hot layer cannot produce an unbounded payload. */
export const MAX_GRAPH_NODES = 5000;

export interface GraphNodeView {
  id: string;
  kind: string;
  scope: string;
  title: string;
  /** Decayed memory strength at generation time — the neuron's "aliveness". */
  strength: number;
  accessCount: number;
  createdAt: number;
  updatedAt: number;
  lastAccessAt: number | null;
  sessionId: string | null;
  turnSeq: number | null;
  source: string;
  preview: string;
}

export interface GraphLinkView {
  /** Node ids; the client-side force layout replaces them with node refs. */
  source: string;
  target: string;
  relation: string;
  weight: number;
}

export interface GraphStatsView {
  nodes: number;
  edges: number;
  byKind: Record<string, number>;
  byScope: Record<string, number>;
  turns: number;
  archivedTokens: number;
  dbBytes: number;
  /** Vectors present, per embedder signature. Empty when semantic recall is off. */
  vectors?: Record<string, number>;
  /**
   * Edge counts per relation. The viewer reads this to say how much of the
   * picture is learned (`coactivated`) versus inferred (`semantic`) — a graph
   * that is mostly inference should look like one.
   */
  byRelation?: Record<string, number>;
}

export interface GraphPayload {
  generatedAt: number;
  nodes: GraphNodeView[];
  links: GraphLinkView[];
  stats: GraphStatsView;
}

export interface NodeDetailView extends GraphNodeView {
  body: string;
  truncated: boolean;
  /** The turn this node was distilled from, when it was one (skills). */
  derivedFrom: string | null;
}

export function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}…`, truncated: true };
}

/**
 * Snapshot the whole hot layer as a JSON-safe graph payload.
 *
 * Links whose endpoint vanished (e.g. a GC'd node) are dropped so the client
 * never receives a dangling reference.
 */
export function buildGraph(db: Db, dbPath: string, maxNodes = MAX_GRAPH_NODES): GraphPayload {
  const now = Date.now();
  const nodes = listNodes(db, { limit: maxNodes });
  const ids = new Set(nodes.map((n) => n.id));
  const links: GraphLinkView[] = [];
  for (const edge of listEdges(db, Math.max(500, maxNodes * 4))) {
    if (!ids.has(edge.fromId) || !ids.has(edge.toId)) continue;
    links.push({ source: edge.fromId, target: edge.toId, relation: edge.relation, weight: edge.weight });
  }
  const s = stats(db, dbPath);
  return {
    generatedAt: now,
    nodes: nodes.map((n) => {
      const preview = truncate(n.body, PREVIEW_CHARS);
      return {
        id: n.id,
        kind: n.kind,
        scope: n.scope,
        title: n.title,
        strength: strength(n, now),
        accessCount: n.accessCount,
        createdAt: n.createdAt,
        updatedAt: n.updatedAt,
        lastAccessAt: n.lastAccessAt,
        sessionId: n.sessionId,
        turnSeq: n.turnSeq,
        source: n.source,
        preview: preview.text,
      };
    }),
    links,
    stats: {
      nodes: s.nodes,
      edges: s.edges,
      byKind: { ...s.byKind },
      byScope: { ...s.byScope },
      turns: s.turns,
      archivedTokens: s.archivedTokens,
      dbBytes: s.dbBytes,
      vectors: vectorStats(db),
      byRelation: countEdgesByRelation(db),
    },
  };
}

/** Full detail for one node, or null when the id does not exist. */
export function nodeDetail(db: Db, id: string): NodeDetailView | null {
  const n = getNode(db, id);
  if (!n) return null;
  const body = truncate(n.body, DETAIL_BODY_CHARS);
  const preview = truncate(n.body, PREVIEW_CHARS);
  return {
    id: n.id,
    kind: n.kind,
    scope: n.scope,
    title: n.title,
    strength: strength(n),
    accessCount: n.accessCount,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    lastAccessAt: n.lastAccessAt,
    sessionId: n.sessionId,
    turnSeq: n.turnSeq,
    source: n.source,
    preview: preview.text,
    body: body.text,
    truncated: body.truncated,
    derivedFrom: n.derivedFrom,
  };
}