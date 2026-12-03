#!/usr/bin/env node
/**
 * dsh-memory-neurode — can lexical corroboration replace a cosine floor?
 *
 * WHY THIS EXISTS
 * ---------------
 * Two experiments established that cosine similarity cannot answer "is this
 * memory relevant to that query" on this corpus:
 *
 *   calibrate-semantic-gate  no absolute statistic (abs/z/gap/ratio) separates
 *                            relevant from grey queries
 *   probe-embed-text         title-dominant vectors are the least bad variant,
 *                            and still only reach a +0.012 margin
 *
 * The reason is structural, not a tuning problem: the corpus is one project's
 * technical conversation, so every Chinese technical query is close to every
 * Chinese technical memory. bge-m3 encodes "what is this text about", and
 * "about" cannot distinguish "a question this memory answers" from "a question
 * in the same field this memory knows nothing about".
 *
 * So the signal has to come from somewhere else. The candidate is LEXICAL
 * CORROBORATION: does the query share any actual words with the memory? A
 * genuine paraphrase often shares a few content words even when it shares no
 * long substring; an unrelated question about Rust shares none with a note
 * about DSH autostart, whatever the cosine says.
 *
 * WHAT THIS MEASURES
 * For each probe, take the semantic top-N (what would be injected) and score
 * each hit's lexical coverage of the query. Then ask the operational question:
 *
 *   if we DROP every hit with zero lexical support, how much relevant
 *   material do we keep, and how much noise do we remove?
 *
 * That trade is the whole decision. Coverage is computed on content bigrams
 * with function characters removed, because raw character overlap is dominated
 * by 的/了/是 and would corroborate everything.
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
const { cosine, decodeVector, createEmbedder } = await import(
  new URL("../lib/src/embed.js", import.meta.url)
);

// ─── labelled probes ────────────────────────────────────────────────────────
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

/**
 * Characters that carry no topic. Chinese has a small closed set of these and
 * they dominate raw bigram overlap: 的/了/是 appear in nearly every sentence,
 * so without this list every query "corroborates" every memory.
 */
const STOP_CHARS = new Set(
  ("的了是在和与有我你他她它这那就都也很不要会吗呢吧啊把被让对从到为以及其之个上下中里时后前能可" +
    "一二三四五六七八九十什么怎样如何么什应该还是但而且所以如果因为虽然然后现在已经可以需要" +
    "没有不一们您请帮给做着过吗嘛哦呀哈吧么什").split(""),
);

/** Content bigrams: punctuation and stop characters are stripped first. */
function contentBigrams(text) {
  const cleaned = String(text)
    .toLowerCase()
    .replace(/[^\p{Script=Han}a-z0-9]+/gu, " ")
    .replace(/[\s]+/g, "");
  // Drop stop characters so 的/了 cannot create fake shared grams.
  const kept = [...cleaned].filter((ch) => !STOP_CHARS.has(ch)).join("");
  const out = new Set();
  if (kept.length === 1) out.add(kept);
  for (let i = 0; i + 1 < kept.length; i++) out.add(kept.slice(i, i + 2));
  return out;
}

/**
 * Latin tokens are strong evidence on their own (Rust, Cordis, token, REST),
 * so they are tracked separately: a memory that contains an identifier the
 * query also names is corroborated even if the surrounding Chinese differs.
 */
function latinTokens(text) {
  const out = new Set();
  for (const m of String(text).toLowerCase().matchAll(/[a-z][a-z0-9_.-]{1,}/g)) {
    if (m[0].length >= 2) out.add(m[0]);
  }
  return out;
}

/**
 * How much of the query's content is present in this memory, in [0,1].
 * Combines character bigrams (CJK) and Latin tokens, taking whichever gives
 * the stronger signal — they measure the same thing on different scripts.
 */
function lexicalCoverage(query, node) {
  const qGrams = contentBigrams(query);
  const nGrams = contentBigrams(`${node.title} ${node.body}`);
  let gramHit = 0;
  for (const g of qGrams) if (nGrams.has(g)) gramHit++;
  const gramCov = qGrams.size ? gramHit / qGrams.size : 0;

  const qTok = latinTokens(query);
  const nTok = latinTokens(`${node.title} ${node.body}`);
  let tokHit = 0;
  for (const t of qTok) if (nTok.has(t)) tokHit++;
  const tokCov = qTok.size ? tokHit / qTok.size : 0;

  return { gramCov, tokCov, queryGrams: qGrams.size, queryTokens: qTok.size };
}

