/**
 * Turn distillation (src/summarize.ts + the digest column).
 *
 * The claim under test has two halves, and the second is the important one:
 * a digest makes injection cheaper, and *nothing* on this path can make a
 * memory disappear. Every failure mode — a garbled reply, a refusal, a dead
 * provider — must leave the full turn exactly where it was.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { archiveTurn, distillTurn, distillTurns, getNode, putNode, setDigest } from "../store.js";
import { buildDistillPrompt, cleanDigest, needsDigest, ruleDigest, shouldDistill, splitTurnBody, } from "../summarize.js";
import { formatHit } from "../../host/dsh.js";
const LONG_ANSWER = "先说结论：中文短查询应当改走 bigram 影表。".repeat(10) +
    "具体做法是把 2 字词切成一堆二元组存进 FTS5，查询时精确匹配。".repeat(15) +
    "实测 5000 节点时从 25ms 降到 0.03ms。";
function db() {
    return openDb(":memory:", { memory: true });
}
function stub(reply) {
    return {
        signature: "test:stub",
        async summarize() {
            return typeof reply === "string" ? reply : reply();
        },
    };
}
function turnNode(d, answer = LONG_ANSWER) {
    return archiveTurn(d, {
        sessionId: "s1",
        turnSeq: 1,
        question: "中文短查询怎么优化",
        answer,
    }).node;
}
// ─── the rule half ───────────────────────────────────────────────────────────
test("shouldDistill refuses bodies too short to gain anything", () => {
    assert.equal(shouldDistill("短"), false);
    assert.equal(shouldDistill(LONG_ANSWER), true);
    assert.equal(shouldDistill(LONG_ANSWER, 10_000), false);
});
test("splitTurnBody recovers the question and answer", () => {
    const split = splitTurnBody("Q: 怎么优化\n\nA: 用索引");
    assert.deepEqual(split, { question: "怎么优化", answer: "用索引" });
});
test("splitTurnBody treats an unparsable body as all answer", () => {
    const split = splitTurnBody("没有 Q/A 结构的一段话");
    assert.equal(split.question, "");
    assert.equal(split.answer, "没有 Q/A 结构的一段话");
});
test("buildDistillPrompt carries the question and a bounded answer", () => {
    const prompt = buildDistillPrompt({ question: "问题甲", answer: "答".repeat(5000) }, 800);
    assert.ok(prompt.includes("问题甲"));
    assert.ok(prompt.includes("NONE"), "the model needs a way to say 'nothing worth keeping'");
    assert.ok(prompt.length < 3000, "the prompt itself must be bounded");
});
// ─── the reply half ──────────────────────────────────────────────────────────
test("cleanDigest rejects 'NONE' and empty replies", () => {
    assert.equal(cleanDigest("NONE"), null);
    assert.equal(cleanDigest("none"), null);
    assert.equal(cleanDigest("   "), null);
    assert.equal(cleanDigest("短"), null);
});
test("cleanDigest strips fences and headings, and truncates", () => {
    assert.equal(cleanDigest("```\n结论应当改用 bigram 影表\n```"), "结论应当改用 bigram 影表");
    assert.equal(cleanDigest("## 结论一行\n正文内容更长一些"), "结论一行\n正文内容更长一些");
    const long = "很".repeat(900);
    const out = cleanDigest(long, 100);
    assert.ok(out && out.length <= 100);
    assert.ok(out.endsWith("…"));
});
test("cleanDigest drops a half-sentence tail instead of shipping it", () => {
    // The exact failure mode measured on real replies: the model stops on a
    // colon and the reader cannot tell it was cut.
    assert.equal(cleanDigest("先说结论：用 bigram 影表索引。具体做法是切二元组存进 FTS5。最该补两点："), "先说结论：用 bigram 影表索引。具体做法是切二元组存进 FTS5。");
    assert.equal(cleanDigest("把旧正文存进 node_revisions，重复写不留存。改动：db.ts 新增"), "把旧正文存进 node_revisions，重复写不留存。");
});
test("cleanDigest keeps a long final sentence that merely lacks punctuation", () => {
    const text = "结论是这样。" + "这是一个很长的最后一句".repeat(4);
    // The trailing run is well over the fragment limit, so it is content, not a cut.
    assert.equal(cleanDigest(text), text);
});
test("cleanDigest cuts a complete sentence when it must trim, not mid-word", () => {
    const text = "第一句话在这里。第二句话也在这里。第三句稍微长一点点。";
    const out = cleanDigest(text, 20);
    assert.ok(out);
    assert.ok(out.endsWith("。"), "a trimmed digest must end on a sentence boundary");
    assert.ok(!out.includes("第三句"));
});
test("the prompt puts the conclusion first so a cut tail cannot lose it", () => {
    const prompt = buildDistillPrompt({ question: "q", answer: "a" });
    assert.ok(prompt.includes("第一句必须是结论"));
});
test("ruleDigest is a deterministic fallback, not a summary", () => {
    const out = ruleDigest({ question: "q", answer: LONG_ANSWER });
    assert.ok(out && out.length > 0);
    assert.equal(ruleDigest({ question: "q", answer: "短答" }), null);
});
// ─── storage semantics ───────────────────────────────────────────────────────
test("needsDigest has three states: never tried, tried-and-empty, current", () => {
    const base = { kind: "turn", body: LONG_ANSWER };
    assert.equal(needsDigest({ ...base, digest: null }), true);
    assert.equal(needsDigest({ ...base, digest: "" }), false, "a NONE answer must not be retried");
    assert.equal(needsDigest({ ...base, digest: "有摘要" }), false);
    assert.equal(needsDigest({ ...base, kind: "note", digest: null }), false, "only turns are distilled");
});
test("distillTurn writes a digest and reports the characters saved", async () => {
    const d = db();
    const node = turnNode(d);
    const result = await distillTurn(d, stub("结论：用 bigram 影表。"), node);
    assert.equal(result.outcome, "distilled");
    assert.ok(result.saved > 0);
    assert.equal(getNode(d, node.id).digest, "结论：用 bigram 影表。");
    d.close();
});
test("a NONE reply is recorded so the same call is not spent twice", async () => {
    const d = db();
    const node = turnNode(d);
    const first = await distillTurn(d, stub("NONE"), node);
    assert.equal(first.outcome, "skipped");
    assert.equal(getNode(d, node.id).digest, "", 'the durable "tried, nothing" state');
    // Second pass finds nothing to do, and the stub would throw if called.
    const second = await distillTurn(d, stub(async () => { throw new Error("must not be called"); }), getNode(d, node.id));
    assert.equal(second.outcome, "skipped");
    d.close();
});
test("a failing summariser leaves the turn intact", async () => {
    const d = db();
    const node = turnNode(d);
    const result = await distillTurn(d, stub(async () => { throw new Error("provider down"); }), node);
    assert.equal(result.outcome, "failed");
    const stored = getNode(d, node.id);
    assert.equal(stored.digest, null, "no digest was invented");
    assert.equal(stored.body, node.body, "the transcript is untouched");
    d.close();
});
test("rewriting a body invalidates its digest instead of serving stale text", () => {
    const d = db();
    const node = putNode(d, { scope: "session", kind: "turn", title: "标题", body: "旧的正文" });
    setDigest(d, node.id, "旧摘要", "旧的正文");
    assert.equal(getNode(d, node.id).digest, "旧摘要");
    putNode(d, { scope: "session", kind: "turn", title: "标题", body: "全新的正文" });
    assert.equal(getNode(d, node.id).digest, null, "a summary of text that no longer exists must not be served");
    d.close();
});
test("distillTurns distils a batch and stops counting a NONE as work", async () => {
    const d = db();
    for (let i = 0; i < 3; i++) {
        archiveTurn(d, { sessionId: "s1", turnSeq: i + 1, question: `问题${i}`, answer: LONG_ANSWER });
    }
    const result = await distillTurns(d, stub("统一结论：改用影表索引"), { limit: 10 });
    assert.equal(result.distilled, 3);
    assert.equal(result.failed, 0);
    assert.ok(result.charsSaved > 0);
    const again = await distillTurns(d, stub("统一结论：改用影表索引"), { limit: 10 });
    assert.equal(again.distilled, 0, "already-digested turns are not re-processed");
    d.close();
});
test("a batch counts failures without aborting the rest", async () => {
    const d = db();
    for (let i = 0; i < 3; i++) {
        archiveTurn(d, { sessionId: "s1", turnSeq: i + 1, question: `问题${i}`, answer: LONG_ANSWER });
    }
    let calls = 0;
    const flaky = {
        signature: "test:flaky",
        async summarize() {
            calls++;
            if (calls === 2)
                throw new Error("boom");
            return "结论应该改用影表索引";
        },
    };
    const result = await distillTurns(d, flaky, { limit: 10 });
    assert.equal(result.failed, 1);
    assert.equal(result.distilled, 2);
    d.close();
});
// ─── the point of all of it ──────────────────────────────────────────────────
test("the injector renders the digest instead of the transcript", async () => {
    const d = db();
    const node = turnNode(d);
    const before = formatHit({ node, score: 1, via: "fts" }, "s1", 1500);
    await distillTurn(d, stub("结论：用 bigram 影表。"), node);
    const after = formatHit({ node: getNode(d, node.id), score: 1, via: "fts" }, "s1", 1500);
    assert.ok(before.includes("实测 5000 节点时从 25ms 降到 0.03ms"));
    assert.ok(after.includes("结论：用 bigram 影表。"));
    assert.ok(after.length < before.length, "the injected block must actually shrink");
    d.close();
});
test("a turn without a digest still injects its body", () => {
    const node = turnNode(db());
    const text = formatHit({ node, score: 1, via: "fts" }, "s1", 1500);
    assert.ok(text.includes("实测 5000 节点时从 25ms 降到 0.03ms"));
});
