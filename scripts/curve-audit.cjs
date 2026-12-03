#!/usr/bin/env node
/**
 * 遗忘曲线体检：把库里每条记忆换算成「距离被 GC 还有多少天」。
 *
 * 只读，不修改任何数据。
 *
 * 曲线（src/store.ts: strength()）：
 *   strength = (1 + ln(1 + accessCount)) / (1 + daysSinceLastAccess / 7)
 * 阈值 strengthFloor = 0.05，所以一条记忆「还剩多久」可以由同一条公式反解：
 *   horizon = 7 * (base / floor - 1)        自 lastAccess 起算的总寿命
 *   left    = horizon - daysSinceLastAccess
 *
 * turn 是例外：空问题 turn 由「闲置 7 天」收回（turnIdleDays），
 * 与强度无关——因为空指令被当填充物注入，召回次数反而最高。
 */
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");

const DB =
  process.env.MEMORY_DB ||
  path.join(os.homedir(), ".dsh", "memory-neurode", "memory.db");

// ─── 与 cordis.patch.yml 的 maintenance 段保持一致 ─────────────────────
const FLOOR = 0.05; // strengthFloor
const TURN_IDLE_DAYS = 7; // turnIdleDays
const MIN_TURN_CHARS = 3; // minTurnChars（写侧门共用）
const MIN_AGE_DAYS = 1; // gc 默认 minAgeDays

const DAY = 86_400_000;
// 与 src/text.ts 的 PARTICLE_RE / questionContentLength 同源
const PARTICLE_RE =
  /继续|接着|然后|刚才|现在|已经|还是|一下|我们|我|你|了|的|呢|吗|啊|吧|嗯|好|可以|谢谢|收到|明白|没问题|ok|成功|重启|刷新|重装/g;
const contentLen = (q) =>
  String(q ?? "")
    .replace(/[\s\p{P}\p{S}]/gu, "")
    .replace(PARTICLE_RE, "").length;

const baseOf = (a) => 1 + Math.log1p(Math.max(0, a));
const strengthAt = (acc, days) => baseOf(acc) / (1 + days / 7);
const horizonDays = (acc) => 7 * (baseOf(acc) / FLOOR - 1);

let db;
try {
  db = new DatabaseSync(DB, { readOnly: true });
} catch (err) {
  console.error(`无法打开 ${DB}\n${err.message}`);
  process.exit(1);
}

const now = Date.now();
const rows = db
  .prepare(
    `SELECT id, kind, scope, title, access_count AS acc,
            last_access_at AS la, created_at AS ca
       FROM nodes`,
  )
  .all();

const items = rows.map((r) => {
  const acc = Number(r.acc ?? 0);
  const anchor = r.la ?? r.ca;
  const days = Math.max(0, (now - anchor) / DAY);
  const contentless = r.kind === "turn" && contentLen(r.title) < MIN_TURN_CHARS;
  const exempt = r.kind === "doc" || r.kind === "chunk"; // 用户库，永不 GC
  const tooYoung = days < MIN_AGE_DAYS; // minAgeDays 内一律不动

  let rule, left;
  if (exempt) {
    rule = "exempt";
    left = Infinity;
  } else if (contentless) {
    rule = "idle-7d";
    left = TURN_IDLE_DAYS - days;
  } else {
    rule = "curve";
    left = horizonDays(acc) - days;
  }
  return {
    kind: r.kind,
    scope: r.scope,
    title: String(r.title ?? "").replace(/\s+/g, " ").slice(0, 40),
    acc,
    days: +days.toFixed(1),
    strength: +strengthAt(acc, days).toFixed(3),
    rule,
    left: Number.isFinite(left) ? +left.toFixed(0) : "∞",
    tooYoung,
  };
});

// ─── 输出 ─────────────────────────────────────────────────────────
const pct = (v) => `${(v * 100).toFixed(0)}%`;
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

console.log(`库: ${DB}`);
console.log(
  `参数: strengthFloor=${FLOOR}  turnIdleDays=${TURN_IDLE_DAYS}  retentionDays=0(关闭)  minAgeDays=${MIN_AGE_DAYS}`,
);
console.log(`节点: ${items.length}\n`);

// 曲线寿命的刻度：纯理论，与库里实际数据无关
console.log("── 理论刻度：没再被召回时，多久落到 floor ──");
for (const a of [0, 1, 2, 5, 10, 20, 40]) {
  const h = horizonDays(a);
  console.log(
    `  recall ${lpad(a, 2)} 次 → ${lpad(h.toFixed(0), 4)} 天 (${(h / 30.4).toFixed(1)} 个月)  [base=${baseOf(a).toFixed(2)}]`,
  );
}

// 分组统计
const byKind = new Map();
for (const it of items) {
  if (!byKind.has(it.kind)) byKind.set(it.kind, []);
  byKind.get(it.kind).push(it);
}
console.log("\n── 按类型 ──");
console.log(
  `  ${pad("kind", 9)}${lpad("n", 4)}${lpad("mean_acc", 10)}${lpad("mean_str", 10)}${lpad("median_left", 12)}  规则`,
);
for (const [kind, list] of [...byKind].sort()) {
  const finite = list.filter((x) => Number.isFinite(x.left));
  const sorted = finite.map((x) => x.left).sort((a, b) => a - b);
  const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : "∞";
  const meanAcc = (list.reduce((s, x) => s + x.acc, 0) / list.length).toFixed(1);
  const meanStr = (list.reduce((s, x) => s + x.strength, 0) / list.length).toFixed(2);
  const rules = [...new Set(list.map((x) => x.rule))].join(",");
  console.log(
    `  ${pad(kind, 9)}${lpad(list.length, 4)}${lpad(meanAcc, 10)}${lpad(meanStr, 10)}${lpad(med, 12)}  ${rules}`,
  );
}

// 最危险的
const risky = items
  .filter((x) => Number.isFinite(x.left) && !x.tooYoung)
  .sort((a, b) => a.left - b.left)
  .slice(0, 12);

console.log("\n── 最接近被遗忘的 12 条（left = 还有几天）──");
if (!risky.length) console.log("  （没有）");
for (const it of risky) {
  console.log(
    `  ${lpad(it.left, 5)}d  ${pad(it.kind, 8)} acc=${lpad(it.acc, 3)} str=${lpad(it.strength, 5)} ${it.title}`,
  );
}

// 汇总
const live = items.filter((x) => Number.isFinite(x.left));
const soon = live.filter((x) => x.left < 30).length;
const never = items.filter((x) => !Number.isFinite(x.left)).length;
console.log("\n── 汇总 ──");
console.log(`  未来 30 天内会被回收: ${soon} / ${items.length}`);
console.log(`  永不按曲线回收 (doc/chunk): ${never}`);
const youngest = live.filter((x) => x.tooYoung).length;
if (youngest) console.log(`  处于 minAgeDays 保护期: ${youngest}`);