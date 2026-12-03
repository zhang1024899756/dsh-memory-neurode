/**
 * dsh-memory-neurode — browser half: the synapse graph viewer ("人类可看").
 *
 * Rendered as a DSH UI plugin: a small entry pill in `conversation.composer.dock`
 * opens a full `shell.overlay` panel that draws the hot layer as a living
 * neural network — every memory is a neuron (size/brightness = decayed
 * strength, color = kind) and every co-activation edge is a synapse
 * (thickness = Hebbian weight).
 *
 * Data comes from the host adapter's exact Fetch routes
 * (`GET /api/neurode/graph`, `GET /api/neurode/node?id=…`); the browser cookie
 * set by the DSH web carrier authenticates both automatically.
 *
 * Third-party code (force-graph) is bundled into this artifact by esbuild;
 * `react` stays external and is provided by the host module table.
 */
import * as React from "react";
import ForceGraph2D from "force-graph";

/** Provided by the loader factory that wraps this bundle (`factory(require)`). */
declare const require: (id: string) => any;

/**
 * `react-dom` is in the host module table — ui-chat's own bundle emits
 * `require("react-dom")` — but resolving it at module scope would make a host
 * without it lose this bundle entirely, dock pill included. Resolve it on
 * first use instead; a host that cannot provide it falls back to rendering the
 * overlay where it sits (which costs only the stacking-context fix).
 */
type PortalFactory = (children: React.ReactNode, container: Element) => React.ReactElement;

let portalFactory: PortalFactory | null | undefined;

function resolvePortal(): PortalFactory | null {
  if (portalFactory !== undefined) return portalFactory;
  try {
    const mod = require("react-dom");
    portalFactory = typeof mod?.createPortal === "function" ? (mod.createPortal as PortalFactory) : null;
  } catch (failure) {
    console.warn("[neurode] react-dom unavailable; the overlay stays inside the shell layer", failure);
    portalFactory = null;
  }
  return portalFactory;
}

// ───────────────────────────── vocabulary ─────────────────────────────

interface GraphNode {
  id: string;
  kind: string;
  scope: string;
  title: string;
  strength: number;
  accessCount: number;
  createdAt: number;
  updatedAt: number;
  lastAccessAt: number | null;
  sessionId: string | null;
  turnSeq: number | null;
  source: string;
  preview: string;
  /** Mutated in place by the force layout. */
  x?: number;
  y?: number;
}

interface GraphLink {
  source: string | GraphNode;
  target: string | GraphNode;
  relation: string;
  weight: number;
}

interface GraphStats {
  nodes: number;
  edges: number;
  byKind: Record<string, number>;
  byScope: Record<string, number>;
  turns: number;
  archivedTokens: number;
  dbBytes: number;
  /** Edge counts per relation — learned vs inferred. */
  byRelation?: Record<string, number>;
}

interface GraphPayload {
  generatedAt: number;
  nodes: GraphNode[];
  links: GraphLink[];
  stats: GraphStats;
}

interface NodeDetail extends GraphNode {
  body: string;
  truncated: boolean;
}

type TFunc = (key: string, params?: Record<string, string | number>) => string;

// ───────────────────────────── locale ─────────────────────────────

const NS = "memory-neurode";

const zh: Record<string, string> = {
  "graph.dock": "记忆",
  "graph.dock.title": "查看 neurode 记忆突触图谱",
  "graph.title": "记忆突触图谱",
  "graph.subtitle": "神经元 = 记忆（大小/亮度 = 强度）；实线 = 共同召回，虚线 = 语义推断（粗细 = 权重）",
  "graph.close": "关闭",
  "graph.refresh": "刷新",
  "graph.loading": "正在读取热层…",
  "graph.error": "图谱加载失败",
  "graph.empty": "热层还没有记忆节点。聊上几轮，这里就会长出神经元。",
  "graph.stat.nodes": "神经元",
  "graph.stat.synapses": "突触",
  "graph.stat.archived": "已归档 token",
  "graph.filter.kind": "类型",
  "graph.filter.scope": "作用域",
  "graph.scope.all": "全部",
  "graph.detail.hint": "点击一个神经元查看记忆内容",
  "graph.detail.strength": "强度",
  "graph.detail.access": "访问",
  "graph.detail.created": "创建",
  "graph.detail.updated": "更新",
  "graph.detail.lastAccess": "最近访问",
  "graph.detail.session": "会话",
  "graph.detail.source": "来源",
  "graph.detail.times": "次",
  "graph.detail.loading": "详情加载中…",
  "graph.detail.truncated": "（正文过长，已截断）",
  "graph.legend": "图例",
  "graph.legend.synapses": "突触类型",
  "graph.relation.coactivated": "共同召回（实测）",
  "graph.relation.semantic": "语义相似（推断）",
  "graph.detail.semantic": "语义近邻",
  "graph.detail.semantic.none": "暂无推断出的语义近邻",
  "graph.crash": "图谱面板渲染出错",
  "graph.fallback": "力导向布局没有启动，已降级为列表视图",
  "graph.list.hint": "点击一行查看记忆内容",
  "graph.kind.note": "笔记",
  "graph.kind.decision": "决策",
  "graph.kind.skill": "技能",
  "graph.kind.project": "项目",
  "graph.kind.event": "事件",
  "graph.kind.turn": "对话轮",
};

