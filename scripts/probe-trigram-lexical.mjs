#!/usr/bin/env node
/**
 * dsh-memory-neurode — why Chinese lexical recall collapses, and whether
 * 3-gram query expansion repairs it without touching the index.
 *
 * THE SURPRISE
 * ------------
 * The FTS index is already `tokenize='trigram'` (src/db.ts), so Chinese IS
 * fragmented on the write side. The failure is on the READ side: tokenize()
 * splits only on punctuation, so a Chinese question becomes ONE token, and
 * ftsToken() wraps it in quotes, which makes it an FTS5 PHRASE. A trigram
 * phrase requires its 3-grams to appear consecutively and in order, so
 *
 *     query   「记忆注入的上下文质量和token消耗」
 *     stored  「…记忆注入上下文的质量和token消耗…」
 *
 * fails on a single 的. That strictness — not a missing index — is why every
 * real question reports zero lexical hits and the semantic path ends up
 * carrying all the evidence alone.
 *
 * WHAT THIS MEASURES
 *   1. sanity: does a phrase query fail while a 3-gram query succeeds?
 *   2. repair: expand the query into overlapping 3-grams joined by OR, then
 *      score each candidate by how much of the query it actually covers.
 *   3. the decision: can a coverage floor separate relevant from grey
 *      ("same field, corpus has no answer") probes? If it can, the fix is a
 *      query rewrite. If it cannot, lexical corroboration stays unusable and
 *      the budget from the previous change stays the only defence.
 *
 * HARD RULE: read-only, snapshot only.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { DatabaseSync, backup } = require("node:sqlite");

const LIVE_DB =
  process.env.NEURODE_DB ?? path.join(os.homedir(), ".dsh", "memory-neurode", "memory.db");

const { openDb } = await import(new URL("../lib/src/db.js", import.meta.url));

const LABELLED = [
  { q: "记忆注入的 token 消耗有多大", family: "relevant" },
  { q: "插件重加载之后记忆图谱才刷新", family: "relevant" },
  { q: "语义检索怎么和词法融合", family: "relevant" },
  { q: "前缀滚动压缩有没有验证过", family: "relevant" },
  { q: "Cordis 插件服务不可用但代码没问题", family: "relevant" },
  { q: "遗忘曲线应该作用于哪些记忆", family: "relevant" },
  { q: "REST 接口怎么暴露给外部客户端", family: "relevant" },
  { q: "方案与会话是多对多还是绑死", family: "relevant" },
  { q: "今天北京天气怎么样", family: "irrelevant" },
  { q: "帮我写一个快速排序算法", family: "irrelevant" },
  { q: "苹果手机多少钱", family: "irrelevant" },
  { q: "推荐几部科幻电影", family: "irrelevant" },
  { q: "红烧肉怎么做", family: "irrelevant" },
  { q: "Rust 的 borrow checker 怎么工作", family: "grey" },
  { q: "Kubernetes 的 pod 调度策略", family: "grey" },
  { q: "PostgreSQL 的 MVCC 实现原理", family: "grey" },
  { q: "Linux 内核的 CFS 调度器", family: "grey" },
  { q: "浏览器渲染管线里合成层的开销", family: "grey" },
  { q: "怎样用 CUDA 优化矩阵乘法", family: "grey" },
  { q: "TCP 拥塞控制的公平性证明", family: "grey" },
];

async function snapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-tri-"));
  const dst = path.join(dir, "memory.db");
  const src = new DatabaseSync(LIVE_DB, { readOnly: true });
  try {
    await backup(src, dst);
  } finally {
    src.close();
  }
  return { dir, dst };
}

// ─── query expansion ────────────────────────────────────────────────────────
/** Contiguous CJK runs, the unit that has no word boundaries. */
function cjkRuns(text) {
  return String(text).match(/[\p{Script=Han}]+/gu) ?? [];
}

/** Latin identifiers/digits stay whole: "cordis" is stronger than "cor". */
function latinWords(text) {
  return [...String(text).toLowerCase().matchAll(/[a-z0-9][a-z0-9_.-]{1,}/gi)].map((m) => m[0]);
}

/**
 * The repair under test: overlapping 3-grams for CJK (matching the index's
 * trigram tokenizer) plus whole Latin words. A run shorter than 3 cannot be
 * matched by the trigram tokenizer at all, so it is returned separately for
 * the LIKE fallback.
 */
function expandQuery(q) {
  const phrases = [];
  const shorts = [];
  for (const run of cjkRuns(q)) {
    if (run.length < 3) {
      shorts.push(run);
      continue;
    }
    for (let i = 0; i + 3 <= run.length; i++) phrases.push(run.slice(i, i + 3));
  }
  for (const word of latinWords(q)) {
    if (word.length < 3) shorts.push(word);
    else phrases.push(word);
  }
  return { phrases: [...new Set(phrases)], shorts: [...new Set(shorts)] };
}

const snap = await snapshot();
const db = openDb(snap.dst);

// ─── 1. sanity ──────────────────────────────────────────────────────────────
const countMatch = (expr) => {
  try {
    return db
      .prepare(`SELECT count(*) c FROM nodes_fts WHERE nodes_fts MATCH ?`)
      .get(expr).c;
  } catch (error) {
    return `ERR ${String(error.message).slice(0, 40)}`;
  }
};

