#!/usr/bin/env node
/**
 * dsh-memory-neurode — what text should a node be embedded from?
 *
 * THE QUESTION
 * ------------
 * Node vectors are `title + "\n" + body` truncated at DEFAULT_MAX_CHARS
 * (4000). The corpus body length is p50≈1500, up to ~3000, so for most nodes
 * the title is under 5% of the embedded text. The resulting vector describes
 * "what this whole long passage is about on average", while the query is one
 * short question. probe-hubness.mjs measured the consequence: Pearson
 * r(body length, mean similarity to everything) = 0.661, and a 10-node hub
 * list that is 11/12 auto-captured turns.
 *
 * That reframes the problem. We had been trying to pick a cosine floor to
 * reject irrelevant hits, but the vectors being compared are not "topics" at
 * all — they are diluted passage centroids, so a long rambling turn is close
 * to every query and a precise note is not especially close to its own query.
 * No floor can fix a ranking whose top is systematically wrong.
 *
 * WHAT THIS MEASURES
 * Two independent repairs, measured separately:
 *
 *   A. exclude hubs  — drop the longest bodies and re-rank with the vectors we
 *                      already have. If separation improves a lot, the cause is
 *                      confirmed and no re-embedding is needed to prove it.
 *   B. re-embed      — build new vectors from title-dominant text and re-rank.
 *                      This is the actual repair, and it costs one backfill.
 *
 * The metric is the same in both: the LOWEST top-1 score among relevant probes
 * minus the HIGHEST top-1 score among everything else. Positive = separable
 * (a threshold exists); negative = overlap (no threshold can work).
 *
 * HARD RULE: read-only. The live database is copied with backup() first; the
 * new vectors live only in this process's memory and are never written back.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { DatabaseSync, backup } = require("node:sqlite");

const LIVE_DB =
  process.env.NEURODE_DB ?? path.join(os.homedir(), ".dsh", "memory-neurode", "memory.db");

const { openDb } = await import(new URL("../lib/src/db.js", import.meta.url));
const { cosine, decodeVector, createEmbedder } = await import(
  new URL("../lib/src/embed.js", import.meta.url)
);

// ─── probes, labelled ───────────────────────────────────────────────────────
const RELEVANT = [
  "记忆注入的 token 消耗有多大",
  "插件重加载之后记忆图谱才刷新",
  "语义检索怎么和词法融合",
  "前缀滚动压缩有没有验证过",
  "Cordis 插件服务不可用但代码没问题",
  "遗忘曲线应该作用于哪些记忆",
  "REST 接口怎么暴露给外部客户端",
  "方案与会话是多对多还是绑死",
];
const IRRELEVANT = [
  "今天北京天气怎么样",
  "帮我写一个快速排序算法",
  "苹果手机多少钱",
  "推荐几部科幻电影",
  "红烧肉怎么做",
];
const GREY = [
  "Rust 的 borrow checker 怎么工作",
  "Kubernetes 的 pod 调度策略",
  "PostgreSQL 的 MVCC 实现原理",
  "Linux 内核的 CFS 调度器",
  "浏览器渲染管线里合成层的开销",
  "怎样用 CUDA 优化矩阵乘法",
  "TCP 拥塞控制的公平性证明",
];
const ALL = [
  ...RELEVANT.map((q) => ({ q, family: "relevant" })),
  ...IRRELEVANT.map((q) => ({ q, family: "irrelevant" })),
  ...GREY.map((q) => ({ q, family: "grey" })),
];

// ─── snapshot ───────────────────────────────────────────────────────────────
async function snapshot() {
  if (!fs.existsSync(LIVE_DB)) throw new Error(`live database not found: ${LIVE_DB}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-text-"));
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
    `SELECT v.node_id AS id, v.vec AS vec, n.title AS title, n.body AS body,
            n.kind AS kind, length(n.body) AS bodyLen
     FROM node_vectors v JOIN nodes n ON n.id = v.node_id
     WHERE v.signature = ?`,
  )
  .all(signature);

const nodes = rows.map((r) => ({
  id: r.id,
  title: r.title,
  body: r.body,
  kind: r.kind,
  bodyLen: r.bodyLen,
  vec: decodeVector(r.vec),
}));

console.log(`vectors: ${nodes.length} (${signature})  probes: ${ALL.length}\n`);

const cfg = { provider: "http", model: "bge-m3", baseUrl: "http://127.0.0.1:11434/v1" };
const embedder = await createEmbedder(cfg, {});
if (!embedder) {
  console.error("embedder resolved to none — is Ollama up?");
  process.exit(1);
}

// Embed every probe once; reuse across all variants.
const probeVecs = [];
for (const item of ALL) {
  const [v] = await embedder.embed([item.q]);
  probeVecs.push({ ...item, vec: v });
}

// ─── ranking helper ─────────────────────────────────────────────────────────
/**
 * Rank nodes for one probe vector and return the best score plus the winner.
 * `exclude` lets us drop the hub tail and see whether the remainder separates.
 */
