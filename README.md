<p align="center">
  <img src="icon.svg" width="96" height="96" alt="dsh-memory-neurode" />
</p>

<h3 align="center">dsh-memory-neurode</h3>

<p align="center">
  <em>跨会话、跨客户端的本地记忆 —— 一张会遗忘、也会强化的突触图。</em><br />
  SQLite 热层 · FTS5 词法检索 · 带权图扩散 · 赫布可塑性 · 遗忘曲线 · Markdown 蒸馏
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-memory-neurode"><img src="https://img.shields.io/npm/v/dsh-memory-neurode?label=npm&logo=npm&logoColor=white&style=flat-square&color=6C5CE7" alt="npm" /></a>
  <a href="https://www.npmjs.com/package/dsh-memory-neurode"><img src="https://img.shields.io/npm/dw/dsh-memory-neurode?label=downloads&style=flat-square&color=A79BF0" alt="downloads" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-6C5CE7?logo=opensourceinitiative&logoColor=white&style=flat-square" alt="license" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/dsh-memory-neurode?logo=nodedotjs&logoColor=white&style=flat-square&color=5FA04E" alt="node" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/runtime%20dependencies-0-A79BF0?style=flat-square" alt="0 runtime deps" /></a>
  <a href="./src/db.ts"><img src="https://img.shields.io/badge/schema-v9-8A7CE0?style=flat-square" alt="schema v9" /></a>
  <a href="https://dshopen.org/zh/plugins/dsh-memory-neurode/"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdshopen.org%2Fbadge%2Fdsh-memory-neurode.json&style=flat-square" alt="开放插件市场" /></a>
</p>

<div align="center">
  <sub><b>零原生依赖</b>（<code>node:sqlite</code>）&nbsp;·&nbsp;<b>默认 0 常驻注入</b>&nbsp;·&nbsp;<b>跨会话跨客户端</b>&nbsp;·&nbsp;<b>数据不出本机</b></sub>
</div>

<br />

记忆不是聊天记录的全文检索，而是**留下来的结论**：每轮对话自动归档，被反复召回的记忆加强彼此连接，长期不用的按遗忘曲线退场，活下来的沉淀成可读的 Markdown。检索默认纯词法（FTS5 trigram + LIKE 兜底），需要语义时再挂本地 embedding——不联网也能跑。

唯一的 API 成本是 turn 蒸馏（`distillEnabled`，默认开）：每轮一次无工具调用，走宿主自己的 llm 服务、小输出预算。指一个便宜模型，或置 `false`，即完全免费。

## 安装

```bash
# 装进 DSH 的 profile（把 desktop 换成你的 profile 名，如 web）
dsh plugin --profile desktop add dsh-memory-neurode
```

首次加载会在 `~/.dsh/memory-neurode/` 建库，**不需要任何配置**就能用：`cordis.patch.yml` 里的全部值都是安全默认，任何机器上未经修改都能加载。配置项按需覆盖，改完 `disable → enable` 重挂载即可。

本地开发时用链接方式装进 profile：

```bash
dsh plugin --profile web add link:<path-to>/dsh-memory-neurode
```

## 工具（DSH）

- `mem_search` — 只读检索，不学习（不涨访问计数、不强化突触）。
- `mem_recall` — 完整召回：词法检索 → （可选）语义排序 → 带权图扩散 → 遗忘曲线排序 → 召回即学习（touch + Hebbian 强化突触）。
- `mem_note` — 写入便签/决策，是 `distill` 的写入端（此前只有固化端、无写入端，导致 Markdown 永远为空）。
- `mem_maintain` — `gc` 按遗忘曲线清理、`distill` 固化为 Markdown、`vectors` 回填缺失向量、`skills` 把跨会话反复召回的 turn 结晶成技能卡、`stats` 统计。
- `mem_manage` — 按 id 操作单条记忆：`revisions` 查旧措辞、`revise` 改写正文（旧措辞进历史，可 `dryRun` 预览）、`forget` 删除（词条与边一起删、向量级联，历史措辞与读取账本保留——删除可审计，但不再参与召回）。
- `mem_doc` — 导入本地文本文件为知识库文档：容器节点存概览，分段成 `chunk` 节点各自参与检索；PDF/Office/图片不支持（无解析库，明确报错而非导入乱码）。

