#!/usr/bin/env node
/**
 * dsh-memory-neurode — recall/injection quality meter.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every tuning decision on this plugin (thresholds, RRF k, strength folding,
 * token budget) was being made without a way to tell whether it helped. This
 * script is the measuring stick, built BEFORE any of those changes so each one
 * can be proven rather than assumed.
 *
 * THE ONE HARD RULE
 * -----------------
 * The live database is never written to. `recall()` calls `touch()`, which
 * bumps access_count — so running the meter against the live file would
 * corrupt the very distribution it is trying to measure. We snapshot via
 * `backup()` into a temp file and run the full path against the copy.
 *
 * WHAT IT MEASURES (both directions)
 * ----------------------------------
 * Waste (over-recall):
 *   - selfmatch   the query is lexically the stored turn itself. Unavoidable
 *                 while the capture key and the injection query are both the
 *                 user's own words.
 *   - process     an instruction-only turn ("继续", "已经重启了") surfaced
 *   - irrelevant  no character-bigram overlap with the query at all
 *   - recent      the lexical search found nothing and recall fell back to
 *                 "newest six" — relevance zero by construction
 * Loss (under-recall):
 *   - missed      a hand-written note/decision that SHOULD have surfaced did
 *                 not. This is the dimension that matters most: those nodes
 *                 are the entire asset side of the memory layer.
 *
 * FIDELITY
 * --------
 * The meter replays the real injection path: recall(limit=recallMaxNodes) →
 * filterRecallHits(cross-session gate) → per-hit formatting. Cross-session
 * filtering needs a "current session", and which one you pick changes the
 * answer, so it is explicit (`--session`), defaulting to the most recently
 * active session — the same situation a live turn faces.
 *
 * USAGE
 *   node scripts/measure-injection.mjs                    # latest session
 *   node scripts/measure-injection.mjs --session none      # no gate (worst case)
 *   node scripts/measure-injection.mjs --session all       # union of sessions
 *   node scripts/measure-injection.mjs --mode hybrid       # include semantic
 *   node scripts/measure-injection.mjs --compare <json>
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
const BASELINE_DIR = path.join(ROOT, "scripts", "baselines");

const { openDb } = await import(new URL("../lib/src/db.js", import.meta.url));
const { recall, recallHybrid, suppressSelfMatch } = await import(
  new URL("../lib/src/recall.js", import.meta.url)
);

/**
 * Mirrors `filterRecallHits` in host/dsh.ts. Inlined rather than imported on
 * purpose: that module pulls in the Cordis host surface, and a measuring stick
 * must not depend on the thing it measures.
 *
 * The gate: a same-session hit (or a sessionless note/decision) always passes;
 * a hit from another session only passes on a title-level FTS match or a graph
 * expansion. A body-only LIKE match or the recency fallback is noise across
 * sessions and is dropped.
 */
function filterRecallHits(hits, currentSessionId) {
  if (!currentSessionId) return hits;
  return hits.filter((h) => {
    const sid = h.node.sessionId;
    if (!sid || sid === currentSessionId) return true;
    return h.via === "fts" || h.via === "graph" || h.via === "vector";
  });
}

// ─── fixtures ───────────────────────────────────────────────────────────────
/**
 * Four query families. A single aggregate number would hide that they fail in
 * completely different ways.
 */
const CASES = [
  // A — self-match trap: repeating an instruction that is itself a stored turn.
  { id: "a1", family: "selfmatch", query: "继续，刚才重启了下", expect: [] },
  { id: "a2", family: "selfmatch", query: "已经重启了", expect: [] },

  // B — asset recall: these six nodes are the whole point of the memory layer.
  { id: "b1", family: "asset", query: "图谱里的节点半径是怎么决定的", expect: ["分位数"] },
  { id: "b2", family: "asset", query: "为什么笔记和决策这些类型不会自动捕获", expect: ["手动写入"] },
  { id: "b3", family: "asset", query: "static inject 会导致什么样的失败", expect: ["Cordis"] },
  { id: "b4", family: "asset", query: "插件报 service unavailable 的真正根因", expect: ["config"] },

  // C — realistic long queries, including a non-segmented Chinese run.
  {
    id: "c1",
    family: "realistic",
    query: "针对暴露问题，优先进行本质的优化，为了防止冲动优化产生的破坏，再次深度分析原因，确认优化方向",
    expect: [],
  },
  { id: "c2", family: "realistic", query: "记忆注入的上下文质量和token消耗", expect: [] },
  { id: "c3", family: "realistic", query: "把 NEURON_R_MAX 从 10.5 调到 9", expect: ["NEURON_R_MAX"] },

  // D — nothing relevant exists on purpose; a good meter should return little.
  { id: "d1", family: "noise", query: "今天天气怎么样", expect: [] },
];