const en: Record<string, string> = {
  "graph.dock": "Memory",
  "graph.dock.title": "Open the neurode synapse graph",
  "graph.title": "Memory Synapse Graph",
  "graph.subtitle": "Neuron = memory (size/glow = strength); solid = co-recall, dashed = inferred meaning (width = weight)",
  "graph.close": "Close",
  "graph.refresh": "Refresh",
  "graph.loading": "Reading the hot layer…",
  "graph.error": "Failed to load the graph",
  "graph.empty": "No memory nodes yet. After a few turns, neurons will start growing here.",
  "graph.stat.nodes": "neurons",
  "graph.stat.synapses": "synapses",
  "graph.stat.archived": "archived tokens",
  "graph.filter.kind": "Kind",
  "graph.filter.scope": "Scope",
  "graph.scope.all": "All",
  "graph.detail.hint": "Click a neuron to inspect the memory",
  "graph.detail.strength": "Strength",
  "graph.detail.access": "Accesses",
  "graph.detail.created": "Created",
  "graph.detail.updated": "Updated",
  "graph.detail.lastAccess": "Last access",
  "graph.detail.session": "Session",
  "graph.detail.source": "Source",
  "graph.detail.times": "",
  "graph.detail.loading": "Loading details…",
  "graph.detail.truncated": "(body truncated)",
  "graph.legend": "Legend",
  "graph.legend.synapses": "Synapse types",
  "graph.relation.coactivated": "Co-activated (observed)",
  "graph.relation.semantic": "Semantically similar (inferred)",
  "graph.detail.semantic": "Semantic neighbours",
  "graph.detail.semantic.none": "No inferred semantic neighbours yet",
  "graph.crash": "The graph panel failed to render",
  "graph.fallback": "The force layout did not start; showing the list view instead",
  "graph.list.hint": "Click a row to inspect the memory",
  "graph.kind.note": "note",
  "graph.kind.decision": "decision",
  "graph.kind.skill": "skill",
  "graph.kind.project": "project",
  "graph.kind.event": "event",
  "graph.kind.turn": "turn",
};

const DICT = { zh, en };

function fallbackT(): TFunc {
  const prefersZh =
    typeof navigator !== "undefined" && (navigator.language || "").toLowerCase().startsWith("zh");
  const primary = prefersZh ? zh : en;
  return (key) => primary[key] ?? en[key] ?? key;
}

/** Wrap the slot-provided `t` so a missing locale service degrades to the built-in dict. */
function asT(propT: unknown): TFunc {
  if (typeof propT === "function") {
    const fb = fallbackT();
    return (key, params) => {
      try {
        const value = (propT as TFunc)(key, params);
        return value || fb(key, params);
      } catch {
        return fb(key, params);
      }
    };
  }
  return fallbackT();
}

// ─────────────────── open/close state (shared module closure) ───────────────────

let panelOpen = false;
const panelSubs = new Set<() => void>();

function setPanelOpen(value: boolean): void {
  if (panelOpen === value) return;
  panelOpen = value;
  for (const notify of panelSubs) notify();
}

function subscribePanel(callback: () => void): () => void {
  panelSubs.add(callback);
  return () => {
    panelSubs.delete(callback);
  };
}

function usePanelOpen(): boolean {
  return React.useSyncExternalStore(subscribePanel, () => panelOpen);
}

// ───────────────────────────── data access ─────────────────────────────

/** v1: the DSH web GUI is served at the origin root (no mount-prefix support yet). */
function apiUrl(path: string): string {
  return `${window.location.origin}/api/neurode${path}`;
}

async function fetchGraph(): Promise<GraphPayload> {
  const response = await fetch(apiUrl("/graph"));
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as GraphPayload;
}

async function fetchNode(id: string): Promise<NodeDetail | null> {
  const response = await fetch(apiUrl(`/node?id=${encodeURIComponent(id)}`));
  if (!response.ok) return null;
  const data = (await response.json()) as { node: NodeDetail | null };
  return data.node ?? null;
}

// ───────────────────────────── neuron artwork ─────────────────────────────

const KIND_ORDER = ["note", "decision", "skill", "project", "event", "turn"];

const KIND_COLOR: Record<string, string> = {
  note: "#4cc3f7",
  decision: "#ffb74d",
  skill: "#81c784",
  project: "#ce93d8",
  event: "#f48fb1",
  turn: "#8fa3b0",
};

function colorOf(kind: string): string {
  return KIND_COLOR[kind] ?? "#7e8ea3";
}

/**
 * Relation tag for an edge inferred from vector similarity.
 *
 * Mirrors `SEMANTIC_RELATION` in the engine's types.ts. The constant is
 * duplicated rather than imported because this bundle is deliberately
 * standalone — importing the engine would drag `node:sqlite` into the browser.
 */
const SEMANTIC_RELATION = "semantic";

/**
 * Learned synapses are neutral grey; inferred ones are cool blue and dashed.
 *
 * Colour alone would not survive a colour-blind reader or a projector, so the
 * distinction is carried twice: hue *and* dash pattern. Inference is a weaker
 * claim than observation and must not look like a peer of it.
 */
const LINK_COLOR_LEARNED = "rgba(140,150,180,0.34)";
const LINK_COLOR_SEMANTIC = "rgba(122,178,255,0.55)";

/**
 * Strength is a forgetting-curve score, not a bounded quantity: it grows every
 * time a memory is recalled, so its range drifts upward across the life of the
 * layer. A fixed mapping therefore saturates — the previous
 * `3 + min(7, sqrt(s) * 4.2)` put 83% of the live layer (39 of 47 nodes) at the
 * ceiling, which is why every neuron rendered the same size.
 *
 * The scale is instead rebuilt from the nodes currently visible and clipped to
 * the 5th-95th percentile. Percentiles keep the ordering honest while the range
 * drifts, and the clip stops the two tails (one very fresh turn, one very old
 * note) from flattening everything in between.
 */
interface StrengthScale {
  /** Strength at or below which a node gets the minimum size. */
  lo: number;
  /** Strength at or above which a node gets the maximum size. */
  hi: number;
}

const NEURON_R_MIN = 2.8;
const NEURON_R_MAX = 9;

function quantile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