## 自动捕获与上下文接管（进 agent loop）

- **捕获**：每轮对话结束（`turn/end`）自动把问题与回答归档为 `session` 作用域的 `turn` 节点，按 `(session, turn)` 幂等去重。空问题 turn 按「内容 + 闲置」回收；真问题 turn 走遗忘曲线。`retentionDays` 永不作用于 turn——年龄本身不是无关的证据。
- **接管**：长对话在 `agent/pre-step` 把最老的表面前缀替换成恒定大小的档案标记（滚动压缩，净省 token），并把命中的记忆召回块注入当前用户消息之前（不覆盖、不当作新指令）。
- 捕获与接管本身纯本地：不调 LLM。捕获之后的 turn 蒸馏（`distillEnabled`，默认开）才调模型，语义检索才调你配置的 embedding 端点（可指向本机 Ollama）。

## 语义检索（v0.3，可选）

检索默认是**纯词法**（FTS5 trigram + LIKE 兜底），不联网、零成本。开启语义后，召回变成**混合排序**：词法结果与向量结果用 RRF（Reciprocal Rank Fusion）融合，而不是把两种不可比的分数相加。

三种 provider（`src/embed.ts`）：

| provider | 说明 | 成本 | 真语义 |
|---|---|---|---|
| `none`（默认） | 只走词法 | 0 | — |
| `hash` | 字符 n-gram 哈希向量，零依赖、完全离线 | 0 | 否：建模「字面重叠」，能扛词序/标点/重复，跨不过同义词 |
| `http` | 任意 OpenAI 兼容 `POST /v1/embeddings` | 端点成本 | 是。**推荐本地**：Ollama + `bge-m3`/`nomic-embed-text`，`baseUrl: http://127.0.0.1:11434/v1` |
| `onnx` | `@huggingface/transformers`（需自行安装，懒加载） | 模型体积 | 是 |

设计要点：

- 向量存 `node_vectors` 副表，按 `signature`（`http:bge-m3` / `hash:256`）隔离。**换模型不会混用不可比的向量空间**，旧向量自动作废、后台按需回填。
- 召回路径对 embedding 失败**失败开放**：端点挂了只降级为词法，绝不让一轮对话因此失败。
- `minScore` 过滤 + `weight` 权重可调；命中会标记 `[via semantic]`，让模型知道它来自「意思」而非「字面」。

配置示例（`cordis.patch.yml` 的 `semantic` 段）：

```yaml
semantic:
  provider: http
  model: bge-m3
  baseUrl: http://127.0.0.1:11434/v1
  weight: 0.6
  minScore: 0.2
  backfill: true
```

### 按需唤起（v0.5）— 不常驻、不开机自启

配本地 Ollama 时，插件**不注册任何启动项**。它在第一次语义检索发现服务不在时才把它拉起来，空闲之后再收回去：没有检索任务时，机器上既没有进程，也不占显存。

```yaml
semantic:
  provider: http
  model: bge-m3
  baseUrl: http://127.0.0.1:11434/v1
  autostart:
    enabled: true
    command: "D:\\\\Ollama\\\\ollama.exe"
    args: ["serve"]
    env:
      OLLAMA_MODELS: "F:\\\\Ollama\\\\models"
      OLLAMA_KEEP_ALIVE: "300"    # 模型空闲 5 分钟从显存卸载
    readyTimeoutMs: 25000         # 冷启动上限（含首次加载模型）
    probeTtlMs: 60000             # 探活成功后 60s 内不再探活
    idleShutdownMs: 600000        # 10 分钟无检索则收回进程；0 = 永不
```

