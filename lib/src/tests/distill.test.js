/**
 * Tests for distillation — promoting hot-layer knowledge to human-readable
 * Markdown, split by scope, filtered by strength, written idempotently.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../db.js";
import { distill } from "../distill.js";
import { putNode } from "../store.js";
const DAY = 86_400_000;
function fresh() {
    return openDb(":memory:", { memory: true });
}
function tmpdir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "neurode-distill-"));
}
test("distill: promotes project and global knowledge, never session", () => {
    const db = fresh();
    putNode(db, { scope: "project", kind: "skill", title: "rust build", body: "cargo build --release" });
    putNode(db, { scope: "global", kind: "decision", title: "use pnpm", body: "no npm for frontends" });
    putNode(db, { scope: "session", kind: "note", title: "temp note", body: "must not promote" });
    const projectDir = tmpdir();
    const globalDir = tmpdir();
    const result = distill(db, { projectDir, globalDir });
    assert.equal(result.written, 2, "project + global; session excluded");
    const projFile = path.join(projectDir, "skill", "rust build.md");
    const globalFile = path.join(globalDir, "decision", "use pnpm.md");
    assert.ok(fs.existsSync(projFile), "project scope lands in projectDir");
    assert.ok(fs.existsSync(globalFile), "global scope lands in globalDir");
    const content = fs.readFileSync(projFile, "utf8");
    assert.ok(content.includes("# rust build"));
    assert.ok(content.includes("cargo build --release"));
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(globalDir, { recursive: true, force: true });
});
test("distill: is idempotent — a second run writes nothing", () => {
    const db = fresh();
    putNode(db, { scope: "global", kind: "note", title: "stable", body: "same body" });
    const dir = tmpdir();
    const first = distill(db, { globalDir: dir });
    const second = distill(db, { globalDir: dir });
    assert.equal(first.written, 1);
    assert.equal(second.written, 0, "unchanged bytes must not be rewritten");
    assert.equal(second.skipped, 1);
    fs.rmSync(dir, { recursive: true, force: true });
});
test("distill: minStrength skips a decayed memory", () => {
    const db = fresh();
    const weak = putNode(db, { scope: "global", kind: "note", title: "weak" });
    // 30 days untouched, never accessed -> strength ~0.19
    db.prepare("UPDATE nodes SET created_at = ?, access_count = 0 WHERE id = ?").run(Date.now() - 30 * DAY, weak.id);
    const dir = tmpdir();
    const result = distill(db, { globalDir: dir, minStrength: 0.5 });
    assert.equal(result.written, 0, "a near-forgotten memory must not crystallise into Markdown");
    assert.equal(result.tooWeak, 1, "the reason must be reported, not swallowed into skipped");
    fs.rmSync(dir, { recursive: true, force: true });
});
test("distill: an unconfigured project scope is counted, not silently dropped", () => {
    const db = fresh();
    putNode(db, { scope: "project", kind: "decision", title: "orphan" });
    putNode(db, { scope: "global", kind: "note", title: "writable" });
    const dir = tmpdir();
    // projectDir omitted on purpose: this is the hole that used to read as a
    // clean "written 0" and hid every project-scoped memory from the cold layer.
    const result = distill(db, { globalDir: dir });
    assert.equal(result.noDir, 1, "the project node must be accounted for");
    assert.equal(result.written, 1, "the global node still promotes");
    assert.equal(result.skipped, 0);
    fs.rmSync(dir, { recursive: true, force: true });
});
test("distill: sanitises hostile characters out of the filename", () => {
    const db = fresh();
    putNode(db, { scope: "global", kind: "note", title: "a:b/c\\d?e*f" });
    const dir = tmpdir();
    distill(db, { globalDir: dir });
    const files = fs.readdirSync(path.join(dir, "note"));
    assert.equal(files.length, 1);
    assert.ok(files[0], "one file must exist");
    assert.ok(!files[0].includes("/") && !files[0].includes(":"), `unsafe filename: ${files[0]}`);
    assert.equal(files[0], "a b c d e f.md", "illegal separators become spaces");
    fs.rmSync(dir, { recursive: true, force: true });
});
