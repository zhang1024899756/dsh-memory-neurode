/**
 * The two-character Chinese query path (src/text.ts + node_terms in src/db.ts).
 *
 * The claim under test is an equivalence, not a new capability: for a
 * two-character Han query the bigram index must return exactly what
 * `LIKE '%词%'` would have returned, only without reading every row. If that
 * ever stops holding, short Chinese recall silently loses memories — which is
 * the one failure mode a memory system cannot afford.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, SCHEMA_VERSION } from "../db.js";
import { archiveTurn, deleteNode, putNode, search } from "../store.js";
import { cjkBigrams, isCjkToken, termsOf } from "../text.js";

function tempDbPath(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-terms-"));
  return { dir, file: path.join(dir, "memory.db") };
}

function rowidOf(db: ReturnType<typeof openDb>, nodeId: string): number | undefined {
  const row = db.prepare("SELECT rowid FROM nodes WHERE id = ?").get(nodeId) as { rowid: number } | undefined;
  return row?.rowid;
}

/** Does the index claim this specific node contains this bigram? */
function indexed(
  db: ReturnType<typeof openDb>,
  nodeId: string,
  word: string,
  column: "title_terms" | "body_terms" | null = null,
): boolean {
  const rowid = rowidOf(db, nodeId);
  if (rowid === undefined) return false;
  const expr = column ? `${column}:"${word}"` : `"${word}"`;
  const rows = db.prepare("SELECT rowid FROM node_terms WHERE node_terms MATCH ?").all(expr) as {
    rowid: number;
  }[];
  return rows.some((r) => r.rowid === rowid);
}

/** What the LIKE fallback would have matched, for equivalence comparisons. */
function likeMatches(db: ReturnType<typeof openDb>, word: string): string[] {
  const rows = db
    .prepare("SELECT id FROM nodes WHERE title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\'")
    .all(`%${word}%`, `%${word}%`) as { id: string }[];
  return rows.map((r) => r.id).sort();
}

/** What the term index alone matches for that same word. */
function indexMatches(db: ReturnType<typeof openDb>, word: string): string[] {
  const rows = db.prepare("SELECT rowid FROM node_terms WHERE node_terms MATCH ?").all(`"${word}"`) as {
    rowid: number;
  }[];
  const ids: string[] = [];
  for (const r of rows) {
    const node = db.prepare("SELECT id FROM nodes WHERE rowid = ?").get(r.rowid) as { id: string } | undefined;
    if (node) ids.push(node.id);
  }
  return ids.sort();
}

// ─── segmentation ────────────────────────────────────────────────────────────

test("cjkBigrams: every consecutive pair, including duplicates", () => {
  assert.deepEqual(cjkBigrams("记忆注入"), ["记忆", "忆注", "注入"]);
  assert.deepEqual(cjkBigrams("配置"), ["配置"]);
});

test("cjkBigrams: a run separated by punctuation yields no cross-boundary pair", () => {
  // "配，置" must not produce the bigram "配置": the two characters are not
  // adjacent in the text, so a match on them would be a false positive.
  assert.deepEqual(cjkBigrams("配，置"), []);
  assert.deepEqual(cjkBigrams("配 置"), []);
});

test("cjkBigrams: Latin and digits are not Han and contribute nothing", () => {
  assert.deepEqual(cjkBigrams("配置 v2 sqlite"), ["配置"]);
});

test("cjkBigrams: a single character run has no bigram", () => {
  assert.deepEqual(cjkBigrams("图"), []);
});

test("termsOf: title and body are tagged separately and deduplicated per field", () => {
  const entries = termsOf("配置", "配置配置");
  const title = entries.filter((e) => e.field === "title").map((e) => e.term);
  const body = entries.filter((e) => e.field === "body").map((e) => e.term);
  assert.deepEqual(title, ["配置"]);
  // Two occurrences in the body are still one index row, and the sliding
  // window across the repeat also produces "置配" — both are real bigrams of
  // the text, so both are indexed. The same word in both fields stays two
  // entries: collapsing them would drop the title weighting search() relies on.
  assert.deepEqual(body, ["配置", "置配"]);
  assert.deepEqual(cjkBigrams("配置配置"), ["配置", "置配", "配置"]);
});