// ─── snapshot ───────────────────────────────────────────────────────────────
async function snapshot() {
  if (!fs.existsSync(LIVE_DB)) throw new Error(`live database not found: ${LIVE_DB}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-lex-"));
  const dst = path.join(dir, "memory.db");
  const src = new DatabaseSync(LIVE_DB, { readOnly: true });
  try {
    await backup(src, dst);
  } finally {
    src.close();
  }
  return { dir, dst };
}

const snap = await snapshot();
const db = openDb(snap.dst);
const sigRow = db
  .prepare(
    `SELECT signature AS s, count(*) AS c FROM node_vectors GROUP BY signature ORDER BY c DESC LIMIT 1`,
  )
  .get();
const signature = sigRow.s;
const rows = db
  .prepare(
    `SELECT v.node_id AS id, v.vec AS vec, n.title AS title, n.body AS body, n.kind AS kind
     FROM node_vectors v JOIN nodes n ON n.id = v.node_id WHERE v.signature = ?`,
  )
  .all(signature);
const nodes = rows.map((r) => ({ ...r, vec: decodeVector(r.vec) }));

const cfg = { provider: "http", model: "bge-m3", baseUrl: "http://127.0.0.1:11434/v1" };
const embedder = await createEmbedder(cfg, {});
if (!embedder) {
  console.error("embedder resolved to none");
  process.exit(1);
}

// ─── per-probe: semantic top-N and their lexical support ───────────────────
const LIMIT = 6;
const results = [];

for (const probe of LABELLED) {
  const [vec] = await embedder.embed([probe.q]);
  const scored = nodes.map((n) => ({ n, s: cosine(vec, n.vec) })).sort((a, b) => b.s - a.s);
  const top = scored.slice(0, LIMIT).map(({ n, s }) => ({
    node: n,
    score: s,
    ...lexicalCoverage(probe.q, n),
  }));
  results.push({ ...probe, top });
}

// ─── the operational question ──────────────────────────────────────────────
/**
 * "Zero lexical support" means the query and the memory share neither a
 * content bigram nor a Latin token. Those are the hits a paraphrase-only
 * semantic search produces and the ones that cost tokens for nothing.
 */
const isUnsupported = (h) => h.gramCov === 0 && h.tokCov === 0;

console.log(`── semantic top-${LIMIT} and lexical support ──\n`);
for (const r of results) {
  const kept = r.top.filter((h) => !isUnsupported(h)).length;
  console.log(`[${r.family}] ${r.query}   (${kept}/${r.top.length} corroborated)`);
  for (const h of r.top) {
    const flag = isUnsupported(h) ? "✗" : "✓";
    console.log(
      `   ${flag} cos=${h.score.toFixed(3)} gram=${h.gramCov.toFixed(2)} tok=${h.tokCov.toFixed(2)}  ` +
        `[${h.node.kind}] ${String(h.node.title).slice(0, 46)}`,
    );
  }
  console.log();
}

// ─── aggregate: what does dropping unsupported hits buy and cost? ──────────
const fam = (name) => results.filter((r) => r.family === name);
const keepRate = (r) => r.top.filter((h) => !isUnsupported(h)).length / r.top.length;
const avg = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);

console.log("── drop every unsupported hit ──");
for (const name of ["relevant", "irrelevant", "grey"]) {
  const rs = fam(name);
  console.log(
    `  ${name.padEnd(11)} avg kept=${(avg(rs.map(keepRate)) * 100).toFixed(0)}%  ` +
      `probes fully emptied=${rs.filter((r) => keepRate(r) === 0).length}/${rs.length}`,
  );
}
console.log();

/**
 * The decision table. A gate at "keep only corroborated hits" is only worth it
 * if it keeps relevant material: emptying a relevant probe loses the knowledge
 * the layer exists to provide.
 */
console.log("── what a corroboration gate would do ──");
for (const r of results) {
  const kept = r.top.filter((h) => !isUnsupported(h));
  const status = kept.length === 0 ? "EMPTY" : `keep ${kept.length}`;
  console.log(
    `  ${r.family.padEnd(10)} ${status.padEnd(8)} ${r.query}` +
      (kept.length ? `  → ${String(kept[0].node.title).slice(0, 40)}` : ""),
  );
}

db.close?.();
fs.rmSync(snap.dir, { recursive: true, force: true });