// ─── text metrics ───────────────────────────────────────────────────────────
const PUNCT = /[\s\p{P}\p{S}]/gu;

function bigrams(text) {
  const t = String(text).toLowerCase().replace(PUNCT, "");
  const out = new Set();
  if (t.length === 1) out.add(t);
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  return out;
}

/** How much of the query's surface appears in the target (0..1). */
function coverage(query, target) {
  const q = bigrams(query);
  if (q.size === 0) return 0;
  const t = bigrams(target);
  let hit = 0;
  for (const g of q) if (t.has(g)) hit++;
  return hit / q.size;
}

function jaccard(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 && B.size === 0) return 1;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Instruction-only titles: a turn whose whole content is "do the obvious next thing". */
const PROCESS_RE = /^(继续|已经|重启|好了|成功了|嗯|可以|谢谢|更新进度|我重启|失败|折中|没问题)/;
function isProcess(title) {
  const t = String(title).trim();
  if (t.length <= 10 && PROCESS_RE.test(t)) return true;
  return t.length <= 6;
}

/**
 * The capture key IS the user's question and the injection query IS the user's
 * next question, so a repeated instruction matches its own stored copy by
 * construction. Detected as high title-level surface identity.
 */
function isSelfMatch(query, title) {
  const q = String(query).replace(PUNCT, "");
  const t = String(title).replace(PUNCT, "");
  if (!q || !t) return false;
  if (q === t) return true;
  if (t.length >= 4 && q.includes(t)) return true;
  if (q.length >= 4 && t.includes(q)) return true;
  return jaccard(query, title) >= 0.6;
}

function containsAny(text, needles) {
  const low = String(text).toLowerCase();
  return needles.some((n) => low.includes(String(n).toLowerCase()));
}

