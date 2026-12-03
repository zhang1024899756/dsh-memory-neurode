import { countEdgesByRelation, getNode, listEdges, listNodes, stats, strength } from "./store.js";
import { vectorStats } from "./vectors.js";
/** Body preview carried inline in the graph payload (tooltips, list rows). */
export const PREVIEW_CHARS = 160;
/** Hard cap on the full body returned by the detail route. */
export const DETAIL_BODY_CHARS = 20000;
/** Safety cap so a huge hot layer cannot produce an unbounded payload. */
export const MAX_GRAPH_NODES = 5000;
export function truncate(text, max) {
    if (text.length <= max)
        return { text, truncated: false };
    return { text: `${text.slice(0, max)}…`, truncated: true };
}
/**
 * Snapshot the whole hot layer as a JSON-safe graph payload.
 *
 * Links whose endpoint vanished (e.g. a GC'd node) are dropped so the client
 * never receives a dangling reference.
 */
export function buildGraph(db, dbPath, maxNodes = MAX_GRAPH_NODES) {
    const now = Date.now();
    const nodes = listNodes(db, { limit: maxNodes });
    const ids = new Set(nodes.map((n) => n.id));
    const links = [];
    for (const edge of listEdges(db, Math.max(500, maxNodes * 4))) {
        if (!ids.has(edge.fromId) || !ids.has(edge.toId))
            continue;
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
export function nodeDetail(db, id) {
    const n = getNode(db, id);
    if (!n)
        return null;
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