function strengthScaleOf(nodes: readonly GraphNode[]): StrengthScale {
  const values = nodes
    .map((n) => n.strength ?? 0)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  if (values.length === 0) return { lo: 0, hi: 1 };
  if (values.length < 8) {
    // Too few samples for percentiles to mean anything — use the true range.
    const lo = values[0];
    return { lo, hi: Math.max(values[values.length - 1], lo + 0.15) };
  }
  const lo = quantile(values, 0.05);
  // A minimum span keeps a near-uniform layer from being turned into a fake
  // gradient by floating-point noise.
  return { lo, hi: Math.max(quantile(values, 0.95), lo + 0.15) };
}

/** Where a node's strength sits inside the scale, clamped to [0, 1]. */
function strengthFraction(node: GraphNode, scale: StrengthScale): number {
  const s = typeof node.strength === "number" && node.strength > 0 ? node.strength : 0;
  const raw = (s - scale.lo) / (scale.hi - scale.lo);
  return raw < 0 ? 0 : raw > 1 ? 1 : raw;
}

function radiusOf(node: GraphNode, scale: StrengthScale): number {
  return NEURON_R_MIN + (NEURON_R_MAX - NEURON_R_MIN) * strengthFraction(node, scale);
}

function alphaOf(node: GraphNode, scale: StrengthScale): number {
  return 0.42 + 0.58 * strengthFraction(node, scale);
}

function linkWidthOf(link: GraphLink, maxWeight: number, maxSemanticWeight: number): number {
  const w = typeof link.weight === "number" && link.weight > 0 ? link.weight : 1;
  if (link.relation === SEMANTIC_RELATION) {
    // Inferred weights are capped far below learned ones (the live layer shows
    // 0.31-0.48 against co-activation's 1-7). Sharing the global scale would
    // flatten every inference to an invisible hairline, so they are scaled
    // against their own maximum — thinner than any learned edge at its
    // strongest, but still legible at its weakest.
    const rel = Math.min(1, w / Math.max(1e-3, maxSemanticWeight));
    return 0.6 + 1.3 * Math.sqrt(rel);
  }
  return 0.4 + 2.2 * Math.sqrt(Math.min(1, w / maxWeight));
}

function linkColorOf(link: GraphLink): string {
  return link.relation === SEMANTIC_RELATION ? LINK_COLOR_SEMANTIC : LINK_COLOR_LEARNED;
}

function linkDashOf(link: GraphLink): number[] | null {
  return link.relation === SEMANTIC_RELATION ? [2, 3] : null;
}

function endpointId(endpoint: string | GraphNode): string {
  return typeof endpoint === "object" && endpoint !== null ? endpoint.id : String(endpoint);
}

interface PaintEnv {
  strengthScale: StrengthScale;
  maxWeight: number;
  /** Own-scale maximum for inferred edges (see linkWidthOf). */
  maxSemanticWeight: number;
  selectedId: string | null;
  labelColor: string;
}

/**
 * One neuron: glowing soma whose radius and alpha follow the forgetting curve,
 * a selection ring, and a title label once the camera is close enough.
 * Canvas artwork uses literal colors by design; chrome around it uses tokens.
 */
function paintNeuron(
  node: GraphNode,
  ctx2d: CanvasRenderingContext2D,
  globalScale: number,
  env: PaintEnv,
): void {
  const x = node.x ?? 0;
  const y = node.y ?? 0;
  const color = colorOf(node.kind);
  const r = radiusOf(node, env.strengthScale);
  const a = alphaOf(node, env.strengthScale);
  const selected = env.selectedId === node.id;

  ctx2d.save();
  ctx2d.globalAlpha = a;
  ctx2d.shadowColor = color;
  // Glow follows the soma instead of sitting at a flat 9px: a constant halo
  // dominated the small neurons and made the whole layer read oversized.
  ctx2d.shadowBlur = selected ? 6 + r * 1.1 : 2 + r * 0.42;
  ctx2d.beginPath();
  ctx2d.arc(x, y, r, 0, 2 * Math.PI);
  ctx2d.fillStyle = color;
  ctx2d.fill();
  ctx2d.restore();

  if (selected) {
    ctx2d.beginPath();
    ctx2d.arc(x, y, r + 2.6 / globalScale + 1, 0, 2 * Math.PI);
    ctx2d.strokeStyle = env.labelColor;
    ctx2d.lineWidth = 1.4 / globalScale;
    ctx2d.stroke();
  }

  if (globalScale > 1.7 && node.title) {
    const fontSize = 11 / globalScale;
    ctx2d.font = `${fontSize}px system-ui, sans-serif`;
    const label = node.title.length > 22 ? `${node.title.slice(0, 21)}…` : node.title;
    ctx2d.textAlign = "center";
    ctx2d.textBaseline = "top";
    ctx2d.fillStyle = env.labelColor;
    ctx2d.fillText(label, x, y + r + 2 / globalScale);
  }
}

// ───────────────────────────── styles ─────────────────────────────

