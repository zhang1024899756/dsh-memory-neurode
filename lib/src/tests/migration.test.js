/**
 * Schema migration test: an existing v0.1 hot layer must gain semantic
 * vectors without losing a single memory.
 *
 * The upgrade path that actually matters is "user has a database from before
 * vectors existed". This builds one, downgrades the recorded version, and
 * reopens it with the current code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, SCHEMA_VERSION } from "../db.js";
import { listNodes, putNode, revisionsOf } from "../store.js";
import { countVectors, upsertVector } from "../vectors.js";
import { l2Normalize } from "../embed.js";
function tempDbPath() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-migrate-"));
    return { dir, file: path.join(dir, "memory.db") };
}
test("a v1 database gains node_vectors on open, keeping every node", () => {
    const { dir, file } = tempDbPath();
    try {
        // Build the current schema, then rewind it to look like a v0.1 database.
        const first = openDb(file);
        putNode(first, { scope: "global", kind: "note", title: "旧世界的记忆", body: "必须在升级后存活" });
        putNode(first, { scope: "session", kind: "turn", title: "旧的一轮", body: "Q/A", sessionId: "s1" });
        first.exec("DROP TABLE IF EXISTS node_vectors");
        first.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
        first.close();
        const upgraded = openDb(file);
        try {
            const version = upgraded.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
                .value;
            assert.equal(Number(version), SCHEMA_VERSION);
            const tables = upgraded
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all();
            assert.ok(tables.some((t) => t.name === "node_vectors"), "the vector side table was created");
            assert.equal(listNodes(upgraded).length, 2, "no memory was dropped by the migration");
            assert.equal(countVectors(upgraded), 0, "upgrading does not invent vectors");
            // And the new table is immediately usable.
            const node = listNodes(upgraded)[0];
            upsertVector(upgraded, {
                nodeId: node.id,
                signature: "hash:256",
                vec: l2Normalize(Float32Array.from([1, 0, 0, 0])),
            });
            assert.equal(countVectors(upgraded, "hash:256"), 1);
        }
        finally {
            upgraded.close();
        }
    }
    finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
test("reopening a current database is a no-op, not a re-migration", () => {
    const { dir, file } = tempDbPath();
    try {
        const first = openDb(file);
        putNode(first, { scope: "global", kind: "note", title: "幂等", body: "x" });
        first.close();
        const second = openDb(file);
        try {
            assert.equal(listNodes(second).length, 1);
            assert.equal(second.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, String(SCHEMA_VERSION));
        }
        finally {
            second.close();
        }
    }
    finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
test("a v3 database gains node_revisions on open, keeping every node and its text", () => {
    const { dir, file } = tempDbPath();
    try {
        // Build the current schema, then rewind it to look like a v0.6 database:
        // no revision table, version 3.
        const first = openDb(file);
        putNode(first, { scope: "global", kind: "note", title: "v3 里的记忆", body: "升级不该改动正文" });
        first.exec("DROP TABLE IF EXISTS node_revisions");
        first.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run();
        first.close();
        const upgraded = openDb(file);
        try {
            const tables = upgraded
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all();
            assert.ok(tables.some((t) => t.name === "node_revisions"), "the revision table was created");
            assert.equal(listNodes(upgraded).length, 1, "no memory was dropped by the migration");
            const node = listNodes(upgraded)[0];
            assert.equal(node.body, "升级不该改动正文", "migrating must not touch stored text");
            assert.equal(revisionsOf(upgraded, node.id).length, 0, "upgrading invents no history");
            // The new capability is usable immediately on the upgraded database.
            putNode(upgraded, { scope: "global", kind: "note", title: "v3 里的记忆", body: "改写后的正文" });
            assert.equal(revisionsOf(upgraded, node.id)[0].body, "升级不该改动正文");
        }
        finally {
            upgraded.close();
        }
    }
    finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
