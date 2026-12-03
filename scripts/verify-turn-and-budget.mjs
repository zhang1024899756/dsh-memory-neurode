#!/usr/bin/env node
/**
 * Verify the two changes of this round against the real corpus.
 *
 * PART A — turn collection
 *   The rule is "contentless AND idle >= turnIdleDays". The live DB is only
 *   ~1 day old, so nothing is collectable yet and a plain gc() would report 0
 *   and prove nothing. This fast-forwards a COPY by N days (shifting every
 *   timestamp), runs the real gc(), and reports exactly what would go — plus
 *   what must NOT go, which is the part that matters.
 *
 * PART B — injected-block budget
 *   The injection meter measures recall() output, not formatHits(), so the
 *   body/block budget is invisible to it. This formats the same nodes through
 *   the real formatter with and without limits and reports the difference.
 *
 * HARD RULE: read-only against the live DB, snapshot only.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { DatabaseSync, backup } = require("node:sqlite");

const LIVE_DB =
  process.env.NEURODE_DB ?? path.join(os.homedir(), ".dsh", "memory-neurode", "memory.db");
const DAY = 86_400_000;

const { openDb } = await import(new URL("../lib/src/db.js", import.meta.url));
const { gc, getNode } = await import(new URL("../lib/src/store.js", import.meta.url));
const { questionContentLength } = await import(new URL("../lib/src/text.js", import.meta.url));
const { formatHits } = await import(new URL("../lib/host/dsh.js", import.meta.url));

async function snapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-verify-"));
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

const turns = db
  .prepare(`SELECT id, title FROM nodes WHERE kind = 'turn'`)
  .all()
  .map((r) => ({ id: r.id, title: r.title, content: questionContentLength(r.title) }));

const contentless = turns.filter((t) => t.content < 3);
const substantive = turns.filter((t) => t.content >= 3);

console.log(`── PART A: turn collection (${turns.length} turns) ──`);
console.log(`  contentless (<3): ${contentless.length}`);
console.log(`  substantive (>=3): ${substantive.length}`);

for (const days of [7, 30]) {
  // Fast-forward: push every node's timestamps into the past, then collect.
  db.prepare(`UPDATE nodes SET created_at = created_at - ?, last_access_at = CASE WHEN last_access_at IS NULL THEN NULL ELSE last_access_at - ? END`).run(
    days * DAY,
    days * DAY,
  );
  const removed = gc(db, { turnIdleDays: 7 });
  console.log(
    `  after ${String(days).padStart(2)}d idle: gc removed ${removed} ` +
      `(expected ~${contentless.length} contentless, ${substantive.length} substantive kept)`,
  );

  // Confirm the substantive turns really survived.
  let alive = 0;
  for (const t of substantive) if (getNode(db, t.id)) alive++;
  console.log(`    substantive still present: ${alive}/${substantive.length}`);

  // Restore the shifted timestamps for the next round.
  db.prepare(`UPDATE nodes SET created_at = created_at + ?, last_access_at = CASE WHEN last_access_at IS NULL THEN NULL ELSE last_access_at + ? END`).run(
    days * DAY,
    days * DAY,
  );
}

// Re-check survivors by content class after putting times back.
const remaining = db.prepare(`SELECT id, kind FROM nodes`).all();
console.log(`  nodes remaining after both rounds: ${remaining.length}`);

console.log(`\n── PART B: injected-block budget ──`);
const nodes = db
  .prepare(
    `SELECT * FROM nodes ORDER BY length(body) DESC LIMIT 6`,
  )
  .all();

const hits = nodes.map((n) => ({
  node: {
    id: n.id,
    scope: n.scope,
    kind: n.kind,
    title: n.title,
    body: n.body ?? "",
    source: n.source ?? "test",
    sessionId: n.session_id ?? null,
    turnSeq: n.turn_seq ?? null,
    createdAt: n.created_at,
    updatedAt: n.updated_at ?? n.created_at,
    accessCount: n.access_count ?? 0,
    lastAccessAt: n.last_access_at ?? null,
  },
  score: 1,
  via: "fts",
}));

const unbounded = formatHits(hits);
const bounded = formatHits(hits, undefined, { bodyChars: 1500, blockChars: 6000 });
const tok = (s) => Math.ceil(s.length / 4);
console.log(`  worst case (6 longest bodies):`);
console.log(`    unbounded: ${unbounded.length} chars ≈ ${tok(unbounded)} tokens`);
console.log(`    budgeted:  ${bounded.length} chars ≈ ${tok(bounded)} tokens`);
console.log(
  `    saved ${((1 - bounded.length / unbounded.length) * 100).toFixed(0)}%; ` +
    `entries kept ${keptCount()} of ${hits.length}`,
);

/** Count entries by asking the formatted text which headers survived. */
function keptCount() {
  return hits.filter((h) =>
    bounded.includes(`[${h.node.scope}/${h.node.kind}] ${h.node.title}`),
  ).length;
}

db.close?.();
fs.rmSync(snap.dir, { recursive: true, force: true });