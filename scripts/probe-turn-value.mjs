#!/usr/bin/env node
/**
 * dsh-memory-neurode — is "turns are never collected" actually hurting?
 *
 * THE CLAIM UNDER TEST
 * --------------------
 * "Contentless turns are the most frequent, so leaving them uncollectable is
 * wrong." If true, the forgetting curve cannot help even if turn is admitted,
 * because strength is computed from accessCount and contentless turns are
 * exactly the ones that get recalled most.
 *
 * So this prints, per turn, the two quantities that decide its fate:
 *   - questionContentLength(title): what the user actually asked;
 *   - accessCount / strength: how often it has been recalled.
 *
 * A positive correlation between "empty question" and "high access count"
 * means any strength-based collector is working against us: it protects the
 * noise. That is the case for a separate rule for turn, not just un-excluding
 * it from gc.
 *
 * Also simulates: with a TTL of N days, how many turns of each class go away.
 * TTL is measured from the LAST access (a turn recalled yesterday is not stale
 * just because it was created a month ago).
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
const { questionContentLength } = await import(new URL("../lib/src/recall.js", import.meta.url));
const { strength } = await import(new URL("../lib/src/store.js", import.meta.url));

async function snapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-turn-"));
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

const rows = db
  .prepare(
    `SELECT id, title, body, kind, created_at, access_count, last_access_at, session_id
     FROM nodes ORDER BY access_count DESC`,
  )
  .all();

const now = Date.now();
const turns = rows
  .filter((r) => r.kind === "turn")
  .map((r) => {
    const node = {
      scope: "global",
      kind: "turn",
      title: r.title,
      body: r.body,
      source: "test",
      sessionId: r.session_id,
      turnSeq: null,
      createdAt: r.created_at,
      updatedAt: r.created_at,
      accessCount: r.access_count,
      lastAccessAt: r.last_access_at,
      id: r.id,
    };
    const content = questionContentLength(r.title);
    const lastSeen = r.last_access_at ?? r.created_at;
    return {
      title: r.title,
      content,
      access: r.access_count,
      strength: strength(node, now),
      ageDays: (now - r.created_at) / 86_400_000,
      idleDays: (now - lastSeen) / 86_400_000,
      bodyLen: r.body ? r.body.length : 0,
    };
  });

console.log(`── ${turns.length} turn nodes ──\n`);
console.log("by question content length:");
for (const bucket of [
  { label: "empty      (0)", test: (t) => t.content === 0 },
  { label: "tiny     (1-2)", test: (t) => t.content > 0 && t.content <= 2 },
  { label: "short    (3-5)", test: (t) => t.content >= 3 && t.content <= 5 },
  { label: "real    (6-15)", test: (t) => t.content >= 6 && t.content <= 15 },
  { label: "rich     (16+)", test: (t) => t.content > 15 },
]) {
  const group = turns.filter(bucket.test);
  if (group.length === 0) {
    console.log(`  ${bucket.label}  0 nodes`);
    continue;
  }
  const avgAccess = (group.reduce((s, t) => s + t.access, 0) / group.length).toFixed(1);
  const avgStrength = (group.reduce((s, t) => s + t.strength, 0) / group.length).toFixed(2);
  const totalAccess = group.reduce((s, t) => s + t.access, 0);
  const share = ((totalAccess / turns.reduce((s, t) => s + t.access, 0)) * 100).toFixed(0);
  console.log(
    `  ${bucket.label}  ${String(group.length).padStart(3)} nodes  ` +
      `avg access ${avgAccess.padStart(5)}  avg strength ${avgStrength.padStart(5)}  ` +
      `${share}% of all recalls`,
  );
}

// The paradox, stated as a correlation-ish comparison.
const empty = turns.filter((t) => t.content === 0);
const substantive = turns.filter((t) => t.content >= 3);
const mean = (a, f) => (a.length ? a.reduce((s, x) => s + f(x), 0) / a.length : 0);
console.log(
  `\n  contentless turns: mean access ${mean(empty, (t) => t.access).toFixed(1)}, ` +
    `mean strength ${mean(empty, (t) => t.strength).toFixed(2)}`,
);
console.log(
  `  substantive turns: mean access ${mean(substantive, (t) => t.access).toFixed(1)}, ` +
    `mean strength ${mean(substantive, (t) => t.strength).toFixed(2)}`,
);
console.log(
  `  → a strength-based collector ${
    mean(empty, (t) => t.strength) > mean(substantive, (t) => t.strength) ? "PROTECTS" : "would collect"
  } the contentless ones.`,
);

console.log("\n── TTL simulation (from last access) ──");
for (const ttl of [7, 14, 30, 90]) {
  const gone = turns.filter((t) => t.idleDays > ttl);
  const goneEmpty = gone.filter((t) => t.content < 3).length;
  const goneReal = gone.length - goneEmpty;
  console.log(
    `  TTL ${String(ttl).padStart(2)}d → collects ${String(gone.length).padStart(3)} turns ` +
      `(${goneEmpty} contentless, ${goneReal} substantive); ${turns.length - gone.length} remain`,
  );
}

const oldest = turns.reduce((a, b) => (a.ageDays > b.ageDays ? a : b), turns[0]);
console.log(
  `\n  oldest turn is ${oldest.ageDays.toFixed(1)} days old; ` +
    `mean idle ${mean(turns, (t) => t.idleDays).toFixed(1)} days`,
);

db.close?.();
fs.rmSync(snap.dir, { recursive: true, force: true });