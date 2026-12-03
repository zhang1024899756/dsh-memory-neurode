import type { DatabaseSync as NodeDatabaseSync } from "node:sqlite";
export declare const DatabaseSync: typeof NodeDatabaseSync;
export type Db = NodeDatabaseSync;
export declare const SCHEMA_VERSION = 9;
export declare function resolveDbPath(p: string): string;
export interface OpenOptions {
    busyTimeoutMs?: number;
    /** Skip WAL — used by tests that open many short-lived DBs. */
    memory?: boolean;
}
export declare function openDb(dbPath: string, options?: OpenOptions): Db;
/**
 * Run `fn` inside one transaction, or inside the caller's if there already is
 * one.
 *
 * The nesting case is not hypothetical: `putNode` is called from the distill
 * pass, which wraps a whole batch. A blind `BEGIN` there would throw and take
 * the batch with it, so a failed `BEGIN` is read as "an outer transaction
 * owns the commit" — the inner call must neither commit nor roll back.
 */
export declare function withTransaction<T>(db: Db, fn: () => T): T;
/**
 * Add a node's terms to the index.
 *
 * The rowid must be the node's own rowid, because that is the only handle a
 * contentless FTS5 table keeps — it has no node id column to join on.
 */
export declare function indexTerms(db: Db, rowid: number, title: string, body: string): void;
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
export declare function unindexTerms(db: Db, rowid: number, title: string, body: string): void;
/** Replace a node's index rows, given the text that is being replaced. */
export declare function reindexTerms(db: Db, rowid: number, previous: {
    title: string;
    body: string;
} | null, next: {
    title: string;
    body: string;
}): void;
export declare function nowMs(): number;
/** Stable short id. Content-derived so re-recording the same text is idempotent. */
export declare function makeId(scope: string, kind: string, title: string): string;
/**
 * FNV-1a over UTF-16 code units, as 8 hex characters.
 *
 * Used as a "which text was this derived from" stamp. It only has to be good
 * at detecting change, not at resisting attack: a collision means a stale
 * digest is kept, not that anything is lost.
 */
export declare function contentHash(text: string): string;
