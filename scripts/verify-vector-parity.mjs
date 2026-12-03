#!/usr/bin/env node
/**
 * dsh-memory-neurode — vector parity check.
 *
 * WHY
 * ---
 * Vectors are keyed by an embedder *signature* ("http:bge-m3"). That signature
 * is a name, not a guarantee: if the model weights behind it change (re-pull,
 * different quantization, upgraded endpoint), the stored vectors and the newly
 * produced ones live in different spaces while claiming to be the same one.
 * Cosine similarity between them is then meaningless — but nothing errors, and
 * semantic recall silently returns plausible-looking garbage.
 *
 * This script catches exactly that, before semantic recall is trusted.
 *
 * HOW
 * ---
 * For a sample of stored vectors it re-embeds the node with the CURRENT model
 * and compares the new vector against the stored one. Same model => cosine
 * ≈ 1.0 (only float noise). Different weights => cosine drops well below 1,
 * usually far below.
 *
 * THE LIVE DB IS NOT WRITTEN TO: it is snapshotted into a temp file, and only
 * SELECTs run against it.
 *
 * USAGE
 *   node scripts/verify-vector-parity.mjs
 *   node scripts/verify-vector-parity.mjs --sample 20 --threshold 0.99
 *   node scripts/verify-vector-parity.mjs --json
 *
 * EXIT CODES
 *   0  all sampled vectors match (safe to trust semantic recall)
 *   1  drift detected (re-embed the corpus, or accept a new signature)
 *   2  cannot run (no endpoint, no vectors, no db)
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
const { cosine, createEmbedder, embedText } = await import(
  new URL("../lib/src/embed.js", import.meta.url)
);
const { listNodes } = await import(new URL("../lib/src/store.js", import.meta.url));
const { getVector, countVectors } = await import(new URL("../lib/src/vectors.js", import.meta.url));

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const sampleSize = Number(flag("sample", 12));
const threshold = Number(flag("threshold", 0.99));
const jsonOnly = argv.includes("--json");

function fail(message, code = 2) {
  if (jsonOnly) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  else console.error(`✗ ${message}`);
  process.exit(code);
}

if (!fs.existsSync(LIVE_DB)) fail(`live database not found: ${LIVE_DB}`);

// ─── snapshot (read-only against the live file) ─────────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-vecparity-"));
const dst = path.join(dir, "memory.db");
{
  const src = new DatabaseSync(LIVE_DB, { readOnly: true });
  try {
    await backup(src, dst);
  } finally {
    src.close();
  }
}
const db = openDb(dst);
const cleanup = () => {
  try {
    db.close();
  } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
};

const total = countVectors(db);
if (total === 0) {
  cleanup();
  fail("no stored vectors — nothing to compare (semantic recall has never backfilled)", 2);
}

// ─── current embedder ───────────────────────────────────────────────────────
// Mirrors cordis.patch.yml: provider http / bge-m3 / local Ollama.
const CONFIG = { provider: "http", model: "bge-m3", baseUrl: "http://127.0.0.1:11434/v1" };
let embedder;
try {
  embedder = await createEmbedder(CONFIG, {});
} catch (error) {
  cleanup();
  fail(`cannot build embedder: ${String(error?.message ?? error).slice(0, 200)}`, 2);
}
if (!embedder) {
  cleanup();
  fail("embedder resolves to none — semantic recall is configured off", 2);
}

const signature = String(embedder.signature ?? embedder.id ?? "unknown");

// ─── sample ─────────────────────────────────────────────────────────────────
/**
 * Sample spreads across the whole corpus rather than taking the first N: a
 * drift caused by a model swap affects every vector equally, but a partially
 * backfilled table (old + new vectors mixed) only shows up if both kinds are
 * sampled. Ordering by rowid would hide that; we take evenly spaced picks.
 */
const nodes = listNodes(db, { limit: 5000 });
const withVectors = nodes.filter((n) => getVector(db, n.id) !== null);
if (withVectors.length === 0) {
  cleanup();
  fail("stored vectors exist but none resolve to a live node (orphans only)", 2);
}

const step = Math.max(1, Math.floor(withVectors.length / Math.max(1, sampleSize)));
const picked = [];
for (let i = 0; i < withVectors.length && picked.length < sampleSize; i += step) {
  picked.push(withVectors[i]);
}

const rows = [];
for (const node of picked) {
  const stored = getVector(db, node.id);
  if (!stored) continue;
  let fresh;
  try {
    const [vec] = await embedder.embed([embedText({ title: node.title, body: node.body })]);
    fresh = vec;
  } catch (error) {
    cleanup();
    fail(`embedding failed mid-check: ${String(error?.message ?? error).slice(0, 200)}`, 2);
  }
  const cos = cosine(stored.vec, fresh);
  rows.push({
    id: node.id,
    kind: node.kind,
    title: node.title.slice(0, 50),
    storedSignature: stored.signature,
    cosine: Number(cos.toFixed(4)),
    ok: cos >= threshold,
  });
}
cleanup();

const worst = rows.reduce((m, r) => Math.min(m, r.cosine), 1);
const mean = rows.reduce((s, r) => s + r.cosine, 0) / Math.max(1, rows.length);
const drifted = rows.filter((r) => !r.ok);
const sigMismatch = rows.filter((r) => r.storedSignature !== signature);

const report = {
  ok: drifted.length === 0,
  checkedAt: new Date().toISOString(),
  liveDb: LIVE_DB,
  currentSignature: signature,
  storedVectors: total,
  sampled: rows.length,
  threshold,
  worstCosine: Number(worst.toFixed(4)),
  meanCosine: Number(mean.toFixed(4)),
  driftedCount: drifted.length,
  signatureMismatch: sigMismatch.length,
  verdict:
    drifted.length === 0
      ? "stored vectors match the current model — semantic recall is safe to trust"
      : "DRIFT: stored vectors were produced by different weights; re-embed before trusting recall",
  rows,
};

if (jsonOnly) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`\n向量一致性自检  ${report.checkedAt}`);
  console.log(`当前 signature：${signature}   库中向量：${total}   抽样：${rows.length}`);
  console.log(`阈值：${threshold}   最差余弦：${report.worstCosine}   平均余弦：${report.meanCosine}`);
  console.log("");
  for (const r of rows) {
    console.log(
      `  ${r.ok ? "✓" : "✗"} cos=${String(r.cosine).padEnd(7)} ` +
        `${r.storedSignature === signature ? "" : `[存的是 ${r.storedSignature}] `}${r.kind} ${r.title}`,
    );
  }
  console.log("");
  if (report.ok) {
    console.log(`✓ ${report.verdict}`);
  } else {
    console.log(`✗ ${report.verdict}`);
    console.log(
      `  ${drifted.length}/${rows.length} 条不匹配（最低 ${report.worstCosine}）。` +
        `\n  修复：清空 node_vectors 后让插件重新 backfill，或把 semantic.model 改成一个新名字` +
        `\n  （signature 变了，旧向量会自动作废而非被误用）。`,
    );
  }
}

process.exit(report.ok ? 0 : 1);