- **只接管 loopback 端点**。`baseUrl` 指向远程/托管服务时 `autostart` 自动失效（绝不试图启动别人的服务器）。
- **完全静默**（Windows）：用 `Start-Process -WindowStyle Hidden` 启动，连它加载模型时起的 `llama-server` 子进程也继承隐藏控制台。实测唤起全程**零新增可见窗口**，不弹框、不进任务栏。
- 双层退场：`OLLAMA_KEEP_ALIVE` 先卸显存（689MB），`idleShutdownMs` 再退进程。
- 插件卸载/禁用时立即回收自己拉起的进程，不留孤儿。
- 失败开放不变：起不来、探活超时、二进制缺失都只是降级为词法召回。
- 实测：无进程 → `POST /recall` → **8.6s** 冷启动（含模型加载）命中 `via=vector`；第二次 **57ms**。

想让模型一直热着（牺牲"无任务即静默"）就把 `idleShutdownMs` 设为 `0`、`OLLAMA_KEEP_ALIVE` 设为 `-1`。

## 服务化：REST + MCP（v0.3）

热层可脱离 DSH 单独提供服务。两种形态共用同一套宿主中立 API（`src/api.ts`）与同一份 SQLite。

### 1. 插件内嵌服务（默认开启，仅回环）

`rest.enabled: true` 时，插件在自身进程里启动 HTTP 服务：

- `GET /health` — 存活与计数（免鉴权，供探针）
- `GET /stats`、`GET /graph`、`GET /nodes?id=…`
- `POST /search`、`POST /recall`、`POST /notes`、`POST /maintain`
- `POST /mcp` — MCP over streamable HTTP
- `GET /openapi.json`

安全：默认绑 `127.0.0.1`；**只要绑非回环地址就必须配 `rest.token`，否则拒绝启动**（不是警告，是拒绝）。配了 token 后支持 `Authorization: Bearer`、`x-neurode-token` 或 `?token=`。

### 2. 独立进程

```bash
node lib/host/serve.js --db ~/.dsh/memory-neurode/memory.db --port 8787 --semantic hash
# 全部参数也接受 NEURODE_* 环境变量；--help 查看
```

### 3. 跨客户端共享（MCP stdio）

Claude Desktop / Cursor / VS Code / Zed 等直接拉起同一个库：

```json
{
  "mcpServers": {
    "neurode": {
      "command": "node",
      "args": ["<包目录>/lib/host/mcp-stdio.js"],
      "env": {
        "NEURODE_DB": "<home>/.dsh/memory-neurode/memory.db",
        "NEURODE_EMBED_PROVIDER": "http",
        "NEURODE_EMBED_MODEL": "bge-m3",
        "NEURODE_EMBED_BASE_URL": "http://127.0.0.1:11434/v1"
      }
    }
  }
}
```

MCP 工具集：`mem_search`、`mem_recall`、`mem_note`、`mem_maintain`、`mem_stats`。协议版本支持 2024-11-05 / 2025-03-26 / 2025-06-18（按客户端请求回声）。多进程并发靠 WAL + `busy_timeout`。

## 类脑机制

- 遗忘曲线：`strength = (1 + ln(1 + accessCount)) / (1 + daysSinceLastAccess / 7)`，GC 按强度而非年龄清理。
- 突触可塑性：一起被召回的记忆强化彼此连接（赫布学习）。
- 带权扩散：强突触把激活传得更远；语义命中同样可以作为扩散种子。
- 语义突触（见下节）：意思相近但从未一起出现过的记忆之间，也会长出一条弱连接。

## 语义 ↔ 图谱联动（v0.6）

**语义检索**和**语义突触**是两件事，别混淆：

| | 语义检索 | 语义突触 |
|---|---|---|
| 做什么 | 拿查询去向量库找最相近的**节点** | 在**节点之间**建边 |
| 结果 | 改变排序 | 改变拓扑 |
| 召回标记 | `via=vector`（`[via semantic]`） | `via=semantic`（`via semantic-synapse hop=1`） |

做法与克制（`src/synapses.ts`）：