function rank(probeVec, subset) {
  let best = -Infinity;
  let bestNode = null;
  for (const n of subset) {
    const s = cosine(probeVec, n.vec);
    if (s > best) {
      best = s;
      bestNode = n;
    }
  }
  return { score: best, node: bestNode };
}

/**
 * Separation of one variant: min(relevant top1) - max(other top1).
 * Positive means a single cosine floor could in principle work.
 */
function evaluate(label, subset, detail = false) {
  const byFamily = { relevant: [], irrelevant: [], grey: [] };
  for (const probe of probeVecs) {
    const r = rank(probe.vec, subset);
    byFamily[probe.family].push({ ...r, query: probe.q });
  }
  const keep = byFamily.relevant.map((r) => r.score);
  const drop = [...byFamily.irrelevant, ...byFamily.grey].map((r) => r.score);
  const minKeep = Math.min(...keep);
  const maxDrop = Math.max(...drop);
  const gap = minKeep - maxDrop;
  console.log(
    `${label.padEnd(30)} rel-min=${minKeep.toFixed(3)}  oth-max=${maxDrop.toFixed(3)}  ` +
      `gap=${gap >= 0 ? "+" : ""}${gap.toFixed(3)}  ${gap >= 0 ? "SEPARABLE" : "overlap"}`,
  );
  if (detail) {
    for (const fam of ["relevant", "irrelevant", "grey"]) {
      console.log(`    ${fam}:`);
      for (const r of byFamily[fam]) {
        console.log(`      ${r.score.toFixed(3)}  ${r.query}`);
        console.log(`            ↳ [${r.node.kind}] ${String(r.node.title).slice(0, 54)}`);
      }
    }
  }
  return { label, minKeep, maxDrop, gap, byFamily };
}

// ─── A. does excluding the hub tail restore separation? ─────────────────────
console.log("── A. drop the longest bodies (existing vectors) ──");
const byLen = [...nodes].sort((a, b) => b.bodyLen - a.bodyLen);
evaluate("all nodes (baseline)", nodes);
for (const cut of [5, 10, 15, 20]) {
  evaluate(`drop longest ${cut} bodies`, byLen.slice(cut));
}
const shortOnly = nodes.filter((n) => n.bodyLen <= 600);
evaluate("bodies <= 600 chars only", shortOnly);
console.log();

// ─── B. does a title-dominant vector fix it? ──────────────────────────────
/**
 * The repair under test. `title` is the subject; `body` is evidence. Repeating
 * the title is how you keep it dominant when the body is long without
 * discarding the body entirely.
 */
console.log("── B. re-embed with title-dominant text ──");
const VARIANTS = [
  { label: "title only", make: (n) => n.title },
  { label: "title x3 + body[:200]", make: (n) => `${n.title}\n${n.title}\n${n.title}\n${n.body.slice(0, 200)}` },
  { label: "title x3 + body[:600]", make: (n) => `${n.title}\n${n.title}\n${n.title}\n${n.body.slice(0, 600)}` },
  { label: "title + body[:4000] (now)", make: (n) => `${n.title}\n${n.body}`.slice(0, 4000) },
];

let best = null;
for (const variant of VARIANTS) {
  const texts = nodes.map((n) => variant.make(n));
  const vecs = await embedder.embed(texts);
  const reNodes = nodes.map((n, i) => ({ ...n, vec: vecs[i] }));
  const result = evaluate(variant.label, reNodes, process.argv.includes("--detail"));
  if (!best || result.gap > best.gap) best = result;
}

// ─── the winner, in full ────────────────────────────────────────────────────
if (best) {
  console.log(`\n── best variant: ${best.label} (gap ${best.gap.toFixed(3)}) ──`);
  for (const fam of ["relevant", "irrelevant", "grey"]) {
    console.log(`  ${fam}:`);
    for (const r of best.byFamily[fam]) {
      console.log(`    ${r.score.toFixed(3)}  ${r.query}`);
      console.log(`          ↳ [${r.node.kind}] ${String(r.node.title).slice(0, 54)}`);
    }
  }
}

db.close?.();
fs.rmSync(snap.dir, { recursive: true, force: true });