// ─── snapshot: never touch the live file ────────────────────────────────────
async function snapshot() {
  if (!fs.existsSync(LIVE_DB)) throw new Error(`live database not found: ${LIVE_DB}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-meter-"));
  const dst = path.join(dir, "memory.db");
  const src = new DatabaseSync(LIVE_DB, { readOnly: true });
  try {
    await backup(src, dst);
  } finally {
    src.close();
  }
  return { dir, dst };
}

// ─── autostart: mirror the host so the meter measures reality ───────────────
/**
 * The meter used to build its embedder WITHOUT the autostart config, so when
 * the local server was idle-shut it measured the degraded lexical path while
 * reporting as if semantic recall were broken. That mis-attribution is the
 * whole reason this reader exists: read the same block the plugin reads, so
 * "what the meter sees" equals "what a live turn sees".
 *
 * A minimal hand-rolled reader — one block, flat scalars, one nested env map —
 * rather than a YAML dependency for a script that must stay zero-dep.
 */
function readAutostart(root) {
  let yml;
  try {
    yml = fs.readFileSync(path.join(root, "cordis.patch.yml"), "utf8");
  } catch {
    return null;
  }
  const lines = yml.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*autostart:\s*$/.test(l));
  if (start < 0) return null;
  const base = lines[start].match(/^\s*/)[0].length;

  const cfg = { enabled: false, args: [], env: {} };
  let envIndent = -1;
  for (let j = start + 1; j < lines.length; j++) {
    const raw = lines[j];
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indent = raw.match(/^\s*/)[0].length;
    if (indent <= base) break;

    // Inside the env map EVERY line is a child-env pair, including ones that
    // look like top-level keys (OLLAMA_MODELS: "F:\\Ollama\\models"). Testing
    // the generic pattern first would silently flatten them onto the config
    // and spawn a server with no model directory — which starts fine and then
    // 404s on every embedding request.
    if (envIndent > 0 && indent >= envIndent) {
      const kv = raw.trim().match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
      if (kv) cfg.env[kv[1]] = unquote(kv[2]);
      continue;
    }

    const m = raw.trim().match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    const val = m[2];
    if (key === "env") {
      envIndent = indent + 2;
      continue;
    }
    if (key === "enabled") cfg.enabled = val.trim() === "true";
    else if (key === "args") {
      const inner = val.replace(/^\[|\]$/g, "").trim();
      cfg.args = inner ? inner.split(",").map((s) => unquote(s)) : [];
    } else if (key === "readyTimeoutMs" || key === "idleShutdownMs" || key === "readyTtlMs") {
      cfg[key] = Number(val);
    } else if (val.trim()) cfg[key] = unquote(val);
  }
  return cfg.enabled ? cfg : null;
}

function unquote(value) {
  const t = String(value).trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).replace(/\\\\/g, "\\");
  }
  return t.replace(/\s+#.*$/, "");
}

// ─── semantic probe ─────────────────────────────────────────────────────────
/**
 * Reports whether semantic recall can actually run, and — crucially — whether
 * the endpoint had to be woken up. A local server that is idle-shut is NOT a
 * fault: the plugin's keeper starts it on demand. Only a failed wake-up means
 * this run measured the degraded lexical path, and the report must say which.
 */
async function probeSemantic() {
  const { createEmbedder } = await import(new URL("../lib/src/embed.js", import.meta.url));
  const cfg = {
    provider: "http",
    model: "bge-m3",
    baseUrl: "http://127.0.0.1:11434/v1",
    autostart,
  };
  const wasUp = await (async () => {
    try {
      const res = await fetch("http://127.0.0.1:11434/api/version", { signal: AbortSignal.timeout(1500) });
      return res.ok;
    } catch {
      return false;
    }
  })();
  try {
    const emb = await createEmbedder(cfg, {});
    if (!emb) return { configured: false, reachable: false, detail: "provider resolves to none" };
    const t0 = Date.now();
    await emb.embed(["探测端点是否可用"]);
    return {
      configured: true,
      reachable: true,
      wasUp,
      wokenByKeeper: !wasUp,
      detail: `embedded in ${Date.now() - t0}ms`,
      embedder: emb,
    };
  } catch (error) {
    return {
      configured: true,
      reachable: false,
      wasUp,
      wokenByKeeper: false,
      detail: String(error?.message ?? error).slice(0, 200),
      embedder: null,
    };
  }
}

// ─── run ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const mode = flag("mode", "lexical");
const sessionMode = flag("session", "latest"); // latest | none | all
const minScore = Number(flag("minScore", 0.2)); // semantic cosine floor
const rrfK = Number(flag("rrfK", 60));
// Slots semantic similarity may fill when lexical found nothing. 0 reproduces
// the behaviour before the budget existed, which is what makes an A/B possible.
const semanticOnlyCap = Number(flag("semanticOnlyCap", 2));
const jsonOnly = argv.includes("--json");
const comparePath = flag("compare");
// Mirrors the plugin's own autostart block so an idle-shut local server is woken
// the same way a live turn would wake it, instead of silently measuring the
// degraded lexical path and blaming the plugin for it.
const autostart = argv.includes("--no-autostart") ? null : readAutostart(ROOT);
const LIMIT = 6; // matches config.recallMaxNodes

const snap = await snapshot();
const db = openDb(snap.dst);
const now = Date.now();

const liveRows = (() => {
  const q = new DatabaseSync(snap.dst, { readOnly: true });
  try {
    return q.prepare(`SELECT kind, title, access_count, length(body) bl, session_id, updated_at FROM nodes`).all();
  } finally {
    q.close();
  }
})();

/**
 * Which session the meter pretends to be. "latest" is the honest default: a
 * live turn always happens inside the newest session, and that is what decides
 * whether a hit survives the cross-session gate.
 */
function resolveCurrentSession() {
  if (sessionMode === "none") return undefined;
  if (sessionMode === "all") return "";
  const withSid = liveRows.filter((r) => r.session_id).sort((a, b) => b.updated_at - a.updated_at);
  return withSid.length ? String(withSid[0].session_id) : undefined;
}
const currentSession = resolveCurrentSession();

const written = liveRows.filter((r) => r.kind !== "turn");
const turns = liveRows.filter((r) => r.kind === "turn");
const accSum = (list) => list.reduce((s, r) => s + r.access_count, 0);

const semantic = mode === "hybrid" ? await probeSemantic() : null;
const embedder = semantic?.reachable ? semantic.embedder : null;

const results = [];
for (const c of CASES) {
  let raw;
  try {
    raw = embedder
      ? await recallHybrid(db, c.query, {
          limit: LIMIT,
          embedder,
          semanticMinScore: minScore,
          semanticOnlyCap,
          rrfK,
        })
      : recall(db, c.query, { limit: LIMIT });
  } catch (error) {
    raw = [];
    c.error = String(error?.message ?? error).slice(0, 140);
  }

  // Replay the injection gate: cross-session hits only survive on a strong match.
  const gated = sessionMode === "all" ? raw : filterRecallHits(raw, currentSession || undefined);

  // Replay the injection-time echo suppression, so this run measures the path a
  // live turn takes. --no-suppress measures the pre-change behaviour.
  const surviving = suppressSelfMatch(gated, c.query, {
    enabled: !argv.includes("--no-suppress"),
    maxTitleChars: Number(flag("selfMatchMaxTitleChars", 6)),
  });

  const items = surviving.map((h) => {
    const n = h.node;
    const expected = c.expect.length > 0 && containsAny(n.title + "\n" + n.body, c.expect);
    const via = String(h.via ?? "lexical");
    const self = isSelfMatch(c.query, n.title);
    const process = isProcess(n.title);
    const cov = coverage(c.query, n.body);
    let label;
    if (expected) label = "hit";
    else if (self) label = "selfmatch";
    else if (process) label = "process";
    else if (via === "recent") label = "recent";
    else if (cov < 0.08) label = "irrelevant";
    else label = "relevant";
    return {
      kind: n.kind,
      scope: n.scope,
      title: n.title.slice(0, 60),
      chars: n.body.length,
      via,
      score: Number(h.score?.toFixed(4) ?? 0),
      coverage: Number(cov.toFixed(3)),
      label,
    };
  });

  const chars = items.reduce((s, i) => s + i.chars, 0);
  const count = (l) => items.filter((i) => i.label === l).length;
  results.push({
    id: c.id,
    family: c.family,
    query: c.query,
    expect: c.expect,
    count: items.length,
    dropped: raw.length - surviving.length,
    droppedByGate: raw.length - gated.length,
    droppedBySelfMatch: gated.length - surviving.length,
    chars,
    tokens: Math.round(chars / 4), // DSH heuristic: CHARS_PER_TOKEN = 4
    expectedHit: c.expect.length > 0 ? items.some((i) => i.label === "hit") : null,
    buckets: {
      hit: count("hit"),
      selfmatch: count("selfmatch"),
      process: count("process"),
      recent: count("recent"),
      irrelevant: count("irrelevant"),
      relevant: count("relevant"),
    },
    // Split the asset question in two: did a written node surface, and did any
    // turn merely happen to contain the keyword?
    writtenHit: items.some((i) => i.kind !== "turn" && i.label === "hit"),
    items,
  });
}

db.close();
fs.rmSync(snap.dir, { recursive: true, force: true });

// ─── aggregate ──────────────────────────────────────────────────────────────
const totalChars = results.reduce((s, r) => s + r.chars, 0);
const totalItems = results.reduce((s, r) => s + r.count, 0);
const totalDropped = results.reduce((s, r) => s + r.dropped, 0);
const totalDroppedByGate = results.reduce((s, r) => s + r.droppedByGate, 0);
const totalDroppedBySelfMatch = results.reduce((s, r) => s + r.droppedBySelfMatch, 0);
const sum = (f) => results.reduce((s, r) => s + r.buckets[f], 0);
const assetCases = results.filter((r) => r.family === "asset");
const missedCases = assetCases.filter((r) => r.expectedHit === false);
const noise = () => sum("selfmatch") + sum("process") + sum("recent") + sum("irrelevant");

const report = {
  generatedAt: new Date(now).toISOString(),
  liveDb: LIVE_DB,
  mode,
  sessionMode,
  minScore,
  rrfK,
  suppressSelfMatch: !argv.includes("--no-suppress"),
  currentSession: currentSession === undefined ? null : currentSession,
  semantic: semantic
    ? {
        configured: semantic.configured,
        reachable: semantic.reachable,
        wasUp: semantic.wasUp,
        wokenByKeeper: semantic.wokenByKeeper,
        detail: semantic.detail,
        autostart: autostart ? { enabled: true, command: autostart.command } : null,
      }
    : null,
  limit: LIMIT,
  library: {
    nodes: liveRows.length,
    turns: turns.length,
    written: written.length,
    writtenAccessSum: accSum(written),
    turnAccessSum: accSum(turns),
    writtenByKind: written.reduce((m, r) => ((m[r.kind] = (m[r.kind] ?? 0) + 1), m), {}),
    writtenNeverUsed: written.filter((r) => r.access_count === 0).length,
  },
  totals: {
    queries: results.length,
    items: totalItems,
    droppedByGate: totalDropped,
    chars: totalChars,
    tokens: Math.round(totalChars / 4),
    avgItemsPerQuery: Number((totalItems / results.length).toFixed(2)),
    avgTokensPerQuery: Math.round(totalChars / 4 / results.length),
    buckets: {
      hit: sum("hit"),
      selfmatch: sum("selfmatch"),
      process: sum("process"),
      recent: sum("recent"),
      irrelevant: sum("irrelevant"),
      relevant: sum("relevant"),
    },
    noiseCount: noise(),
    noiseRate: Number((noise() / Math.max(1, totalItems)).toFixed(3)),
    assetRecall: {
      cases: assetCases.length,
      recalled: assetCases.filter((r) => r.expectedHit).length,
      writtenRecalled: assetCases.filter((r) => r.writtenHit).length,
      missed: missedCases.length,
      missedIds: missedCases.map((r) => r.id),
    },
  },
  cases: results,
};

// ─── print ──────────────────────────────────────────────────────────────────
if (!jsonOnly) {
  const pad = (s, n) => String(s).padEnd(n);
  const lpad = (s, n) => String(s).padStart(n);
  console.log(`\n注入质量度量  ${report.generatedAt}  mode=${mode}  minScore=${minScore}  rrfK=${rrfK}  session=${sessionMode}  limit=${LIMIT}`);
  console.log(`库：${report.library.nodes} 节点（turn ${turns.length} / 手写 ${written.length}）`);
  console.log(
    `召回配额历史分配：turn ${report.library.turnAccessSum} 次  vs  手写记忆 ${report.library.writtenAccessSum} 次` +
      `   （手写中 ${report.library.writtenNeverUsed}/${written.length} 条从未被召回过）`,
  );
  if (semantic) {
    const how = !semantic.reachable
      ? `不可达 → 本次测量走的是降级后的纯词法路径${autostart ? "（keeper 拉起失败）" : "（未启用 autostart）"}：${semantic.detail}`
      : semantic.wokenByKeeper
        ? `可用（本次由 keeper 按需拉起，此前空闲关闭）`
        : `可用（测量开始时已在运行）`;
    console.log(`语义端点：${how}`);
  }
  if (totalDropped > 0) {
    console.log(
      `闸门共丢弃：${totalDropped} 条（跨会话 ${totalDroppedByGate} / 自匹配回显 ${totalDroppedBySelfMatch}）`,
    );
  }

  console.log("");
  console.log(
    pad("case", 6) + pad("family", 11) + pad("条数", 6) + pad("tok", 7) + pad("命中", 6) +
      pad("自匹配", 8) + pad("过程态", 8) + pad("兜底", 6) + pad("无关", 6) + "漏召",
  );
  console.log("-".repeat(92));
  for (const r of results) {
    const b = r.buckets;
    console.log(
      pad(r.id, 6) + pad(r.family, 11) + pad(r.count, 6) + pad(r.tokens, 7) + pad(b.hit, 6) +
        pad(b.selfmatch, 8) + pad(b.process, 8) + pad(b.recent, 6) + pad(b.irrelevant, 6) +
        (r.expectedHit === false ? "  ✗" : ""),
    );
  }
  console.log("-".repeat(92));
  const t = report.totals;
  console.log(
    pad("合计", 6) + pad("", 11) + pad(t.items, 6) + pad(t.tokens, 7) + pad(t.buckets.hit, 6) +
      pad(t.buckets.selfmatch, 8) + pad(t.buckets.process, 8) + pad(t.buckets.recent, 6) + pad(t.buckets.irrelevant, 6),
  );
  console.log(
    `\n每次注入平均：${t.avgItemsPerQuery} 条 / ${t.avgTokensPerQuery} tokens；` +
      `噪音 ${(t.noiseRate * 100).toFixed(0)}%（自匹配 ${t.buckets.selfmatch} / 过程态 ${t.buckets.process} / 兜底 ${t.buckets.recent} / 无关 ${t.buckets.irrelevant}）`,
  );
  console.log(
    `手写知识召回：${t.assetRecall.writtenRecalled}/${t.assetRecall.cases} 命中了手写节点` +
      `；关键词层面 ${t.assetRecall.recalled}/${t.assetRecall.cases}` +
      (t.assetRecall.missed ? `，漏召 ${t.assetRecall.missedIds.join(", ")}` : "，无漏召"),
  );

  console.log("\n明细：");
  for (const r of results) {
    console.log(`\n  ${r.id} [${r.family}] "${r.query.slice(0, 46)}"  → ${r.count} 条 / ${r.tokens} tok  (跨会话丢弃 ${r.droppedByGate} / 自匹配丢弃 ${r.droppedBySelfMatch})`);
    if (r.items.length === 0) console.log("    （空）");
    for (const i of r.items) {
      const mark = i.label === "hit" ? "✓" : i.label === "relevant" ? "·" : "✗";
      console.log(
        `    ${mark} ${i.label.padEnd(10)} via=${i.via.padEnd(8)} cov=${lpad(i.coverage.toFixed(2), 5)}  ${i.kind.padEnd(8)} ${i.title}`,
      );
    }
  }

  if (comparePath) {
    const prev = JSON.parse(fs.readFileSync(comparePath, "utf8"));
    const p = prev.totals;
    const d = (a, b) => `${a - b >= 0 ? "+" : ""}${a - b}`;
    console.log(`\n对比基线 ${path.basename(comparePath)}（${prev.generatedAt}）：`);
    console.log(`  条数      ${p.items} → ${t.items}  (${d(t.items, p.items)})`);
    console.log(`  tokens    ${p.tokens} → ${t.tokens}  (${d(t.tokens, p.tokens)})`);
    console.log(`  自匹配    ${p.buckets.selfmatch} → ${t.buckets.selfmatch}  (${d(t.buckets.selfmatch, p.buckets.selfmatch)})`);
    console.log(`  过程态    ${p.buckets.process} → ${t.buckets.process}  (${d(t.buckets.process, p.buckets.process)})`);
    console.log(`  兜底      ${p.buckets.recent} → ${t.buckets.recent}  (${d(t.buckets.recent, p.buckets.recent)})`);
    console.log(`  无关      ${p.buckets.irrelevant} → ${t.buckets.irrelevant}  (${d(t.buckets.irrelevant, p.buckets.irrelevant)})`);
    console.log(`  手写召回  ${p.assetRecall.writtenRecalled}/${p.assetRecall.cases} → ${t.assetRecall.writtenRecalled}/${t.assetRecall.cases}`);
  }
}

// ─── persist ────────────────────────────────────────────────────────────────
fs.mkdirSync(BASELINE_DIR, { recursive: true });
const stamp = new Date(now).toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outPath = path.join(BASELINE_DIR, `baseline-${stamp}.json`);
fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
if (jsonOnly) console.log(JSON.stringify(report, null, 2));
else console.log(`\n基线已写入 ${path.relative(ROOT, outPath)}`);