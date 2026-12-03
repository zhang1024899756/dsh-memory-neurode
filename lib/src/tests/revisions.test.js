/**
 * Revision history: the only place a rewritten memory's previous wording
 * survives.
 *
 * `putNode` is content-addressed (scope+kind+title → id), so "editing a note"
 * is an UPDATE of the same row. Before v4 that silently destroyed the old
 * text — which is precisely the wrong behaviour for a `decision`, whose value
 * is the reasoning that was argued for, not just the number it settled on.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { deleteNode, getNode, putNode, revisionsOf, rewriteNode, search } from "../store.js";
function fresh() {
    return openDb(":memory:", { memory: true });
}
test("a first write has no history to record", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "decision", title: "选 bge-m3", body: "因为数据不出本机" });
    assert.deepEqual(revisionsOf(db, node.id), []);
});
test("rewriting keeps the previous wording, newest first", () => {
    const db = fresh();
    const first = putNode(db, { scope: "global", kind: "decision", title: "阈值", body: "0.7 太严" });
    putNode(db, { scope: "global", kind: "decision", title: "阈值", body: "0.55 实测更好" });
    putNode(db, { scope: "global", kind: "decision", title: "阈值", body: "0.5 再降一档" });
    const history = revisionsOf(db, first.id);
    assert.equal(history.length, 2);
    assert.equal(history[0].body, "0.55 实测更好", "the most recent replacement comes first");
    assert.equal(history[1].body, "0.7 太严", "the oldest wording comes last");
    assert.equal(getNode(db, first.id).body, "0.5 再降一档", "the node still holds the current text");
});
test("an identical rewrite records nothing", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "note", title: "幂等", body: "同样的正文" });
    putNode(db, { scope: "global", kind: "note", title: "幂等", body: "同样的正文" });
    assert.equal(revisionsOf(db, node.id).length, 0, "a no-op write must not accumulate history");
});
test("a source-only change is still a rewrite worth recording", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "note", title: "来源", body: "x", source: "manual" });
    putNode(db, { scope: "global", kind: "note", title: "来源", body: "x", source: "note" });
    const history = revisionsOf(db, node.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].source, "manual");
});
test("rolling back is itself a rewrite, so the wrong version stays auditable", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "decision", title: "回滚", body: "原判断" });
    putNode(db, { scope: "global", kind: "decision", title: "回滚", body: "错误改写" });
    putNode(db, { scope: "global", kind: "decision", title: "回滚", body: "原判断" }); // rollback
    assert.equal(getNode(db, node.id).body, "原判断");
    const history = revisionsOf(db, node.id);
    assert.equal(history.length, 2);
    assert.equal(history[0].body, "错误改写", "the mistaken version is not erased by the rollback");
});
test("history outlives the node it describes", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "note", title: "会消失", body: "v1" });
    putNode(db, { scope: "global", kind: "note", title: "会消失", body: "v2" });
    deleteNode(db, node.id);
    assert.equal(getNode(db, node.id), null);
    assert.equal(revisionsOf(db, node.id).length, 1, "deleting a memory is not a reason to forget what it said");
});
test("limit caps the window and keeps the most recent revisions", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "note", title: "多版本", body: "v0" });
    for (let i = 1; i <= 5; i++) {
        putNode(db, { scope: "global", kind: "note", title: "多版本", body: `v${i}` });
    }
    const capped = revisionsOf(db, node.id, 2);
    assert.equal(capped.length, 2);
    assert.equal(capped[0].body, "v4");
    assert.equal(capped[1].body, "v3");
});
test("rewriteNode: addressed by id, so a wrong title is not in the way", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "note", title: "端口", body: "旧端口 8787" });
    const out = rewriteNode(db, node.id, { body: "新端口 9090" });
    assert.ok(out);
    assert.equal(out.changed, true);
    assert.equal(out.previousBody, "旧端口 8787");
    assert.equal(getNode(db, node.id).body, "新端口 9090");
    assert.equal(getNode(db, node.id).title, "端口", "an edit is not a rename");
    const history = revisionsOf(db, node.id);
    assert.equal(history.length, 1);
    assert.equal(history[0].body, "旧端口 8787", "the replaced wording is what history is for");
});
test("rewriteNode: the term index follows the new text", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "note", title: "端口", body: "旧端口 8787" });
    rewriteNode(db, node.id, { body: "新端口 9090" });
    assert.equal(search(db, "旧端口").length, 0, "the old wording left the index");
    assert.equal(search(db, "新端口").length, 1, "and the new one is findable");
});
test("rewriteNode: re-stating the same wording writes nothing", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "note", title: "不变", body: "同一段话" });
    const out = rewriteNode(db, node.id, { body: "同一段话" });
    assert.ok(out);
    assert.equal(out.changed, false);
    assert.equal(out.previousBody, null);
    assert.equal(revisionsOf(db, node.id).length, 0, "history records changes, not writes");
});
test("rewriteNode: a source-only change keeps the text and its index", () => {
    const db = fresh();
    const node = putNode(db, { scope: "global", kind: "note", title: "来源", body: "正文不动", source: "manual" });
    const out = rewriteNode(db, node.id, { source: "turn" });
    assert.ok(out);
    assert.equal(out.changed, true);
    assert.equal(getNode(db, node.id).body, "正文不动");
    assert.equal(getNode(db, node.id).source, "turn");
    assert.equal(search(db, "正文").length, 1, "unchanged text stays indexed");
});
test("rewriteNode: an unknown id is null, never a new memory", () => {
    const db = fresh();
    assert.equal(rewriteNode(db, "nope", { body: "无中生有" }), null);
});
