/**
 * dsh-memory-neurode — storage operations.
 *
 * Two retrieval paths coexist here because of one measured fact: SQLite's
 * trigram tokenizer cannot match queries shorter than three characters, and
 * two-character Chinese words are extremely common in real recall ("记忆",
 * "配置"). So FTS is the primary path and LIKE is the guaranteed fallback.
 */
import { createRequire } from "node:module";
import { contentHash, indexTerms, makeId, nowMs, reindexTerms, unindexTerms, withTransaction } from "./db.js";
import { isCjkToken, questionContentLength } from "./text.js";
import { cleanDigest, needsDigest, splitTurnBody } from "./summarize.js";
const COLUMN_NAMES = [
    "rowid",
    "id",
    "scope",
    "kind",
    "title",
    "body",
    "source",
    "session_id",
    "turn_seq",
    "created_at",
    "updated_at",
    "access_count",
    "last_access_at",
    "digest",
    "digest_of",
    "derived_from",
    "parent_id",
];
const COLUMNS = COLUMN_NAMES.join(", ");
function toNode(r) {
    // A digest describes the exact body it was written from. If the body has
    // changed since, the digest is a summary of text that no longer exists —
    // reporting it as absent is what makes every reader (injection, listing,
    // re-distillation) agree without each of them re-implementing the check.
    const fresh = r.digest !== null && r.digest_of !== null && r.digest_of === contentHash(r.body);
    return {
        id: r.id,
        scope: r.scope,
        kind: r.kind,
        title: r.title,
        body: r.body,
        source: r.source,
        sessionId: r.session_id,
        turnSeq: r.turn_seq,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        accessCount: r.access_count,
        lastAccessAt: r.last_access_at,
        digest: fresh ? r.digest : null,
        digestOf: fresh ? r.digest_of : null,
        derivedFrom: r.derived_from ?? null,
        parentId: r.parent_id ?? null,
    };
}
/** Insert or refresh by content-derived id, so repeated capture does not duplicate. */
export function putNode(db, input) {
    const ts = nowMs();
    const id = makeId(input.scope, input.kind, input.title);
    const existing = db.prepare(`SELECT ${COLUMNS} FROM nodes WHERE id = ?`).get(id);
    if (existing) {
        const previous = existing;
        const nextBody = input.body ?? existing.body;
        const nextSource = input.source ?? existing.source;
        // One transaction around the three writes that must agree: the revision
        // snapshot, the row itself, and the term index. A crash between them would
        // leave an index that points at text the row no longer has.
        withTransaction(db, () => {
            // The id is content-addressed (scope+kind+title), so "rewriting a memory"
            // lands here as an UPDATE of the same row. This is the only moment the
            // previous wording is still readable — after the UPDATE it is gone.
            if (nextBody !== previous.body || nextSource !== previous.source) {
                recordRevision(db, previous, ts);
            }
            db.prepare(`UPDATE nodes SET body = ?, source = ?, updated_at = ?,
           session_id = COALESCE(?, session_id), turn_seq = COALESCE(?, turn_seq)
         WHERE id = ?`).run(nextBody, nextSource, ts, input.sessionId ?? null, input.turnSeq ?? null, id);
            // The title is part of the id, so it cannot change on an update: only the
            // body's index document can go stale. A source-only edit leaves the text
            // alone and must not pay for a rebuild.
            if (nextBody !== previous.body) {
                reindexTerms(db, previous.rowid, { title: previous.title, body: previous.body }, { title: previous.title, body: nextBody });
            }
        });
        return getNode(db, id);
    }
    const nextBody = input.body ?? "";
    withTransaction(db, () => {
        const info = db
            .prepare(`INSERT INTO nodes (id, scope, kind, title, body, source, session_id, turn_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, input.scope, input.kind, input.title, nextBody, input.source ?? "manual", input.sessionId ?? null, input.turnSeq ?? null, ts, ts);
        indexTerms(db, Number(info.lastInsertRowid), input.title, nextBody);
    });
    return getNode(db, id);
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
export function rewriteNode(db, id, patch) {
    const existing = db.prepare(`SELECT ${COLUMNS} FROM nodes WHERE id = ?`).get(id);
    if (!existing)
        return null;
    const nextBody = patch.body ?? existing.body;
    const nextSource = patch.source ?? existing.source;
    // History records changes, not writes. Re-stating the same wording is a
    // no-op, exactly as in putNode, so repeated calls cannot pad the audit trail.
    if (nextBody === existing.body && nextSource === existing.source) {
        return { node: getNode(db, id), changed: false, previousBody: null };
    }
    const ts = nowMs();
    withTransaction(db, () => {
        recordRevision(db, existing, ts);
        db.prepare(`UPDATE nodes SET body = ?, source = ?, updated_at = ?, digest = NULL, digest_of = NULL
       WHERE id = ?`).run(nextBody, nextSource, ts, id);
        if (nextBody !== existing.body) {
            reindexTerms(db, existing.rowid, { title: existing.title, body: existing.body }, { title: existing.title, body: nextBody });
        }
    });
    return { node: getNode(db, id), changed: true, previousBody: existing.body };
}
/** Stable per-ref id, so re-importing a file replaces it instead of copying it. */
export function documentId(ref) {
    return `doc:${contentHash(ref)}`;
}
function insertNodeWithId(db, input) {
    const ts = nowMs();
    const info = db
        .prepare(`INSERT INTO nodes (id, scope, kind, title, body, source, parent_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.id, input.scope, input.kind, input.title, input.body, input.source, input.parentId ?? null, ts, ts);
    indexTerms(db, Number(info.lastInsertRowid), input.title, input.body);
    return getNode(db, input.id);
}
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
export function importDocument(db, input) {
    const id = documentId(input.source.ref);
    const existed = getNode(db, id) !== null;
    if (existed) {
        // A 32-bit hash names a document; it does not prove identity. If a
        // different path lands on the same id, treating it as "the same document,
        // changed" would delete that other file's row and every one of its chunks
        // without a word. Refuse, and say which path already owns the id.
        const previous = documentSource(db, id);
        if (previous && previous.ref !== input.source.ref) {
            throw new Error(`document id collision: ${input.source.ref} maps to the same id as ${previous.ref}. ` +
                `Rename one of the files (ids are a 32-bit hash of the path).`);
        }
    }
    let node = null;
    const chunks = [];
    withTransaction(db, () => {
        if (existed)
            deleteNode(db, id);
        node = insertNodeWithId(db, {
            id,
            scope: input.scope,
            kind: "doc",
            title: input.title,
            body: input.body,
            source: input.source.kind,
        });
        db.prepare(`INSERT INTO doc_source (node_id, kind, ref, mime, content_hash, bytes, imported_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, input.source.kind, input.source.ref, input.source.mime ?? null, input.source.hash ?? null, Math.max(0, Math.trunc(input.source.bytes ?? 0)), nowMs());
        input.chunks.forEach((text, index) => {
            chunks.push(insertNodeWithId(db, {
                id: `${id}:${index}`,
                scope: input.scope,
                kind: "chunk",
                title: `${input.title} · 第 ${index + 1} 段`,
                body: text,
                source: input.source.kind,
                parentId: id,
            }));
        });
    });
    return { node: node, chunks, replaced: existed };
}
/** The file/URL a document came from, or null when the id is not a document. */
export function documentSource(db, id) {
    const row = db
        .prepare("SELECT kind, ref, mime, content_hash, bytes, imported_at FROM doc_source WHERE node_id = ?")
        .get(id);
    return row
        ? { kind: row.kind, ref: row.ref, mime: row.mime, hash: row.content_hash, bytes: row.bytes, importedAt: row.imported_at }
        : null;
}
/** A document's pieces, in reading order. */
export function chunksOf(db, docId) {
    const rows = db
        .prepare(`SELECT ${COLUMNS} FROM nodes WHERE parent_id = ? ORDER BY rowid ASC`)
        .all(docId);
    return rows.map(toNode);
}
const REVISION_COLUMNS = `rev_id, node_id, title, body, source, scope, kind,
  created_at, updated_at, replaced_at, access_count`;
function toRevision(r) {
    return {
        revId: r.rev_id,
        nodeId: r.node_id,
        title: r.title,
        body: r.body,
        source: r.source,
        scope: r.scope,
        kind: r.kind,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        replacedAt: r.replaced_at,
        accessCount: r.access_count,
    };
}
/** Save the wording that `putNode` is about to overwrite. */
function recordRevision(db, previous, replacedAt) {
    db.prepare(`INSERT INTO node_revisions (node_id, title, body, source, scope, kind,
       created_at, updated_at, replaced_at, access_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(previous.id, previous.title, previous.body, previous.source, previous.scope, previous.kind, previous.created_at, previous.updated_at, replacedAt, previous.access_count);
}
/**
 * Prior wordings of one memory, newest first.
 *
 * Reading this does not restore anything. Rolling back is `putNode` with an
 * old body — deliberately, because a rollback is itself a rewrite and must
 * leave its own revision behind: the audit trail must never rewrite itself.
 */
export function revisionsOf(db, nodeId, limit = 20) {
    const cap = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.trunc(limit))) : 20;
    const rows = db
        .prepare(`SELECT ${REVISION_COLUMNS} FROM node_revisions
       WHERE node_id = ? ORDER BY replaced_at DESC, rev_id DESC LIMIT ?`)
        .all(nodeId, cap);
    return rows.map(toRevision);
}
export function getNode(db, id) {
    const r = db.prepare(`SELECT ${COLUMNS} FROM nodes WHERE id = ?`).get(id);
    return r ? toNode(r) : null;
}
export function deleteNode(db, id) {
    // One transaction around the whole tree: a document's chunks are committed
    // together or not at all. Without this an interrupt halfway through a
    // 2000-chunk document leaves the chunks deleted, the container intact and
    // doc_source still reporting "N 段" — a document with an overview and no
    // content.
    //
    // The recursion opens its own withTransaction; that sees the outer one and
    // joins it (see db.ts), so nesting costs nothing.
    withTransaction(db, () => {
        // A document owns its chunks. Deleting the container alone would leave
        // fragments that recall can still find but nothing explains.
        const children = db.prepare("SELECT id FROM nodes WHERE parent_id = ?").all(id);
        for (const child of children)
            deleteNode(db, child.id);
        // A contentless index can only drop a row by replaying its documents, so
        // the text has to be read before the row that owns it is deleted.
        const row = db.prepare("SELECT rowid, title, body FROM nodes WHERE id = ?").get(id);
        if (row)
            unindexTerms(db, row.rowid, row.title, row.body);
        db.prepare("DELETE FROM edges WHERE from_id = ? OR to_id = ?").run(id, id);
        db.prepare("DELETE FROM nodes WHERE id = ?").run(id);
    });
}
export function addEdge(db, fromId, toId, relation = "related", weight = 1, options = {}) {
    if (fromId === toId)
        return;
    const onConflict = options.accumulate
        ? "DO UPDATE SET weight = weight + excluded.weight"
        : "DO UPDATE SET weight = excluded.weight";
    db.prepare(`INSERT INTO edges (from_id, to_id, relation, weight, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(from_id, to_id, relation) ${onConflict}`).run(fromId, toId, relation, weight, nowMs());
}
export function neighbours(db, ids, depth = 1) {
    if (depth <= 0 || ids.length === 0)
        return [];
    const seen = new Set(ids);
    const out = [];
    let frontier = [...ids];
    for (let hop = 1; hop <= depth; hop++) {
        if (frontier.length === 0)
            break;
        const placeholders = frontier.map(() => "?").join(",");
        const rows = db
            .prepare(`SELECT from_id, to_id FROM edges
         WHERE from_id IN (${placeholders}) OR to_id IN (${placeholders})`)
            .all(...frontier, ...frontier);
        const next = [];
        for (const r of rows) {
            for (const id of [r.from_id, r.to_id]) {
                if (seen.has(id))
                    continue;
                seen.add(id);
                out.push({ id, hop });
                next.push(id);
            }
        }
        frontier = next;
    }
    return out;
}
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
export function strength(node, now = nowMs()) {
    const base = 1 + Math.log1p(Math.max(0, node.accessCount));
    const anchor = node.lastAccessAt ?? node.createdAt;
    const days = Math.max(0, (now - anchor) / 86_400_000);
    return base / (1 + days / 7);
}
/**
 * Hebbian reinforcement — "neurons that fire together, wire together".
 *
 * Called after a recall that returned more than one node. Every unordered pair
 * of co-recalled nodes gains (or strengthens) an edge, capped so a wide recall
 * cannot manufacture k^2 edges of noise.
 *
 * This is what makes the graph plastic: without it, edges are frozen at
 * creation time and the topology never reflects how the memory is actually
 * used.
 */
/**
 * The strongest existing synapse between two nodes, in either direction.
 *
 * A biological pair of neurons has one connection strength, not one per
 * semantic label. When two memories are already linked ("A relates_to B",
 * "A fixes B"), co-activation must strengthen that existing synapse rather
 * than laying a second parallel one — otherwise expansion sees two half-strength
 * edges and the reinforcement has no visible effect at all.
 */
function strongestLink(db, a, b) {
    const row = db
        .prepare(`SELECT from_id, to_id, relation FROM edges
       WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)
       ORDER BY weight DESC, created_at ASC LIMIT 1`)
        .get(a, b, b, a);
    return row ? { fromId: row.from_id, toId: row.to_id, relation: row.relation } : null;
}
export function reinforceCoactivation(db, ids, options = {}) {
    const relation = options.relation ?? "coactivated";
    const limit = Math.max(2, options.maxNodes ?? 8);
    const weight = options.weight ?? 1;
    const uniq = [];
    for (const id of ids) {
        if (!uniq.includes(id))
            uniq.push(id);
        if (uniq.length >= limit)
            break;
    }
    if (uniq.length < 2)
        return 0;
    let wired = 0;
    for (let i = 0; i < uniq.length; i++) {
        for (let j = i + 1; j < uniq.length; j++) {
            const a = uniq[i];
            const b = uniq[j];
            // Strengthen the connection that already exists; only create a fresh
            // coactivated edge when the pair has never been linked before.
            const link = strongestLink(db, a, b);
            if (link) {
                addEdge(db, link.fromId, link.toId, link.relation, weight, { accumulate: true });
            }
            else {
                addEdge(db, a, b, relation, weight, { accumulate: true });
            }
            wired++;
        }
    }
    return wired;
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
export function spread(db, seeds, options = {}) {
    const depth = Math.max(0, options.depth ?? 1);
    if (depth === 0 || seeds.length === 0)
        return [];
    const decay = Math.min(1, Math.max(0.01, options.decay ?? 0.5));
    const best = new Map();
    for (const s of seeds)
        best.set(s.id, { id: s.id, hop: 0, score: s.score });
    let frontier = seeds.map((s) => s.id);
    for (let hop = 1; hop <= depth; hop++) {
        if (frontier.length === 0)
            break;
        const placeholders = frontier.map(() => "?").join(",");
        const rows = db
            .prepare(`SELECT from_id, to_id, weight, relation FROM edges
         WHERE from_id IN (${placeholders}) OR to_id IN (${placeholders})`)
            .all(...frontier, ...frontier);
        const frontierSet = new Set(frontier);
        const hopHits = new Map();
        for (const r of rows) {
            for (const [parentId, childId] of [
                [r.from_id, r.to_id],
                [r.to_id, r.from_id],
            ]) {
                if (!frontierSet.has(parentId))
                    continue;
                const parentHit = best.get(parentId);
                if (!parentHit)
                    continue;
                // Apply decay once per hop. The parent score already carries every
                // earlier hop's decay, so multiplying by decay^hop here would make the
                // attenuation quadratic in depth (0.5 -> 0.125 instead of 0.5 -> 0.25).
                const sc = parentHit.score * Math.max(0.01, r.weight) * decay;
                if (!Number.isFinite(sc) || sc <= 0)
                    continue;
                if (sc > (hopHits.get(childId)?.score ?? 0))
                    hopHits.set(childId, { score: sc, relation: r.relation });
            }
        }
        const next = [];
        for (const [id, hit] of hopHits) {
            const cur = best.get(id);
            if (cur && cur.score >= hit.score)
                continue;
            best.set(id, { id, hop, score: hit.score, relation: hit.relation });
            next.push(id);
        }
        frontier = next;
    }
    return [...best.values()].filter((h) => h.hop > 0);
}
/**
 * Split a query into matchable tokens. Whitespace and common punctuation are
 * separators; a CJK run without separators stays whole. True CJK word
 * segmentation (which needs a dictionary) is deliberately out of scope for
 * v0.1 — the token boundary problem is far smaller than the multi-word query
 * matches-nothing failure this fixes.
 */
/**
 * Query tokens.
 *
 * THE BUG THIS REPLACES
 * ---------------------
 * This used to split only on spaces and punctuation, which turns a Chinese
 * question into ONE token, and ftsToken() then wraps a token in quotes, which
 * makes it an FTS5 PHRASE. The index is `tokenize='trigram'` (src/db.ts), so a
 * phrase requires its 3-grams to appear consecutively and in order:
 *
 *     query   记忆注入的上下文质量和token消耗
 *     stored  记忆注入上下文的质量和token消耗
 *
 * differs by one 的 and therefore matched NOTHING. Measured on a 20-probe set:
 * the whole-phrase form returned zero lexical hits for every Chinese question,
 * which is why lexical recall looked dead and the semantic path ended up
 * carrying every answer (and every piece of noise) alone.
 *
 * THE REPAIR
 * ----------
 * Cut CJK runs into overlapping 3-grams — the same unit the index stores —
 * and OR them together. Latin identifiers and digits stay whole: as a phrase
 * "cordis" is strong evidence, while "cor" would also match "correct". Runs
 * shorter than 3 survive as-is and are served by the LIKE fallback, because
 * the trigram tokenizer cannot match them at all.
 *
 * Measured effect of the expansion: 8/8 relevant probes now find lexical
 * evidence where 0/8 did before, with median coverage 0.42 for relevant
 * against 0.17 (grey: same field, corpus has no answer) and 0.11 (off-topic).
 * Coverage is a RANKING signal, not a relevance verdict — see
 * lexicalAnchorFloor in recall.ts for how it is used.
 */
function tokenize(q) {
    const text = String(q);
    const out = [];
    for (const match of text.toLowerCase().matchAll(/[a-z0-9][a-z0-9_.-]{1,}/g)) {
        out.push(match[0]);
    }
    for (const run of text.match(/[\p{Script=Han}]+/gu) ?? []) {
        if (run.length < 3) {
            out.push(run);
            continue;
        }
        for (let i = 0; i + 3 <= run.length; i++)
            out.push(run.slice(i, i + 3));
    }
    return [...new Set(out)];
}
/** Escape a single token for an FTS5 string literal. Tokens carry no quotes. */
function ftsToken(q) {
    return `"${q}"`;
}
function likePattern(q) {
    return `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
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
export function search(db, query, options = {}) {
    const limit = options.limit ?? 10;
    const tokens = tokenize(query);
    if (tokens.length === 0)
        return [];
    const scopeFilter = options.scopes?.length
        ? `AND nodes.scope IN (${options.scopes.map(() => "?").join(",")})`
        : "";
    const kindFilter = options.kinds?.length
        ? `AND nodes.kind IN (${options.kinds.map(() => "?").join(",")})`
        : "";
    const scopeArgs = options.scopes ?? [];
    const kindArgs = options.kinds ?? [];
    const acc = new Map();
    const bucket = (r) => {
        let e = acc.get(r.id);
        if (!e) {
            e = { node: toNode(r), title: new Set(), body: new Set() };
            acc.set(r.id, e);
        }
        return e;
    };
    /** FTS reports the document only, so the field has to be re-derived. */
    const record = (r, token) => {
        const e = bucket(r);
        const lower = token.toLowerCase();
        if (r.title.toLowerCase().includes(lower))
            e.title.add(token);
        else if (r.body.toLowerCase().includes(lower))
            e.body.add(token);
    };
    const ftsTokens = options.alwaysLike ? [] : tokens.filter((t) => t.length >= 3);
    // The bigram index answers two-character Han tokens, and only those: it
    // stores bigrams, so a Latin token still needs its substring semantics
    // from LIKE.
    const termTokens = tokens.filter((t) => t.length === 2 && isCjkToken(t));
    const likeTokens = tokens.filter((t) => !termTokens.includes(t) && (options.alwaysLike || t.length < 3));
    if (ftsTokens.length > 0) {
        try {
            const expr = ftsTokens.map(ftsToken).join(" OR ");
            const rows = db
                .prepare(`SELECT ${COLUMNS} FROM nodes_fts JOIN nodes ON nodes.rowid = nodes_fts.rowid
           WHERE nodes_fts MATCH ? ${scopeFilter} ${kindFilter} LIMIT ?`)
                .all(expr, ...scopeArgs, ...kindArgs, limit * 4);
            // MATCH reports the document, not which phrases it satisfied; coverage
            // needs per-token attribution, so it is re-derived from the text.
            for (const r of rows)
                for (const token of ftsTokens)
                    record(r, token);
        }
        catch {
            /* malformed FTS expression — every token falls through to LIKE */
            likeTokens.push(...ftsTokens);
        }
    }
    // Each term is asked about separately, once per column, because MATCH says
    // *that* a row matched, not which of the queried terms inside it did — and
    // coverage scoring needs the attribution. Two terms across two columns is
    // four index seeks at a few microseconds each, far cheaper than re-reading
    // the stored text to re-derive what the index already knows.
    for (const token of termTokens) {
        const literal = `"${token.replace(/"/g, '""')}"`;
        for (const field of ["title", "body"]) {
            const column = field === "title" ? "title_terms" : "body_terms";
            const rows = db
                .prepare(`SELECT ${COLUMNS} FROM nodes
           WHERE nodes.rowid IN (SELECT rowid FROM node_terms WHERE node_terms MATCH ?)
           ${scopeFilter} ${kindFilter}
           ORDER BY nodes.access_count DESC, nodes.updated_at DESC
           LIMIT ?`)
                .all(`${column}:${literal}`, ...scopeArgs, ...kindArgs, limit * 10);
            for (const r of rows)
                bucket(r)[field].add(token);
        }
    }
    for (const token of likeTokens) {
        const pat = likePattern(token);
        const rows = db
            .prepare(`SELECT ${COLUMNS} FROM nodes
         WHERE (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')
         ${scopeFilter} ${kindFilter}
         ORDER BY updated_at DESC LIMIT ?`)
            .all(pat, pat, ...scopeArgs, ...kindArgs, limit);
        for (const r of rows)
            record(r, token);
    }
    // Coverage of the query's tokens, title-weighted, normalized to [0, 1].
    const total = tokens.length;
    const out = [];
    for (const e of acc.values()) {
        const weight = e.title.size + e.body.size * 0.5;
        // via marks hit strength, not engine: title hit = strong ("fts"),
        // body-only = weak ("like"). recall() only branches on graph/recent.
        out.push({ node: e.node, score: weight / total, via: e.title.size > 0 ? "fts" : "like" });
    }
    out.sort((a, b) => b.score - a.score || a.node.createdAt - b.node.createdAt);
    return out.slice(0, limit);
}
/**
 * Newest nodes, used to give a session some footing before any query exists.
 *
 * Empty scopes means "all scopes", matching search()'s convention that an
 * absent filter is no filter at all — otherwise an unfiltered recall fallback
 * would have nothing to stand on.
 */
export function recent(db, scopes, limit = 5) {
    const scopeFilter = scopes.length ? `WHERE scope IN (${scopes.map(() => "?").join(",")})` : "";
    const rows = db
        .prepare(`SELECT ${COLUMNS} FROM nodes ${scopeFilter} ORDER BY updated_at DESC LIMIT ?`)
        .all(...scopes, limit);
    return rows.map((r) => ({ node: toNode(r), score: 0.2, via: "recent" }));
}
export function touch(db, ids) {
    if (ids.length === 0)
        return;
    const ts = nowMs();
    const stmt = db.prepare("UPDATE nodes SET access_count = access_count + 1, last_access_at = ? WHERE id = ?");
    for (const id of ids)
        stmt.run(ts, id);
}
export function listEdges(db, limit = 500) {
    const rows = db
        .prepare("SELECT from_id, to_id, relation, weight, created_at FROM edges ORDER BY created_at DESC LIMIT ?")
        .all(limit);
    return rows.map((r) => ({
        fromId: r.from_id,
        toId: r.to_id,
        relation: r.relation,
        weight: r.weight,
        createdAt: r.created_at,
    }));
}
/**
 * The strongest synapse between two nodes, whichever direction it runs in, or
 * null when they are not connected at all.
 *
 * Used by the semantic builder to avoid laying a second edge beside one the
 * graph already has: a pair that already co-activated is *more* connected than
 * an inferred similarity, so the inference adds nothing but clutter.
 */
export function edgeBetween(db, a, b) {
    const row = db
        .prepare(`SELECT relation, weight FROM edges
       WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)
       ORDER BY weight DESC, created_at ASC LIMIT 1`)
        .get(a, b, b, a);
    return row ? { relation: row.relation, weight: row.weight } : null;
}
/** Edge counts per relation — the viewer's "how much of this graph is inferred?" stat. */
export function countEdgesByRelation(db) {
    const out = {};
    for (const row of db
        .prepare("SELECT relation, count(*) c FROM edges GROUP BY relation")
        .all()) {
        out[row.relation] = row.c;
    }
    return out;
}
/**
 * Delete the edges of one relation whose weight never rose above `maxWeight`.
 *
 * This is how the semantic layer is rebuilt without destroying what the graph
 * learned: a semantic edge that Hebbian reinforcement has pushed past the
 * builder's own ceiling is no longer an inference — it has been confirmed by
 * actual co-activation — so it is left alone and simply stops being managed by
 * the inference pass.
 */
export function deleteWeakEdges(db, relation, maxWeight) {
    const info = db.prepare("DELETE FROM edges WHERE relation = ? AND weight <= ?").run(relation, maxWeight);
    return Number(info.changes ?? 0);
}
/**
 * Enumerate nodes, newest first. Both filters are optional and additive — an
 * absent filter is no filter at all, matching search()/recent(). This is the
 * read path distill() walks to promote hot-layer knowledge to human-readable
 * Markdown.
 */
export function listNodes(db, options = {}) {
    const where = [];
    const args = [];
    if (options.kinds?.length) {
        where.push(`kind IN (${options.kinds.map(() => "?").join(",")})`);
        args.push(...options.kinds);
    }
    if (options.scopes?.length) {
        where.push(`scope IN (${options.scopes.map(() => "?").join(",")})`);
        args.push(...options.scopes);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    let sql = `SELECT ${COLUMNS} FROM nodes ${clause} ORDER BY updated_at DESC`;
    if (options.limit !== undefined) {
        sql += " LIMIT ?";
        args.push(options.limit);
    }
    const rows = db.prepare(sql).all(...args);
    return rows.map(toNode);
}
export function stats(db, dbPath) {
    const nodes = db.prepare("SELECT count(*) c FROM nodes").get().c;
    const edges = db.prepare("SELECT count(*) c FROM edges").get().c;
    const byKind = {};
    for (const r of db.prepare("SELECT kind, count(*) c FROM nodes GROUP BY kind").all()) {
        byKind[r.kind] = r.c;
    }
    const byScope = {};
    for (const r of db.prepare("SELECT scope, count(*) c FROM nodes GROUP BY scope").all()) {
        byScope[r.scope] = r.c;
    }
    const turnRow = db.prepare("SELECT count(*) c, COALESCE(SUM(archived_tokens),0) t FROM turn_log").get();
    const readRow = db
        .prepare(`SELECT COUNT(DISTINCT inject_id) p, COUNT(*) e, COALESCE(SUM(chars),0) c FROM turn_reads`)
        .get();
    let dbBytes = 0;
    try {
        const dbMod = createRequire(import.meta.url)("node:fs");
        dbBytes = dbMod.statSync(dbPath).size;
    }
    catch {
        /* file may not exist yet */
    }
    return {
        nodes,
        edges,
        byKind,
        byScope,
        turns: turnRow.c,
        archivedTokens: turnRow.t,
        reads: {
            passes: readRow.p,
            entries: readRow.e,
            chars: readRow.c,
            charsPerPass: readRow.p > 0 ? Math.round(readRow.c / readRow.p) : 0,
        },
        dbBytes,
    };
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
export function recordReads(db, sessionId, entries) {
    if (entries.length === 0)
        return 0;
    const sid = sessionId ?? "";
    const ts = nowMs();
    return withTransaction(db, () => {
        const injectId = db.prepare("SELECT COALESCE(MAX(inject_id), 0) + 1 AS n FROM turn_reads").get().n;
        const seq = db.prepare("SELECT COALESCE(MAX(read_seq), 0) + 1 AS n FROM turn_reads WHERE session_id = ?").get(sid).n;
        const insert = db.prepare(`INSERT OR IGNORE INTO turn_reads (inject_id, session_id, read_seq, node_id, rank, chars, at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`);
        for (const entry of entries) {
            insert.run(injectId, sid, seq, entry.nodeId, entry.rank, entry.chars, ts);
        }
        return injectId;
    });
}
/**
 * Aggregate the ledger.
 *
 * `charsPerRead` is the headline: it is what rises when the block budget is
 * loosened and falls when the write-side gate gets stricter, independent of
 * how many turns happened. Raw totals move with usage and say little.
 */
export function readStats(db, sessionId, limit = 10) {
    const cap = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.trunc(limit))) : 10;
    const where = sessionId === undefined ? "" : "WHERE session_id = ?";
    const args = sessionId === undefined ? [] : [sessionId];
    const totals = db
        .prepare(`SELECT COUNT(DISTINCT inject_id) reads, COUNT(*) entries, COALESCE(SUM(chars), 0) chars
       FROM turn_reads ${where}`)
        .get(...args);
    const topNodes = db
        .prepare(`SELECT node_id, COUNT(*) times FROM turn_reads ${where}
       GROUP BY node_id ORDER BY times DESC, node_id LIMIT ?`)
        .all(...args, cap);
    const recent = db
        .prepare(`SELECT inject_id id, MIN(read_seq) seq, COUNT(*) entries, SUM(chars) chars, MAX(at) at
       FROM turn_reads ${where}
       GROUP BY inject_id ORDER BY at DESC, inject_id DESC LIMIT ?`)
        .all(...args, cap);
    return {
        reads: totals.reads,
        entries: totals.entries,
        chars: totals.chars,
        charsPerRead: totals.reads > 0 ? Math.round(totals.chars / totals.reads) : 0,
        topNodes: topNodes.map((r) => ({
            id: r.node_id,
            // A memory deleted after it was injected still belongs in the ledger; the
            // id stays and the title falls back to the id rather than vanishing.
            title: db.prepare("SELECT title FROM nodes WHERE id = ?").get(r.node_id)
                ?.title ?? r.node_id,
            times: r.times,
        })),
        recent,
    };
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
export function skillSources(db, options = {}) {
    const minTimes = Math.max(1, Math.trunc(options.minTimes ?? 3));
    const minSessions = Math.max(1, Math.trunc(options.minSessions ?? 2));
    const cap = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 5)));
    // A failed extraction is retried, but not immediately. A call that failed on
    // an oversized prompt fails the same way every time, so an unthrottled retry
    // bills a guaranteed failure on every maintenance run. The ledger remembers
    // the failure; this is the cooldown between attempts.
    const retryFloor = Date.now() - Math.max(0, options.retryAfterMs ?? 24 * 3_600_000);
    const rows = db
        .prepare(`SELECT r.node_id AS id, COUNT(*) AS times,
              COUNT(DISTINCT r.session_id) AS sessions, COALESCE(SUM(r.chars), 0) AS chars
       FROM turn_reads r
       JOIN nodes n ON n.id = r.node_id
       WHERE n.kind = 'turn'
         AND NOT EXISTS (
           SELECT 1 FROM skill_scan s
           WHERE s.turn_id = r.node_id
             AND (s.outcome != 'failed' OR s.scanned_at > ?)
         )
       GROUP BY r.node_id
       HAVING times >= ? AND sessions >= ?
       ORDER BY sessions DESC, times DESC, chars DESC
       LIMIT ?`)
        .all(retryFloor, minTimes, minSessions, cap);
    const out = [];
    for (const row of rows) {
        const node = getNode(db, row.id);
        if (!node)
            continue;
        out.push({
            id: node.id,
            title: node.title,
            body: node.body,
            scope: node.scope,
            times: row.times,
            sessions: row.sessions,
            chars: row.chars,
        });
    }
    return out;
}
/** Remember what a sweep decided about one turn, so no sweep asks twice. */
export function recordSkillScan(db, turnId, outcome, skillId = null) {
    db.prepare(`INSERT INTO skill_scan (turn_id, scanned_at, outcome, skill_id) VALUES (?, ?, ?, ?)
     ON CONFLICT(turn_id) DO UPDATE SET
       scanned_at = excluded.scanned_at,
       outcome = excluded.outcome,
       skill_id = excluded.skill_id`).run(turnId, nowMs(), outcome, skillId);
}
/** Point a node at the turn it was distilled from. */
export function setDerivedFrom(db, id, turnId) {
    db.prepare("UPDATE nodes SET derived_from = ? WHERE id = ?").run(turnId, id);
}
// ─── turn distillation ───────────────────────────────────────────────────────
/**
 * Store a digest for a turn.
 *
 * `digestOf` records the body hash so a later rewrite invalidates the digest
 * instead of leaving a summary of text that no longer exists. Passing null
 * clears both, which is how a "NONE" answer is recorded.
 */
export function setDigest(db, id, digest, body) {
    db.prepare("UPDATE nodes SET digest = ?, digest_of = ? WHERE id = ?").run(digest, digest === null ? null : contentHash(body), id);
}
/** Turns that would benefit from a digest and do not have a current one. */
export function nodesNeedingDigest(db, limit = 10, minChars) {
    const cap = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.trunc(limit))) : 10;
    // Over-read a little: some candidates are filtered out below, and asking for
    // exactly `cap` would return fewer than asked for whenever any are dropped.
    const rows = db
        .prepare(`SELECT ${COLUMNS} FROM nodes
       WHERE kind = 'turn' AND length(body) >= ?
       ORDER BY created_at DESC LIMIT ?`)
        .all(minChars ?? 0, cap * 4);
    return rows.map(toNode).filter((n) => needsDigest(n, minChars)).slice(0, cap);
}
/**
 * Distil one turn.
 *
 * Split out so the capture path can distil exactly the turn it just archived
 * instead of asking for "the newest N" and hoping the ordering was right.
 */
