/**
 * Verify the orphan demotion against the REAL store, not a fixture.
 *
 * Three scenarios, because the dangerous ones are the simulations:
 *   1. as-is              — the trash still holds the deleted sessions
 *   2. trash purged       — they become "gone" (demotion only, никогда deletion)
 *   3. sessions unreadable— a moved/migrated ~/.dsh must fail OPEN (0 demoted)
 */
import { findDeadSessions } from "../lib/src/liveness.js";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
const db = new DatabaseSync(path.join(HOME, ".dsh/memory-neurode/memory.db"), { readOnly: true });
const known = db
  .prepare("SELECT DISTINCT session_id FROM nodes WHERE kind = 'turn' AND session_id IS NOT NULL")
  .all()
  .map((r) => r.session_id);
db.close();

const sessionsRoot = path.join(HOME, ".dsh", "sessions");
const trashRoot = path.join(HOME, ".dsh", "session-trash");

console.log(`known session ids carrying turns: ${known.length}`);

const real = findDeadSessions(known, sessionsRoot, trashRoot);
console.log(`1. as-is            -> demoted ${real.size}  ${[...real].join(", ") || "(none)"}`);

const purged = findDeadSessions(known, sessionsRoot, path.join(HOME, ".dsh", "no-such-trash"));
console.log(`2. trash purged     -> demoted ${purged.size}  ${[...purged].map((s) => s.slice(0, 18)).join(", ")}`);

const moved = findDeadSessions(known, path.join(HOME, ".dsh", "no-such-sessions"), trashRoot);
console.log(`3. sessions moved   -> demoted ${moved.size}  (fail-open expectation: 0)`);