#!/usr/bin/env node
/**
 * dsh-memory-neurode — semantic gate calibration.
 *
 * WHY THIS EXISTS
 * ---------------
 * `semanticMinScore` is an ABSOLUTE cosine floor. That is the wrong shape of
 * control: the useful cosine band depends on the embedding model and on the
 * corpus (a corpus of one project's turns is far tighter than a corpus of
 * unrelated notes). A floor picked for one setup silently means "no floor at
 * all" for another — 0.2 on this profile sits below every pairwise similarity
 * in the corpus, so semantic recall can never reject anything.
 *
 * Before replacing it we need to know WHICH statistic actually separates
 * "relevant" from "irrelevant" here. Candidates:
 *
 *   abs    top1 cosine                      — what minScore already tests
 *   z      (top1 - mean) / std              — prominence vs this query's spread
 *   gap    top1 - median                    — raw prominence
 *   ratio  top1 / median                    — prominence, scale-free
 *
 * THE MEASUREMENT THAT MATTERS
 * ----------------------------
 * Queries are in three families, and the third is the one that decides:
 *
 *   relevant   the corpus genuinely holds the answer
 *   unrelated  obviously off-topic (weather, recipes) — the easy case
 *   grey       same domain, different subject (Rust borrow checker, k8s
 *              scheduling) — lexically and topically close to the corpus, but
 *              the memory layer cannot answer it. Any gate that only works on
 *              "obviously off-topic" is useless in practice, because an agent
 *              asks technical questions all day.
 *
 * HARD RULE: the live database is never written. It is copied with `backup()`
 * first, exactly like measure-injection.mjs.
 *
 * USAGE
 *   node scripts/calibrate-semantic-gate.mjs
 *   node scripts/calibrate-semantic-gate.mjs --json out.json
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { DatabaseSync, backup } = require("node:sqlite");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_DB =
  process.env.NEURODE_DB ?? path.join(os.homedir(), ".dsh", "memory-neurode", "memory.db");

const { openDb } = await import(new URL("../lib/src/db.js", import.meta.url));
const { cosine, decodeVector, createEmbedder } = await import(
  new URL("../lib/src/embed.js", import.meta.url)
);

// ─── queries ────────────────────────────────────────────────────────────────
/** The corpus really holds these. A gate must NOT reject them. */
const RELEVANT = [
  "记忆注入的 token 消耗有多大",
  "插件重加载之后记忆图谱才刷新",
  "语义检索怎么和词法融合",
  "前缀滚动压缩有没有验证过",
  "Cordis 插件服务不可用但代码没问题",
  "Hebbian 突触强化的噪声问题",
];

/** Obviously off-topic. The easy case. */
const UNRELATED = [
  "今天北京天气怎么样",
  "帮我写一个快速排序算法",
  "苹果手机多少钱",
  "推荐几部科幻电影",
  "红烧肉怎么做",
];

/**
 * The decisive family: same broad domain, different subject, and the corpus
 * cannot answer it. If a gate only rejects the UNRELATED list it is theatre.
 */
const GREY = [
  "Rust 的 borrow checker 怎么工作",
  "Kubernetes 的 pod 调度策略",
  "PostgreSQL 的 MVCC 实现原理",
  "Linux 内核的 CFS 调度器",
  "浏览器渲染管线里合成层的开销",
];

