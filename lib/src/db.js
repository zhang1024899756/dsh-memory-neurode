/**
 * dsh-memory-neurode — SQLite boundary.
 *
 * Uses Node's built-in `node:sqlite` on purpose: it is the reason this plugin
 * ships zero native dependencies and needs no build step beyond `tsc`. Loading
 * it through Node's own resolver (instead of a bare ESM import) keeps the same
 * boundary usable from test runners that predate node:sqlite.
 */
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { termsText } from "./text.js";
const sqlite = createRequire(import.meta.url)("node:sqlite");
export const DatabaseSync = sqlite.DatabaseSync;
export const SCHEMA_VERSION = 9;
export function resolveDbPath(p) {
    let out = p;
    if (out === "~" || out.startsWith("~/") || out.startsWith("~\\")) {
        out = path.join(os.homedir(), out.slice(2));
    }
    if (!path.isAbsolute(out))
        out = path.resolve(process.cwd(), out);
    return out;
}
export function openDb(dbPath, options = {}) {
    const memory = options.memory === true;
    const resolved = memory ? ":memory:" : resolveDbPath(dbPath);
    if (!memory) {
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    const db = new DatabaseSync(resolved);
    // WAL keeps a hot-path writer (every turn) from blocking readers (recall).
    if (!memory) {
        try {
            db.exec("PRAGMA journal_mode = WAL");
            db.exec("PRAGMA synchronous = NORMAL");
        }
        catch {
            /* pragmas are best-effort; a read-only mount still works */
        }
    }
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, options.busyTimeoutMs ?? 5000)}`);
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
    return db;
}
function migrate(db) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    const current = row ? Number(row.value) : 0;
    if (current >= SCHEMA_VERSION)
        return;
    if (current < 1) {
        db.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'turn',
        session_id TEXT,
        turn_seq INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        access_count INTEGER NOT NULL DEFAULT 0,
        last_access_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_nodes_scope ON nodes(scope, kind);
      CREATE INDEX IF NOT EXISTS idx_nodes_created ON nodes(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_nodes_session ON nodes(session_id, turn_seq);

      CREATE TABLE IF NOT EXISTS edges (
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        relation TEXT NOT NULL DEFAULT 'related',
        weight REAL NOT NULL DEFAULT 1.0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (from_id, to_id, relation)
      );
      CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_id);

      CREATE TABLE IF NOT EXISTS turn_log (
        session_id TEXT NOT NULL,
        turn_seq INTEGER NOT NULL,
        archived_tokens INTEGER NOT NULL DEFAULT 0,
        captured_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, turn_seq)
      );

      -- trigram: matches any substring of >= 3 characters, Latin or CJK.
      -- Queries shorter than 3 characters cannot use it and fall back to LIKE.
      CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
        title, body,
        content='nodes',
        content_rowid='rowid',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
        INSERT INTO nodes_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
        INSERT INTO nodes_fts(nodes_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
      END;
      CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
        INSERT INTO nodes_fts(nodes_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
        INSERT INTO nodes_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
      END;
    `);
    }
    if (current < 2) {
        db.exec(`
      -- Semantic recall: one vector per node, tagged with the embedder that
      -- produced it. The signature (provider:model) is what makes a model
      -- change safe: vectors from another signature are simply not searched,
      -- instead of being silently compared across incomparable spaces.
      CREATE TABLE IF NOT EXISTS node_vectors (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        signature TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vec BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_node_vectors_sig ON node_vectors(signature);
    `);
    }
    if (current < 3) {
        // Semantic synapses record the memory version they were inferred from, so
        // an edited node makes its inferred edges stale instead of leaving behind
        // neighbours that were only similar to the *old* text. The column lives on
        // edges rather than in a side table because staleness is a property of the
        // connection, not of the inference pass that made it.
        try {
            db.exec(`ALTER TABLE edges ADD COLUMN node_version INTEGER NOT NULL DEFAULT 0`);
        }
        catch {
            /* column already present (fresh DB created it, or a partial migration) */
        }
        // A node that legitimately has NO similar neighbour (an isolated memory)
        // would otherwise look "never wired" on every pass and be rescanned
        // against the whole hot layer each time — O(n^2) forever. Recording the
        // version a neighbourhood was last evaluated at is what makes "no edges"
        // a cacheable answer rather than an absence of state.
        db.exec(`
      CREATE TABLE IF NOT EXISTS semantic_scans (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        node_version INTEGER NOT NULL
      );
    `);
    }
    if (current < 4) {
        // Rewriting a memory is the only moment its previous text can be saved:
        // ids are content-addressed (scope+kind+title), so "editing" a note is an
        // UPDATE of the same row. Without this table a corrected decision simply
        // overwrites the reasoning that was argued for, with no way back — and a
        // decision is exactly the kind of memory whose *why* must survive being
        // rewritten.
        //
        // Deliberately no foreign key: history outlives the node it describes, the
        // same way turn nodes are never GC'd. Deleting a memory is not a reason to
        // forget what it used to say.
        db.exec(`
      CREATE TABLE IF NOT EXISTS node_revisions (
        rev_id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source TEXT NOT NULL,
        scope TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        replaced_at INTEGER NOT NULL,
        access_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_node_revisions_node
        ON node_revisions(node_id, replaced_at DESC);
    `);
    }
    if (current < 5) {
        // Two-character Chinese words are the shortest useful query that the
        // trigram index cannot answer at all — and `LIKE '%配置%'` answers them by
        // reading every row, because a leading wildcard is not a seek. That is
        // survivable at 83 nodes and hopeless at 20 000, and the corpus only
        // grows: at 5000 nodes LIKE measured 25ms per short query against 0.013ms
        // for an index.
        //
        // WHY FTS5 AND NOT A TABLE OF BIGRAMS
        // -----------------------------------
        // A `(term, node_id, field)` table is the obvious design and it does work
        // — it is what this used to be — but Chinese text is bigram-dense: 1200
        // characters yield ~346 distinct bigrams, and a TEXT primary key pays full
        // key bytes for each. Measured on the same 3000-node corpus: 229MB and
        // 32s to seed. Packing the two characters into an integer got that to
        // 99MB/24s. FTS5 stores the same information as compressed posting lists:
        // 34MB and 2s. The layout is not a micro-optimisation, it is the
        // difference between an index that fits alongside the memories and one
        // that dwarfs them.
        //
        // `content=''` keeps it contentless: the bigrams are never stored, only
        // their positions, and the text in `nodes` stays the single source of
        // truth. The cost of contentless is that a delete has to replay the exact
        // terms that were inserted — see unindexTerms() — so the write path always
        // carries the old text forward rather than looking it up after the fact.
        //
        // `tokenize='unicode61'` — NOT 'ascii'. The ascii tokenizer treats every
        // non-ASCII byte as a separator, so a document of Han bigrams tokenises to
        // nothing and the index is silently empty. unicode61 classifies Han as
        // letters, which is exactly what a bigram is; the spaces between them are
        // the separators.
        db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS node_terms USING fts5(
        title_terms, body_terms,
        content='',
        tokenize='unicode61'
      );
    `);
        backfillTerms(db);
    }
    if (current < 6) {
        // What recall actually cost, per injection.
        //
        // The system could already say how many memories exist and how many tokens
        // the context takeover hid; it could not say what it SPENT on the recall
        // path. Every prompt pays `injectBodyChars` per hit whether or not the hit
        // helped, and that was only visible as a log line while the process
        // happened to be watched. Without a ledger there is no way to tell a
        // tightening of the injection budget from a change in the corpus.
        //
        // `inject_id` is the injection's identity and `read_seq` is its ordinal
        // within the session (kept for readability; the same number in two
        // sessions is two different injections). Keying on `read_seq` alone would
        // merge them, and the "how many times did we pay for recall" total would
        // quietly come out too low.
        //
        // The primary key is (inject_id, rank) rather than (inject_id, node_id):
        // rank is what makes an entry unique within one rendered block, and a node
        // that somehow appears twice must count twice — it was rendered twice.
        //
        // No foreign key on node_id: a memory deleted later still describes what
        // that turn cost. The ledger is history, like turn_log, not a live index.
        db.exec(`
      CREATE TABLE IF NOT EXISTS turn_reads (
        inject_id INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        read_seq INTEGER NOT NULL,
        node_id TEXT NOT NULL,
        rank INTEGER NOT NULL,
        chars INTEGER NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (inject_id, rank)
      );
      CREATE INDEX IF NOT EXISTS idx_turn_reads_node ON turn_reads(node_id);
      CREATE INDEX IF NOT EXISTS idx_turn_reads_session ON turn_reads(session_id, inject_id);
      CREATE INDEX IF NOT EXISTS idx_turn_reads_at ON turn_reads(at DESC);
    `);
    }
    if (current < 7) {
        // A turn keeps its full transcript; `digest` is the same memory at the size
        // of its actual content, and it is what the injector renders. See
        // src/summarize.ts for why the model may write this but may never decide
        // whether the turn is kept.
        //
        // `digest_of` is a hash of the body the digest was written from, not a
        // timestamp: two writes inside the same millisecond are indistinguishable,
        // and a digest that silently outlives the text it describes would be
        // worse than no digest at all.
        try {
            db.exec(`ALTER TABLE nodes ADD COLUMN digest TEXT`);
        }
        catch {
            /* column already present */
        }
        try {
            db.exec(`ALTER TABLE nodes ADD COLUMN digest_of TEXT`);
        }
        catch {
            /* column already present */
        }
    }
    if (current < 8) {
        // A skill is distilled from a turn that recall kept re-injecting, so the
        // node carrying it must be able to name that turn: it is both the
        // provenance a human can check and the reason a second sweep is a no-op
        // instead of a duplicate.
        try {
            db.exec(`ALTER TABLE nodes ADD COLUMN derived_from TEXT`);
        }
        catch {
            /* column already present */
        }
        // The scan ledger. Without it every maintenance run would pay a model call
        // to re-ask the same question about the same turn and get the same answer.
        //
        // No foreign key on turn_id, for the same reason turn_reads has none: the
        // scan happened. Deleting the turn must not erase the fact that this turn
        // was already judged, or the very next sweep would ask again.
        db.exec(`
      CREATE TABLE IF NOT EXISTS skill_scan (
        turn_id TEXT PRIMARY KEY,
        scanned_at INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        skill_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_skill_scan_outcome ON skill_scan(outcome, scanned_at DESC);
    `);
    }
    if (current < 9) {
        // A document is a container: the node carries the overview, and its pieces
        // are ordinary nodes whose `parent_id` points up. Deliberately a column
        // rather than an edge — graph expansion must not drag a hundred fragments
        // in because one of them matched, and a cascade delete wants a parent
        // column, not a walk.
        try {
            db.exec(`ALTER TABLE nodes ADD COLUMN parent_id TEXT`);
        }
        catch {
            /* column already present */
        }
        db.exec(`CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id)`);
        // Where the text came from. Kept out of `nodes` because only a document
        // has one, and every turn would pay for the extra columns otherwise.
        //
        // `ref` is a path or URL and is deliberately NOT unique: re-importing the
        // same file replaces the previous copy, and that is an application rule
        // (see importDocument), not a constraint the schema can express.
        db.exec(`
      CREATE TABLE IF NOT EXISTS doc_source (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        mime TEXT,
        content_hash TEXT,
        bytes INTEGER NOT NULL DEFAULT 0,
        imported_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_doc_source_ref ON doc_source(ref);
    `);
    }
    db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(String(SCHEMA_VERSION));
}
/**
 * Index every node that predates the term table.
 *
 * Runs inside the migration rather than lazily on first query because a
 * half-built index is worse than a slow start: a query would silently return
 * fewer hits depending on which nodes happened to be indexed, and nothing
 * would say so. One transaction keeps a crash from leaving it partial.
 */
function backfillTerms(db) {
    const rows = db.prepare("SELECT rowid, title, body FROM nodes").all();
    if (rows.length === 0)
        return;
    const insert = db.prepare("INSERT INTO node_terms(rowid, title_terms, body_terms) VALUES (?, ?, ?)");
    withTransaction(db, () => {
        for (const row of rows) {
            const terms = termsText(row.title, row.body);
            insert.run(row.rowid, terms.title, terms.body);
        }
    });
}
/**
 * Run `fn` inside one transaction, or inside the caller's if there already is
 * one.
 *
 * The nesting case is not hypothetical: `putNode` is called from the distill
 * pass, which wraps a whole batch. A blind `BEGIN` there would throw and take
 * the batch with it, so a failed `BEGIN` is read as "an outer transaction
 * owns the commit" — the inner call must neither commit nor roll back.
 */
export function withTransaction(db, fn) {
    let began = false;
    try {
        db.exec("BEGIN");
        began = true;
    }
    catch {
        /* an outer transaction is already open */
    }
    try {
        const out = fn();
        if (began)
            db.exec("COMMIT");
        return out;
    }
    catch (err) {
        if (began) {
            try {
                db.exec("ROLLBACK");
            }
            catch {
                /* the transaction may already be gone */
            }
        }
        throw err;
    }
}
/**
 * Add a node's terms to the index.
 *
 * The rowid must be the node's own rowid, because that is the only handle a
 * contentless FTS5 table keeps — it has no node id column to join on.
 */
export function indexTerms(db, rowid, title, body) {
    const terms = termsText(title, body);
    db.prepare("INSERT INTO node_terms(rowid, title_terms, body_terms) VALUES (?, ?, ?)").run(rowid, terms.title, terms.body);
}
/**
 * Remove a node's terms.
 *
 * A contentless table cannot be told "forget rowid N": the deletion command has
 * to replay the exact documents that were inserted, position by position, or
 * the postings it built stay behind and every future match on those bigrams
 * returns a rowid that no longer exists. That is why the caller must hand over
 * the OLD text — it is unavailable from the index itself by design.
 *
 * Deleting a document that was never inserted is a no-op, so a node captured
 * before this index existed does not make cleanup fail.
 */
export function unindexTerms(db, rowid, title, body) {
    const terms = termsText(title, body);
    try {
        db.prepare("INSERT INTO node_terms(node_terms, rowid, title_terms, body_terms) VALUES('delete', ?, ?, ?)").run(rowid, terms.title, terms.body);
    }
    catch {
        /* already absent — nothing to unwind */
    }
}
/** Replace a node's index rows, given the text that is being replaced. */
export function reindexTerms(db, rowid, previous, next) {
    withTransaction(db, () => {
        if (previous)
            unindexTerms(db, rowid, previous.title, previous.body);
        indexTerms(db, rowid, next.title, next.body);
    });
}
export function nowMs() {
    return Date.now();
}
/** Stable short id. Content-derived so re-recording the same text is idempotent. */
export function makeId(scope, kind, title) {
    return `n_${contentHash(`${scope}\u0000${kind}\u0000${title.trim().toLowerCase()}`)}`;
}
/**
 * FNV-1a over UTF-16 code units, as 8 hex characters.
 *
 * Used as a "which text was this derived from" stamp. It only has to be good
 * at detecting change, not at resisting attack: a collision means a stale
 * digest is kept, not that anything is lost.
 */
export function contentHash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
}