- **权重区间 `[0.45, 0.9]`**，严格低于最弱的实测边（Hebbian 从 1 开始）。扩散按权重相乘，所以推理永远排在观察之后。
- **已有任何边就不叠**：一对记忆若已经一起被召回，那比"看起来像"强得多，不再补推断边。
- **`maxPerNode`（默认 3）是两端硬上限**。阈值会随语料漂移（本机实测两两余弦 min 0.365 / 中位 0.566 / p90 0.673），度数不会。
- **可毕业**：被真实共激活强化超过 ceiling 的语义边，从此当普通学习突触对待，推断层不再删改它。
- **自动过期**：边记录两端取 **max** 的 `node_version`，任一节点被编辑，只有它自己重新入队。
- **否定结论也缓存**（`semantic_scans`），否则孤立记忆每轮都要被全库重扫。

手动触发：

```bash
# 只重建（用现有向量，不重新 embed）；改过 minScore/maxPerNode 后需要它
mem_maintain(action="synapses", rebuild=true)
```

实测（44 个记忆节点的真实热层）：54 条语义边，最大度数 3，第二轮增量 `considered=0`；
45 条「伙伴不是词法命中」的边里，10 条（22%）经语义跳进了最终结果。

## 人类可看：记忆突触图谱

浏览器里的可视化界面，把热层画成一张「活」的神经网络：

- **神经元** = 记忆节点：半径/亮度 ∝ 遗忘曲线 strength，颜色 = kind
- **突触** = coactivated 边：灰色**实线**，粗细 ∝ Hebbian weight
- **语义突触** = semantic 边：冷蓝**虚线**、更细（色相与虚线双信号，不依赖单一色相）
- 侧栏图例分列两种突触及计数；点开节点可见它的「语义近邻」并可点击跳转
- 入口：对话输入区 dock 上的「记忆图谱」胶囊按钮 → 全屏 overlay；点击神经元看详情，支持 kind/scope 过滤与刷新
- 数据通道：`connection.fetch.register` 在 DSH 共享 `/api` 通道挂两条精确路由（cookie 认证由 carrier 完成）：
  - `GET /api/neurode/graph` — 全图 JSON（body 只带 160 字预览）
  - `GET /api/neurode/node?id=…` — 单节点全文（2 万字截断）
- 投影层与 REST 的 `/graph` 是同一份代码（`src/graph.ts`），不会两边说法不一。
- 渲染：force-graph 1.52（esbuild 内联进 `client.js`，`react` external 走宿主模块表）；容器样式用 `--dsw-alias-*` 主题 token

## 记忆修订历史（v0.8）

记忆 id 由 `scope+kind+title` 决定，所以「改一条记忆」是原地 UPDATE。v0.8 起，改写前先把旧正文存进 `node_revisions`：

- 只记**真正发生变化**的改写（正文或来源变了）；同一内容重复写入不产生历史。
- 回滚 = 用旧正文再写一次。**回滚本身也是一次改写**，所以被改错的版本仍留在历史里——审计链不会自我抹除。
- 节点被删除后历史仍然保留（与「删除是对现在的陈述，不改写审计轨迹」同一原则）。
- 读取：`GET /revisions?id=<id>&limit=20`；引擎侧 `revisionsOf(db, id)`。

## 技能结晶（`mem_maintain action=skills`，schema v8）

turn 是对话记录，技能卡是从中抽出来、能照着做的过程。系统用已有的证据决定谁值得提炼：`turn_reads` 记着每次注入，**跨 ≥2 个会话仍被反复注入**的 turn 才说明它的结论可复用——单会话内重复只是同一场对话在打转。

分工固定，顺序不能换：

- **账本**决定问谁：`skillSources()`，阈值 `skills.minTimes` / `skills.minSessions`。
- **模型**写卡：四段骨架（前置条件 / 步骤 / 验证 / 失败模式）；没有可复用步骤时只回 `NONE`。
- **规则**决定留不留：`judgeSkillDraft()` 查四段齐全、长度在 `skills.minChars..maxChars`、标题不超长、不与已有卡撞名。

