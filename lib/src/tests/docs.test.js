/**
 * Documents (schema v9).
 *
 * Two claims are under test. First, that a document is a container plus
 * pieces, and recall can land on one piece without paying for the whole file.
 * Second, that the boundary of what this build will read is stated rather than
 * fudged: a PDF is refused with a reason, not imported as mojibake.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../db.js";
import { recall } from "../recall.js";
import { chunksOf, deleteNode, documentSource, gc, getNode, importDocument, search, } from "../store.js";
import { buildDocumentOverview, chunkText, isTextExtension, readTextDocument } from "../docs.js";
function fresh() {
    return openDb(":memory:", { memory: true });
}
function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "neurode-doc-"));
}
test("chunkText: paragraphs group up to the target size", () => {
    const text = Array.from({ length: 10 }, (_, i) => `段落${i} `.repeat(30)).join("\n\n");
    const chunks = chunkText(text, { chunkChars: 400 });
    assert.ok(chunks.length > 1, "long text must not become one chunk");
    assert.ok(chunks.every((c) => c.text.length <= 800), "no chunk blows past the hard cap");
    assert.deepEqual(chunks.map((c) => c.index), chunks.map((_, i) => i), "indexes are their reading order");
});
test("chunkText: an oversized block is split, not lost", () => {
    const wall = "x".repeat(5000);
    const chunks = chunkText(wall, { chunkChars: 800 });
    assert.ok(chunks.length >= 3);
    assert.equal(chunks.map((c) => c.text).join(""), wall, "nothing dropped");
});
test("chunkText: whitespace alone yields no chunks", () => {
    assert.deepEqual(chunkText("   \n\n  "), []);
});
test("isTextExtension: markdown and source in, pdf and docx out", () => {
    assert.equal(isTextExtension(".md"), true);
    assert.equal(isTextExtension(".TS"), true);
    assert.equal(isTextExtension(".pdf"), false);
    assert.equal(isTextExtension(".docx"), false);
    assert.equal(isTextExtension(""), false);
});
test("readTextDocument: a renamed binary file is refused", () => {
    const dir = tmpDir();
    const file = path.join(dir, "fake.md");
    fs.writeFileSync(file, Buffer.from([0x41, 0x00, 0x42]));
    assert.throws(() => readTextDocument(file), /binary data/);
    fs.rmSync(dir, { recursive: true, force: true });
});
test("readTextDocument: a PDF is refused by extension, and says why", () => {
    const dir = tmpDir();
    const file = path.join(dir, "manual.pdf");
    fs.writeFileSync(file, "%PDF-1.4");
    assert.throws(() => readTextDocument(file), /text formats only/);
    fs.rmSync(dir, { recursive: true, force: true });
});
test("importDocument: a container plus chunks that are indexed on their own", () => {
    const d = fresh();
    const result = importDocument(d, {
        title: "部署手册",
        scope: "project",
        body: buildDocumentOverview("全文", { chunks: 2, bytes: 10, ref: "C:/docs/a.md" }),
        source: { kind: "file", ref: "C:/docs/a.md", mime: "md", hash: "abc", bytes: 10 },
        chunks: ["部署前先备份数据库", "回滚就是把备份恢复回去"],
    });
    assert.equal(result.node.kind, "doc");
    assert.equal(result.replaced, false);
    assert.equal(result.chunks.length, 2);
    assert.equal(result.chunks[0].kind, "chunk");
    assert.equal(result.chunks[0].parentId, result.node.id);
    assert.equal(chunksOf(d, result.node.id).length, 2);
    assert.equal(search(d, "备份数据库").length, 1, "a chunk is findable without its siblings");
    assert.equal(documentSource(d, result.node.id)?.ref, "C:/docs/a.md");
    d.close();
});
test("importDocument: re-importing a path replaces the old copy", () => {
    const d = fresh();
    const first = importDocument(d, {
        title: "笔记",
        scope: "project",
        body: "v1",
        source: { kind: "file", ref: "C:/docs/note.md", hash: "h1", bytes: 10 },
        chunks: ["alpha 旧配置"],
    });
    const second = importDocument(d, {
        title: "笔记",
        scope: "project",
        body: "v2",
        source: { kind: "file", ref: "C:/docs/note.md", hash: "h2", bytes: 20 },
        chunks: ["beta 新配置"],
    });
    assert.equal(second.replaced, true);
    assert.equal(second.node.id, first.node.id, "same path, same identity");
    assert.equal(chunksOf(d, second.node.id).length, 1, "the old chunk did not survive");
    // Queried by a word only the old text had; "配置" is shared on purpose by
    // the two versions and would match via the LIKE substring fallback.
    assert.equal(search(d, "alpha").length, 0, "and neither did its index entry");
    assert.equal(search(d, "beta").length, 1);
    d.close();
});
test("importDocument: an id collision is refused instead of deleting the other file", () => {
    const d = fresh();
    const imported = importDocument(d, {
        title: "a",
        scope: "project",
        body: "overview",
        source: { kind: "file", ref: "C:/docs/a.md", bytes: 10 },
        chunks: ["第一个文件的内容"],
    });
    // Simulate a 32-bit hash collision: the id now points at a different path.
    d.prepare("UPDATE doc_source SET ref = ? WHERE node_id = ?").run("C:/docs/other.md", imported.node.id);
    assert.throws(() => importDocument(d, {
        title: "a",
        scope: "project",
        body: "overview",
        source: { kind: "file", ref: "C:/docs/a.md", bytes: 10 },
        chunks: ["第二个文件的内容"],
    }), /collision/, "a colliding id must be an error, never a silent delete of the other document");
    assert.ok(getNode(d, imported.node.id), "the colliding document was not deleted");
    assert.equal(chunksOf(d, imported.node.id).length, 1, "nor its chunks");
    d.close();
});
test("importDocument: different paths keep their own documents", () => {
    const d = fresh();
    const a = importDocument(d, {
        title: "a",
        scope: "project",
        body: "overview",
        source: { kind: "file", ref: "C:/docs/a.md", bytes: 10 },
        chunks: ["甲"],
    });
    const b = importDocument(d, {
        title: "b",
        scope: "project",
        body: "overview",
        source: { kind: "file", ref: "C:/docs/b.md", bytes: 10 },
        chunks: ["乙"],
    });
    assert.notEqual(a.node.id, b.node.id);
    assert.ok(getNode(d, a.node.id), "the first document is untouched by the second import");
    assert.equal(documentSource(d, a.node.id)?.ref, "C:/docs/a.md");
    d.close();
});
test("deleteNode: removing a document removes its chunks", () => {
    const d = fresh();
    const imported = importDocument(d, {
        title: "要删的文档",
        scope: "project",
        body: "overview",
        source: { kind: "file", ref: "C:/docs/gone.md", bytes: 10 },
        chunks: ["第一段内容", "第二段内容"],
    });
    deleteNode(d, imported.node.id);
    assert.equal(getNode(d, imported.node.id), null);
    assert.equal(getNode(d, imported.chunks[0].id), null);
    assert.equal(search(d, "第一段内容").length, 0, "chunks left the index with their container");
    d.close();
});
test("gc: an imported document is never aged out", () => {
    const d = fresh();
    importDocument(d, {
        title: "长期资料",
        scope: "project",
        body: "overview",
        source: { kind: "file", ref: "C:/docs/keep.md", bytes: 10 },
        chunks: ["很久以前写的、但还是有用的东西"],
    });
    const old = Date.now() - 400 * 86_400_000;
    d.prepare("UPDATE nodes SET created_at = ?").run(old);
    const removed = gc(d, { retentionDays: 1, strengthFloor: 0, minAgeDays: 0 });
    assert.equal(removed, 0, "the user's library is not a forgetting curve");
    d.close();
});
test("deleteNode: an interrupted tree delete leaves nothing half-deleted", () => {
    const d = fresh();
    const imported = importDocument(d, {
        title: "大文档",
        scope: "project",
        body: "overview",
        source: { kind: "file", ref: "C:/docs/big.md", bytes: 10 },
        chunks: ["第一段", "第二段", "第三段"],
    });
    // Make only the container's own row delete fail, the way a crash between
    // "chunks committed" and "container committed" would.
    d.exec(`CREATE TRIGGER block_doc BEFORE DELETE ON nodes WHEN old.kind = 'doc'
     BEGIN SELECT RAISE(ABORT, 'simulated crash'); END;`);
    assert.throws(() => deleteNode(d, imported.node.id), /simulated crash/);
    d.exec("DROP TRIGGER block_doc");
    assert.ok(getNode(d, imported.node.id), "the container survives");
    assert.equal(chunksOf(d, imported.node.id).length, 3, "and so do all its chunks — the tree commits or rolls back as one");
    d.close();
});
test("recall: document chunks are never wired to each other", () => {
    const d = fresh();
    importDocument(d, {
        title: "回滚手册",
        scope: "project",
        body: "overview",
        source: { kind: "file", ref: "C:/docs/rollback.md", bytes: 10 },
        chunks: ["回滚前先备份数据库", "回滚后要验证服务状态"],
    });
    recall(d, "回滚", { hebbian: true });
    const edges = d.prepare("SELECT COUNT(*) AS n FROM edges WHERE relation = 'coactivated'").get();
    assert.equal(edges.n, 0, "a matched chunk must not drag its siblings into the graph");
    d.close();
});
test("readTextDocument: a real markdown file round-trips with its hash", () => {
    const dir = tmpDir();
    const file = path.join(dir, "note.md");
    fs.writeFileSync(file, "# 标题\n\n正文内容\n", "utf8");
    const doc = readTextDocument(file);
    assert.equal(doc.ext, ".md");
    assert.equal(doc.name, "note.md");
    assert.equal(doc.path, path.resolve(file));
    assert.match(doc.text, /正文内容/);
    assert.ok(doc.hash.length > 0);
    fs.rmSync(dir, { recursive: true, force: true });
});
