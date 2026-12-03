/**
 * Skill graduation (schema v8).
 *
 * The claim under test is the division of labour. The read ledger says which
 * turns are worth asking about — recorded behaviour, not a guess; the model
 * writes the card; and a rule, not the model, decides whether the card is
 * kept. Getting that order wrong is how a memory system fills up with
 * plausible-looking noise that no one can audit.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { gc, putNode, recordReads, recordSkillScan, skillSources } from "../store.js";
import { DEFAULT_SKILL_LIMITS, SKILL_SECTIONS, buildSkillPrompt, judgeSkillDraft, parseSkillDraft, } from "../skills.js";
function fresh() {
    return openDb(":memory:", { memory: true });
}
const CARD = [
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
test("the prompt asks for every section, and for a way to decline", () => {
    const prompt = buildSkillPrompt({ question: "Q", answer: "A", limits: DEFAULT_SKILL_LIMITS });
    for (const section of SKILL_SECTIONS) {
        assert.ok(prompt.includes(`## ${section}`), `prompt asks for ${section}`);
    }
    assert.match(prompt, /NONE/, "a model with nothing to teach must be able to say so");
});
test("the prompt is bounded even when the turn is not", () => {
    const prompt = buildSkillPrompt({
        question: "问".repeat(5000),
        answer: "答".repeat(20000),
        limits: DEFAULT_SKILL_LIMITS,
    });
    assert.ok(prompt.length < 4000, "an unbounded prompt is a call that can only fail");
    assert.match(prompt, /…/, "and it says the text was cut");
});
test("a decline is null, not an empty card", () => {
    assert.equal(parseSkillDraft("NONE", DEFAULT_SKILL_LIMITS), null);
    assert.equal(parseSkillDraft("  无可提炼  ", DEFAULT_SKILL_LIMITS), null);
    assert.equal(parseSkillDraft("", DEFAULT_SKILL_LIMITS), null);
    assert.equal(parseSkillDraft("这是一段没有 TITLE 的散文", DEFAULT_SKILL_LIMITS), null);
});
test("a card parses into a title and a body", () => {
    const draft = parseSkillDraft(CARD, DEFAULT_SKILL_LIMITS);
    assert.ok(draft);
    assert.equal(draft.title, "重载 DSH 插件用 disable→enable");
    assert.ok(draft.body.startsWith("## 前置条件"));
});
test("a complete card graduates", () => {
    const verdict = judgeSkillDraft(CARD, DEFAULT_SKILL_LIMITS);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.draft?.title, "重载 DSH 插件用 disable→enable");
});
test("a card missing a section is rejected, and the reason names it", () => {
    const broken = CARD.replace("## 验证\nmem_maintain action=stats 能正常返回节点数。\n", "");
    const verdict = judgeSkillDraft(broken, DEFAULT_SKILL_LIMITS);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason ?? "", /验证/);
});
test("a card too short to be useful is rejected", () => {
    const thin = "TITLE: 短卡\n## 前置条件\n无\n## 步骤\n做\n## 验证\n看\n## 失败模式\n无";
    const verdict = judgeSkillDraft(thin, DEFAULT_SKILL_LIMITS);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason ?? "", /shorter/);
});
test("a card longer than the transcript is rejected", () => {
    const huge = "TITLE: 超长\n" +
        `## 前置条件\n${"a".repeat(400)}\n` +
        `## 步骤\n${"b".repeat(400)}\n` +
        `## 验证\n${"c".repeat(400)}\n` +
        `## 失败模式\n${"d".repeat(400)}`;
    const verdict = judgeSkillDraft(huge, DEFAULT_SKILL_LIMITS);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason ?? "", /longer/);
});
test("skillSources: only turns re-injected across sessions qualify", () => {
    const d = fresh();
    const reused = putNode(d, { scope: "session", kind: "turn", title: "插件重载顺序", body: "Q: a\n\nA: b" });
    const once = putNode(d, { scope: "session", kind: "turn", title: "只问过一次", body: "Q: c\n\nA: d" });
    recordReads(d, "s1", [
        { nodeId: reused.id, rank: 1, chars: 100 },
        { nodeId: once.id, rank: 1, chars: 100 },
    ]);
    recordReads(d, "s2", [{ nodeId: reused.id, rank: 1, chars: 100 }]);
    const sources = skillSources(d, { minTimes: 2, minSessions: 2 });
    assert.equal(sources.length, 1, "one session is not evidence of reuse");
    assert.equal(sources[0].id, reused.id);
    assert.equal(sources[0].times, 2);
    assert.equal(sources[0].sessions, 2);
    d.close();
});
test("skillSources: a judged turn is never offered again, a failed one stays eligible", () => {
    const d = fresh();
    const turn = putNode(d, { scope: "session", kind: "turn", title: "判定过的", body: "Q: a\n\nA: b" });
    recordReads(d, "s1", [{ nodeId: turn.id, rank: 1, chars: 100 }]);
    recordReads(d, "s2", [{ nodeId: turn.id, rank: 1, chars: 100 }]);
    assert.equal(skillSources(d, { minTimes: 2, minSessions: 2 }).length, 1);
    recordSkillScan(d, turn.id, "rejected", null);
    assert.equal(skillSources(d, { minTimes: 2, minSessions: 2 }).length, 0, "a refusal costs one model call ever, not one per sweep");
    recordSkillScan(d, turn.id, "failed", null);
    assert.equal(skillSources(d, { minTimes: 2, minSessions: 2 }).length, 0, "a failure is retried, but not on the very next sweep");
    // After the cooldown it comes back: a dead provider is not a verdict.
    d.prepare("UPDATE skill_scan SET scanned_at = ? WHERE turn_id = ?").run(Date.now() - 25 * 3_600_000, turn.id);
    assert.equal(skillSources(d, { minTimes: 2, minSessions: 2 }).length, 1);
    d.close();
});
test("gc: a skill dies of neglect, never of the calendar", () => {
    const d = fresh();
    const card = putNode(d, { scope: "project", kind: "skill", title: "技能卡", body: "x", source: "skill" });
    const note = putNode(d, { scope: "global", kind: "note", title: "普通笔记", body: "y" });
    const old = Date.now() - 30 * 86_400_000;
    d.prepare("UPDATE nodes SET created_at = ?, updated_at = ?").run(old, old);
    const removed = gc(d, { retentionDays: 1, strengthFloor: 0, minAgeDays: 0 });
    assert.equal(removed, 1, "only the note aged out");
    assert.equal(d.prepare("SELECT 1 FROM nodes WHERE id = ?").get(note.id), undefined, "the note expired");
    assert.ok(d.prepare("SELECT 1 FROM nodes WHERE id = ?").get(card.id), "the card survived the calendar");
    d.close();
});
test("gc: a skill nobody can use any more still decays away", () => {
    const d = fresh();
    const card = putNode(d, { scope: "project", kind: "skill", title: "无人用的卡", body: "x", source: "skill" });
    d.prepare("UPDATE nodes SET created_at = ?").run(Date.now() - 400 * 86_400_000);
    const removed = gc(d, { retentionDays: 0, strengthFloor: 1e9, minAgeDays: 0 });
    assert.equal(removed, 1, "neglect is the only thing that kills a card");
    d.close();
});