test("isCjkToken: only pure Han routes to the bigram index", () => {
  assert.equal(isCjkToken("配置"), true);
  assert.equal(isCjkToken("db"), false);
  assert.equal(isCjkToken("配2"), false);
  assert.equal(isCjkToken("配置项"), true);
});

// ─── write path keeps the index in step ──────────────────────────────────────

test("putNode indexes a new node's title and body", () => {
  const db = openDb(":memory:", { memory: true });
  const node = putNode(db, { scope: "global", kind: "note", title: "配置说明", body: "系统配置项" });
  assert.ok(indexed(db, node.id, "配置", "title_terms"));
  assert.ok(indexed(db, node.id, "配置", "body_terms"));
  db.close();
});

test("rewriting a body drops the old bigrams and indexes the new ones", () => {
  const db = openDb(":memory:", { memory: true });
  const node = putNode(db, { scope: "global", kind: "note", title: "标题", body: "旧的内容" });
  assert.ok(indexed(db, node.id, "旧的"));
  putNode(db, { scope: "global", kind: "note", title: "标题", body: "全新的正文" });
  assert.equal(indexed(db, node.id, "旧的"), false, "stale bigram must disappear");
  assert.ok(indexed(db, node.id, "全新"));
  db.close();
});

test("a source-only rewrite leaves the index untouched", () => {
  const db = openDb(":memory:", { memory: true });
  const node = putNode(db, { scope: "global", kind: "note", title: "位置", body: "不变正文", source: "manual" });
  putNode(db, { scope: "global", kind: "note", title: "位置", body: "不变正文", source: "turn" });
  assert.ok(indexed(db, node.id, "不变"));
  db.close();
});

test("deleteNode removes the node from the index", () => {
  const db = openDb(":memory:", { memory: true });
  const node = putNode(db, { scope: "global", kind: "note", title: "要删的", body: "正文内容" });
  assert.ok(indexed(db, node.id, "正文"));
  deleteNode(db, node.id);
  assert.equal(indexed(db, node.id, "正文"), false);
  assert.deepEqual(indexMatches(db, "正文"), []);
  db.close();
});

// ─── the equivalence that makes the route safe ───────────────────────────────

test("index and LIKE agree on every two-character word in a mixed corpus", () => {
  const db = openDb(":memory:", { memory: true });
  putNode(db, { scope: "global", kind: "note", title: "系统配置", body: "修改配置文件" });
  putNode(db, { scope: "global", kind: "note", title: "未配置", body: "服务没有配置" });
  putNode(db, { scope: "global", kind: "note", title: "召回质量", body: "召回效果很差" });
  putNode(db, { scope: "global", kind: "note", title: "无关记忆", body: "天气不错" });
  putNode(db, { scope: "global", kind: "note", title: "配 置 分 开", body: "字符并不相邻" });

  for (const word of ["配置", "召回", "服务", "正文", "配分", "置分"]) {
    assert.deepEqual(indexMatches(db, word), likeMatches(db, word), `disagreement on "${word}"`);
  }
  db.close();
});

test("a two-character query matches a word embedded in a longer run", () => {
  const db = openDb(":memory:", { memory: true });
  const node = putNode(db, { scope: "global", kind: "note", title: "无关标题", body: "这里有一个配置文件" });
  const hits = search(db, "配置", { limit: 10 });
  assert.ok(hits.some((h) => h.node.id === node.id), "配置 must match 配置文件");
  db.close();
});

test("a two-character query does not cross a punctuation boundary", () => {
  const db = openDb(":memory:", { memory: true });
  const node = putNode(db, { scope: "global", kind: "note", title: "无关", body: "配，置了两个东西" });
  const hits = search(db, "配置", { limit: 10 });
  assert.equal(hits.some((h) => h.node.id === node.id), false);
  db.close();
});