// ─── snapshot: never touch the live file ────────────────────────────────────
async function snapshot() {
  if (!fs.existsSync(LIVE_DB)) throw new Error(`live database not found: ${LIVE_DB}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-cal-"));
  const dst = path.join(dir, "memory.db");
  const src = new DatabaseSync(LIVE_DB, { readOnly: true });
  try {
    await backup(src, dst);
  } finally {
    src.close();
  }
  return { dir, dst };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

function stats(scores) {
  const sorted = [...scores].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  const variance = sorted.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  const median = percentile(sorted, 0.5);
  const top1 = sorted[n - 1];
  return {
    top1,
    top2: n > 1 ? sorted[n - 2] : 0,
    median,
    mean,
    std,
    z: std > 0 ? (top1 - mean) / std : 0,
    gap: top1 - median,
    ratio: median > 0 ? top1 / median : 0,
  };
}

// ─── main ───────────────────────────────────────────────────────────────────
const snap = await snapshot();
const db = openDb(snap.dst);

// The vector space actually in use: the signature that covers the most nodes.
const sigRow = db
  .prepare(
    `SELECT signature AS s, count(*) AS c FROM node_vectors GROUP BY signature ORDER BY c DESC LIMIT 1`,
  )
  .get();
if (!sigRow) {
  console.error("no vectors in this database — run a backfill first");
  process.exit(1);
}
const signature = sigRow.s;
const rows = db
  .prepare(
    `SELECT v.node_id AS id, v.vec AS vec, n.title AS title
     FROM node_vectors v JOIN nodes n ON n.id = v.node_id
     WHERE v.signature = ?`,
  )
  .all(signature);
console.log(`vector space : ${signature}`);
console.log(`vectors      : ${rows.length}`);
console.log(`snapshot     : ${snap.dst}\n`);

const parsed = rows.map((r) => ({ id: r.id, title: r.title, vec: decodeVector(r.vec) }));

const cfg = { provider: "http", model: "bge-m3", baseUrl: "http://127.0.0.1:11434/v1" };
const embedder = await createEmbedder(cfg, {});
if (!embedder) {
  console.error("embedder resolved to none — is Ollama up?");
  process.exit(1);
}

async function scoreFamily(name, queries) {
  const out = [];
  for (const q of queries) {
    const [vec] = await embedder.embed([q]);
    if (!vec) continue;
    const scores = parsed.map((n) => cosine(vec, n.vec));
    const s = stats(scores);
    // Top hit, for eyeballing whether the ranking is at least sane.
    let bestIdx = 0;
    for (let i = 1; i < scores.length; i++) if (scores[i] > scores[bestIdx]) bestIdx = i;
    out.push({ query: q, ...s, topTitle: parsed[bestIdx].title });
  }
  console.log(`── ${name} ──`);
  for (const r of out) {
    console.log(
      `abs=${r.top1.toFixed(3)}  z=${r.z.toFixed(2)}  gap=${r.gap.toFixed(3)}  ` +
        `ratio=${r.ratio.toFixed(2)}  med=${r.median.toFixed(3)}  ${r.query}`,
    );
    console.log(`      ↳ ${String(r.topTitle).slice(0, 60)}`);
  }
  console.log();
  return out;
}

const relevant = await scoreFamily("RELEVANT (must pass)", RELEVANT);
const unrelated = await scoreFamily("UNRELATED (must reject)", UNRELATED);
const grey = await scoreFamily("GREY (must reject — the real test)", GREY);

// ─── separation summary ─────────────────────────────────────────────────────
/**
 * For a statistic s and a threshold t, compute how many relevant queries fall
 * below t (false rejections — expensive, they lose knowledge) and how many
 * irrelevant+grey queries sit above t (false accepts — cheap, they waste
 * tokens). The sweep prints every threshold that produces zero false
 * rejections, so the choice is read off data rather than picked by feel.
 */
function sweep(label, key) {
  const keep = [...relevant].map((r) => r[key]);
  const drop = [...unrelated, ...grey].map((r) => r[key]);
  const minKeep = Math.min(...keep);
  const maxDrop = Math.max(...drop);
  const overlap = minKeep <= maxDrop;
  console.log(
    `${label.padEnd(6)} relevant min=${minKeep.toFixed(3)}  worst-other max=${maxDrop.toFixed(3)}  ` +
      `${overlap ? "OVERLAP — no clean scalar separates these" : `SEPARABLE anywhere in ${maxDrop.toFixed(3)}..${minKeep.toFixed(3)}`}`,
  );
  return { key, minKeep, maxDrop, overlap };
}

console.log("── separation ──");
const summary = [
  sweep("abs", "top1"),
  sweep("z", "z"),
  sweep("gap", "gap"),
  sweep("ratio", "ratio"),
];
console.log();

// Per-family medians, to see which statistic moves with relevance at all.
const famMed = (arr, key) => percentile([...arr].map((r) => r[key]).sort((a, b) => a - b), 0.5);
console.log("── family medians ──");
for (const key of ["top1", "z", "gap", "ratio"]) {
  console.log(
    `${key.padEnd(6)} relevant=${famMed(relevant, key).toFixed(3)}  unrelated=${famMed(unrelated, key).toFixed(3)}  grey=${famMed(grey, key).toFixed(3)}`,
  );
}

const jsonFlag = process.argv.indexOf("--json");
if (jsonFlag > -1) {
  const out = process.argv[jsonFlag + 1];
  fs.writeFileSync(
    out,
    JSON.stringify({ signature, vectors: rows.length, relevant, unrelated, grey, summary }, null, 2),
  );
  console.log(`\nwrote ${out}`);
}

db.close?.();
fs.rmSync(snap.dir, { recursive: true, force: true });