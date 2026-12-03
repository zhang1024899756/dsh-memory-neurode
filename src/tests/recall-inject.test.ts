/**
 * Tests for the auto-recall "compromise" policy in host/dsh.ts: cross-session
 * hits are flagged with a [跨会话] prefix and gated at a higher relevance
 * threshold (title match or graph expansion only), while same-session hits pass
 * unflagged and unfiltered.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { filterRecallHits, formatHit, formatHits, isCrossSession } from "../../host/dsh.js";
import type { NodeRecord, RecallHit } from "../types.js";

function node(overrides: Partial<Omit<NodeRecord, "derivedFrom" | "parentId">> = {}): NodeRecord {
  return {
    id: "n1",
    scope: "session",
    kind: "turn",
    title: "标题",
    body: "正文",
    source: "memory-neurode",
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
    ...overrides,
  };
}

function hit(overrides: { node?: NodeRecord; via?: string } = {}): RecallHit {
  return { node: node(overrides.node ?? {}), score: 1, via: overrides.via ?? "fts" };
}

// ─── [跨会话] marker ─────────────────────────────────────────────────────────

test("formatHit flags a cross-session hit with a [跨会话] prefix", () => {
  const out = formatHit(hit({ node: node({ sessionId: "other" }) }), "current");
  assert.ok(out.startsWith("[跨会话]"), `expected [跨会话] prefix, got: ${out}`);
  assert.ok(out.includes("[session/turn] 标题"), "scope/kind + title must survive the prefix");
});

test("formatHit leaves a same-session hit unflagged", () => {
  const out = formatHit(hit({ node: node({ sessionId: "current" }) }), "current");
  assert.ok(!out.includes("[跨会话]"), "same-session hit must not be flagged");
  assert.ok(out.startsWith("[session/turn] 标题"));
});

test("formatHit without a current session never flags (tool calls)", () => {
  const out = formatHit(hit({ node: node({ sessionId: "other" }) }));
  assert.ok(!out.includes("[跨会话]"), "explicit mem_recall/mem_search must not flag");
});

// ─── filterRecallHits threshold ──────────────────────────────────────────────

test("filterRecallHits keeps same-session hits of every via, drops cross-session like/recent", () => {
  const hits: RecallHit[] = [
    hit({ node: node({ id: "a", sessionId: "current" }), via: "fts" }),
    hit({ node: node({ id: "b", sessionId: "current" }), via: "like" }),
    hit({ node: node({ id: "c", sessionId: "current" }), via: "recent" }),
    hit({ node: node({ id: "d", sessionId: "other" }), via: "fts" }),
    hit({ node: node({ id: "e", sessionId: "other" }), via: "graph" }),
    hit({ node: node({ id: "f", sessionId: "other" }), via: "like" }),
    hit({ node: node({ id: "g", sessionId: "other" }), via: "recent" }),
  ];
  const kept = filterRecallHits(hits, "current");
  const ids = kept.map((h) => h.node.id).sort();
  assert.deepEqual(ids, ["a", "b", "c", "d", "e"], "cross-session like/recent must be dropped");
});

test("filterRecallHits with no current session keeps everything", () => {
  const hits: RecallHit[] = [hit({ node: node({ sessionId: "other" }), via: "like" })];
  assert.equal(filterRecallHits(hits, undefined).length, 1);
});

test("filterRecallHits keeps sessionless nodes (notes/decisions)", () => {
  const hits: RecallHit[] = [hit({ node: node({ sessionId: null }), via: "recent" })];
  assert.equal(filterRecallHits(hits, "current").length, 1);
});

// ─── isCrossSession edges ────────────────────────────────────────────────────

test("isCrossSession covers the boundary cases", () => {
  assert.equal(isCrossSession("other", "current"), true);
  assert.equal(isCrossSession("current", "current"), false);
  assert.equal(isCrossSession(null, "current"), false);
  assert.equal(isCrossSession(undefined, "current"), false);
  assert.equal(isCrossSession("other", undefined), false);
  assert.equal(isCrossSession("other", ""), false);
});

// ─── formatHits regression ───────────────────────────────────────────────────

test("formatHits on an empty list still returns the placeholder", () => {
  assert.equal(formatHits([], "current"), "No matching memory.");
});