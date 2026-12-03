/**
 * Self-match suppression.
 *
 * The whole value of this feature is the asymmetry it enforces, so the tests
 * are grouped by that asymmetry rather than by function:
 *
 *   SUPPRESSED  a contentless instruction repeating itself
 *   KEPT        a substantive question repeating itself (history is the answer)
 *   KEPT        a near-miss that only shares some surface with the query
 *
 * If only the first group passed, a naive "drop every echo" implementation
 * would look correct while silently destroying the recency-of-knowledge case.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isSelfMatchEcho, suppressSelfMatch } from "../recall.js";
function hit(title, body = "A: some answer", via = "fts") {
    return {
        node: {
            id: `turn:x:1`,
            scope: "session",
            kind: "turn",
            title,
            body,
            source: "capture",
            sessionId: "x",
            turnSeq: 1,
            createdAt: 0,
            updatedAt: 0,
            accessCount: 0,
            lastAccessAt: null,
            digest: null,
            digestOf: null,
            derivedFrom: null,
            parentId: null,
        },
        score: 1,
        via,
    };
}
// ─── SUPPRESSED: contentless instructions echoing themselves ────────────────
test("suppresses an exact repeat of a contentless instruction", () => {
    assert.equal(isSelfMatchEcho("继续，刚才重启了下", hit("继续，刚才重启了下")), true);
});
test("suppresses when punctuation differs but the instruction is identical", () => {
    // The user types it with a different comma each time; normalisation must
    // treat the two as the same string.
    assert.equal(isSelfMatchEcho("继续, 刚才重启了下", hit("继续，刚才重启了下")), true);
});
test("suppresses a short imperative that the query contains", () => {
    assert.equal(isSelfMatchEcho("继续，刚才重启了下", hit("已经重启了")), false);
    assert.equal(isSelfMatchEcho("已经重启了", hit("已经重启了")), true);
});
test("suppresses the same instruction rephrased by one character", () => {
    // 「刚才重启了下」 vs 「刚才重启了一下」: the same instruction typed twice,
    // bigram Jaccard 0.667 — close enough that a 0.7 cut would miss it.
    assert.equal(isSelfMatchEcho("继续，刚才重启了下", hit("继续，刚才重启了一下")), true);
});
test("suppresses a very short title with no content", () => {
    assert.equal(isSelfMatchEcho("折中", hit("折中")), true);
    assert.equal(isSelfMatchEcho("重启了", hit("重启了")), true);
});
test("suppresses an imperative opener that carries no reusable answer", () => {
    assert.equal(isSelfMatchEcho("继续按进度文档开发dsh-model-team", hit("继续按进度文档开发dsh-model-team")), true);
    assert.equal(isSelfMatchEcho("成功了，更新进度", hit("成功了，更新进度")), true);
});
// ─── KEPT: substantive questions repeating themselves ───────────────────────
test("keeps a re-asked substantive question — its history IS the answer", () => {
    const q = "插件报 service unavailable 的真正根因";
    assert.equal(isSelfMatchEcho(q, hit(q)), false);
});
test("keeps a re-asked technical instruction with concrete parameters", () => {
    const q = "把 NEURON_R_MAX 从 10.5 调到 9";
    assert.equal(isSelfMatchEcho(q, hit(q)), false);
});
test("keeps a re-asked question about why something does not work", () => {
    const q = "为什么笔记和决策这些类型不会自动捕获";
    assert.equal(isSelfMatchEcho(q, hit(q)), false);
});
// ─── KEPT: near-misses that are not echoes at all ───────────────────────────
test("keeps a different question that merely shares an opener", () => {
    assert.equal(isSelfMatchEcho("继续，刚才重启了下", hit("继续下一步开发，语义检索、服务化 REST、跨客户端共享")), false);
});
test("keeps a related but distinct question", () => {
    assert.equal(isSelfMatchEcho("图谱里的节点半径是怎么决定的", hit("图谱节点半径用分位数自适应，不用固定值域")), false);
});
test("keeps a longer instruction that adds information the short one lacks", () => {
    // "已经重启了，且关闭了graph-memory" records an extra fact; dropping it as
    // an echo of "已经重启了" would lose that fact.
    assert.equal(isSelfMatchEcho("已经重启了", hit("已经重启了，且关闭了graph-memory")), false);
});
test("keeps everything when the query is empty", () => {
    assert.equal(isSelfMatchEcho("", hit("继续，刚才重启了下")), false);
});
// ─── list-level behaviour ───────────────────────────────────────────────────
test("filters echoes out of a candidate list and leaves real hits alone", () => {
    const hits = [
        hit("继续，刚才重启了下"),
        hit("继续，刚才重启了下"),
        hit("dsh-model-team 报 service unavailable 的真正根因：bundle patch 缺 config"),
    ];
    const kept = suppressSelfMatch(hits, "继续，刚才重启了下");
    assert.equal(kept.length, 1);
    assert.match(kept[0].node.title, /service unavailable/);
});
test("can be turned off entirely", () => {
    const hits = [hit("继续，刚才重启了下"), hit("继续，刚才重启了下")];
    assert.equal(suppressSelfMatch(hits, "继续，刚才重启了下", { enabled: false }).length, 2);
});
test("the maxTitleChars option widens what counts as contentless", () => {
    const q = "图谱里的节点半径是怎么决定的";
    const h = hit(q);
    // Default (6) keeps it: this is a question, not an instruction.
    assert.equal(isSelfMatchEcho(q, h), false);
    // Raising the bound to the title's own length makes it contentless by policy.
    assert.equal(isSelfMatchEcho(q, h, { maxTitleChars: 40 }), true);
});
test("suppression never reorders or mutates the surviving hits", () => {
    const a = hit("继续，刚才重启了下");
    const b = hit("dsh-model-team 报 service unavailable 的真正根因");
    const kept = suppressSelfMatch([a, b], "继续，刚才重启了下");
    assert.equal(kept[0], b, "survivor identity must be preserved");
    assert.equal(kept[0].score, b.score);
});
