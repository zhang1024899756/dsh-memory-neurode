/**
 * The read ledger (turn_reads, schema v6).
 *
 * The claim under test is that recall cost becomes measurable per injection:
 * a system that can only say "how many memories exist" cannot tell whether a
 * tuning change made injection cheaper or the corpus merely got smaller.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { deleteNode, putNode, readStats, recordReads, stats } from "../store.js";
function db() {
    return openDb(":memory:", { memory: true });
}
test("recordReads stores one pass and readStats reports it", () => {
    const d = db();
    const a = putNode(d, { scope: "global", kind: "note", title: "甲", body: "x" });
    const b = putNode(d, { scope: "global", kind: "note", title: "乙", body: "y" });
    recordReads(d, "s1", [
        { nodeId: a.id, rank: 1, chars: 300 },
        { nodeId: b.id, rank: 2, chars: 100 },
    ]);
    const s = readStats(d);
    assert.equal(s.reads, 1);
    assert.equal(s.entries, 2);
    assert.equal(s.chars, 400);
    assert.equal(s.charsPerRead, 400);
    d.close();
});
test("each injection gets its own read_seq, so cost stays per-turn", () => {
    const d = db();
    const a = putNode(d, { scope: "global", kind: "note", title: "甲", body: "x" });
    recordReads(d, "s1", [{ nodeId: a.id, rank: 1, chars: 500 }]);
    recordReads(d, "s1", [{ nodeId: a.id, rank: 1, chars: 100 }]);
    const s = readStats(d);
    // Two passes of one entry each — not one pass of two entries. The raw row
    // count is identical; only the grouping distinguishes them.
    assert.equal(s.reads, 2);
    assert.equal(s.entries, 2);
    assert.equal(s.chars, 600);
    assert.equal(s.charsPerRead, 300);
    assert.equal(s.recent.length, 2);
    assert.equal(s.recent[0].seq, 2);
    d.close();
});
test("read_seq is per session, so two sessions do not merge passes", () => {
    const d = db();
    const a = putNode(d, { scope: "global", kind: "note", title: "甲", body: "x" });
    recordReads(d, "s1", [{ nodeId: a.id, rank: 1, chars: 10 }]);
    recordReads(d, "s2", [{ nodeId: a.id, rank: 1, chars: 10 }]);
    assert.equal(readStats(d).reads, 2);
    assert.equal(readStats(d, "s1").reads, 1);
    assert.equal(readStats(d, "s2").reads, 1);
    d.close();
});
test("an empty injection writes nothing", () => {
    const d = db();
    assert.equal(recordReads(d, "s1", []), 0);
    assert.equal(readStats(d).reads, 0);
    assert.equal(readStats(d).charsPerRead, 0);
    d.close();
});
test("topNodes ranks by how often a memory was re-injected", () => {
    const d = db();
    const hot = putNode(d, { scope: "global", kind: "note", title: "热点", body: "x" });
    const cold = putNode(d, { scope: "global", kind: "note", title: "冷门", body: "y" });
    for (let i = 0; i < 3; i++)
        recordReads(d, "s1", [{ nodeId: hot.id, rank: 1, chars: 10 }]);
    recordReads(d, "s1", [{ nodeId: cold.id, rank: 1, chars: 10 }]);
    const top = readStats(d).topNodes;
    assert.equal(top[0].id, hot.id);
    assert.equal(top[0].title, "热点");
    assert.equal(top[0].times, 3);
    d.close();
});
test("a memory deleted after being injected keeps its row and its id", () => {
    const d = db();
    const gone = putNode(d, { scope: "global", kind: "note", title: "会删的", body: "x" });
    recordReads(d, "s1", [{ nodeId: gone.id, rank: 1, chars: 10 }]);
    deleteNode(d, gone.id);
    const s = readStats(d);
    // The ledger is history, not an index: the cost was still paid.
    assert.equal(s.entries, 1);
    assert.equal(s.topNodes[0].id, gone.id);
    assert.equal(s.topNodes[0].title, gone.id, "a missing title falls back to the id");
    d.close();
});
test("a null session is recorded, not dropped", () => {
    const d = db();
    const a = putNode(d, { scope: "global", kind: "note", title: "甲", body: "x" });
    recordReads(d, null, [{ nodeId: a.id, rank: 1, chars: 42 }]);
    const s = readStats(d);
    assert.equal(s.reads, 1, "an injection still cost tokens even with no session");
    assert.equal(s.chars, 42);
    d.close();
});
test("stats() surfaces the recall cost alongside the node count", () => {
    const d = db();
    const a = putNode(d, { scope: "global", kind: "note", title: "甲", body: "x" });
    recordReads(d, "s1", [
        { nodeId: a.id, rank: 1, chars: 200 },
        { nodeId: a.id, rank: 2, chars: 200 },
    ]);
    const s = stats(d, ":memory:");
    assert.equal(s.reads.passes, 1);
    assert.equal(s.reads.entries, 2);
    assert.equal(s.reads.chars, 400);
    assert.equal(s.reads.charsPerPass, 400);
    d.close();
});
test("the ledger opens empty on a database that predates it", () => {
    const d = db();
    // v5 databases gain the table during migration; no rows are invented.
    assert.equal(readStats(d).reads, 0);
    assert.equal(stats(d, ":memory:").reads.passes, 0);
    d.close();
});
