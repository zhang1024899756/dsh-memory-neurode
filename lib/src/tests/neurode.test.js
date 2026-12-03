/**
 * Tests for the three plasticity mechanisms: forgetting curve, Hebbian
 * reinforcement, and weighted spreading activation.
 *
 * Time is controlled by rewriting created_at / last_access_at in the store
 * rather than by mocking the clock, so the tested code path is the real one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../db.js";
import { addEdge, gc, getNode, listEdges, putNode, reinforceCoactivation, spread, strength, touch, } from "../store.js";
import { DEFAULT_CONFIG } from "../types.js";
const DAY = 86_400_000;
function fresh() {
    return openDb(":memory:", { memory: true });
}
/** Move a node's history back in time so decays are observable. */
function ageNode(db, id, opts) {
    const now = Date.now();
    db.prepare("UPDATE nodes SET created_at = ?, last_access_at = ?, access_count = ? WHERE id = ?").run(now - opts.createdDaysAgo * DAY, opts.lastAccessDaysAgo === undefined ? null : now - opts.lastAccessDaysAgo * DAY, opts.accessCount ?? 0, id);
}
// ─── 1. Forgetting curve ────────────────────────────────────────────────────
test("strength: fresh node starts at 1, not 0", () => {
    const db = fresh();
    const n = putNode(db, { scope: "global", kind: "note", title: "fresh" });
    assert.ok(strength(n) > 0.999, `fresh strength should be ~1, got ${strength(n)} (ln(1+0) would make new memories instantly forgettable)`);
});
test("strength decays with time since last access", () => {
    const db = fresh();
    const n = putNode(db, { scope: "global", kind: "note", title: "decays" });
    ageNode(db, n.id, { createdDaysAgo: 7 });
    const aged = getNode(db, n.id);
    // base = 1, decay = 1 + 7/7 = 2
    assert.ok(Math.abs(strength(aged) - 0.5) < 1e-9, `expected 0.5, got ${strength(aged)}`);
});
test("strength: an old-but-used memory outlives a new-but-ignored one", () => {
    const db = fresh();
    const used = putNode(db, { scope: "global", kind: "skill", title: "used" });
    ageNode(db, used.id, { createdDaysAgo: 40, lastAccessDaysAgo: 1, accessCount: 100 });
    const ignored = putNode(db, { scope: "global", kind: "skill", title: "ignored" });
    ageNode(db, ignored.id, { createdDaysAgo: 7 });
    const usedStrength = strength(getNode(db, used.id));
    const ignoredStrength = strength(getNode(db, ignored.id));
    assert.ok(usedStrength > ignoredStrength, `old+used (${usedStrength.toFixed(2)}) must beat new+ignored (${ignoredStrength.toFixed(2)})`);
});
test("gc: forgets by strength, not by raw age", () => {
    const db = fresh();
    const weak = putNode(db, { scope: "global", kind: "note", title: "weak" });
    ageNode(db, weak.id, { createdDaysAgo: 40, accessCount: 0 });
    const strong = putNode(db, { scope: "global", kind: "note", title: "strong" });
    ageNode(db, strong.id, { createdDaysAgo: 40, lastAccessDaysAgo: 1, accessCount: 100 });
    // A turn that asked something real is not exempt from the curve: once the
    // session stops reusing it, it decays like any other memory. That is what
    // lets a deleted conversation go quiet without anyone reading disk state.
    const staleTurn = putNode(db, { scope: "global", kind: "turn", title: "为什么前缀压缩没触发" });
    ageNode(db, staleTurn.id, { createdDaysAgo: 40, accessCount: 0 });
    // ...but nothing inside minAgeDays is touched, whatever its strength.
    const freshTurn = putNode(db, { scope: "global", kind: "turn", title: "正在讨论的新问题" });
    const removed = gc(db, { strengthFloor: 0.2 });
    assert.equal(removed, 2, "the weak note and the stale turn");
    assert.equal(getNode(db, weak.id), null);
    assert.equal(getNode(db, staleTurn.id), null, "a quiet real turn decays with the curve");
    assert.ok(getNode(db, strong.id), "old but frequently recalled must survive");
    assert.ok(getNode(db, freshTurn.id), "a fresh turn is inside minAgeDays");
});
test("gc: the curve never collects a contentless turn — the content rule owns it", () => {
    const db = fresh();
    const noise = putNode(db, { scope: "global", kind: "turn", title: "继续" });
    ageNode(db, noise.id, { createdDaysAgo: 999, lastAccessDaysAgo: 999, accessCount: 0 });
    // strength is ~0.007, far below any floor, yet turnIdleDays is 0 (disabled):
    // filler is owned by the content+idle rule, and it has not fired.
    assert.equal(gc(db, { strengthFloor: 1e9 }), 0);
    assert.ok(getNode(db, noise.id));
    // With the idle rule armed the same node goes, regardless of strength.
    assert.equal(gc(db, { strengthFloor: 0, turnIdleDays: 7 }), 1);
    assert.equal(getNode(db, noise.id), null);
});
test("gc: turn collection needs BOTH a contentless question and idleness", () => {
    const db = fresh();
    // 1. asked nothing, not recalled in ages -> collected
    const noise = putNode(db, { scope: "global", kind: "turn", title: "继续，刚才重启了下" });
    ageNode(db, noise.id, { createdDaysAgo: 30, lastAccessDaysAgo: 30 });
    // 2. asked nothing, but surfaced recently -> idle gate holds it
    const active = putNode(db, { scope: "global", kind: "turn", title: "已经重启了" });
    ageNode(db, active.id, { createdDaysAgo: 30, lastAccessDaysAgo: 1 });
    // 3. asked something real -> keeps its audit trail however old
    const real = putNode(db, { scope: "global", kind: "turn", title: "为什么前缀压缩没触发" });
    ageNode(db, real.id, { createdDaysAgo: 30, lastAccessDaysAgo: 30 });
    assert.equal(gc(db, { turnIdleDays: 7 }), 1, "only the idle contentless turn may go");
    assert.equal(getNode(db, noise.id), null);
    assert.ok(getNode(db, active.id), "a recently recalled turn is not stale");
    assert.ok(getNode(db, real.id), "a turn that asked something is audit, not filler");
});
test("gc: turn collection ignores strength, because filler scores highest", () => {
    const db = fresh();
    // The real noise node was recalled 43 times — strength 4.34, the highest in
    // the corpus — because it was injected as filler on every hitless turn. A
    // strength-based collector would protect it forever, which is exactly the
    // bug this rule exists to avoid.
    const noise = putNode(db, { scope: "global", kind: "turn", title: "继续，刚才重启了下" });
    ageNode(db, noise.id, { createdDaysAgo: 30, lastAccessDaysAgo: 30, accessCount: 43 });
    assert.equal(gc(db, { turnIdleDays: 7 }), 1, "high access count must not save a contentless turn");
    assert.equal(getNode(db, noise.id), null);
});
test("gc: a terse but real question survives turn collection", () => {
    const db = fresh();
    const n = putNode(db, { scope: "global", kind: "turn", title: "还是404" });
    ageNode(db, n.id, { createdDaysAgo: 30, lastAccessDaysAgo: 30 });
    assert.equal(gc(db, { turnIdleDays: 7 }), 0, "还是404 asks something real");
    assert.ok(getNode(db, n.id));
});
test("gc: turnIdleDays=0 disables turn collection entirely", () => {
    const db = fresh();
    const n = putNode(db, { scope: "global", kind: "turn", title: "继续" });
    ageNode(db, n.id, { createdDaysAgo: 999, lastAccessDaysAgo: 999 });
    assert.equal(gc(db, { turnIdleDays: 0 }), 0);
    assert.ok(getNode(db, n.id));
});
test("gc: a turn forgets at ≈30 days, hand-written memory keeps the slow curve", () => {
    const db = fresh();
    // Turn clock: 1/(1+29/7) = 0.1944 (alive) vs 1/(1+31/7) = 0.1842 (forgotten).
    const turnAlmost = putNode(db, { scope: "global", kind: "turn", title: "为什么前缀压缩没触发" });
    ageNode(db, turnAlmost.id, { createdDaysAgo: 29 });
    const turnPast = putNode(db, { scope: "global", kind: "turn", title: "为什么图谱扩散很慢" });
    ageNode(db, turnPast.id, { createdDaysAgo: 31 });
    // Knowledge clock: the same 31 days is nowhere near the general floor.
    const note = putNode(db, { scope: "global", kind: "note", title: "a fact worth keeping" });
    ageNode(db, note.id, { createdDaysAgo: 31 });
    const removed = gc(db, { strengthFloor: 0.05, turnStrengthFloor: 0.19 });
    assert.equal(removed, 1, "only the turn past the one-month mark");
    assert.ok(getNode(db, turnAlmost.id), "29 days is still above the turn floor");
    assert.equal(getNode(db, turnPast.id), null);
    assert.ok(getNode(db, note.id), "a note at 31 days is far from the general floor");
});
test("gc: turnIdleDays 3 collects filler after three idle days", () => {
    const db = fresh();
    // Two idle days: inside the window.
    const recent = putNode(db, { scope: "global", kind: "turn", title: "继续" });
    ageNode(db, recent.id, { createdDaysAgo: 5, lastAccessDaysAgo: 2 });
    // Four idle days: past it.
    const stale = putNode(db, { scope: "global", kind: "turn", title: "已经重启了" });
    ageNode(db, stale.id, { createdDaysAgo: 5, lastAccessDaysAgo: 4 });
    assert.equal(gc(db, { turnIdleDays: 3 }), 1, "only the 4-day-idle filler");
    assert.ok(getNode(db, recent.id), "two idle days stays");
    assert.equal(getNode(db, stale.id), null);
});
test("config: turns ship with a one-month floor, knowledge keeps the slow curve", () => {
    // The two clocks are deliberately different, and this locks both: a drift to
    // a shared floor would either delete knowledge too fast or keep turns too long.
    assert.equal(DEFAULT_CONFIG.strengthFloor, 0.05, "notes/decisions keep the long life");
    assert.equal(DEFAULT_CONFIG.turnStrengthFloor, 0.19, "turns forget in about a month");
    // Boundary the turn floor is chosen for.
    assert.ok(1 / (1 + 30 / 7) < 0.19 && 1 / (1 + 29 / 7) > 0.19);
});
test("gc: retentionDays stays available as a blunt age cap", () => {
    const db = fresh();
    const old = putNode(db, { scope: "global", kind: "note", title: "old" });
    ageNode(db, old.id, { createdDaysAgo: 40, accessCount: 0 });
    const removed = gc(db, { retentionDays: 30 }); // no strengthFloor => pure age cap
    assert.equal(removed, 1);
    assert.equal(getNode(db, old.id), null);
});
test("gc: no-op when neither trigger is configured", () => {
    const db = fresh();
    const n = putNode(db, { scope: "global", kind: "note", title: "keep" });
    ageNode(db, n.id, { createdDaysAgo: 999 });
    assert.equal(gc(db, {}), 0);
    assert.ok(getNode(db, n.id));
});
// ─── 2. Hebbian reinforcement ───────────────────────────────────────────────
test("co-activation creates an edge and strengthens it on repeat", () => {
    const db = fresh();
    const a = putNode(db, { scope: "global", kind: "note", title: "a" });
    const b = putNode(db, { scope: "global", kind: "note", title: "b" });
    assert.equal(reinforceCoactivation(db, [a.id, b.id]), 1);
    assert.equal(listEdges(db)[0]?.weight, 1);
    reinforceCoactivation(db, [a.id, b.id]);
    assert.equal(listEdges(db)[0]?.weight, 2, "second co-activation must accumulate, not reset");
    reinforceCoactivation(db, [a.id, b.id]);
    assert.equal(listEdges(db)[0]?.weight, 3);
});
test("co-activation of k nodes wires the pairs, capped", () => {
    const db = fresh();
    const ids = ["a", "b", "c", "d"].map((t) => putNode(db, { scope: "global", kind: "note", title: t }).id);
    // 4 nodes => 6 unordered pairs; cap at 3 nodes => 3 pairs
    assert.equal(reinforceCoactivation(db, ids, { maxNodes: 3 }), 3);
    assert.equal(listEdges(db).length, 3);
});
test("a single recalled node creates no edge", () => {
    const db = fresh();
    const a = putNode(db, { scope: "global", kind: "note", title: "solo" });
    assert.equal(reinforceCoactivation(db, [a.id]), 0);
    assert.equal(listEdges(db).length, 0);
});
test("duplicate ids are collapsed before wiring", () => {
    const db = fresh();
    const a = putNode(db, { scope: "global", kind: "note", title: "dup-a" });
    const b = putNode(db, { scope: "global", kind: "note", title: "dup-b" });
    assert.equal(reinforceCoactivation(db, [a.id, b.id, a.id, b.id]), 1);
    assert.equal(listEdges(db).length, 1);
});
test("plain addEdge still replaces weight instead of accumulating", () => {
    const db = fresh();
    const a = putNode(db, { scope: "global", kind: "note", title: "e-a" });
    const b = putNode(db, { scope: "global", kind: "note", title: "e-b" });
    addEdge(db, a.id, b.id, "related", 5);
    addEdge(db, a.id, b.id, "related", 2);
    assert.equal(listEdges(db)[0]?.weight, 2, "non-Hebbian edges overwrite");
});
// ─── 3. Weighted spreading activation ───────────────────────────────────────
test("spread: edge weight decides how much activation crosses a hop", () => {
    const db = fresh();
    const seed = putNode(db, { scope: "global", kind: "note", title: "seed" });
    const weak = putNode(db, { scope: "global", kind: "note", title: "weak" });
    const strong = putNode(db, { scope: "global", kind: "note", title: "strong" });
    addEdge(db, seed.id, weak.id, "related", 1);
    addEdge(db, seed.id, strong.id, "related", 10);
    const hits = spread(db, [{ id: seed.id, score: 1 }], { depth: 1, decay: 0.5 });
    const byId = new Map(hits.map((h) => [h.id, h.score]));
    assert.ok(Math.abs((byId.get(weak.id) ?? 0) - 0.5) < 1e-9, "1 * 1 * 0.5");
    assert.ok(Math.abs((byId.get(strong.id) ?? 0) - 5) < 1e-9, "1 * 10 * 0.5");
    assert.ok((byId.get(strong.id) ?? 0) > (byId.get(weak.id) ?? 0));
});
test("spread: decay compounds with depth", () => {
    const db = fresh();
    const a = putNode(db, { scope: "global", kind: "note", title: "hop-a" });
    const b = putNode(db, { scope: "global", kind: "note", title: "hop-b" });
    const c = putNode(db, { scope: "global", kind: "note", title: "hop-c" });
    addEdge(db, a.id, b.id, "related", 1);
    addEdge(db, b.id, c.id, "related", 1);
    const hits = spread(db, [{ id: a.id, score: 1 }], { depth: 2, decay: 0.5 });
    const cHit = hits.find((h) => h.id === c.id);
    assert.ok(cHit, "two hops should reach c");
    assert.equal(cHit?.hop, 2);
    // 1 * 1 * 0.5 (hop1) * 1 * 0.5 (hop2)
    assert.ok(Math.abs((cHit?.score ?? 0) - 0.25) < 1e-9, `expected 0.25, got ${cHit?.score}`);
});
test("spread: a reinforced synapse carries activation deeper than a one-off edge", () => {
    const db = fresh();
    const hub = putNode(db, { scope: "global", kind: "note", title: "hub" });
    const learned = putNode(db, { scope: "global", kind: "note", title: "learned" });
    const once = putNode(db, { scope: "global", kind: "note", title: "once" });
    const leafA = putNode(db, { scope: "global", kind: "note", title: "leaf-a" });
    const leafB = putNode(db, { scope: "global", kind: "note", title: "leaf-b" });
    // learned is co-recalled with hub five times => weight 5
    for (let i = 0; i < 5; i++)
        reinforceCoactivation(db, [hub.id, learned.id]);
    addEdge(db, hub.id, once.id, "related", 1);
    addEdge(db, learned.id, leafA.id, "related", 1);
    addEdge(db, once.id, leafB.id, "related", 1);
    const hits = spread(db, [{ id: hub.id, score: 1 }], { depth: 2, decay: 0.5 });
    const leafAScore = hits.find((h) => h.id === leafA.id)?.score ?? 0;
    const leafBScore = hits.find((h) => h.id === leafB.id)?.score ?? 0;
    assert.ok(leafAScore > leafBScore, `repeatedly co-activated path (${leafAScore}) must out-carry a one-off edge (${leafBScore})`);
});
test("spread: seeds are not returned as their own hits", () => {
    const db = fresh();
    const a = putNode(db, { scope: "global", kind: "note", title: "self-a" });
    const b = putNode(db, { scope: "global", kind: "note", title: "self-b" });
    addEdge(db, a.id, b.id);
    const hits = spread(db, [{ id: a.id, score: 1 }], { depth: 1 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.id, b.id);
});
test("spread: depth 0 is a no-op", () => {
    const db = fresh();
    const a = putNode(db, { scope: "global", kind: "note", title: "d0-a" });
    const b = putNode(db, { scope: "global", kind: "note", title: "d0-b" });
    addEdge(db, a.id, b.id);
    assert.equal(spread(db, [{ id: a.id, score: 1 }], { depth: 0 }).length, 0);
});
// ─── Integration: recall → reinforce → spread ───────────────────────────────
test("the loop closes: using a memory makes its neighbourhood easier to reach", () => {
    const db = fresh();
    const x = putNode(db, { scope: "global", kind: "skill", title: "loop-x" });
    const y = putNode(db, { scope: "global", kind: "skill", title: "loop-y" });
    const z = putNode(db, { scope: "global", kind: "skill", title: "loop-z" });
    addEdge(db, x.id, y.id, "related", 1);
    addEdge(db, x.id, z.id, "related", 1);
    const before = spread(db, [{ id: x.id, score: 1 }], { depth: 1, decay: 0.5 });
    const beforeY = before.find((h) => h.id === y.id)?.score ?? 0;
    // x and y are recalled together; the synapse between them strengthens
    reinforceCoactivation(db, [x.id, y.id]);
    const after = spread(db, [{ id: x.id, score: 1 }], { depth: 1, decay: 0.5 });
    const afterY = after.find((h) => h.id === y.id)?.score ?? 0;
    assert.ok(afterY > beforeY, `y should light up brighter: ${beforeY} -> ${afterY}`);
});
test("touch raises strength for a node that would otherwise fade", () => {
    const db = fresh();
    const n = putNode(db, { scope: "global", kind: "note", title: "touched" });
    ageNode(db, n.id, { createdDaysAgo: 30, accessCount: 0 });
    const before = strength(getNode(db, n.id));
    touch(db, [n.id]);
    const after = strength(getNode(db, n.id));
    assert.ok(after > before, `touch must raise strength: ${before} -> ${after}`);
});
