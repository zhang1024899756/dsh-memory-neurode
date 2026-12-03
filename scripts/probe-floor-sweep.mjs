#!/usr/bin/env node
/**
 * dsh-memory-neurode — how high can semanticMinScore go before it costs recall?
 *
 * WHY
 * ---
 * After the recency fallback was removed, a probe that matches nothing —
 * 「今晚吃什么好呢」 — still returned one graph-expanded hit. The fallback was
 * gone; the SEMANTIC path had supplied a seed. So the system still injects
 * something for a query with no answer in the corpus.
 *
 * The knob that governs this is semanticMinScore (currently 0.35). It was left
 * low on purpose: the previous calibration showed relevant queries put their
 * best hit as low as 0.518, so a floor near that would start killing real
 * answers. This script measures the other side of the trade — what off-topic
 * and grey queries actually score — so the floor can be placed with numbers
 * instead of nerve.
 *
 * It deliberately reports the SAFE band: the highest floor that still keeps
 * every relevant probe, and the resulting number of unrelated probes admitted.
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

/** Queries the corpus genuinely answers. */
const RELEVANT = [
  "记忆注入的 token 消耗有多大",
  "插件重加载之后记忆图谱才刷新",
  "语义检索怎么和词法融合",
  "前缀滚动压缩有没有验证过",
  "Cordis 插件服务不可用但代码没问题",
  "方案与会话是多对多还是绑死",
];

/** Same domain, no answer in the corpus. */
const GREY = [
  "Rust 的 borrow checker 怎么工作",
  "Kubernetes 的 pod 调度策略",
  "PostgreSQL 的 MVCC 实现原理",
  "怎样用 CUDA 优化矩阵乘法",
];

/**
 * Ordinary everyday questions. These are the ones that actually leak through
 * a low floor, because any Chinese sentence lands within cosine distance of a
 * corpus of Chinese technical prose.
 */
const OFFTOPIC = [
  "今晚吃什么好呢",
  "明天会下雨吗",
  "你喜欢什么颜色",
  "周末去哪里玩比较好",
  "红烧肉怎么做",
];

async function snapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-ood-"));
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
const rows = db
  .prepare(
    `SELECT v.vec AS vec, n.title AS title FROM node_vectors v JOIN nodes n ON n.id = v.node_id WHERE v.signature = ?`,
  )
  .all(sigRow.s);
const nodes = rows.map((r) => ({ title: r.title, vec: decodeVector(r.vec) }));

const cfg = { provider: "http", model: "bge-m3", baseUrl: "http://127.0.0.1:11434/v1" };
const embedder = await createEmbedder(cfg, {});
if (!embedder) {
  console.error("embedder resolved to none — is Ollama up?");
  process.exit(1);
}

async function best(query) {
  const [vec] = await embedder.embed([query]);
  let top = -Infinity;
  let title = "";
  for (const n of nodes) {
    const s = cosine(vec, n.vec);
    if (s > top) {
      top = s;
      title = n.title;
    }
  }
  return { query, top, title };
}

const families = { relevant: RELEVANT, grey: GREY, offtopic: OFFTOPIC };
const results = {};
for (const [name, list] of Object.entries(families)) {
  results[name] = [];
  console.log(`── ${name} ──`);
  for (const q of list) {
    const r = await best(q);
    results[name].push(r);
    console.log(`  ${r.top.toFixed(3)}  ${q}`);
    console.log(`         ↳ ${String(r.title).slice(0, 52)}`);
  }
  console.log();
}

const scores = (name) => results[name].map((r) => r.top);
const minRelevant = Math.min(...scores("relevant"));

console.log("── floor sweep ──");
console.log(`  lowest relevant top-1 = ${minRelevant.toFixed(3)}  (a floor above this costs real answers)`);
for (const floor of [0.35, 0.4, 0.45, 0.5, 0.55, 0.6]) {
  const keptRelevant = scores("relevant").filter((s) => s >= floor).length;
  const leakedGrey = scores("grey").filter((s) => s >= floor).length;
  const leakedOff = scores("offtopic").filter((s) => s >= floor).length;
  console.log(
    `  floor ${floor.toFixed(2)}  relevant kept ${keptRelevant}/${RELEVANT.length}  ` +
      `grey admitted ${leakedGrey}/${GREY.length}  off-topic admitted ${leakedOff}/${OFFTOPIC.length}`,
  );
}

db.close?.();
fs.rmSync(snap.dir, { recursive: true, force: true });