console.log("── 1. sanity: phrase vs 3-gram against the existing index ──");
const whole = "记忆注入的上下文质量和token消耗";
console.log(`  whole phrase     "${whole}"  →  ${countMatch(`"${whole}"`)} hits`);
console.log(`  3-gram           "${whole.slice(0, 3)}"       →  ${countMatch(`"${whole.slice(0, 3)}"`)} hits`);
console.log(`  OR of 3-grams    "记忆注" OR "忆注入"          →  ${countMatch(`"记忆注" OR "忆注入"`)} hits`);
console.log();

// ─── 2. expanded recall with coverage ──────────────────────────────────────
const COLUMNS = "nodes.rowid AS rowid, nodes.id AS id, nodes.title AS title, nodes.body AS body, nodes.kind AS kind";
const LIMIT = 10;

/**
 * Coverage = how many of the query's expansion phrases appear in the node,
 * title matches counting double (a title is a claim about the whole node).
 * This is the same shape as store.ts:search's token-coverage score, so a fix
 * here ports directly.
 */
function expandedSearch(query) {
  const { phrases, shorts } = expandQuery(query);
  if (phrases.length === 0 && shorts.length === 0) return [];
  const acc = new Map();
  const record = (row, phrase) => {
    let e = acc.get(row.id);
    if (!e) {
      e = { row, title: new Set(), body: new Set() };
      acc.set(row.id, e);
    }
    const lower = phrase.toLowerCase();
    if (String(row.title).toLowerCase().includes(lower)) e.title.add(phrase);
    else if (String(row.body).toLowerCase().includes(lower)) e.body.add(phrase);
  };

  if (phrases.length) {
    const expr = phrases.map((p) => `"${p.replace(/"/g, '""')}"`).join(" OR ");
    try {
      const rows = db
        .prepare(
          `SELECT ${COLUMNS} FROM nodes_fts JOIN nodes ON nodes.rowid = nodes_fts.rowid
           WHERE nodes_fts MATCH ? LIMIT ?`,
        )
        .all(expr, LIMIT * 3);
      for (const row of rows) {
        // Re-derive which phrases this row actually contains: FTS gives the
        // document, not the per-phrase attribution we need for coverage.
        for (const phrase of phrases) record(row, phrase);
      }
    } catch (error) {
      console.log(`    FTS error: ${error.message}`);
    }
  }
  for (const s of shorts) {
    const pat = `%${s}%`;
    const rows = db
      .prepare(
        `SELECT ${COLUMNS} FROM nodes WHERE (title LIKE ? OR body LIKE ?) LIMIT ?`,
      )
      .all(pat, pat, LIMIT);
    for (const row of rows) record(row, s);
  }

  const total = phrases.length + shorts.length;
  const out = [];
  for (const e of acc.values()) {
    if (e.title.size + e.body.size === 0) continue;
    const weight = e.title.size + e.body.size * 0.5;
    out.push({
      id: e.row.id,
      title: e.row.title,
      kind: e.row.kind,
      score: weight / total,
      titleHit: e.title.size > 0,
      matched: e.title.size + e.body.size,
      total,
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

console.log(`── 2. expanded lexical recall (limit ${LIMIT}) ──\n`);
const results = [];
for (const probe of LABELLED) {
  const hits = expandedSearch(probe.q);
  const best = hits[0];
  results.push({ ...probe, hits, topScore: best ? best.score : 0 });
  console.log(
    `[${probe.family}] ${probe.q}\n   ${hits.length} hits, top coverage=${(best ? best.score : 0).toFixed(2)}` +
      (best ? `  [${best.kind}] ${String(best.title).slice(0, 44)}` : ""),
  );
  for (const h of hits.slice(0, 3)) {
    console.log(
      `      cov=${h.score.toFixed(2)} (${h.matched}/${h.total})  ${h.titleHit ? "T" : "b"}  ${String(h.title).slice(0, 44)}`,
    );
  }
}
console.log();

// ─── 3. can a coverage floor separate the families? ────────────────────────
const fam = (n) => results.filter((r) => r.family === n);
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const stat = (n) => {
  const s = fam(n).map((r) => r.topScore).sort((a, b) => a - b);
  return { min: s[0], median: s[Math.floor((s.length - 1) / 2)], max: s[s.length - 1] };
};

console.log("── 3. top-1 coverage per family ──");
for (const name of ["relevant", "irrelevant", "grey"]) {
  const s = stat(name);
  console.log(
    `  ${name.padEnd(11)} min=${s.min.toFixed(2)}  median=${s.median.toFixed(2)}  max=${s.max.toFixed(2)}`,
  );
}

const keep = fam("relevant").map((r) => r.topScore);
const drop = [...fam("irrelevant"), ...fam("grey")].map((r) => r.topScore);
const minKeep = Math.min(...keep);
const maxDrop = Math.max(...drop);
console.log(
  `\n  separation: relevant min=${minKeep.toFixed(2)}  other max=${maxDrop.toFixed(2)}  ` +
    `${minKeep > maxDrop ? "SEPARABLE" : "OVERLAP"}`,
);

// How many probes would go from ZERO lexical hits (today) to some hits?
const zeroToday = LABELLED.length; // by construction: measure the repaired path
const anyHits = results.filter((r) => r.hits.length > 0).length;
console.log(`  probes with at least one lexical hit after expansion: ${anyHits}/${LABELLED.length}`);

db.close?.();
fs.rmSync(snap.dir, { recursive: true, force: true });