const CSS = `
/* Portalled to <body>: the ui-layout overlay layer is a z-index:20 stacking
   context, so anything drawn inside it — however large its own z-index — is
   painted below the z-index:70/71 sidebar chrome and its top edge got clipped.
   Living outside that context at 1100 (the DSH popover rung) covers the frame. */
.ndg-overlay{position:fixed;inset:0;z-index:1100;display:flex;align-items:center;justify-content:center;
  background:var(--dsw-alias-bg-mask-1,rgba(8,9,14,.62));}
.ndg-panel{display:flex;flex-direction:column;width:min(1240px,calc(100vw - 40px));height:min(840px,calc(100vh - 40px));
  border-radius:14px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,#17171f);
  border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));
  box-shadow:0 18px 56px rgba(0,0,0,.42);color:var(--dsw-alias-label-primary,#e8eaf2);}
.ndg-head{display:flex;align-items:center;gap:10px;padding:12px 16px;
  border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1));}
.ndg-title{font-size:15px;font-weight:600;letter-spacing:.02em;}
.ndg-sub{font-size:11px;color:var(--dsw-alias-label-tertiary,#8b90a3);margin-left:2px;}
.ndg-spacer{flex:1;}
.ndg-stats{font-size:11.5px;color:var(--dsw-alias-label-secondary,#a8adc0);white-space:nowrap;}
.ndg-btn{cursor:pointer;font:inherit;font-size:12px;padding:4px 12px;border-radius:7px;
  background:var(--dsw-alias-bg-layer-3,#232330);color:var(--dsw-alias-label-primary,#e8eaf2);
  border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14));}
.ndg-btn:hover{background:var(--dsw-alias-interactive-bg-hover,#2e2e40);}
.ndg-toolbar{display:flex;align-items:center;gap:6px;padding:8px 16px;flex-wrap:wrap;
  border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));}
.ndg-label{font-size:11px;color:var(--dsw-alias-label-tertiary,#8b90a3);margin-right:2px;}
.ndg-chip{display:inline-flex;align-items:center;gap:5px;cursor:pointer;font:inherit;font-size:11.5px;
  padding:3px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14));
  background:transparent;color:var(--dsw-alias-label-tertiary,#8b90a3);opacity:.55;}
.ndg-chip-on{color:var(--dsw-alias-label-primary,#e8eaf2);opacity:1;
  background:var(--dsw-alias-bg-layer-3,#232330);}
.ndg-dot{width:8px;height:8px;border-radius:50%;background:var(--ndg-c,#888);display:inline-block;
  flex:none;box-shadow:0 0 6px var(--ndg-c,#888);}
.ndg-select{font:inherit;font-size:11.5px;padding:3px 8px;border-radius:7px;
  background:var(--dsw-alias-bg-layer-3,#232330);color:var(--dsw-alias-label-primary,#e8eaf2);
  border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14));}
.ndg-body{flex:1;display:flex;min-height:0;}
/* The force layout owns .ndg-canvas outright and React never renders a child
   into it. When the roster and the hints lived inside that same box, the
   layout (or the fallback that resets innerHTML) rewrote nodes React still
   held refs to, and React's next commit died with
   "NotFoundError: Failed to execute 'removeChild' on 'Node'". Stage holds the
   overlays; canvas holds only the graph. */
.ndg-stage{position:relative;flex:1;min-width:0;}
.ndg-canvas{position:absolute;inset:0;}
.ndg-canvas>div,.ndg-canvas>canvas{outline:none;}
.ndg-hint{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
  font-size:13px;color:var(--dsw-alias-label-secondary,#a8adc0);pointer-events:none;padding:24px;text-align:center;}
.ndg-hint-err{color:var(--dsw-alias-state-error-primary,#e5737a);}
.ndg-side{width:330px;flex-shrink:0;overflow-y:auto;padding:14px 16px;
  border-left:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1));
  background:var(--dsw-alias-bg-layer-1,#121219);}
.ndg-side h3{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8b90a3);
  text-transform:uppercase;letter-spacing:.06em;}
.ndg-legend{display:flex;flex-direction:column;gap:6px;margin-bottom:16px;}
.ndg-legend-row{display:flex;align-items:center;gap:8px;font-size:12px;
  color:var(--dsw-alias-label-secondary,#a8adc0);}
.ndg-legend-count{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary,#8b90a3);}
/* Synapse-type key: the same two cues the canvas uses (hue + dash), so the
   legend cannot drift from the drawing. */
.ndg-line{width:22px;height:0;flex:none;border-top:2px solid var(--ndg-c,#8c96b4);}
.ndg-line-dashed{border-top-style:dashed;}
.ndg-section{margin:14px 0 6px;font-size:11.5px;font-weight:600;letter-spacing:.02em;
  color:var(--dsw-alias-label-secondary,#a8adc0);}
.ndg-near{list-style:none;margin:0 0 10px;padding:0;display:flex;flex-direction:column;gap:2px;}
.ndg-near-item{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;
  font:inherit;font-size:12px;text-align:left;padding:4px 6px;border:none;border-radius:6px;
  background:transparent;color:var(--dsw-alias-label-secondary,#a8adc0);cursor:pointer;}
.ndg-near-item:hover{background:var(--dsw-alias-interactive-bg-hover,#2e2e40);
  color:var(--dsw-alias-label-primary,#e8eaf2);}
.ndg-near-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ndg-near-weight{font-size:11px;font-variant-numeric:tabular-nums;
  color:var(--dsw-alias-label-tertiary,#8b90a3);}
.ndg-dtitle{font-size:14px;font-weight:600;line-height:1.4;margin:0 0 8px;word-break:break-word;}
.ndg-badges{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;}
.ndg-badge{font-size:10.5px;padding:2px 8px;border-radius:999px;
  border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.16));
  color:var(--ndg-c,#aab);background:color-mix(in srgb,var(--ndg-c,#888) 12%,transparent);}
.ndg-meta{display:grid;grid-template-columns:auto 1fr;gap:3px 10px;font-size:11.5px;margin-bottom:10px;}
.ndg-meta dt{color:var(--dsw-alias-label-tertiary,#8b90a3);}
.ndg-meta dd{margin:0;color:var(--dsw-alias-label-secondary,#c3c8d8);word-break:break-all;}
.ndg-body-text{font-size:12px;line-height:1.65;white-space:pre-wrap;word-break:break-word;
  color:var(--dsw-alias-label-primary,#dfe3ee);background:var(--dsw-alias-markdown-code-block,rgba(255,255,255,.05));
  border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));border-radius:8px;padding:10px 12px;
  max-height:46vh;overflow-y:auto;}
/* Matches the composer's own stat pills (ui-chat StatsPills.module.css): a
   borderless, transparent control that only tints on hover, sharing their
   font-size and line-height so the label lines up with its neighbours. */
.ndg-dock{display:inline-flex;align-items:center;gap:5px;box-sizing:border-box;max-width:100%;
  cursor:pointer;appearance:none;margin:0;font-family:inherit;
  font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);
  line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));
  padding:1px 8px;border:0;border-radius:var(--dsw-radius-sm);background:none;
  color:var(--dsw-alias-label-tertiary,#8b90a3);white-space:nowrap;}
/* display:block keeps the mark on the flex centre line; inline svg carries a
   baseline gap that makes the icon sit visibly low next to the label. */
.ndg-dock svg{display:block;width:14px;height:14px;flex:none;}
@media (hover:hover){
  .ndg-dock:hover{background:var(--dsw-alias-interactive-bg-hover,#2e2e40);
    color:var(--dsw-alias-label-secondary,#a8adc0);}
}
/* No ring: the stat pills beside it have none, and a focus rectangle reads as
   the foreign-button look this pill exists to avoid. */
.ndg-dock:focus-visible{outline:none;background:var(--dsw-alias-interactive-bg-hover,#2e2e40);
  color:var(--dsw-alias-label-secondary,#a8adc0);}

/* Fallback roster, drawn when the force layout cannot start. */
.ndg-list{position:absolute;inset:0;overflow-y:auto;padding:8px 10px;display:flex;flex-direction:column;gap:2px;}
.ndg-row{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;cursor:pointer;
  font:inherit;font-size:12px;text-align:left;padding:5px 8px;border:none;border-radius:6px;
  background:transparent;color:var(--dsw-alias-label-secondary,#a8adc0);}
.ndg-row:hover{background:var(--dsw-alias-interactive-bg-hover,#2e2e40);
  color:var(--dsw-alias-label-primary,#e8eaf2);}
.ndg-row-on{background:var(--dsw-alias-bg-layer-3,#232330);
  color:var(--dsw-alias-label-primary,#e8eaf2);}
.ndg-row-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ndg-row-strength{font-size:11px;color:var(--dsw-alias-label-tertiary,#8b90a3);
  font-variant-numeric:tabular-nums;}
.ndg-warn{position:absolute;left:10px;right:10px;bottom:8px;font-size:11px;line-height:1.5;
  padding:6px 9px;border-radius:6px;color:var(--dsw-alias-state-error-primary,#e5737a);
  background:var(--dsw-alias-bg-layer-1,#121219);
  border:1px solid var(--dsw-alias-state-error-primary,#e5737a);opacity:.9;}
.ndg-fatal{margin:auto;max-width:520px;padding:22px;display:flex;flex-direction:column;gap:10px;}
.ndg-fatal h2{margin:0;font-size:14px;font-weight:600;}
.ndg-fatal pre{margin:0;max-height:38vh;overflow:auto;font-size:11px;line-height:1.55;
  white-space:pre-wrap;word-break:break-word;padding:10px 12px;border-radius:8px;
  color:var(--dsw-alias-label-secondary,#a8adc0);
  background:var(--dsw-alias-markdown-code-block,rgba(255,255,255,.05));}
`;

