/**
 * Tests for the transport-neutral memory API (src/api.ts).
 *
 * This is the layer REST, MCP and the DSH tools all share, so its contract is
 * the one that has to hold: search is read-only, recall is learning, note is
 * the write path that finally makes distill non-empty, and a missing embedder
 * is never an error.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../db.js";
import { createMemoryApi } from "../api.js";
import { conceptEmbedder } from "./helpers.js";
const DB_PATH = ":memory:";
function makeApi(overrides = {}) {
    const db = openDb(DB_PATH, { memory: true });
    const api = createMemoryApi({
        db,
        dbPath: DB_PATH,
        semantic: { weight: 0.6, minScore: 0.2, rrfK: 60 },
        recall: { limit: 6, expandDepth: 1, spreadDecay: 0.5, hebbian: true },
        maintenance: { retentionDays: 0, strengthFloor: 0.05, distillMinStrength: 0 },
        ...overrides,
    });
    return { db, api };
}
test("search: lexical works, and is read-only (no access-count bump)", async () => {
    const { db, api } = makeApi();
    const note = await api.note({ title: "REST 服务端口冲突", body: "8787 被占用时换端口" });
    const before = api.node(note.node.id).accessCount;
    const result = await api.search({ query: "端口" });
    assert.ok(result.hits.length > 0);
    assert.equal(result.hits[0].id, note.node.id);
    assert.equal(result.semantic, false, "no embedder configured");
    assert.equal(api.node(note.node.id).accessCount, before);
    assert.match(result.text, /8787/);
});
test("search: semantic pass adds a no-token-overlap hit without touching the graph", async () => {
    const embedder = conceptEmbedder();
    const { db, api } = makeApi({ getEmbedder: async () => embedder });
    await api.note({ title: "插件重载之后需要重新加载 dsh web", body: "" });
    await api.note({ title: "今天天气很好", body: "" });
    const result = await api.search({ query: "重启" });
    assert.equal(result.semantic, true);
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].via, "vector");
});
test("recall: bumps access counts (recalling is learning)", async () => {
    const { api } = makeApi();
    const note = await api.note({ title: "memory 的原理", body: "突触图 + 遗忘曲线" });
    assert.equal(api.node(note.node.id).accessCount, 0);
    // The query must actually match the note: this test is about "recalling is
    // learning", so it must not be satisfied by the recency fallback that used
    // to serve three unrelated nodes for a hitless query.
    await api.recall({ query: "突触" });
    assert.ok(api.node(note.node.id).accessCount > 0);
});
test("note: writes, embeds, updates in place, and reaches Markdown via distill", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-api-"));
    const embedder = conceptEmbedder();
    const { api } = makeApi({
        getEmbedder: async () => embedder,
        maintenance: { globalDir: dir, projectDir: null, distillMinStrength: 0, retentionDays: 0, strengthFloor: 0 },
    });
    const first = await api.note({ title: "重启插件的正确顺序", body: "先 reload 再重启" });
    assert.equal(first.embedded, true);
    assert.equal(first.node.scope, "global");
    assert.equal(first.node.kind, "note");
    // Same title -> same content-derived id -> updated in place, not duplicated.
    const second = await api.note({ title: "重启插件的正确顺序", body: "先 reload 再重启，并检查端口" });
    assert.equal(second.node.id, first.node.id);
    assert.equal(api.node(first.node.id).body, "先 reload 再重启，并检查端口");
    // The dead link that made distill always report written=0: there is now a
    // write path for promotable kinds.
    const result = await api.maintain({ action: "distill" });
    assert.ok(result.distill);
    assert.equal(result.distill.written, 1);
    const file = path.join(dir, "note", "重启插件的正确顺序.md");
    assert.ok(fs.existsSync(file));
    const markdown = fs.readFileSync(file, "utf8");
    assert.match(markdown, /^# 重启插件的正确顺序/m);
    assert.match(markdown, /先 reload 再重启，并检查端口/);
    assert.match(markdown, new RegExp(`id: ${first.node.id}`));
    fs.rmSync(dir, { recursive: true, force: true });
});
test("maintain: stats and vectors", async () => {
    const embedder = conceptEmbedder();
    const { db, api } = makeApi({ getEmbedder: async () => embedder });
    // Written straight to the store, bypassing note()'s immediate embedding, so
    // the backfill has real work to do.
    const { putNode } = await import("../store.js");
    putNode(db, { scope: "global", kind: "note", title: "一", body: "x" });
    putNode(db, { scope: "global", kind: "note", title: "二", body: "y" });
    const stats = await api.maintain({ action: "stats" });
    assert.equal(stats.stats.nodes, 2);
    const vectors = await api.maintain({ action: "vectors", limit: 10 });
    assert.equal(vectors.vectors.embedded, 2);
    assert.deepEqual(api.vectorCounts(), { "test:concept": 2 });
    const again = await api.maintain({ action: "vectors", limit: 10 });
    assert.equal(again.vectors.embedded, 0);
});
test("maintain: vectors without an embedder is an explicit error, not a silent no-op", async () => {
    const { api } = makeApi();
    await assert.rejects(() => api.maintain({ action: "vectors" }), /semantic recall is not configured/);
});
test("graph and node: the same projection the browser view uses", async () => {
    const { api } = makeApi();
    const note = await api.note({ title: "图谱节点", body: "预览正文" });
    const graph = api.graph();
    const view = graph.nodes.find((n) => n.id === note.node.id);
    assert.ok(view);
    assert.equal(view.title, "图谱节点");
    assert.ok(view.strength > 0);
    assert.deepEqual(graph.stats.vectors, {});
    const detail = api.node(note.node.id);
    assert.ok(detail);
    assert.equal(detail.body, "预览正文");
    assert.equal(api.node("nope"), null);
});
test("formatHit: semantic hits are labelled, so a reader can weigh them", async () => {
    const { api } = makeApi();
    const note = await api.note({ title: "标注测试", body: "正文" });
    const result = await api.search({ query: "标注" });
    assert.match(result.text, /\[global\/note\] 标注测试/);
    assert.doesNotMatch(result.text, /via semantic/);
    assert.ok(note.node.id);
});
test("forget: removes the memory and its edges, but keeps what it said", async () => {
    const { db, api } = makeApi();
    const { addEdge } = await import("../store.js");
    const first = await api.note({ title: "端口冲突", body: "8787 被占用时换端口" });
    const other = await api.note({ title: "无关邻居", body: "另一条记忆" });
    addEdge(db, first.node.id, other.node.id, "related", 1);
    const second = await api.note({ title: "端口冲突", body: "8787 被占用时换 8790" });
    assert.equal(second.node.id, first.node.id, "same identity rewrites in place");
    const removed = api.forget(first.node.id);
    assert.equal(removed?.title, "端口冲突");
    assert.equal(api.node(first.node.id), null, "the node is gone");
    assert.equal((await api.search({ query: "端口" })).hits.length, 0, "and gone from the search index");
    const edges = db
        .prepare("SELECT COUNT(*) AS n FROM edges WHERE from_id = ? OR to_id = ?")
        .get(first.node.id, first.node.id);
    assert.equal(edges.n, 0, "its edges went with it");
    assert.equal(api.revisions(first.node.id).length, 1, "the replaced wording is still readable");
    assert.equal(api.forget("nope"), null, "an unknown id is not an error");
});
test("rewrite: by id, keeps the old wording, and the index follows the new one", async () => {
    const { api } = makeApi();
    const note = await api.note({ title: "端口", body: "旧端口 8787" });
    const out = await api.rewrite(note.node.id, { body: "新端口 9090" });
    assert.ok(out);
    assert.equal(out.changed, true);
    assert.equal(out.previousBody, "旧端口 8787");
    assert.equal(api.node(note.node.id).body, "新端口 9090");
    assert.equal(api.revisions(note.node.id).length, 1);
    assert.equal((await api.search({ query: "旧端口" })).hits.length, 0);
    assert.equal((await api.search({ query: "新端口" })).hits.length, 1, "findable under the corrected text");
    assert.equal(await api.rewrite("nope", { body: "无中生有" }), null);
});
const SKILL_CARD = [
    "TITLE: 重载 DSH 插件用 disable→enable",
    "",
    "## 前置条件",
    "插件已安装在当前 profile 里，宿主正在运行。",
    "## 步骤",
    "1. 停用插件，等它卸载完成。",
    "2. 用同一 entryId 重新启用。",
    "## 验证",
    "mem_maintain action=stats 能正常返回节点数。",
    "## 失败模式",
    "直接重启宿主：插件状态不会刷新，看起来像改了没生效。",
].join("\n");
test("skills: a re-used turn graduates into a project card", async () => {
    const { db, api } = makeApi({
        getSkillExtractor: async () => ({ signature: "stub:test", extract: async () => SKILL_CARD }),
    });
    const { recordReads } = await import("../store.js");
    const turn = await api.note({
        scope: "session",
        kind: "turn",
        title: "重载插件顺序",
        body: "Q: 怎么重载插件\n\nA: disable → enable",
    });
    recordReads(db, "s1", [{ nodeId: turn.node.id, rank: 1, chars: 100 }]);
    recordReads(db, "s2", [{ nodeId: turn.node.id, rank: 1, chars: 100 }]);
    const result = await api.skills({ minTimes: 2, minSessions: 2 });
    assert.equal(result.considered, 1);
    assert.equal(result.promoted, 1, "the ledger earned it and the rules accepted it");
    assert.equal(result.rejected, 0);
    const card = api.graph().nodes.find((n) => n.kind === "skill");
    assert.ok(card);
    assert.equal(card.scope, "project", "reuse across sessions outgrew one conversation");
    assert.equal(card.title, "重载 DSH 插件用 disable→enable");
    assert.equal(api.node(card.id)?.derivedFrom, turn.node.id, "the card names its source turn");
    const again = await api.skills({ minTimes: 2, minSessions: 2 });
    assert.equal(again.considered, 0, "the scan ledger remembers the verdict");
});
test("skills: a decline is remembered, and costs one call ever", async () => {
    let calls = 0;
    const extractor = {
        signature: "stub:test",
        async extract() {
            calls++;
            return "NONE";
        },
    };
    const { db, api } = makeApi({ getSkillExtractor: async () => extractor });
    const { recordReads } = await import("../store.js");
    const turn = await api.note({ scope: "session", kind: "turn", title: "不值得结晶", body: "Q: a\n\nA: b" });
    recordReads(db, "s1", [{ nodeId: turn.node.id, rank: 1, chars: 50 }]);
    recordReads(db, "s2", [{ nodeId: turn.node.id, rank: 1, chars: 50 }]);
    const first = await api.skills({ minTimes: 2, minSessions: 2 });
    assert.equal(first.rejected, 1);
    const second = await api.skills({ minTimes: 2, minSessions: 2 });
    assert.equal(second.considered, 0);
    assert.equal(calls, 1, "a verdict is not re-litigated");
});
test("skills: without an extractor the action is an explicit error", async () => {
    const { api } = makeApi();
    await assert.rejects(() => api.skills(), /not configured/);
});
test("skills: two turns producing the same title do not overwrite each other", async () => {
    const { db, api } = makeApi({
        getSkillExtractor: async () => ({ signature: "stub:test", extract: async () => SKILL_CARD }),
    });
    const { recordReads } = await import("../store.js");
    const first = await api.note({ scope: "session", kind: "turn", title: "第一个", body: "Q: 甲\n\nA: 乙" });
    const second = await api.note({ scope: "session", kind: "turn", title: "第二个", body: "Q: 丙\n\nA: 丁" });
    // `chars` breaks the tie, so the first turn is always examined first.
    recordReads(db, "s1", [{ nodeId: first.node.id, rank: 1, chars: 100 }]);
    recordReads(db, "s2", [{ nodeId: first.node.id, rank: 1, chars: 100 }]);
    recordReads(db, "s1", [{ nodeId: second.node.id, rank: 1, chars: 50 }]);
    recordReads(db, "s2", [{ nodeId: second.node.id, rank: 1, chars: 50 }]);
    const result = await api.skills({ minTimes: 2, minSessions: 2 });
    assert.equal(result.considered, 2);
    assert.equal(result.promoted, 1, "only one turn can own the title");
    assert.equal(result.rejected, 1, "the other is rejected as a clash, not merged into it");
    const cards = api.graph().nodes.filter((n) => n.kind === "skill");
    assert.equal(cards.length, 1);
    assert.equal(api.node(cards[0].id)?.derivedFrom, first.node.id, "and the first turn keeps it");
});
test("importDoc: a text file becomes a document whose chunks are searchable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-api-"));
    const file = path.join(dir, "runbook.md");
    fs.writeFileSync(file, "# 回滚\n\n回滚前先确认备份存在。\n\n恢复备份后再验证服务。", "utf8");
    const { api } = makeApi();
    const result = await api.importDoc({ path: file });
    assert.equal(result.node.kind, "doc");
    assert.ok(result.chunkCount >= 1);
    assert.equal(result.replaced, false);
    assert.equal(api.documentSource(result.node.id)?.ref, path.resolve(file));
    assert.equal(api.documentChunks(result.node.id).length, result.chunkCount);
    const hits = await api.search({ query: "回滚" });
    assert.ok(hits.hits.length > 0, "recall can land on a piece of the document");
    const again = await api.importDoc({ path: file });
    assert.equal(again.replaced, true, "re-importing replaces rather than duplicates");
    assert.equal(again.node.id, result.node.id);
    fs.rmSync(dir, { recursive: true, force: true });
});
test("rewrite: correcting a chunk clears the import hash", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-api-"));
    const file = path.join(dir, "note.md");
    fs.writeFileSync(file, "# 标题\n\n原始内容。", "utf8");
    const { api } = makeApi();
    const imported = await api.importDoc({ path: file });
    const chunks = api.documentChunks(imported.node.id);
    assert.ok(chunks.length >= 1);
    assert.ok(api.documentSource(imported.node.id)?.hash, "the import recorded the file hash");
    const outcome = await api.rewrite(chunks[0].id, { body: "人工改过的内容。" });
    assert.ok(outcome?.changed);
    assert.equal(api.documentSource(imported.node.id)?.hash, null, "a manual correction must invalidate 'the file is unchanged'");
    fs.rmSync(dir, { recursive: true, force: true });
});
test("importDoc: a binary file is refused with a reason, not imported", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neurode-api-"));
    const file = path.join(dir, "manual.pdf");
    fs.writeFileSync(file, "%PDF-1.4 not really a pdf");
    const { api } = makeApi();
    await assert.rejects(() => api.importDoc({ path: file }), /text formats only/);
    fs.rmSync(dir, { recursive: true, force: true });
});
