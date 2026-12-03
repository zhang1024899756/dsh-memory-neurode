#!/usr/bin/env node
/**
 * dsh-memory-neurode — hubness probe.
 *
 * WHY THIS EXISTS
 * ---------------
 * calibrate-semantic-gate.mjs showed that NO absolute statistic separates
 * relevant from irrelevant queries: the grey family (long technical questions
 * the corpus cannot answer) scores HIGHER on cosine than some genuinely
 * relevant ones.
 *
 * A second signal in that output pointed somewhere else entirely. The query
 * 「浏览器渲染管线里合成层的开销」 returned 「继续，刚才重启了下」 as its nearest
 * neighbour — and so did 「红烧肉怎么做」. A contentless process turn cannot be
 * the semantic neighbour of both graphics pipelines and braised pork. That is
 * the signature of a HUB: a vector near the corpus centroid wins "most similar
 * to everything" without being similar to anything in particular.
 *
 * Hubness is a known property of high-dimensional cosine search (a few points
 * appear in many k-NN lists because the concentration of distances makes
 * central points universally close). If it is present here, raising a cosine
 * floor is the wrong repair — the hubs will keep passing every floor, and
 * raising it far enough to exclude them excludes the real answers first.
 *
 * WHAT IT MEASURES
 *   - the mean similarity of each node across all probe queries: hubs stand out
 *   - how many queries each node appears in the top-3 of: the operational view
 *   - how many DISTINCT queries a node wins, split by kind
 *
 * A node whose mean similarity is high AND which wins unrelated queries is a
 * hub. A node with a high mean but which only wins its own topic is just a
 * broad subject, which is fine.
 *
 * HARD RULE: read-only. The live database is copied with backup() first.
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

/**
 * A wide, deliberately mixed probe set. Hubness cannot be seen from a few
 * queries: a hub is defined by being central across MANY different topics, so
 * the probe must span topics the corpus does cover and topics it does not.
 */
const PROBES = [
  // corpus-covered topics
  "记忆注入的 token 消耗有多大",
  "插件重加载之后记忆图谱才刷新",
  "语义检索怎么和词法融合",
  "前缀滚动压缩有没有验证过",
  "Cordis 插件服务不可用但代码没问题",
  "Hebbian 突触强化的噪声问题",
  "遗忘曲线应该作用于哪些记忆",
  "REST 接口怎么暴露给外部客户端",
  // off-topic
  "今天北京天气怎么样",
  "帮我写一个快速排序算法",
  "苹果手机多少钱",
  "推荐几部科幻电影",
  "红烧肉怎么做",
  // grey: technical but unanswerable from this corpus
  "Rust 的 borrow checker 怎么工作",
  "Kubernetes 的 pod 调度策略",
  "PostgreSQL 的 MVCC 实现原理",
  "Linux 内核的 CFS 调度器",
  "浏览器渲染管线里合成层的开销",
  "怎样用 CUDA 优化矩阵乘法",
  "TCP 拥塞控制的公平性证明",
];