模型只写不判：回 `NONE` 是「这条对话没有可复用步骤」，不是「删掉这个 turn」。

`skill_scan` 账本保证一个 turn 只问一次（失败除外，下次重试）；`derived_from` 记来源 turn，可回溯。毕业的卡是 `project` 作用域，改删走 `mem_manage`。

GC 对技能卡单独处理：只按 `strengthFloor` 衰减淘汰，**不受 `retentionDays` 年龄上限约束**——一张还在被用的卡不该因为「旧」而过期。

## 文本知识库（`mem_doc`，schema v9）

记忆是 agent 自己学到的，知识库是人主动交给它保存的。两者形状不同：一条记忆是不可分的结论，一本手册是「容器 + 片段」，召回要能落在某一段上，而不是把整本注进去。

`mem_doc` 读本地文本文件，写成两层：

- **doc 节点**：`body` 是概览（开头 400 字 + 段数/字节/来源），召回文档本身时注入这个；
- **chunk 节点**：按空行分段、累积到目标大小（默认 800 字），每段是独立节点，有自己的 FTS 与向量，`parent_id` 指回文档。

chunk 与父文档之间**不建边**：图扩散不该因为命中一段就把整本文档拉进来。删除文档时按 `parent_id` 级联删 chunk。

**只认 UTF-8 文本**（md/txt/源码/json/yaml/toml/csv）。PDF、Office、图片需要解析库，而本插件刻意零依赖——这类文件会被明确拒绝并说明原因，而不是导入成乱码。改名为 `.md` 的二进制文件也能被 NUL 字节探测挡住。

同一路径重复导入 = 替换旧副本（含 chunk），同一事务内完成，召回里不会留下两代文本。文档**不受遗忘曲线清理**：知识库是用户的资产，不是 agent 随手记下的东西。

## 数据落点

- 热层：`~/.dsh/memory-neurode/memory.db`（`nodes` / `edges` / `turn_log` / `node_vectors` / `semantic_scans` / `node_revisions` / `turn_reads` / `doc_chunks`）
- 冷层（蒸馏 Markdown）：`~/.dsh/memory-neurode/notes/`
- schema 版本：**9**（v1 基线；v2 补 `node_vectors`；v3 补 `edges.node_version` 与 `semantic_scans`；v4 补 `node_revisions`；v5 补 `turn_reads`；v6 补 `skill_scan`；v7 补 `derived_from` 来源链；v8 补技能结晶账本；v9 补 `mem_doc` 的文档/chunk 层级。每级迁移都是加表加列，**不丢数据、不发明历史**）
- 删除是软性的：`forget` 删词条与边、历史措辞与读取账本保留；`gc` 按强度清理，不按年龄一刀切。

## 构建与测试

```bash
pnpm build   # tsc（host/engine） + node build-client.mjs（client bundle → client.js）
pnpm test    # node --test lib/src/tests/*.test.js
```

活体验证脚本（不依赖 DSH，直接跑引擎）：

```bash
node verify-semantic.mjs /tmp/sem.db   # 词法 0 命中、混合召回命中 → 语义路径端到端
node verify-synapses.mjs               # 真库上建语义边，打印分布/度数/增量
node verify-linkage.mjs                # 纯词法召回能否经语义突触到达（22% 实测）
node verify-mcp.mjs /tmp/mcp.db       # 真起子进程走 stdio MCP，读同一个库
```

## 生效方式

- host 改动：`disable → enable` 重挂载；`dsh.client` 声明或行身份改动**必须重启 `dsh web`**（boot graph 由宿主在页面启动时全量下发）。
- client bundle 改动：浏览器刷新页面。

## 许可

[MIT](LICENSE) © 2026 zhang1024899756

<br />

<div align="center">
  <sub>如果它帮你记住了什么，欢迎到 <a href="https://github.com/zhang1024899756/dsh-memory-neurode">GitHub</a> 点个 ⭐</sub>
</div>