// The dock pill is on screen long before the panel is opened, so the sheet
// cannot ride inside the overlay. Inject it once at module scope — the same
// shape DSH's own CSS-module bundles emit: a head <style> tagged with
// data-plugin-css, deduped by that selector so a re-load does not stack copies.
const STYLE_TAG_ID = `${NS}/graph.css`;
if (
  typeof document !== "undefined" &&
  document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG_ID)}]`) === null
) {
  const tag = document.createElement("style");
  tag.dataset.plugin = NS;
  tag.dataset.pluginCss = STYLE_TAG_ID;
  tag.textContent = CSS;
  document.head.appendChild(tag);
}

// ───────────────────────────── components ─────────────────────────────

/** Composer dock entry: one pill that opens the graph overlay. */
function DockButton(props: { t?: TFunc }): React.ReactElement {
  const t = asT(props?.t);
  return (
    <button type="button" className="ndg-dock" title={t("graph.dock.title")} onClick={() => setPanelOpen(true)}>
      {/* Monochrome, like the neighbouring stat pills: a five-node synapse mark
          drawn in currentColor and layered by opacity instead of hue. */}
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <g stroke="currentColor" strokeWidth="0.9" strokeLinecap="round" opacity="0.5">
          <line x1="8" y1="8" x2="3" y2="4" />
          <line x1="8" y1="8" x2="13" y2="4.5" />
          <line x1="8" y1="8" x2="12.5" y2="12" />
          <line x1="8" y1="8" x2="4" y2="12.5" />
        </g>
        <g fill="currentColor" opacity="0.6">
          <circle cx="3" cy="4" r="1.3" />
          <circle cx="13" cy="4.5" r="1.3" />
          <circle cx="12.5" cy="12" r="1.3" />
          <circle cx="4" cy="12.5" r="1.3" />
        </g>
        <circle cx="8" cy="8" r="2.3" fill="currentColor" />
      </svg>
      <span>{t("graph.dock")}</span>
    </button>
  );
}

interface BoundaryProps {
  t: TFunc;
  onClose(): void;
  children: React.ReactNode;
}

interface BoundaryState {
  error: Error | null;
}

/**
 * Keeps a rendering fault inside the panel: the overlay chrome stays put and
 * the exception replaces the body. Without a boundary a throw during mount
 * unmounts the whole overlay subtree, which reads to the user as the panel
 * flashing open and immediately disappearing.
 */
class PanelBoundary extends React.Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(failure: unknown): BoundaryState {
    return { error: failure instanceof Error ? failure : new Error(String(failure)) };
  }

  componentDidCatch(failure: unknown, info: React.ErrorInfo): void {
    console.error("[neurode] graph panel crashed", failure, info?.componentStack);
  }

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const t = this.props.t;
    return (
      <div
        className="ndg-overlay"
        onClick={(event) => {
          if (event.target === event.currentTarget) this.props.onClose();
        }}
      >
        <div className="ndg-panel" role="dialog" aria-modal="true" aria-label={t("graph.title")}>
          <div className="ndg-head">
            <span className="ndg-title">{t("graph.title")}</span>
            <div className="ndg-spacer" />
            <button type="button" className="ndg-btn" onClick={this.props.onClose}>
              {t("graph.close")}
            </button>
          </div>
          <div className="ndg-fatal">
            <h2>{t("graph.crash")}</h2>
            <pre>{error.stack || error.message}</pre>
          </div>
        </div>
      </div>
    );
  }
}

/** Flat fallback for a layout that cannot start: same data, list-shaped. */
function GraphRoster({
  nodes,
  selectedId,
  onSelect,
}: {
  nodes: GraphNode[];
  selectedId: string | null;
  onSelect(id: string): void;
}): React.ReactElement {
  return (
    <div className="ndg-list">
      {nodes.map((node) => (
        <button
          type="button"
          key={node.id}
          className={selectedId === node.id ? "ndg-row ndg-row-on" : "ndg-row"}
          onClick={() => onSelect(node.id)}
        >
          <i
            className="ndg-dot"
            style={{ ["--ndg-c" as string]: colorOf(node.kind) } as React.CSSProperties}
          />
          <span className="ndg-row-title">{node.title || node.id}</span>
          <span className="ndg-row-strength">{(node.strength ?? 0).toFixed(2)}</span>
        </button>
      ))}
    </div>
  );
}

/** Root overlay entry: renders nothing until the dock pill opens it. */
function GraphOverlay(props: { t?: TFunc }): React.ReactElement | null {
  const open = usePanelOpen();
  const t = asT(props?.t);
  // Stable across renders: the panel binds it to window listeners.
  const close = React.useCallback(() => setPanelOpen(false), []);
  if (!open) return null;
  const tree = (
    <PanelBoundary t={t} onClose={close}>
      <GraphPanel t={t} onClose={close} />
    </PanelBoundary>
  );
  // `shell.overlay` is hosted inside ui-layout's overlay layer, which is a
  // z-index:20 stacking context. Nothing drawn inside it can outrank the
  // z-index:70/71 sidebar chrome no matter how large its own z-index is, which
  // is exactly why the mask's top edge was painted underneath the header.
  // A body portal leaves that context behind; the sheet styles the layer.
  if (typeof document === "undefined") return tree;
  const portal = resolvePortal();
  if (portal === null) return tree;
  return portal(tree, document.body);
}

function formatTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function DetailPane({
  selectedId,
  detail,
  payload,
  t,
  onSelect,
}: {
  selectedId: string | null;
  detail: NodeDetail | null;
  payload: GraphPayload | null;
  t: TFunc;
  /** Jump to another memory — used by the inferred-neighbour list. */
  onSelect(id: string): void;
}): React.ReactElement {
  const byRelation = payload?.stats?.byRelation ?? {};
  /**
   * The selected memory's inferred neighbours, strongest first.
   *
   * Derived from the payload rather than fetched: the graph already carries
   * every edge, so the detail panel needs no extra round trip to answer "what
   * did the engine decide this is like?".
   */
  const semanticNeighbours = React.useMemo(() => {
    if (!selectedId || !payload) return [];
    const out: Array<{ id: string; title: string; weight: number }> = [];
    for (const link of payload.links) {
      if (link.relation !== SEMANTIC_RELATION) continue;
      const from = endpointId(link.source);
      const to = endpointId(link.target);
      if (from !== selectedId && to !== selectedId) continue;
      const otherId = from === selectedId ? to : from;
      const node = payload.nodes.find((candidate) => candidate.id === otherId);
      out.push({ id: otherId, title: node?.title ?? otherId, weight: link.weight });
    }
    return out.sort((a, b) => b.weight - a.weight).slice(0, 6);
  }, [selectedId, payload]);

  if (!selectedId) {
    const byKind = payload?.stats?.byKind ?? {};
    return (
      <div>
        <h3>{t("graph.legend")}</h3>
        <div className="ndg-legend">
          {KIND_ORDER.map((kind) => (
            <div className="ndg-legend-row" key={kind}>
              <span className="ndg-dot" style={{ ["--ndg-c" as string]: colorOf(kind) } as React.CSSProperties} />
              <span>{t(`graph.kind.${kind}`)}</span>
              <span className="ndg-legend-count">{byKind[kind] ?? 0}</span>
            </div>
          ))}
        </div>
        <h3>{t("graph.legend.synapses")}</h3>
        <div className="ndg-legend">
          <div className="ndg-legend-row">
            <span className="ndg-line ndg-line-solid" style={{ ["--ndg-c" as string]: LINK_COLOR_LEARNED } as React.CSSProperties} />
            <span>{t("graph.relation.coactivated")}</span>
            <span className="ndg-legend-count">{byRelation.coactivated ?? 0}</span>
          </div>
          <div className="ndg-legend-row">
            <span
              className="ndg-line ndg-line-dashed"
              style={{ ["--ndg-c" as string]: LINK_COLOR_SEMANTIC } as React.CSSProperties}
            />
            <span>{t("graph.relation.semantic")}</span>
            <span className="ndg-legend-count">{byRelation[SEMANTIC_RELATION] ?? 0}</span>
          </div>
        </div>
        <p className="ndg-sub">{t("graph.detail.hint")}</p>
        <p className="ndg-sub">{t("graph.subtitle")}</p>
      </div>
    );
  }
  if (!detail) {
    return <p className="ndg-sub">{t("graph.detail.loading")}</p>;
  }
  return (
    <div>
      <h3>{t(`graph.kind.${detail.kind}`)}</h3>
      <div className="ndg-dtitle">{detail.title}</div>
      <div className="ndg-badges">
        <span className="ndg-badge" style={{ ["--ndg-c" as string]: colorOf(detail.kind) } as React.CSSProperties}>
          {detail.kind}
        </span>
        <span className="ndg-badge">{detail.scope}</span>
        {detail.turnSeq != null && <span className="ndg-badge">turn #{detail.turnSeq}</span>}
      </div>
      <dl className="ndg-meta">
        <dt>{t("graph.detail.strength")}</dt>
        <dd>{detail.strength.toFixed(2)}</dd>
        <dt>{t("graph.detail.access")}</dt>
        <dd>
          {detail.accessCount} {t("graph.detail.times")}
        </dd>
        <dt>{t("graph.detail.created")}</dt>
        <dd>{formatTime(detail.createdAt)}</dd>
        <dt>{t("graph.detail.updated")}</dt>
        <dd>{formatTime(detail.updatedAt)}</dd>
        <dt>{t("graph.detail.lastAccess")}</dt>
        <dd>{formatTime(detail.lastAccessAt)}</dd>
        <dt>{t("graph.detail.source")}</dt>
        <dd>{detail.source || "—"}</dd>
        {detail.sessionId && (
          <>
            <dt>{t("graph.detail.session")}</dt>
            <dd>{detail.sessionId.slice(0, 12)}…</dd>
          </>
        )}
      </dl>
      <h4 className="ndg-section">{t("graph.detail.semantic")}</h4>
      {semanticNeighbours.length === 0 ? (
        <p className="ndg-sub">{t("graph.detail.semantic.none")}</p>
      ) : (
        <ul className="ndg-near">
          {semanticNeighbours.map((neighbour) => (
            <li key={neighbour.id}>
              <button
                type="button"
                className="ndg-near-item"
                title={t("graph.detail.semantic")}
                onClick={() => onSelect(neighbour.id)}
              >
                <span className="ndg-near-title">{neighbour.title}</span>
                <span className="ndg-near-weight">{neighbour.weight.toFixed(2)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="ndg-body-text">
        {detail.body}
        {detail.truncated ? ` ${t("graph.detail.truncated")}` : ""}
      </div>
    </div>
  );
}

function GraphPanel({ t, onClose }: { t: TFunc; onClose(): void }): React.ReactElement {
  const [payload, setPayload] = React.useState<GraphPayload | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [reloadTick, setReloadTick] = React.useState(0);
  const [kindsOff, setKindsOff] = React.useState<ReadonlySet<string>>(new Set());
  const [scope, setScope] = React.useState("all");
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<NodeDetail | null>(null);
  /** Set when the force layout refuses to start; the roster takes over. */
  const [graphError, setGraphError] = React.useState<string | null>(null);

  // A click that opens the panel can leave a trailing pointer event landing on
  // the mask that now covers the trigger; ignore closes for this long after
  // mount so the panel cannot be dismissed by its own opening gesture.
  const openedAtRef = React.useRef(Date.now());
  const requestClose = React.useCallback(() => {
    if (Date.now() - openedAtRef.current < 250) return;
    onClose();
  }, [onClose]);

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const graphRef = React.useRef<any>(null);
  const envRef = React.useRef<PaintEnv>({
    strengthScale: { lo: 0, hi: 1 },
    maxWeight: 1,
    maxSemanticWeight: 1,
    selectedId: null,
    labelColor: "#dfe3ee",
  });
  const didFitRef = React.useRef(false);

  // Load the graph payload (again on every refresh tick).
  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchGraph().then(
      (data) => {
        if (cancelled) return;
        setPayload(data);
        setLoading(false);
      },
      (failure: unknown) => {
        if (cancelled) return;
        setError(failure instanceof Error ? failure.message : String(failure));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [reloadTick]);

  // Escape closes the overlay.
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") requestClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestClose]);

  // Selected node → fetch its full body.
  React.useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetail(null);
    fetchNode(selectedId).then((node) => {
      if (!cancelled) setDetail(node);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  // Keep the paint environment in sync (the canvas callback reads this ref every frame).
  React.useEffect(() => {
    envRef.current.selectedId = selectedId;
  }, [selectedId]);

  const graphData = React.useMemo(() => {
    if (!payload) return { nodes: [] as GraphNode[], links: [] as GraphLink[] };
    const nodes = payload.nodes.filter(
      (n) => !kindsOff.has(n.kind) && (scope === "all" || n.scope === scope),
    );
    const ids = new Set(nodes.map((n) => n.id));
    const links = payload.links.filter((l) => ids.has(endpointId(l.source)) && ids.has(endpointId(l.target)));
    return { nodes, links };
  }, [payload, kindsOff, scope]);

  // Create the force-graph instance once; destroy it on unmount.
  React.useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let graph: any;
    try {
      graph = (ForceGraph2D as any)()(el)
        .backgroundColor("rgba(0,0,0,0)")
        .nodeLabel((d: GraphNode) => d.title)
        .nodeCanvasObject((node: GraphNode, ctx2d: CanvasRenderingContext2D, globalScale: number) =>
          paintNeuron(node, ctx2d, globalScale, envRef.current),
        )
        .nodePointerAreaPaint((node: GraphNode, color: string, ctx2d: CanvasRenderingContext2D) => {
          ctx2d.beginPath();
          ctx2d.arc(
            node.x ?? 0,
            node.y ?? 0,
            radiusOf(node, envRef.current.strengthScale) + 2,
            0,
            2 * Math.PI,
          );
          ctx2d.fillStyle = color;
          ctx2d.fill();
        })
        .linkWidth((l: GraphLink) => linkWidthOf(l, envRef.current.maxWeight, envRef.current.maxSemanticWeight))
        .linkColor((l: GraphLink) => linkColorOf(l))
        .linkLineDash((l: GraphLink) => linkDashOf(l))
        .onNodeClick((node: GraphNode) => setSelectedId(node.id))
        .onBackgroundClick(() => setSelectedId(null))
        .d3AlphaDecay(0.045)
        .warmupTicks(80);
    } catch (failure) {
      // A layout that will not start must not take the panel with it: the
      // roster renders the same memories as a list instead. `el` holds no
      // React children, so clearing it here cannot desync a later commit.
      const message = failure instanceof Error ? `${failure.name}: ${failure.message}` : String(failure);
      console.error("[neurode] force layout failed to start", failure);
      el.replaceChildren();
      setGraphError(message);
      return;
    }
    graphRef.current = graph;

    // Adopt the theme's label color for canvas text (artwork cannot read CSS vars directly).
    try {
      const token = getComputedStyle(el).getPropertyValue("--dsw-alias-label-primary").trim();
      if (token) envRef.current.labelColor = token;
    } catch {
      /* keep the fallback color */
    }

    const resize = (): void => {
      graph.width(el.clientWidth).height(el.clientHeight);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => {
      observer.disconnect();
      // A teardown that throws must not abort the other unmount work; the
      // instance is already leaving the tree either way.
      try {
        graph._destructor();
      } catch (failure) {
        console.warn("[neurode] force layout teardown failed", failure);
      }
      graphRef.current = null;
    };
  }, []);

  // Push filtered data into the live instance.
  React.useEffect(() => {
    const graph = graphRef.current;
    if (!graph) return;
    const strengthScale = strengthScaleOf(graphData.nodes);
    // Learned and inferred edges are normalised on separate scales: their
    // weight ranges do not overlap, so one shared maximum would make every
    // inference a hairline next to the learned structure.
    let maxWeight = 1;
    let maxSemanticWeight = 0.001;
    for (const link of graphData.links) {
      const w = link.weight ?? 0;
      if (link.relation === SEMANTIC_RELATION) maxSemanticWeight = Math.max(maxSemanticWeight, w);
      else maxWeight = Math.max(maxWeight, w);
    }
    envRef.current.strengthScale = strengthScale;
    envRef.current.maxWeight = maxWeight;
    envRef.current.maxSemanticWeight = maxSemanticWeight;
    graph.graphData({ nodes: graphData.nodes, links: graphData.links });
    if (graphData.nodes.length > 0 && !didFitRef.current) {
      didFitRef.current = true;
      window.setTimeout(() => {
        try {
          graph.zoomToFit(420, 52);
        } catch {
          /* zoomToFit before the first tick can throw; the next interaction recenters */
        }
      }, 400);
    }
  }, [graphData]);

  const toggleKind = (kind: string): void => {
    setKindsOff((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const s = payload?.stats;
  return (
    <div
      className="ndg-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div className="ndg-panel" role="dialog" aria-modal="true" aria-label={t("graph.title")}>
        <div className="ndg-head">
          <span className="ndg-title">{t("graph.title")}</span>
          {s && (
            <span className="ndg-stats">
              {t("graph.stat.nodes")} {s.nodes} · {t("graph.stat.synapses")} {s.edges}
              {s.archivedTokens > 0 ? ` · ${t("graph.stat.archived")} ${s.archivedTokens}` : ""}
            </span>
          )}
          <div className="ndg-spacer" />
          <button type="button" className="ndg-btn" onClick={() => setReloadTick((x) => x + 1)}>
            {t("graph.refresh")}
          </button>
          <button type="button" className="ndg-btn" onClick={onClose} autoFocus>
            {t("graph.close")}
          </button>
        </div>
        <div className="ndg-toolbar">
          <span className="ndg-label">{t("graph.filter.kind")}</span>
          {KIND_ORDER.map((kind) => (
            <button
              type="button"
              key={kind}
              className={kindsOff.has(kind) ? "ndg-chip" : "ndg-chip ndg-chip-on"}
              style={{ ["--ndg-c" as string]: colorOf(kind) } as React.CSSProperties}
              onClick={() => toggleKind(kind)}
            >
              <i className="ndg-dot" />
              {t(`graph.kind.${kind}`)}
            </button>
          ))}
          <span className="ndg-label" style={{ marginLeft: 8 }}>
            {t("graph.filter.scope")}
          </span>
          <select className="ndg-select" value={scope} onChange={(event) => setScope(event.target.value)}>
            <option value="all">{t("graph.scope.all")}</option>
            <option value="session">session</option>
            <option value="project">project</option>
            <option value="global">global</option>
          </select>
        </div>
        <div className="ndg-body">
          <div className="ndg-stage">
            {/* The force layout owns this node's subtree; React renders no
                children into it, so a layout that rewrites the DOM can never
                desync the nodes React still holds. */}
            <div className="ndg-canvas" ref={containerRef} />
            {graphError !== null ? (
              <>
                <GraphRoster
                  nodes={graphData.nodes}
                  selectedId={selectedId}
                  onSelect={setSelectedId}
                />
                <div className="ndg-warn">
                  {t("graph.fallback")} — {graphError}
                </div>
              </>
            ) : (
              <>
                {loading && <div className="ndg-hint">{t("graph.loading")}</div>}
                {!loading && error && (
                  <div className="ndg-hint ndg-hint-err">
                    {t("graph.error")}: {error}
                  </div>
                )}
                {!loading && !error && payload !== null && payload.nodes.length === 0 && (
                  <div className="ndg-hint">{t("graph.empty")}</div>
                )}
              </>
            )}
          </div>
          <aside className="ndg-side">
            <DetailPane selectedId={selectedId} detail={detail} payload={payload} t={t} onSelect={setSelectedId} />
          </aside>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────────── plugin entry ─────────────────────────────

export const inject = ["slots", "locale"];

export function apply(ctx: any): void {
  if (ctx?.locale?.register) {
    ctx.effect(() => ctx.locale.register(NS, DICT), "memory-neurode: graph locale");
  }
  ctx.slots.inject("conversation.composer.dock", () =>
    ctx.slots.register(
      { name: "conversation.composer.dock", id: "neurode-graph", order: 50, locale: NS },
      DockButton,
    ),
  );
  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register({ name: "shell.overlay", id: "neurode-graph", locale: NS }, GraphOverlay),
  );
}
