/**
 * Write-side value gate.
 *
 * Grouped by the judgement the gate makes rather than by function, because the
 * failure is asymmetric: keeping a contentless turn costs context on every
 * later recall, while dropping a real one loses knowledge for good. So both
 * REJECTED and KEPT are pinned — and the case a naive "starts with an
 * imperative" implementation would get wrong gets its own test.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { passesWriteGate, questionContentLength } from "../recall.js";
test("REJECTED: status-only turns, however long the answer was", () => {
    // The old gate compared question+answer against 24, and an answer is always
    // long, so none of these could ever fail it. 「继续，刚才重启了下」landed 43 times.
    for (const q of ["继续，刚才重启了下", "已经重启了", "我重启了", "重启了", "折中"]) {
        assert.equal(passesWriteGate(q), false, `should reject: ${q}`);
    }
});
test("KEPT: questions that carry real content", () => {
    for (const q of [
        "点击会话按钮，还是退出了团队工作台",
        "继续下一步完成：语义 ↔ 图谱联动",
        "重启之后报错了，如截图",
        "把 NEURON_R_MAX 从 10.5 调到 9",
    ]) {
        assert.equal(passesWriteGate(q), true, `should keep: ${q}`);
    }
});
test("KEPT: an imperative opener does not disqualify a real question", () => {
    // This forbids reusing IMPERATIVE_RE as the write-side filter. That regex
    // only tests the opener — safe on the recall path, where it is the second of
    // two gates, but here it would have dropped this question entirely.
    assert.equal(questionContentLength("继续优化写侧价值门"), 7);
    assert.equal(passesWriteGate("继续优化写侧价值门"), true);
});
test("status verbs are stripped, but content behind them is not", () => {
    assert.equal(questionContentLength("重启了"), 0);
    assert.equal(questionContentLength("重启之后报错了，如截图"), 7);
});
test("punctuation, symbols and whitespace never count as content", () => {
    assert.equal(questionContentLength("，。！？…——"), 0);
    assert.equal(questionContentLength("   \n\t "), 0);
    assert.equal(questionContentLength(""), 0);
    assert.equal(questionContentLength("...!!!"), 0);
});
test("a short question that still names something survives", () => {
    // 3 characters of residue after 「还是」 is stripped — the code is the content.
    assert.equal(questionContentLength("还是404"), 3);
    assert.equal(passesWriteGate("还是404"), true);
});
test("the floor is configurable and defaults to 3", () => {
    assert.equal(passesWriteGate("还是404"), true);
    assert.equal(passesWriteGate("还是404", 4), false);
});