test("a title hit outranks an equally-frequent body hit", () => {
  const db = openDb(":memory:", { memory: true });
  const inTitle = putNode(db, { scope: "global", kind: "note", title: "配置", body: "正文" });
  const inBody = putNode(db, { scope: "global", kind: "note", title: "标题", body: "配置" });
  const hits = search(db, "配置", { limit: 10 });
  const order = hits.map((h) => h.node.id);
  assert.ok(order.indexOf(inTitle.id) < order.indexOf(inBody.id));
  db.close();
});

test("a node carrying the word in both title and body scores both", () => {
  const db = openDb(":memory:", { memory: true });
  const both = putNode(db, { scope: "global", kind: "note", title: "配置", body: "配置" });
  const bodyOnly = putNode(db, { scope: "global", kind: "note", title: "标题", body: "配置" });
  const hits = search(db, "配置", { limit: 10 });
  const byId = new Map(hits.map((h) => [h.node.id, h]));
  assert.ok(byId.get(both.id)!.score > byId.get(bodyOnly.id)!.score);
  db.close();
});

test("scope and kind filters still apply on the term route", () => {
  const db = openDb(":memory:", { memory: true });
  const global = putNode(db, { scope: "global", kind: "note", title: "配置", body: "" });
  const session = putNode(db, { scope: "session", kind: "turn", title: "配置", body: "", sessionId: "s1" });
  const only = search(db, "配置", { limit: 10, scopes: ["global"] });
  const ids = only.map((h) => h.node.id);
  assert.ok(ids.includes(global.id));
  assert.equal(ids.includes(session.id), false);
  db.close();
});

test("a two-character Latin token keeps LIKE substring semantics", () => {
  const db = openDb(":memory:", { memory: true });
  // "db" is not Han, so it must not be routed to the bigram index — indexing
  // bigrams of Latin text would never match "sqlite" through a substring.
  const node = putNode(db, { scope: "global", kind: "note", title: "sqlite notes", body: "db file" });
  assert.equal(indexMatches(db, "db").length, 0);
  const hits = search(db, "db", { limit: 10 });
  assert.ok(hits.some((h) => h.node.id === node.id));
  db.close();
});

test("archiveTurn indexes the captured turn", () => {
  const db = openDb(":memory:", { memory: true });
  const { node } = archiveTurn(db, {
    sessionId: "s1",
    turnSeq: 1,
    question: "为什么召回不准",
    answer: "因为中文短查询走了全表扫描",
  });
  assert.ok(indexed(db, node.id, "召回"));
  // The truncation/defaulting above the insert must be what got indexed: the
  // stored title, not the raw question.
  assert.ok(indexed(db, node.id, "为什", "title_terms"));
  db.close();
});

// ─── migration ───────────────────────────────────────────────────────────────

test("a v4 database is backfilled on open, so old memories stay findable", () => {
  const { dir, file } = tempDbPath();
  try {
    const first = openDb(file);
    const node = putNode(first, { scope: "global", kind: "note", title: "旧配置", body: "升级前的正文" });
    // Rewind to look like a database from before the term index existed.
    first.exec("DROP TABLE IF EXISTS node_terms");
    first.prepare("UPDATE meta SET value = '4' WHERE key = 'schema_version'").run();
    first.close();

    const upgraded = openDb(file);
    try {
      assert.equal(
        Number((upgraded.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value),
        SCHEMA_VERSION,
      );
      assert.ok(indexed(upgraded, node.id, "配置"), "migration must index existing rows");
      const hits = search(upgraded, "配置", { limit: 10 });
      assert.ok(hits.some((h) => h.node.id === node.id), "a memory written before v5 must be findable after it");
    } finally {
      upgraded.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("migration does not invent terms for an empty database", () => {
  const db = openDb(":memory:", { memory: true });
  assert.deepEqual(indexMatches(db, "配置"), []);
  db.close();
});