export async function distillTurn(db, summarizer, node, signal) {
    if (!needsDigest(node))
        return { outcome: "skipped", saved: 0 };
    try {
        const raw = await summarizer.summarize(splitTurnBody(node.body), signal);
        const digest = cleanDigest(raw);
        if (!digest) {
            // Empty string is the durable "attempted, nothing worth keeping" state;
            // without it every pass would spend the same call again.
            setDigest(db, node.id, "", node.body);
            return { outcome: "skipped", saved: 0 };
        }
        setDigest(db, node.id, digest, node.body);
        return { outcome: "distilled", saved: Math.max(0, node.body.length - digest.length) };
    }
    catch (error) {
        return { outcome: "failed", saved: 0, error };
    }
}
/**
 * Distil turns into digests, one model call each.
 *
 * Sequential on purpose: a burst of parallel calls is not worth the provider
 * rate-limit handling, and this runs off the hot path. Every failure mode is
 * "keep the full turn", never "drop the memory" — see src/summarize.ts for why
 * that boundary is not negotiable.
 */
export async function distillTurns(db, summarizer, options = {}) {
    const nodes = nodesNeedingDigest(db, options.limit ?? 10, options.minChars);
    const result = { distilled: 0, skipped: 0, failed: 0, charsSaved: 0 };
    for (const node of nodes) {
        if (options.signal?.aborted)
            break;
        const one = await distillTurn(db, summarizer, node, options.signal);
        if (one.outcome === "distilled") {
            result.distilled++;
            result.charsSaved += one.saved;
        }
        else if (one.outcome === "skipped") {
            result.skipped++;
        }
        else {
            result.failed++;
            options.onError?.(one.error, node);
        }
    }
    return result;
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
export function gc(db, options = {}) {
    const retentionDays = options.retentionDays ?? 0;
    const floor = options.strengthFloor ?? 0;
    // Turns may forget on a faster clock than hand-written memory: same formula,
    // different floor. Unset falls back to the general floor.
    const turnFloor = options.turnStrengthFloor ?? floor;
    const turnIdleDays = options.turnIdleDays ?? 0;
    const minAgeDays = options.minAgeDays ?? 1;
    if (retentionDays <= 0 && floor <= 0 && turnFloor <= 0 && turnIdleDays <= 0)
        return 0;
    const now = nowMs();
    const minAgeMs = Math.max(0, minAgeDays) * 86_400_000;
    const ageCapMs = retentionDays > 0 ? retentionDays * 86_400_000 : Number.POSITIVE_INFINITY;
    const turnIdleMs = turnIdleDays > 0 ? turnIdleDays * 86_400_000 : Number.POSITIVE_INFINITY;
    const rows = db.prepare(`SELECT ${COLUMNS} FROM nodes`).all();
    let removed = 0;
    for (const r of rows) {
        const ageMs = now - r.created_at;
        if (ageMs < minAgeMs)
            continue;
        if (r.kind === "turn") {
            // Idle is measured from the last time it was actually surfaced, so a turn
            // recalled yesterday is not stale merely because it is old.
            const idleMs = now - (r.last_access_at ?? r.created_at);
            const contentless = questionContentLength(r.title) < 3;
            if (contentless) {
                // Collected on content + idle, never on strength: an empty question is
                // injected as filler and therefore scores HIGH on access, which is the
                // opposite of what the curve is supposed to measure.
                if (idleMs > turnIdleMs) {
                    deleteNode(db, r.id);
                    removed++;
                }
                continue;
            }
            // A real question decays on the TURN clock: same curve, tighter floor. A turn
            // is the record of one exchange, so a month without a recall is a fair
            // lifetime; a note or decision is distilled knowledge and keeps the slower
            // general floor. Not via `retentionDays` — an old turn that is still being
            // recalled must not expire for age.
            const tooWeak = turnFloor > 0 && strength(toNode(r), now) < turnFloor;
            if (tooWeak) {
                deleteNode(db, r.id);
                removed++;
            }
            continue;
        }
        if (r.kind === "doc" || r.kind === "chunk") {
            // An imported document is knowledge the user chose to keep. The
            // forgetting curve is for what the agent picked up on its own; expiring
            // a reference file because nobody asked about it in a month would be
            // deleting the user's library, not forgetting.
            continue;
        }
        if (r.kind === "skill") {
            // A skill is earned, not aged. `retentionDays` is a calendar rule for
            // memories that were merely written down; a card that keeps being
            // recalled must not expire because it is old. It still dies of neglect
            // through `strengthFloor`, which is the honest measure for something
            // whose whole purpose is to be used.
            const tooWeak = floor > 0 && strength(toNode(r), now) < floor;
            if (tooWeak) {
                deleteNode(db, r.id);
                removed++;
            }
            continue;
        }
        const tooOld = ageMs > ageCapMs;
        const tooWeak = floor > 0 && strength(toNode(r), now) < floor;
        if (!tooOld && !tooWeak)
            continue;
        deleteNode(db, r.id);
        removed++;
    }
    return removed;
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
export function archiveTurn(db, input) {
    const id = `turn:${input.sessionId}:${input.turnSeq}`;
    const existing = db.prepare(`SELECT ${COLUMNS} FROM nodes WHERE id = ?`).get(id);
    if (existing) {
        return { node: toNode(existing), created: false };
    }
    const title = (input.question.trim() || `turn ${input.turnSeq}`).replace(/\s+/g, " ").slice(0, 140);
    const body = [`Q: ${input.question.trim()}`, `A: ${input.answer.trim()}`].join("\n\n");
    const ts = nowMs();
    withTransaction(db, () => {
        const info = db
            .prepare(`INSERT INTO nodes (id, scope, kind, title, body, source, session_id, turn_seq, created_at, updated_at)
         VALUES (?, 'session', 'turn', ?, ?, 'capture', ?, ?, ?, ?)`)
            .run(id, title, body, input.sessionId, input.turnSeq, ts, ts);
        // Index the text the turn actually stored (title may have been truncated
        // or defaulted above), not the raw input.
        indexTerms(db, Number(info.lastInsertRowid), title, body);
        db.prepare(`INSERT INTO turn_log (session_id, turn_seq, archived_tokens, captured_at)
       VALUES (?, ?, ?, ?)`).run(input.sessionId, input.turnSeq, input.archivedTokens ?? 0, ts);
    });
    return { node: getNode(db, id), created: true };
}
/** Record how many surface tokens a per-turn trace projection hid, for stats. */
export function updateTurnArchivedTokens(db, sessionId, turnSeq, archivedTokens) {
    db.prepare(`UPDATE turn_log SET archived_tokens = ? WHERE session_id = ? AND turn_seq = ?`).run(archivedTokens, sessionId, turnSeq);
}