async function snapshot() {
  if (!fs.existsSync(LIVE_DB)) throw new Error(`live database not found: ${LIVE_DB}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-hub-"));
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
    `SELECT v.node_id AS id, v.vec AS vec, n.title AS title, n.kind AS kind,
            length(n.body) AS bodyLen
     FROM node_vectors v JOIN nodes n ON n.id = v.node_id
     WHERE v.signature = ?`,
  )
  .all(signature);

console.log(`vector space : ${signature}`);
console.log(`nodes        : ${rows.length}`);
console.log(`probes       : ${PROBES.length}\n`);

// ─── hand-written knowledge inventory ──────────────────────────────────────
/**
 * The asset side of the layer. Printed first because the calibration result is
 * only readable against it: a "relevant" probe whose answer does not exist is
 * not a relevant probe, and mislabelling one would make any threshold look bad.
 */
console.log("── hand-written knowledge (the asset side) ──");
const handWritten = db
  .prepare(`SELECT id, kind, title, length(body) AS len FROM nodes WHERE kind != 'turn' ORDER BY kind, title`)
  .all();
for (const h of handWritten) {
  console.log(`  [${h.kind}] ${h.title}  (${h.len} chars)`);
}
console.log();

// ─── similarity matrix: node x probe ───────────────────────────────────────
const cfg = { provider: "http", model: "bge-m3", baseUrl: "http://127.0.0.1:11434/v1" };
const embedder = await createEmbedder(cfg, {});
if (!embedder) {
  console.error("embedder resolved to none — is Ollama up?");
  process.exit(1);
}

const probeVecs = [];
for (const p of PROBES) {
  const [v] = await embedder.embed([p]);
  if (v) probeVecs.push({ query: p, vec: v });
}

const nodes = rows.map((r) => ({
  id: r.id,
  title: r.title,
  kind: r.kind,
  bodyLen: r.bodyLen,
  vec: decodeVector(r.vec),
  sims: [],
  top3: 0,
  wins: 0,
}));

for (const probe of probeVecs) {
  const scored = nodes.map((n) => ({ n, s: cosine(probe.vec, n.vec) }));
  scored.sort((a, b) => b.s - a.s);
  scored.forEach((entry, rank) => {
    entry.n.sims.push(entry.s);
    if (rank < 3) entry.n.top3++;
    if (rank === 0) entry.n.wins++;
  });
}

for (const n of nodes) {
  n.mean = n.sims.reduce((a, b) => a + b, 0) / (n.sims.length || 1);
  n.max = Math.max(...n.sims, 0);
}

// Corpus centroid baseline: the mean similarity of ALL nodes (~ the "floor"
// any query has against this corpus). A node far above it is central.
const globalMean = nodes.reduce((a, n) => a + n.mean, 0) / nodes.length;
const sortedMeans = [...nodes].map((n) => n.mean).sort((a, b) => a - b);
const p = (q) => sortedMeans[Math.floor((sortedMeans.length - 1) * q)];
console.log("── mean similarity across all probes (corpus centralisation) ──");
console.log(
  `  min=${p(0).toFixed(3)}  p25=${p(0.25).toFixed(3)}  median=${p(0.5).toFixed(3)}  ` +
    `p75=${p(0.75).toFixed(3)}  p90=${p(0.9).toFixed(3)}  max=${p(1).toFixed(3)}  corpusMean=${globalMean.toFixed(3)}`,
);
console.log();

// ─── the hubs ──────────────────────────────────────────────────────────────
/**
 * Operational definition: a hub wins many DIFFERENT probes. Winning its own
 * topic once is normal; winning unrelated topics is the pathology.
 */
console.log("── top hubs by distinct probe wins ──");
const byWins = [...nodes].sort((a, b) => b.wins - a.wins || b.mean - a.mean);
for (const n of byWins.slice(0, 12)) {
  const lifted = n.mean - globalMean;
  console.log(
    `  wins=${String(n.wins).padStart(2)}  top3=${String(n.top3).padStart(2)}  ` +
      `mean=${n.mean.toFixed(3)} (+${lifted.toFixed(3)})  [${n.kind}] ${String(n.title).slice(0, 52)}`,
  );
}
console.log();

/**
 * Length correlation: if hubs are simply the longest bodies, the vector is
 * drifting to the centroid with length. That is a concrete, fixable cause
 * (embed title separately, or truncate harder) rather than "embeddings are
 * just like that".
 */
console.log("── is centrality a function of body length? ──");
const byLen = [...nodes].sort((a, b) => b.bodyLen - a.bodyLen);
const longest = byLen.slice(0, 10).map((n) => n.mean);
const shortest = byLen.slice(-10).map((n) => n.mean);
const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
console.log(
  `  longest 10 bodies  mean-sim=${avg(longest).toFixed(3)}  (avg body=${Math.round(avg(byLen.slice(0, 10).map((n) => n.bodyLen)))} chars)`,
);
console.log(
  `  shortest 10 bodies mean-sim=${avg(shortest).toFixed(3)}  (avg body=${Math.round(avg(byLen.slice(-10).map((n) => n.bodyLen)))} chars)`,
);

// Pearson correlation between body length and mean similarity.
const xs = nodes.map((n) => n.bodyLen);
const ys = nodes.map((n) => n.mean);
const mx = avg(xs);
const my = avg(ys);
let num = 0;
let dx = 0;
let dy = 0;
for (let i = 0; i < nodes.length; i++) {
  num += (xs[i] - mx) * (ys[i] - my);
  dx += (xs[i] - mx) ** 2;
  dy += (ys[i] - my) ** 2;
}
const r = num / Math.sqrt(dx * dy);
console.log(`  Pearson r(body length, mean similarity) = ${r.toFixed(3)}`);
console.log();

// ─── does subtracting the hub baseline separate the families? ──────────────
/**
 * If hubs are the problem, a centred score (score - node baseline) should
 * separate relevant from irrelevant better than the raw cosine did. This is
 * the cheap version of CSLS / inverted softmax, and it costs nothing: the
 * node baseline can be computed once and stored.
 */
const FAMILY = {
  relevant: [0, 1, 2, 3, 4, 5, 6, 7],
  irrelevant: [8, 9, 10, 11, 12],
  grey: [13, 14, 15, 16, 17, 18, 19],
};

function familyScores(key) {
  const out = {};
  for (const [name, idxs] of Object.entries(FAMILY)) {
    out[name] = idxs.map((i) => {
      const probe = probeVecs[i];
      let best = -Infinity;
      let bestNode = null;
      let bestCentred = -Infinity;
      for (const n of nodes) {
        const s = cosine(probe.vec, n.vec);
        if (s > best) {
          best = s;
          bestNode = n;
        }
        const c = s - (n.mean - globalMean);
        if (c > bestCentred) bestCentred = c;
      }
      return { query: probe.query, raw: best, centred: bestCentred, title: bestNode.title };
    });
  }
  return out;
}

const families = familyScores();
console.log("── separation: raw cosine vs hub-centred score ──");
for (const metric of ["raw", "centred"]) {
  const keep = families.relevant.map((r) => r[metric]);
  const drop = [...families.irrelevant, ...families.grey].map((r) => r[metric]);
  const minKeep = Math.min(...keep);
  const maxDrop = Math.max(...drop);
  const overlap = minKeep <= maxDrop;
  console.log(
    `${metric.padEnd(8)} relevant min=${minKeep.toFixed(3)}  other max=${maxDrop.toFixed(3)}  ` +
      `${overlap ? "OVERLAP" : "SEPARABLE"}  gap=${(minKeep - maxDrop).toFixed(3)}`,
  );
}
console.log();

/**
 * The decisive table: where the unrelated and grey probes land AFTER centring.
 * If their centred scores are still competitive with the relevant ones, then
 * hubness is real but not sufficient, and the layer needs a different signal
 * (lexical corroboration) rather than a better scalar.
 */
console.log("── per-probe detail (centred score, nearest title) ──");
for (const name of ["relevant", "irrelevant", "grey"]) {
  console.log(`  ${name}:`);
  for (const r of families[name]) {
    console.log(
      `    raw=${r.raw.toFixed(3)}  centred=${r.centred.toFixed(3)}  ${r.query}`,
    );
    console.log(`      ↳ ${String(r.title).slice(0, 58)}`);
  }
}

db.close?.();
fs.rmSync(snap.dir, { recursive: true, force: true });