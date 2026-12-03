/**
 * Session liveness: the three-way answer `findDeadSessions` must give, and the
 * failure mode that makes it safe.
 *
 * The rule under test is not "deleted sessions delete memories" — it is weaker
 * and safer than that: only a session that is neither on disk nor in the trash
 * counts as gone, and the caller is only allowed to demote it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findDeadSessions } from "../liveness.js";

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-liveness-"));
  const sessions = path.join(base, "sessions");
  const trash = path.join(base, "session-trash");
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(trash, { recursive: true });
  return { base, sessions, trash };
}

/** A session directory the way DSH lays it out: <root>/<workspace>/<sessionId>/ */
function addSession(sessionsRoot: string, workspace: string, id: string): void {
  const dir = path.join(sessionsRoot, workspace, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), "x");
}

function addTrashed(trashRoot: string, id: string): void {
  fs.mkdirSync(path.join(trashRoot, `20261202T235801Z-${id}`), { recursive: true });
}

test("liveness: live, trashed and gone are three different answers", () => {
  const { base, sessions, trash } = fixture();
  addSession(sessions, "-workspace-a", "live-1");
  addTrashed(trash, "trashed-1");

  const dead = findDeadSessions(["live-1", "trashed-1", "gone-1"], sessions, trash);
  assert.deepEqual([...dead], ["gone-1"]);

  fs.rmSync(base, { recursive: true, force: true });
});

test("liveness: a trashed session is recoverable, so it is NOT gone", () => {
  const { base, sessions, trash } = fixture();
  addTrashed(trash, "recoverable");

  // The delete plugin MOVES the session aside; the user can still restore it.
  // Counting that as gone would make deleting a chat cost its memory weight
  // even after the restore.
  assert.equal(findDeadSessions(["recoverable"], sessions, trash).size, 0);

  fs.rmSync(base, { recursive: true, force: true });
});

test("liveness: a session under any workspace counts as live", () => {
  const { base, sessions, trash } = fixture();
  addSession(sessions, "-workspace-a", "one");
  addSession(sessions, "-D-drive-project", "two");

  assert.equal(findDeadSessions(["one", "two"], sessions, trash).size, 0);

  fs.rmSync(base, { recursive: true, force: true });
});

test("liveness: an unreadable sessions root fails OPEN (nothing is gone)", () => {
  const { base, trash } = fixture();
  const missing = path.join(base, "sessions-does-not-exist");

  // A synchronised/migrated ~/.dsh is exactly the scenario that must not
  // classify the whole store as orphaned.
  assert.equal(findDeadSessions(["a", "b"], missing, trash).size, 0);

  fs.rmSync(base, { recursive: true, force: true });
});

test("liveness: no trash directory is not an error", () => {
  const { base, sessions } = fixture();
  addSession(sessions, "-workspace-a", "live");

  const dead = findDeadSessions(["live", "gone"], sessions, path.join(base, "no-trash"));
  assert.deepEqual([...dead], ["gone"]);

  fs.rmSync(base, { recursive: true, force: true });
});

test("liveness: empty and null ids are ignored, never reported dead", () => {
  const { base, sessions, trash } = fixture();

  assert.equal(findDeadSessions(["", null as unknown as string], sessions, trash).size, 0);
  assert.equal(findDeadSessions([], sessions, trash).size, 0);

  fs.rmSync(base, { recursive: true, force: true });
});