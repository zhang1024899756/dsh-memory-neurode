/**
 * Read-only audit: for every turn node, is its source session still on disk?
 *
 *   live     — session directory exists under ~/.dsh/sessions/
 *   trashed  — soft-deleted, recoverable from ~/.dsh/session-trash/
 *   orphan   — no session anywhere: its conversation is gone
 *
 * Also reports the forgetting-curve quantities that gc() would use.
 * Touches nothing; opens the DB readOnly.
 */
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const HOME = os.homedir();
const dbPath = path.join(HOME, ".dsh", "memory-neurode", "memory.db");
const db = new DatabaseSync(dbPath, { readOnly: true });

const DAY = 86_400_000;
const now = Date.now();

// ---- what the DB knows ----
const turns = db
  .prepare(
    `SELECT id, session_id, turn_seq, title, created_at, last_access_at, access_count
     FROM nodes WHERE kind = 'turn' ORDER BY created_at`,
  )
  .all();

// ---- what disk knows ----
const sessionsRoot = path.join(HOME, ".dsh", "sessions");
const live = new Set();
if (fs.existsSync(sessionsRoot)) {
  for (const ws of fs.readdirSync(sessionsRoot)) {
    const wsDir = path.join(sessionsRoot, ws);
    let isDir = false;
    try { isDir = fs.statSync(wsDir).isDirectory(); } catch { /* skip */ }
    if (!isDir) continue;
    for (const sid of fs.readdirSync(wsDir)) {
      const p = path.join(wsDir, sid);
      try {
        if (fs.statSync(p).isDirectory() && fs.readdirSync(p).length > 0) live.add(sid);
      } catch { /* skip */ }
    }
  }
}

const trashRoot = path.join(HOME, ".dsh", "session-trash");
const trashed = new Set();
if (fs.existsSync(trashRoot)) {
  for (const e of fs.readdirSync(trashRoot)) {
    const m = e.match(/^\d{8}T\d{6}Z-(.+)$/);
    if (m) trashed.add(m[1]);
  }
}

// ---- classify ----
const rows = turns.map((t) => {
  const sid = t.session_id ?? "";
  const state = live.has(sid) ? "live" : trashed.has(sid) ? "trashed" : "orphan";
  const ageDays = (now - t.created_at) / DAY;
  const idleDays = (now - (t.last_access_at ?? t.created_at)) / DAY;
  // gc's own quantity: contentless = questionContentLength(title) < 3
  const contentless = (t.title ?? "").replace(/[\s，。,.!?！？、；;:："'「」（）()\[\]，…—~·`]/g, "").length < 3;
  const base = 1 + Math.log1p(Math.max(0, t.access_count ?? 0));
  const strength = base / (1 + idleDays / 7);
  return { ...t, state, ageDays, idleDays, contentless, strength };
});

const group = (s) => rows.filter((r) => r.state === s);
const stat = (arr) => ({
  n: arr.length,
  contentless: arr.filter((r) => r.contentless).length,
  meanIdle: arr.length ? arr.reduce((a, r) => a + r.idleDays, 0) / arr.length : 0,
  meanStrength: arr.length ? arr.reduce((a, r) => a + r.strength, 0) / arr.length : 0,
  recalledIn7d: arr.filter((r) => r.idleDays <= 7).length,
});

console.log(`turn nodes total: ${rows.length}`);
for (const s of ["live", "trashed", "orphan"]) {
  const st = stat(group(s));
  console.log(
    `  ${s.padEnd(8)} n=${String(st.n).padStart(3)}  contentless=${String(st.contentless).padStart(3)}` +
      `  meanIdle=${st.meanIdle.toFixed(1)}d  meanStrength=${st.meanStrength.toFixed(2)}` +
      `  recalled<7d=${st.recalledIn7d}`,
  );
}

console.log("\n--- orphan detail ---");
for (const r of group("orphan")) {
  console.log(
    `  ${r.id.slice(0, 46).padEnd(48)} seq=${r.turn_seq} age=${r.ageDays.toFixed(1)}d idle=${r.idleDays.toFixed(1)}d ` +
      `acc=${r.access_count} s=${r.strength.toFixed(2)} ${r.contentless ? "CL" : "REAL"} :: ${String(r.title).slice(0, 40)}`,
  );
}

// Sessions on disk with no turn node (captured but nothing archived / value gate)
console.log("\n--- live sessions ---");
console.log(`  on disk: ${live.size}, of which referenced by a turn node: ${rows.filter((r) => r.state === "live").length > 0 ? new Set(rows.filter((r) => r.state === "live").map((r) => r.session_id)).size : 0}`);

// Non-turn nodes that were distilled FROM turns (digests etc.) — check if any carry session_id
const nonTurnWithSession = db
  .prepare(`SELECT kind, COUNT(*) n FROM nodes WHERE kind <> 'turn' AND session_id IS NOT NULL GROUP BY kind`)
  .all();
console.log("\n--- non-turn kinds carrying session_id ---");
console.log(nonTurnWithSession.length ? nonTurnWithSession.map((r) => `  ${r.kind}: ${r.n}`).join("\n") : "  (none)");

const allTurns = db.prepare(`SELECT COUNT(*) n FROM turn_log`).get();
console.log(`\nturn_log audit rows: ${allTurns.n} (compared to ${rows.length} turn nodes => ${allTurns.n - rows.length} deleted already)`);

db.close();