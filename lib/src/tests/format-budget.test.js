/**
 * Tests for the injected-block budget (host/dsh.ts: formatHit / formatHits).
 *
 * WHY THE BUDGET EXISTS
 * ---------------------
 * recallMaxNodes bounds how many memories are injected, never how large they
 * are. Bodies used to be emitted in full, so one measured block reached 10,191
 * characters and six long turns could legally reach 18k+. A recalled memory is
 * a pointer, not a document: the model needs the claim plus enough evidence to
 * trust it, not the transcript that produced it.
 *
 * The properties that must hold:
 *   1. truncation lands on a paragraph or sentence boundary, never mid-clause;
 *   2. the block budget drops LATER entries, keeping the best-ranked ones;
 *   3. the first entry always survives — an empty block is worse than a fat one;
 *   4. no limits means the previous behaviour, byte for byte, so explicit
 *      mem_recall / mem_search keep returning full text.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatHit, formatHits } from "../../host/dsh.js";
function hit(title, body, kind = "turn") {
    return {
        node: {
            id: `id-${title}`,
            scope: "global",
            kind,
            title,
            body,
            source: "test",
            sessionId: null,
            turnSeq: null,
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
        via: "fts",
    };
}
/** Body text only, i.e. everything after the header line. */
function bodyOf(formatted) {
    return formatted.slice(formatted.indexOf("\n") + 1);
}
test("formatHit: 0 disables truncation", () => {
    const body = "内容".repeat(2500);
    const text = formatHit(hit("t", body));
    assert.equal(bodyOf(text), body, "no limit must emit the body untouched");
});
test("formatHit: cuts at a paragraph break, not mid-sentence", () => {
    const first = "第一段内容。".repeat(50); // 300 chars
    const body = `${first}\n\n${"第二段内容。".repeat(100)}`;
    const cut = bodyOf(formatHit(hit("t", body), undefined, 400));
    assert.ok(cut.endsWith("…"), `truncated body must be marked, got: ${cut.slice(-12)}`);
    assert.ok(cut.length <= 401, `must respect the budget, got ${cut.length}`);
    // The paragraph break sits at 300 and is far past the 60% floor, so the cut
    // must land there rather than in the middle of 第一段内容。
    assert.equal(cut.length, first.length + 1, "cut must land on the paragraph break");
    assert.ok(!cut.includes("第二段"), "nothing past the break may survive");
});
test("formatHit: falls back to a sentence end when no paragraph fits", () => {
    // One long sentence, then short ones: no \n\n anywhere.
    const body = `很长的句子${"内容".repeat(200)}。第二句。第三句。`;
    const cut = bodyOf(formatHit(hit("t", body), undefined, 120));
    assert.ok(cut.endsWith("…"));
    assert.ok(cut.length <= 121, `must respect the budget, got ${cut.length}`);
    // It should end on a 。 if one was available past the floor, not mid-token.
    assert.ok(cut.endsWith("。…") || cut.length === 121, `unexpected cut: ${cut.slice(-8)}`);
});
test("formatHits: drops later entries once the block budget is spent", () => {
    const hits = [hit("alpha", "x".repeat(300)), hit("beta", "x".repeat(300)), hit("gamma", "x".repeat(300))];
    const text = formatHits(hits, undefined, { blockChars: 700 });
    assert.ok(text.includes("alpha"), "best-ranked entry must survive");
    assert.ok(!text.includes("gamma"), "entries past the budget must be dropped");
});
test("formatHits: always keeps the first entry, even over budget", () => {
    const hits = [hit("alpha", "x".repeat(4000)), hit("beta", "x".repeat(4000))];
    const text = formatHits(hits, undefined, { blockChars: 100 });
    assert.ok(text.includes("alpha"), "an empty block would be worse than a fat one");
    assert.ok(!text.includes("beta"), "only the first is protected");
});
test("formatHits: no limits reproduces the previous behaviour", () => {
    const body = "y".repeat(4000);
    const text = formatHits([hit("alpha", body), hit("beta", body)]);
    assert.equal(bodyOf(text).split("y").length - 1, 8000, "both bodies must be emitted in full");
    assert.ok(!text.includes("…"), "nothing may be marked as truncated");
});
