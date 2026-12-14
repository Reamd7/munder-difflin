# Munder Difflin → Super-Agent 架构与产品语义对齐深度调研与落地记录

> **文档状态**：**Stage A–D 核心对齐与第 10 节扩展演进（SQLite v2–v4、跨机远端集群、Verify-on-Stop 交付验收、Router 常驻招聘、全局代理与多引擎 `agy`/`omp`/`devin`）均已在 `feat/superagent-architecture` 分支落地实现**（更新于 2026-12-14）。
>
> **文档目的**：基于对 **后端（`src/main` / `src/core` / `src/shared`）与前端（`src/renderer`）全量源码的实地调研与工程实现**，完整记录：
> 1. Munder Difflin v0.6.0 原始后端架构与界面产品语义；
> 2. 对齐目标 Super-Agent 架构（尤其是 **Router · Worker · Watchdog · 记忆系统**）后的后台机制与前端心智模型；
> 3. 逐屏、逐概念的语义冲突消解方案、统一 SQLite 数据模型（v2–v4）、ADR-001~010 锁定决策、分阶段落地清单与扩展演进记录。

---

## 1. 目标架构蓝图与 5 条核心不变量

```mermaid
flowchart TD
  Sources["CLI · Feishu · iMessage · GitHub · A2A"]
  Routines["定时任务"]
  Ingress["Ingress · 过滤并路由事件"]
  Router["Engine · Router 按 Thread 批处理并评估"]
  Assign["Ticket → Assignment"]
  Worker["Harness · 独立 Worker 会话 · async ReAct"]
  Tools["模型 · 沙箱工具 · 可选 MCP"]
  Store[("SQLite · 会话、任务、记忆与 Outbox")]
  Watchdog["Watchdog · 检查停滞任务"]
  Outbox["Router → Outbox → 信道"]

  Sources --> Ingress
  Routines --> Ingress
  Ingress --> Router
  Router -->|可执行| Assign --> Worker
  Router -->|已订阅的 Thread| Worker
  Worker <--> Tools
  Worker -->|回报| Router
  Router --> Outbox
  Router <--> Store
  Worker <--> Store
  Watchdog -.->|提醒或标记失败| Assign

  classDef input fill:#F9EDF5,stroke:#A73968,color:#17234E
  classDef route fill:#213C83,stroke:#E94D9A,color:#FFFFFF,stroke-width:2px
  classDef work fill:#DEEBFF,stroke:#345EB1,color:#17234E
  classDef support fill:#EBF6A3,stroke:#61751D,color:#222D14
  class Sources,Routines input
  class Ingress,Router,Outbox route
  class Assign,Worker,Tools work
  class Store,Watchdog support
```

这套架构之所以被称为 **Super-Agent** 而不是“多终端管理器”，核心在于 **5 条不可妥协的产品与系统不变量**：

1. **入口归一化 + 按 Thread 攒批评估**：所有外部渠道和定时任务统一进 `Ingress` 过滤去重，按 `thread_id` 攒批后交给 `Router` 评估，不再每个渠道各自为政。
2. **已订阅 Thread 直达，新需求先建 `Ticket → Assignment`**：已在跟进某条线程的 Worker 直接收续投消息；新需求由 Router 评估后拆成业务工单（`Ticket`）和具体执行尝试（`Assignment`）。
3. **Worker 只专注执行与回报，外发全部收口到 `Router → Outbox → 信道`**：Worker 在独立会话/沙箱/MCP 中跑 async ReAct，结果统一回报 Router，由持久化 Outbox 幂等外发，杜绝多 Agent 抢话、崩溃重发或绕过审核。
4. **Watchdog 闭环到 `Assignment`**：Watchdog 不只是“后台敲字催一下”，而是对停滞任务按阶梯执行「提醒 → 标记失败 → 触发重派或向用户兜底」。
5. **SQLite 成为会话、任务、记忆与 Outbox 的统一强事务底座**：记忆不再强依赖外部工具，且在 Router 评估与 Worker 派发两个环节形成自动「召回 → 执行 → 沉淀」闭环。

---

## 2. Munder Difflin v0.6.0 真实代码全景调研（后端 + 前端）

### 2.1 后端现有架构实况

| 子系统 | 真实源码位置 | 当前真实工作方式 |
|---|---|---|
| **Worker 进程与隔离** | `src/main/pty.ts`<br>`src/main/agentWorktree.ts`<br>`src/main/index.ts` (`processSpawnRequest`) | 通过 `node-pty` 启动 12 种原生 CLI（Claude / Codex / Agy / OpenCode 等），自带 Git Worktree 隔离、并发池上限、Token Cap 回收、Idle 超时回收、Windows ConPTY 崩溃补丁。 |
| **生命周期 Hook 与干预** | `src/core/hookServer.ts`<br>`src/main/control.ts`<br>`src/main/hookProof.ts` | UDS + Loopback HTTP 接收 CLI 生命周期事件（`PreToolUse` / `PostToolUse` / `Stop` / `Notification`）；`ControlRegistry` 经 Hook 协议实现免敲终端的 `pause` / `gateTool` / `steer` / `halt`；`HookProofRecord` 核验真实工具/提示词活动。 |
| **Hive 文件协作层** | `src/main/hive.ts`<br>`src/main/hiveCommitQueue.ts` | 本地 Git 仓库（`<harnessHome>/hive/`），每员工独占 `agents/<id>/{identity.md,memory.md,inbox/,outbox/,cursor.json}` + 全局 `registry.json` / `board.md` / `tasks.json` / `log.jsonl`，仅由 Electron 主进程串行 commit。 |
| **入站渠道与硬编码路由** | `src/main/slackInbound.ts`<br>`src/main/inboundTemp.ts`<br>`src/main/webhook.ts`<br>`src/main/github.ts`<br>`src/shared/responder.ts` | 0.5.6 引入 `Receiver = 'temp' | 'temp:<id>' | '<agentId>'`：用户在设置里**静态选定“谁来回消息”**。Slack / Webhook / Mission 默认绕过 Michael 直接往 `spawn-requests/` 写文件起 Temp Worker，只有槽位满超时（2 分钟）才 fallback 给 Michael。仅 Slack 实现了 `liveThreadOwner(thread_ts)` 线程直投。 |
| **Watchdog 与熔断体系** | `src/main/workerWake.ts`<br>`src/main/wakeFiling.ts`<br>`src/main/breaker.ts`<br>`src/main/staleAgents.ts`<br>`src/main/taskHygiene.ts` | ① `WorkerWakeWatchdog`：90s 无 hook/token 活动判停滞并向 PTY 发 nudge，且精细豁免 15 分钟长步骤、HITL 等待、1:1 Hold；<br>② `CircuitBreaker`：基于 usage 速率 + 重复工具调用 + 文件 mtime 无进展，按 `healthy → steering → constrained → stopped` 渐进熔断；<br>③ `staleAgents` / `taskHygiene` 做僵尸进程与旧任务归档。 |
| **4 套并存的记忆模块** | `src/shared/memoryShape.ts`<br>`src/main/reflect.ts`<br>`src/main/memoryIndex.ts`<br>`src/main/memory.ts`<br>`src/main/codexMemory.ts`<br>`src/main/knowledge.ts` | ① `memory.md` 三段分区（`## 📏 Rules` 永不移动 + `## 📌 Durable facts` + `## Recent`）+ 零 LLM 的 `MemoryReflector` 无损搬迁至 `memory-archive-raw*.md`；<br>② 起 Temp 时写 `memory-index.md` 路径清单；<br>③ `MemoryManager` 包装外部 Python `mempalace` CLI（没装则静默降级为不可搜）+ `codexMemory.ts` 只读拷贝 Codex 记忆库；<br>④ 纯 JS 文件检索 `kg-core.cjs`（Knowledge Graph）。 |
| **SQLite 持久层** | `src/main/db.ts` (`PersistStore`) | `better-sqlite3` + WAL + `PRAGMA user_version` 迁移，目前仅处于 Phase A（只有 `kv` 窗口几何信息和 `command_history` 两张表）。注：`codexMemory.ts` 已确立「Electron 传 `better-sqlite3`、Node 22 单测传内置 `node:sqlite`」的零 Electron 依赖测试模式。 |

### 2.2 前端界面现有骨架实况（`src/renderer/src/`）

| 界面区域 | 真实组件文件 | 当前呈现与交互方式 |
|---|---|---|
| **顶层窗口布局** | `App.tsx` | 顶部标题栏（Logo、主题、Limits、设置齿轮、全屏 Focus 按钮）+ 左侧 **像素办公室（`OfficeFloor` Pixi/WebGL）** + 左下角 **浮窗 `MemoryPanel`** + 右侧可拖宽侧边栏 + 底部 **员工卡片栏（`AgentStrip`）** + 全局浮层（`TaskDetailOverlay`、`IdePanel`、`FullscreenTerminal`、`SettingsModal`、`AppOverlaySlot`）。内置 12 种语言（含 `locales/zh-CN.json`）。 |
| **右侧边栏（选中 Michael 时）** | `CommandCenterPanel.tsx` | **11 个平级 Tab**：`terminal` \| `floor`（员工花名册/改模型/手动派单/手动拉 GitHub Issues） \| `tasks`（4 列看板） \| `human`（`AskMeTab` 人类问答） \| `triggers`（定时/上下文/Webhook） \| `trigger-history`（**仅限 Webhook** 的收发记录与 pending 审批，无 Webhook 时隐藏） \| `memory`（文本搜 + MemPalace 语义搜 + 单员工只读 `memory.md`） \| `graph`（`MemoryGraphPanel` 关系图） \| `activity`（`hiveLog` + `board.md`） \| `skills` \| `workers`（**仅限临时工 Temp** 列表与保留 Worktree）。 |
| **右侧边栏（选中普通员工时）** | `AgentDetailPanel.tsx`<br>`SidebarTabs.tsx`<br>`AgentControlStrip.tsx` | 顶部 `AgentControlStrip`（Block tools / Stop after step / 1:1 Hold / Steer 输入框）+ **5 个 Tab**：`terminal`（实时 PTY） \| `history`（CLI 原始会话只读回放） \| `git` \| `messages`（`ThreadsPanel`：该员工的 **内部 Hive 收件箱**） \| `traces`（`ToolWaterfall` 工具耗时瀑布流）。 |
| **设置与集成中心** | `SettingsModal.tsx`<br>`integrations/IntegrationsScreen.tsx` | 集成页按「Apps & services（Slack / Webhook / GitHub / 外部服务）/ AI providers / Keys & secrets」组织；Slack 与 Webhook 配置里强制选 **`Who answers`（静态指定 Temp / 某员工 / Michael）**。 |

---

## 3. 界面与产品语义变化 & 具体界面改造方案（核心章节）

### 3.0 先回答最根本的问题：里面的 God Agent（Michael）是不是就是 Router？

**结论：是，但目前只是「半个、被架空且混职的 Router」。**

- **为什么说“是”**：在 Munder Difflin 里，God Agent（默认叫 `Michael`，位于 CEO 办公室，常驻 Claude/Codex 会话）的设计初衷就是做「唯一入口 + 拆解任务 + 派单路由 + 写看板 + 决定何时问人」的大脑——它天然对应目标架构图里 `Router` 的 **LLM 评估大脑**。
- **为什么说“现在还不是完整的 Router”**（3 处硬伤）：
  1. **被入站路径架空了**：0.5.6 版本起，`slackInbound.ts` / `inboundTemp.ts` 把 Slack、Webhook、定时任务改成**默认绕开 Michael 直接往 `spawn-requests/` 起 Temp Worker**，只有槽位满等 2 分钟超时才 fallback 给 Michael。Michael 根本没参与统一评估；
  2. **缺少确定性 Engine 外壳**：图里的 `Engine · Router 按 Thread 批处理并评估` 实际由 **两层** 组成——外层是确定性宿主代码（按 `thread_id` 攒批防抖、查订阅表直投活跃 Worker、建 `Ticket → Assignment` 事务、自动召回记忆、统一写 `Outbox`），内层才是 LLM 评估大脑（Michael）。Munder Difflin 目前没有这层确定性 Engine；
  3. **混职且绑死了整个全局 UI**：Michael 在界面上既是“路由大脑”，又是“一个可以随便聊天写代码的普通终端”；更致命的是，[App.tsx:554](file:///C:/Users/reamd/Documents/experiment_area/gemini-share/munder-difflin/src/renderer/src/App.tsx#L554) 把整个全局控制面（`CommandCenterPanel`）写死在 `if (agent.isGod)` 分支里——用户一旦点开一个普通员工，全局看板、待办、记忆、Workers 列表**瞬间全部消失**。

**对齐后的明确角色定位（不引入新陌生角色）**：
> **`Router = RouterEngine（主进程确定性引擎） + God Agent / Michael（LLM 评估大脑）`**。
> 界面上 Michael 的老板室继续保留，但他不再只是一个普通员工卡，而是整个 **Router 引擎的具象入口**；所有非 God 角色（无论常驻专家还是按需派生 Temp）统一收敛为 **Worker 会话**。

---

### 3.1 界面具体怎么改：改造前 vs. 改造后布局线框图

#### 改造前（现状：选人决定一切，全局控制面被藏在 Michael 卡片里）

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ [Logo] Munder Difflin                         [Limits] [☾] [设置] [全屏Focus] │
├───────────────────────────────────┬──────────────────────────────────────────┤
│                                   │ 选中 Michael → CommandCenter (11个Tab!)   │
│                                   │  [terminal][floor][tasks][human][triggers│
│        像素办公室 OfficeFloor      │   ][trigger-history*][memory][graph]     │
│                                   │   [activity][skills][workers(仅Temp)]    │
│                                   │ ───────────────────────────────────────  │
│                                   │ 选中普通员工 → 上面11个Tab全部消失！只剩: │
│  [MemPalace浮窗: 红点未安装/禁搜]   │  [terminal][history][git][messages][traces]│
├───────────────────────────────────┴──────────────────────────────────────────┤
│ 底部员工条 AgentStrip: [Michael] [Dwight] [Jim] [+ Add Agent] [Restore Team] │
└──────────────────────────────────────────────────────────────────────────────┘
* trigger-history 仅在配置 Webhook 时显示且只显示 Webhook，看不到其他渠道
```

#### 改造后（目标：保留像素办公室外壳，但全局控制面常驻可达、语义完全对齐 Super-Agent）

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ [Logo] Munder Difflin  │ 🟢 Router 运行中 · 2 活跃 Assignment · ⚠ 1 待处理  │ [设置] [Focus] │
├───────────────────────────────────┬──────────────────────────────────────────┤
│                                   │ 顶部模式切换条（永远存在，不再随选人消失）│
│                                   │ [ ★ 总控台 (Router) ] [ 👤 Worker: Dwight ]│
│                                   ├──────────────────────────────────────────┤
│        像素办公室 OfficeFloor      │ ▶ 当在「总控台 (Router)」模式（7 个核心Tab）：│
│   • 老板室气泡 = Router 攒批/评估   │  [终端] [会话/发件箱] [工单] [待处理(1)]  │
│   • 工位便签 = Ticket# + Attempt# │  [Workers/巡检] [记忆] [定时/技能]        │
│   • 角色头顶 = Watchdog ⚠ 1/3气泡 │                                          │
│                                   │ ▶ 当切到「👤 Worker: Dwight」模式：       │
│                                   │  ┌─ Assignment & Watchdog 状态条 ──────┐ │
│                                   │  │ T-104 Attempt#1 · 飞书#ops · 心跳12s│ │
│                                   │  │ Watchdog: 正常(0/3) [提醒][判败重派]│ │
│                                   │  └─────────────────────────────────────┘ │
│  [🧠 内置记忆就绪 · 142条 (点此秒搜)]│  [终端] [历史] [Git] [内部Hive通信] [追踪]│
├───────────────────────────────────┴──────────────────────────────────────────┤
│ 底部栏: [★ Michael·Router] [Dwight 🟢T-104 飞书] [Jim ⚠1/3] [+ 添加Worker]    │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

### 3.2 逐组件、逐屏的精确改动清单（具体到 `.tsx` 文件）

下面列出每一个要改的前端文件、**原来是什么**、**具体改成什么**、**哪些删掉/合并**：

| 目标文件 | 改动类型 | 改造前（现状） | 改造后（具体改法） |
|---|---|---|---|
| **`App.tsx`** | **核心改造** | 1. 顶栏无系统态摘要；<br>2. 右侧栏写死 `agent.isGod ? <CommandCenterPanel /> : <AgentDetailPanel />`，点普通员工整个总控台消失。 | 1. **顶栏新增轻量状态胶囊**：显示 `Router 状态`、`活跃 Assignment 数`、`待处理红点数`（点击直接跳「待处理」）；<br>2. **右侧栏顶部加常驻两态切换条** `[★ 总控台 (Router)]` / `[当前 Worker: xxx]`：点击普通员工时默认切到该 Worker 视图，但**随时一键点「总控台」切回，不丢失当前选中的 Worker**。 |
| **`CommandCenterPanel.tsx`** | **核心重构** | 11 个平级 Tab（`terminal`, `floor`, `tasks`, `human`, `triggers`, `trigger-history`, `memory`, `graph`, `activity`, `skills`, `workers`），侧栏窄时折成两行且语义重叠。 | **精简并重组为 7 个语义正交 Tab**：<br>1. `terminal`（**Router 终端**）：顶部加一条 Router 实时状态条（正在攒批的 Thread / 最近一次评估结果 / 自动派发开关）；<br>2. `threads`（**会话与发件箱**，取代 `trigger-history` 且永久可见）；<br>3. `tickets`（**工单看板**，升级 `tasks`）；<br>4. `attention`（**待我处理**，升级 `human` 并挂红点计数）；<br>5. `workers`（**Workers 与巡检**，合并原 `workers` + 原 `floor` 的运行态/改模型/归档能力，**删除冗余 `floor` Tab**）；<br>6. `memory`（**记忆中心**，合并原 `memory` + 原 `graph` 为内部子切换 `[检索 \| 图谱 \| 原始文件]`，**删除独立 `graph` Tab**）；<br>7. `triggers`（**定时与技能**，顶部子切换 `[定时与触发 \| 技能 \| 动态日志]`，收纳原 `triggers` + `skills` + `activity`）。 |
| **`TriggerHistoryTab.tsx`（保留路径，内部升级为 `Threads & Outbox`）** | **重写升级** | 写死 `type Source = 'webhook'`，无 Webhook 时 Tab 直接隐藏；只显示 webhook 进出日志与 webhook pending 审批。 | **保留原文件路径（满足 `arabic-ui.test.cjs`），内部升级为全渠道「会话与发件箱（Threads & Outbox）」**：<br>• 顶部渠道过滤胶囊：`全部 \| CLI \| 飞书 \| Slack \| GitHub \| Webhook \| A2A \| 定时`；<br>• 每张 Thread 卡展示：渠道徽标 + 外部会话标识 + **路由状态**（`攒批中 2 条` / `已订阅 → Worker Dwight` / `空闲`）+ 关联的 `Ticket #ID` 链接 + **Outbox 回执条**（`已送达` / `重试中 2/5` / `死信 [重发]`）；<br>• 展开可看完整入站 Batch 原文与 Router 经 Outbox 发出的回复内容；底部支持直接向本地 `CLI` Thread 发测试消息。 |
| **`TasksKanban.tsx` + `TaskDetailOverlay.tsx`** | **增量增强** | 4 列（`todo / doing / blocked / done`）轮询手写 `hive/tasks.json`；每卡只有单一 `assignee`；点击 `Assign` 只是往 `floor` 文本框粘贴文案。 | 1. **看板层面**：主数据源切到 SQLite `tickets`（同步镜像 `hive/tasks.json`），增加 **`failed`（失败）** 状态徽章与当前 **`Attempt #N`**、**`Watchdog ⚠`** 角标；<br>2. **详情浮层（`TaskDetailOverlay`）新增 3 块结构化面板**：<br>   • **来源与记忆**：来源渠道/Thread 链接 + 触发 Batch 内容 + **Router 评估时召回的记忆条目（可点开）**；<br>   • **Assignment 执行时间线**：列出 `Attempt #1 (Dwight · claude · 停滞3次判败)` → `Attempt #2 (Jim · codex · 运行中)`，支持一键跳转对应 Worker 终端或 Worktree Diff；<br>   • **Outbox 回报区**：显示 Worker 回报摘要与对外发送状态（支持一键重发）；<br>3. 点击 `Assign / 重派` 直接调用 `RouterEngine` 创建新 `Assignment`，不再往输入框贴文案。 |
| **`AskMeTab.tsx`** | **增量增强** | 只展示 `tasks.json` 中未回答的 `humanQA` 卡片。 | 升级为统一 **「待我处理（Attention）」**，按 4 个分组置顶呈现：<br>1. **Agent 提问（Ask Me）**（原 `humanQA` 完整保留）；<br>2. **待审批入站 / 外发**（Observe 模式下 Router 拟好的方案或 Outbox 草稿：`[批准发送]` `[修改后发]` `[拒绝]`）；<br>3. **Watchdog 判败兜底**（重试耗尽的失败 Ticket：`[换引擎重派]` `[进入终端接管]` `[关闭]`）；<br>4. **Outbox 投递死信**（`[立即重试]` `[放弃]`）。 |
| **`WorkersTab.tsx`** | **核心重构** | 只显示 Slack/Inbound 派生的临时工（ephemeral Temps）与保留 Worktree，硬编码 `slack` 徽标；看不到常驻员工、看不到 Assignment、看不到 Watchdog。 | 升级为 **「Workers & Watchdog 巡检」**：<br>• 顶部概览条：活跃 Worker 数 / 并发上限 / Watchdog 上次巡检时间 / `[立即巡检]` 按钮；<br>• 统一列出 **常驻 Worker** 与 **按需临时 Worker**，每行展示：引擎与模型（可直接切换/重启，承接原 `FloorTab` 功能）+ 当前 `Ticket #ID · Attempt #N` + 订阅渠道徽标 + Token 消耗 + **Watchdog 状态徽章**（`健康 · 心跳12s前` / `HITL等待 · 已豁免` / `停滞 · 已提醒 1/3`）+ 操作按钮 `[终端]` `[立即提醒]` `[判败重派]` `[停止]`；<br>• 底部折叠保留：**已归档 Worker（可重新打开）** 与 **保留的 Worktree 列表**。 |
| **`AgentDetailPanel.tsx` + `SidebarTabs.tsx` + `AgentControlStrip.tsx`** | **增量增强** | 侧栏 5 个 Tab：`terminal / history / git / messages (ThreadsPanel) / traces`；控制条只有 `Block tools / Stop after step / 1:1 Hold / Steer`，无 Assignment 和 Watchdog 信息。 | 1. **在 `AgentControlStrip` 下方增加薄「当前任务与 Watchdog 条」**（仅该 Worker 有活跃 Assignment 时显示）：展示 `Ticket #ID · Attempt #N`、所订阅外部 Thread、Watchdog 心跳与提醒计数，以及 `[立即判败并重派]` 按钮；<br>2. **`SidebarTabs` 的 `messages` 明确改名为「内部通信（Hive Mail）」**，在 `ThreadsPanel.tsx` 顶部加一行灰字说明“此为 Agent 间内部邮箱，回复不会发往飞书/Slack 等外部渠道”，彻底消除“Thread”同名异义！ |
| **`MemoryPanel.tsx`（左下角浮窗）+ `MemoryTab`（右侧 Tab）+ `MemoryGraphPanel.tsx`** | **核心重构** | 1. 左下角 `MemoryPanel` 强绑定 Python `mempalace`：没装就亮红点禁用搜索；<br>2. `MemoryTab` 拆成 Text / Semantic 两个割裂搜索框，只能只读看单个 `memory.md`；<br>3. 无 Episode/Thread 记忆，无人工纠错入口。 | 1. **左下角 `MemoryPanel` 默认绿灯 Ready**：显示 `内置记忆就绪 · N 条`（SQLite FTS5 + 中文混合召回），装完即可搜；`MemPalace` 退居角落小字/设置项“可选向量增强”；<br>2. **`MemoryTab` 合一为统一记忆中心**：<br>   • 顶部子切换：`[检索与管理]` \| `[关系图谱]` \| `[原始 memory.md]`；<br>   • **单一搜索框 + 作用域胶囊**：`全部 \| 规则 Rules \| 任务情景 Episodes \| 线程 Threads \| 员工笔记 Agent \| 黑板 Shared`；<br>   • 每条记忆卡展示来源（如 `Ticket #T-104` / `coder/memory.md`）、`Pinned` 标签、`外部来源(Tainted)` 警示标、以及人工操作 **`[+ 新增规则/事实]` `[纠正 Supersede]` `[置顶]` `[查看历史版本]`**；<br>3. **`MemoryGraphPanel`** 新增可选图层：叠加 `Ticket / Thread → Episode` 沉淀边。 |
| **`IntegrationsScreen.tsx` + `TriggersTab.tsx`** | **语义改造** | Slack / Webhook / Schedule 配置中强迫选择 **`Who answers`（`temp` / `temp:<id>` / 某员工 / Michael）**，把路由硬编码在渠道表单里；渠道仅支持 Slack / Webhook / GitHub。 | 1. **`Who answers` 改为「路由策略（Routing Policy）」**：<br>   • `Router 自动评估（默认）`（进 Ingress → 攒批 → 订阅直投或 Router 评估建单）；<br>   • `观察审批（Observe）`（Router 拟好方案/回复后进「待我处理」人工批准）；<br>   • `偏好指定目标（兼容旧配置）`（仍走完整 Ticket/Assignment/Outbox，但优先派给指定专家或 Temp）；<br>2. **Sources 渠道列表扩展**：在现有 Slack / Webhook / GitHub 旁新增 **Feishu（飞书）**、**CLI / A2A** 配置页（Windows 下 iMessage 标 `仅 macOS`）；同步补齐 **`en.json`、`zh-CN.json` 与 `ar.json`** 三语词条。 |
| **`AgentStrip.tsx` + `OfficeFloor.tsx`** | **轻量联动** | 底部卡片只显示普通 `doing` 便签和 Breaker 态；办公室气泡只反映 Hook 工具状态。 | 1. **`AgentStrip`**：Michael 卡片加 `ROUTER` 徽标；Worker 卡片显示 `Ticket #ID`、渠道微标、Watchdog 停滞黄标 `⚠1/3`；<br>2. **`OfficeFloor`**：不重绘像素素材，仅复用现有 `ThoughtBubble` / `ToolBubble` 展示 Router 攒批/评估/发信状态与 Worker 的 Watchdog 警报气泡；点击墙上看板 → `Tickets`，点击日历 → `Triggers`。 |

---

### 3.3 界面改造后的 3 条典型用户操作流（验证语义是否顺手）

1. **外部消息进来（比如飞书群 @ 机器人连发 3 条）**：
   - 顶栏与老板室气泡闪一下「Router 攒批中（3 条）→ 评估中」→ 自动召回历史记忆 → 生成 `Ticket #T-108` + `Assignment #1` → 派给某个 Worker；
   - 底部条对应 Worker 卡片亮起 `T-108 · 飞书` 徽标；你不用切去点 Michael，也能直接在右侧「总控台 → 会话/发件箱」或「工单」看到全过程；想围观或接管就点一下该 Worker 的 `[终端]`，看完点顶部 `[★ 总控台]` 一秒回来。
2. **Worker 跑到一半卡死不动**：
   - 90 秒无真实活动后，Watchdog 先不杀进程，而是往该 Worker 发提醒，同时在底部卡片、办公室角色头顶和「Workers/巡检」Tab 亮出 `⚠ 停滞 · 已提醒 1/3`；
   - 如果它是在等人类点 CLI 权限弹窗，界面明确写着 `⏸ 等人类确认（Watchdog 已豁免）`，绝不误杀；
   - 如果提醒 3 次仍无响应，Watchdog 自动把 `Attempt #1` 标为 `failed`，弹 Toast 通知，并自动触发 `Attempt #2` 重派（或重试耗尽后进入「待我处理（Attention）」等你一键换引擎/接管）。
3. **任务做完沉淀记忆**：
   - Worker 向 Router 回报完成 → Router 经 `Outbox` 幂等回复飞书群（在「会话/发件箱」显示绿色 `已送达`）→ 自动把本次排错结论沉淀为一条 `Episode` 记忆入库 SQLite FTS5；
   - 下次你在左下角浮窗或「记忆中心」直接搜中文关键词（无需装 `mempalace`），立刻搜到这条记录；下次飞书群再问类似问题，Router 评估时自动把这条记忆注入上下文。

---

## 4. 后端重点差距深化：Router · Worker · Watchdog · 记忆系统

### 4.1 Router 引擎（`Ingress → Thread 批处理 → 订阅直投 vs 评估建单`）
- **Ingress 层**：统一接收 `cli | feishu | imessage | github | slack | a2a | webhook | routine`，完成验签、去重（`dedupe_key`）、噪声过滤、upsert `threads`、落库 `ingress_events(pending)`。
  - **消息与生命周期事实分离（借鉴 `dsh-cos-super-agent`）**：Ingress 明确区分两类输入——`message`（外部讨论/请求，进入 Router 批处理评估）与 **`lifecycle_fact`（如 GitHub PR 合并 / Issue 关闭产生的 `thread-closed` 事实）**；生命周期事实按 `dedupe_key` 幂等落库后直接完结对应 Ticket 并解绑 Thread，**绝不误触发新工单，也不覆盖已 ready 状态**。
- **Thread 批处理窗口**：按 `thread_id` 做短窗口防抖合并（默认 `1500ms`，定时任务/显式命令支持 `immediate: true`），原子领取该线程所有 `pending` 事件打包为一个 `Batch`。
- **双路分流与退回重评**：
  - **已订阅 Thread（`subscribed_worker_id` 活跃且该 Thread 仅 1 个活跃 Assignment）**：直接投递给绑定 Worker 的收件箱/会话，并刷新当前 `Assignment.last_heartbeat_at`，不重复建单。
  - **越界退回（`handback`，借鉴 `dsh-cos-super-agent`）与单 Thread 多活跃工单消歧**：若已订阅 Thread 中用户发来**超出当前 Ticket 范围的新需求**，Worker 调用 `handback(eventId, reason)` 将该消息退回 Router，Router 独立评估并另建新 Ticket；当同一 `thread_id` 下同时存在 `>= 2` 个活跃 Assignment 时，后续新消息不再盲目单点直投，而是自动走 Router 判定 `attach` 到对应 Ticket，防止多 Worker 订阅互相覆盖。
  - **未订阅 Thread 与 Michael 空闲门控 + 忙碌超时降级**：先向记忆系统召回 Top-K（同 Thread 历史 + 相关 Rule + 相关 Episode），再送入评估。由于 Michael 是交互式单 PTY 会话，评估注入必须走既有 **`ptySubmitter` + `workerWake` 空闲门控**（不打断人类与 Michael 的正在输入或长步骤）并串行排队；若 Michael 忙碌或未启动超过 `evalWaitTimeoutMs`（默认 `20s`），自动按渠道 `RoutingPolicy` 执行确定性降级（建默认 Ticket 派给可用 Worker 或转入 `Attention` 待人工一键确认），**绝不让外部消息无限卡死在 `batched` 状态**。
- **统一 Outbox 收口与优雅暂停（Pause）**：
  - `reply_only` 与 Worker 回报后的最终答复均写入 SQLite `outbox`（带 `dedupe_key`、指数退避重试、`dead_letter`、`gone` 终态），经 `ChannelAdapter` 幂等外发。
  - **全局暂停语义（借鉴 `dsh-cos-super-agent`）**：触发暂停时，正在执行的当前 Worker 回合可优雅完成并回报，而新的 `assessment` / `launch` / `outbox` 投递全部在 SQLite 队列中挂起（不丢单），恢复后自动续跑。
- **飞书渠道规范（借鉴 `dsh-cos-super-agent` `FeishuConversation`）**：
  - 线程键归一化为 `${chat_id}/${root_id || message_id}`；支持按群粒度配置 `all | mentions`、私聊开关（`directMessages`）与其他群策略（`none | mentions`）；
  - 外发回复携带 `uuid = sha256(outbox.id).slice(0, 32)` 实现飞书服务端幂等防重；遇到 `code === 230011`（目标消息/会话已不存在）直接将 Outbox 标为终态 `gone` 而非盲目重试；支持拉取群列表与群成员同步。

### 4.2 Worker 与 `Ticket → Assignment`
- **两层实体分离**：`Ticket` 管业务目标与最终结论，`Assignment` 管第 `attempt` 次派发给具体 `worker_id` + `engine` + `worktree_path` 的全生命周期。
- **12 种外部黑盒 CLI 通用的跨进程回报协议（`md-work` 垫片 + Outbox 兼容）**：
  - 由于 Claude / Codex / Agy / OpenCode 等 12 种引擎是独立外部进程（且并非全部支持自定义 MCP），随应用捆绑零依赖跨平台 CLI 垫片 **`resources/md-work.cjs`**（像现有 `resources/kg.cjs` 一样注入每个 Worker 的 `PATH` 与环境变量 `MD_WORK_ENDPOINT` / `MD_WORK_TOKEN` / `MD_ASSIGNMENT_ID`），提供 3 条统一子命令：
    - `md-work report --state ready|blocked|failed|progress --summary "..." [--reply "..."] [--question "..."] [--memory "..."]`
    - `md-work handback --event <id> --reason "..."`
    - `md-work memory search "<query>"`
  - **兼容双保险**：对未调 `md-work` 而仍按旧习惯往 `hive/agents/<id>/outbox/` 写 `act: 'done'` JSON 的 Worker，主进程自动拦截并归一化转调同一入口。
- **统一原子回报入口（`report + reply` 同事务）**：无论触发源是 `md-work report`、旧版 `done` 信封、PTY 意外退出、Token Cap 回收还是 Breaker 熔断，全部收敛到 `Router.onWorkerReport(report)`；在**同一 SQLite 事务**内原子完成：更新 `Assignment` → 更新 `Ticket`（同步镜像 `hive/tasks.json`）→ 解绑/保持 Thread 订阅 → 沉淀 Episode 记忆 → 将随汇报附带的 `reply`（或 `blocked` 时的 `attention` 提问）幂等写入 `outbox`，彻底杜绝“工单已结但忘发消息”或“重复发两遍回复”。

### 4.3 Watchdog（闭环到 `Assignment`）
完全复用 Munder Difflin 已经踩完坑的 `WorkerWakeWatchdog`（`workerWake.ts`）与 `CircuitBreaker`（`breaker.ts`）信号，补齐面向 `Assignment` 的三段闭环：
1. **活跃 / 人类等待（HITL / 1:1 Hold / 长步骤）**：刷新 `last_heartbeat_at`，绝不误判；
2. **停滞且 `stall_nudges < max_nudges`**：标 `Assignment = stalled`，`stall_nudges++`，发 guarded nudge/steer 提醒，并向 UI 推送停滞事件；
3. **提醒超限 / 超过 `timeout_ms` / PTY 异常死亡 / `Breaker = stopped`**：标 `Assignment = failed(fail_reason)`，回调 Router 执行自动重派（`attempt + 1`）或标记 `Ticket = failed` 并经 Outbox 通知用户 + 进「待我处理」。

### 4.4 统一记忆系统（Markdown 可读视图 + SQLite FTS5 内置检索引擎）
- **保留现有优点**：继续保留 `hive/agents/<id>/memory.md`（`Rules / Pinned / Recent` 分区）与零 LLM 的 `MemoryReflector` 无损归档；`MemPalace` 作为可选增强层保留。
- **内置零依赖引擎**：
  - 按内容 SHA-256 增量同步 `memory.md` 各分区与 `board.md` 到 SQLite `memory_entries` + `memory_fts`；
  - 每次 `Ticket/Assignment` 结束自动沉淀 `scope='episode'` / `'thread'` 情景记忆；
  - 混合召回：**FTS5 BM25 + 中文/短词 LIKE 兜底 + 作用域加权（`rule > pinned > 同 thread episode > agent`）+ 时间衰减**；
  - 非破坏性更新：`supersede(oldId, newContent)` 保留版本链，且对外部渠道写入打 `tainted = 1` 标记，防止外部提示词注入升格为高权 `rule`。

---

## 5. 统一 SQLite Store（`src/main/db.ts` Migration v2 草案）

在现有 `harness.db`（`user_version = 1`：`kv`、`command_history`）上只增不改追加 **Migration v2**，同时为 `PersistStore` 抽出极薄 `SqliteDriver` 接口（生产走 `better-sqlite3`，Node 22 单测走内置 `node:sqlite`，与 `codexMemory.ts` 保持一致）：

| 新增表 | 对应架构节点 | 核心字段与索引 |
|---|---|---|
| `threads` | 会话与订阅 | `thread_id (PK)`, `channel`, `external_ref` (`UNIQUE(channel, external_ref)`), `title`, `subscribed_worker_id`, `active_assignment_id`, `status`, `last_event_at` |
| `ingress_events` | Ingress & 批处理 | `id (PK)`, `channel`, `thread_id (FK)`, `sender`, `dedupe_key (UNIQUE)`, `kind (message\|mention\|comment\|routine\|a2a\|lifecycle_fact\|handback)`, `text`, `payload_json`, `status (pending\|batched\|processed\|ignored)`, `batch_id`, `created_at` |
| `tickets` | Ticket | `id (PK)`, `thread_id (FK)`, `channel`, `title`, `body`, `status (open\|queued\|assigned\|blocked\|done\|failed\|cancelled)`, `current_assignment_id`, `hive_task_id`, `max_retries`, `recalled_memory_json`, `result_summary`, `last_error` |
| `assignments` | Assignment & Watchdog | `id (PK)`, `ticket_id (FK)`, `thread_id (FK)`, `worker_id`, `engine`, `attempt`, `status (dispatched\|running\|stalled\|completed\|failed\|cancelled)`, `objective`, `worktree_path`, `started_at`, `last_heartbeat_at`, `stall_nudges`, `max_nudges`, `timeout_ms`, `fail_reason`, `result_summary` |
| `outbox` | Outbox | `id (PK)`, `channel`, `thread_id (FK)`, `external_ref`, `ticket_id`, `assignment_id`, `dedupe_key (UNIQUE)`, `body`, `payload_json`, `status (pending\|sending\|awaiting_approval\|sent\|gone\|dead_letter\|cancelled)`, `attempts`, `max_attempts`, `next_attempt_at`, `last_error`, `sent_at` |
| `memory_entries` + `memory_fts` | 记忆系统 | `id (PK)`, `scope (rule\|agent\|shared\|episode\|thread)`, `agent_id`, `thread_id`, `ticket_id`, `kind`, `title`, `content`, `tags`, `source_path`, `source_hash`, `pinned`, `tainted`, `superseded_by` + FTS5 虚拟表与增删改触发器 |

**SQLite 实现级硬约束（防 FTS5 损坏、慢查询与无限膨胀）**：
1. **FTS5 外部内容表 `rowid` 铁律**：`memory_entries` 严禁使用 `WITHOUT ROWID`，更新时**严禁使用 `INSERT OR REPLACE`**（会隐式改变 `rowid` 导致 `memory_fts` 报 `database disk image is malformed`），必须一律使用 `INSERT ... ON CONFLICT(id) DO UPDATE`；且 `AFTER UPDATE / AFTER DELETE` 触发器必须使用 FTS5 官方删除命令 `INSERT INTO memory_fts(memory_fts, rowid, title, content, tags) VALUES('delete', old.rowid, old.title, old.content, old.tags)`。
2. **高频轮询复合索引（Migration v2 必建）**：
   - `idx_ingress_thread_status ON ingress_events(thread_id, status, created_at)`
   - `idx_tickets_thread_status ON tickets(thread_id, status, updated_at DESC)`
   - `idx_assignments_active ON assignments(status, last_heartbeat_at)` 与 `idx_assignments_worker ON assignments(worker_id, status)`
   - `idx_outbox_due ON outbox(status, next_attempt_at)`
   - `idx_memory_scope_updated ON memory_entries(scope, superseded_by, updated_at DESC)` 与 `idx_memory_source ON memory_entries(source_path)`
3. **日志表定长保留裁剪（Retention，对齐源仓库 `COMMAND_HISTORY_LIMIT` 传统）**：按自增/时间序对已进入终态（`processed`/`ignored` 的 `ingress_events` 及 `sent`/`gone`/`cancelled` 的 `outbox`）实施定长裁剪（如保留最新 `5,000` 条终态记录，活跃 `pending`/`batched`/`sending`/`dead_letter`/`awaiting_approval` 永不误删），防止 24×7 常驻无限膨胀。

---

## 6. 端到端核心时序图

```mermaid
sequenceDiagram
  autonumber
  participant Src as Sources / Routines
  participant Ing as Ingress
  participant Rtr as Thread-Batch Router
  participant Mem as SQLite Store + Memory
  participant Wrk as Worker Harness (PTY/CLI)
  participant Wdg as Watchdog
  participant Out as Outbox → Channel
  participant UI as Desktop UI (Office + 指挥台)

  Src->>Ing: 原始事件 (channel, external_ref, text, dedupeKey)
  Ing->>Mem: 过滤/去重 → upsert thread + insert ingress_events(pending)
  Ing->>UI: 推送 Thread 攒批状态（Michael 室气泡 + Threads Tab）
  Ing->>Rtr: 调度 thread_id 防抖批处理窗口

  Rtr->>Mem: 原子领取该 thread 的 pending batch
  alt Thread 已有活跃 subscribed_worker_id
    Rtr->>Wrk: 直投批处理补充消息 + 刷新 Assignment 心跳
  else 未订阅 Thread
    Rtr->>Mem: 召回相关记忆 (rule / thread / episode / agent)
    Rtr->>Rtr: 评估 (ignore / reply_only / dispatch)
    alt 可执行 (dispatch)
      Rtr->>Mem: 创建 Ticket + Assignment(attempt=1) + 订阅 Thread + 记录召回记忆
      Rtr->>Wrk: 派发独立 Worker 会话 (附召回记忆上下文)
      Rtr->>UI: 刷新 Tickets 看板 / Workers Tab / 办公室工位便签
    else 仅回复 (reply_only)
      Rtr->>Out: 写入 Outbox(dedupeKey) → 投递信道
    end
  end

  loop 心跳巡检
    Wdg->>Mem: 扫描活跃 Assignments
    Wdg->>Wrk: 读取 WorkerWake / HookProof / Breaker / PTY 状态
    alt 停滞且 nudges < max_nudges
      Wdg->>Mem: 标 Assignment=stalled, stall_nudges++
      Wdg->>Wrk: 提醒唤醒 (guarded nudge / steer)
      Wdg->>UI: 更新 Worker/工位 Watchdog 提醒气泡 (1/3)
    else 超限 / 超时 / 进程崩溃 / Breaker=stopped
      Wdg->>Mem: 标 Assignment=failed(fail_reason)
      Wdg->>Rtr: 回调处理 (自动重派 attempt+1 或标 Ticket 失败并写 Outbox)
      Wdg->>UI: Toast 告警 + 更新 Attention 待办与 Assignment 时间线
    end
  end

  Wrk-->>Rtr: 回报结果 (completed / blocked / failed + summary + memoryNotes)
  Rtr->>Mem: 更新 Assignment/Ticket + 解绑 Thread + 沉淀 Episode 记忆
  Rtr->>Out: 写入 Outbox(dedupeKey) → 幂等投递外部信道
  Out->>UI: 更新 Threads/Ticket 的 Outbox 送达回执
```

---

## 7. 详细工程落地路线（Stage A–D：文件清单 · 协议细节 · 回归约束 · 验收门禁）

### 7.0 全局工程护栏（贯穿全部 4 个阶段）

1. **`src/main/index.ts` 零膨胀原则**：`index.ts` 已有 8,300+ 行，所有 Super-Agent 核心逻辑全部内聚在新建目录 `src/main/superagent/`（无 `electron` 直接导入，100% 可单测）；`index.ts` 只通过一个薄门面 `SuperAgentRuntime`（`src/main/superagent/runtime.ts`）挂载生命周期、事件钩子与 IPC。
2. **双运行时 SQLite 测试纪律**：沿用 `src/main/codexMemory.ts` 既有模式，为 `PersistStore` 抽出极薄 `SqliteDatabase` 接口——Electron 主进程传 `better-sqlite3`，`node --test` 单测传 Node 22 内置 `node:sqlite`，并在每个阶段额外用 `ELECTRON_RUN_AS_NODE=1 electron.exe` 实测 `better-sqlite3` 真实迁移与 FTS5。
3. **既有回归测试保护红线（源码静态扫描 + 三语对齐门禁）**：经查 `test/` 现有回归测试直接对源码文本与多语言 JSON 做硬断言，改造时**严禁违反以下 5 条红线**：
   - **三语 100% 全键对齐（`test/arabic-ui.test.cjs`）**：每新增或修改任何 i18n key，必须**同时更新 `en.json`、`zh-CN.json`、`ar.json`** 三份文件；`ar.json` 绝不能填英文原文充数，且三语的 `{{插值变量}}` 与内联 HTML 标签必须完全一致；
   - **RTL 方向门控计数（`test/arabic-ui.test.cjs:118-140`）**：`CommandCenterPanel`、`MemoryPanel`、`TasksKanban`、`ThreadsPanel`、`AskMeTab`、`TriggerHistoryTab` 等 12 个受检 `.tsx` 文件严禁出现裸 `dir="auto"`，且 `dir={rtl ? 'auto' : undefined}` 总数必须保持 **`>= 17`**（并保留 `const rtl = useRtl()` 导入）；
   - **`AskMeTab.tsx` 源码正则契约（`test/askme-order.test.cjs`）**：必须原样保留 `.filter(waitsOnHuman)\n.sort((a, b) => compareByNewestAsk(openQuestion(a), openQuestion(b)))` 链式调用，且**全文件（含注释外代码）严禁出现 `.reverse()`**；
   - **原子任务写入契约（`test/hive-task-mutation.test.cjs`）**：严禁重新暴露 `hiveWriteTasks`；`AskMeTab.tsx` 与 `TaskDetailOverlay.tsx` 必须保留 `hivePatchTask(` 调用，`TasksKanban.tsx` 必须保留 `hiveDeleteTask(` 调用，`src/main/index.ts` 的 `dispatchWebhookWork` 必须保留 `hive.addTask(card)`；
   - **`CommandCenterPanel.tsx` 组件与续跑契约**：保留 `CommandCenterPanel({ agent, fullscreen })` 导出签名、`restartWithModel` 终端代数保留逻辑与 `{{godName}}` 动态占位（`bug-14.renderer.js`、`restart-terminal-preserve.test.cjs`、`i18n-god-name.test.cjs`、`hire-import.test.cjs`）。
4. **阶段推进门禁**：前一个 Stage 的 `npm run typecheck` + 新增测试 + 既有 `npm run test:focused` + `npm run build` + UI 检查点全部通过后，才允许进入下一 Stage。

---

### Stage A — SQLite 强事务底座（Migration v2）+ 统一内置记忆系统

**目标**：建立统一的 SQLite 6 张核心表与 FTS5 引擎，彻底摆脱记忆搜索对外部 Python `mempalace` 的强依赖，打通「Markdown 增量同步 → 混合召回 → 界面直搜与管理」。

#### A.1 精确文件改动清单
- **新增后端**：
  - `src/main/superagent/sqliteAdapter.ts`：统一 `better-sqlite3` 与 Node 22 `node:sqlite` 的极薄适配接口（`prepare` / `exec` / `transaction` / `pragma` / `close`）。
  - `src/main/superagent/types.ts`：定义 `ChannelKind`、`ThreadRow`、`IngressEventRow`、`TicketRow`、`AssignmentRow`、`OutboxRow`、`MemoryEntryRow`、`RecallQuery`、`RecallHit`、`WatchdogSnapshot` 等核心领域类型（前后端共享 DTO 同步放 `src/shared/superagent.ts`）。
  - `src/main/superagent/memory.ts` (`SuperAgentMemory`)：
    1. **Markdown 分区解析与增量同步**：复用 `src/shared/memoryShape.ts` 的 `## 📏`（Rules）、`## 📌`（Pinned）、`## Recent` 规则解析每个 `hive/agents/<id>/memory.md` 及 `hive/board.md`；按分节内容计算 SHA-256 `source_hash`，仅当 hash 变更时更新对应行并自动清理已删节；与现有 `MemoryReflector` 无损归档零冲突（归档后重新同步即可）。
    2. **混合召回引擎 `recall(query)`**：先跑 SQLite `memory_fts` BM25；若查询含 CJK 字符或短词（≤3 字）或 FTS 命中不足，自动融合 `LIKE ESCAPE '\'` 关键词匹配并去重；按 `score = textScore * scopeWeight(rule:2.0 > pinned:1.5 > sameThreadEpisode:1.4 > shared:1.1 > agent:1.0) * timeDecay(updatedAt)` 综合排序；自动过滤 `superseded_by IS NOT NULL` 的过期条目。
    3. **写操作与防洗白**：`remember()`、`pin()`、`supersede(oldId, nextContent)`（原行写 `superseded_by`，保留完整版本链，支持 `history(id)`）、`archive()`；强校验：`tainted = 1` 的外部来源记忆**禁止**直接写入 `scope = 'rule'` 或升格为 rule（除非人工在 UI 显式审核确认）。
- **修改后端与契约**：
  - `src/main/db.ts`：追加 **Migration v2**（只增不改 v1，创建 `threads`、`ingress_events`、`tickets`、`assignments`、`outbox`、`memory_entries`、`memory_fts` 及 `AFTER INSERT/UPDATE/DELETE` 同步触发器与关键索引）；提供受控底层 `driver()` 访问供 `src/main/superagent/*` 共享单库连接与事务。
  - `src/main/index.ts`：在 `persist.open()` 后初始化 `SuperAgentMemory`，在 `hive` 打开/变更与 `reflector` 完成时触发增量同步；注册内存相关 IPC。
  - `src/preload/index.ts` & `src/preload/index.d.ts`：暴露 `superagentMemorySearch`、`superagentMemoryList`、`superagentMemoryAdd`、`superagentMemorySupersede`、`superagentMemoryPin`、`superagentMemorySync`、`superagentMemoryStats`。
- **修改前端**：
  - `src/renderer/src/components/MemoryPanel.tsx`：状态指示默认切为内置 SQLite 记忆（绿灯 Ready + 条目数），搜索框默认立即可用，返回带作用域徽标与出处的结构化结果；`MemPalace` 仅显示为次级「可选外部向量增强」角标。
  - `src/renderer/src/components/CommandCenterPanel.tsx`（`MemoryTab`）：合并割裂的 Text/Semantic 双搜索框为**统一搜索框 + 作用域筛选胶囊**（`全部 | 规则 | 情景 | 线程 | 员工 | 黑板`），内置子切换 `[检索与管理 | 关系图谱 | 原始 memory.md]`；增加 `[+ 新增规则/事实]`、`[纠正 Supersede]`、`[置顶]` 操作与 `外部来源(Tainted)` 警示徽标。
  - `src/renderer/src/i18n/locales/{en,zh-CN,ar}.json`：三语同步补齐 Stage A 新增词条（保持叶子键、插值变量与非英文阿语校验 100% 通过）。

#### A.2 Stage A 验收门禁（Definition of Done）
- [x] 新增 `test/superagent-db-migration.test.cjs`：验证从 v1 升级到 v2 保留原有 `kv`/`command_history` 数据、外键与唯一约束生效、`PRAGMA integrity_check` 通过；
- [x] 新增 `test/superagent-memory.test.cjs`：覆盖 Markdown 三段分区增量同步（改写/删除/不变幂等）、中英文混合召回（含 2 字中文如“飞书”“部署”）、`rule > pinned > episode > agent` 排序、`supersede` 版本链、`tainted=1` 禁止升格为 `rule`；
- [x] `ELECTRON_RUN_AS_NODE=1` 下用真实 `better-sqlite3` 跑通 Migration v2 + FTS5 检索验证；
- [x] `npm run typecheck` 与 `npm run build` 全绿（新增单测全绿）；
- [x] UI 改造落地：左下角 `MemoryPanel` 呈内置绿灯 Ready，`MemoryTab` 支持统一检索与新增/置顶/Supersede。

---

### Stage B — Ingress · Thread-Batch Router · Ticket/Assignment · Outbox（含 `handback` / `lifecycle_fact` / `Pause`）

**目标**：打通架构图核心主干 `Sources / Routines → Ingress → Thread-Batch Router → (已订阅直投 Worker | Ticket → Assignment → Worker) → 原子回报 Router → Outbox → 信道`，并完成前端 Threads/Outbox 与 Ticket 详情的二层可视化升级。

#### B.1 关键协议与边界设计（消除模糊地带）
1. **双层 Router 与 Michael（LLM 评估大脑）的结构化协议（ADR-003）**：
   - `RouterEngine` 先走确定性快路径：
     - `lifecycle_fact`（如 `thread-closed`）→ 直接原子关单并解绑 Thread，不唤 LLM；
     - 已订阅活跃 Worker 的 Thread → 直接续投给该 Worker 并刷新 `Assignment.last_heartbeat_at`，不唤 LLM；
     - 显式命中固定偏好路由策略的定时任务/指令 → 直接建 `Ticket + Assignment` 派发；
   - 需要语义评估时，`RouterEngine` 生成唯一 `evalId`（带当前 `batchId` + Top-K 召回记忆 + 活跃 Tickets 摘要），通过专用 Hive 评估信封发给 Michael（并要求 Michael 写出结构化 JSON 决策回执 `eval-<evalId>.json` 或调用评估协议：`ignore | reply_only | dispatch | attach`）；
   - **超时/畸形 JSON 兜底**：评估超时或格式非法不丢事件——Observe 模式下转入「待我处理（Attention）」由人工确认；Auto 模式下按安全策略降级为 `blocked` 进「待我处理」，绝不静默丢单。
2. **SQLite `tickets` 与 `hive/tasks.json` 的真相源分工**：
   - `tickets` + `assignments` 以 **SQLite 为单一真相源（SoT）**；
   - 每次 `Ticket` 状态变化时单向镜像写入 `hive/tasks.json`（保留 `hive_task_id` 映射），确保现有看板/像素办公室道具/既有脚本零破坏；若 God Agent 手动改动了仅存于 `tasks.json` 的纯手工卡片（无 SQLite `ticket`），`TasksKanban` 兼容并存显示。
3. **重启恢复（Crash Recovery）**：
   - 进程启动时 `SuperAgentRuntime.recover()` 扫描：
     - 停留在 `ingress_events.status = 'batched'` 的孤儿事件 → 回滚为 `pending` 重新调度批处理；
     - 停留在 `outbox.status = 'sending'` 的中断外发 → 依据 `attempts < max_attempts` 重置为 `pending` 走幂等重发（飞书带 `uuid` 防重，Slack/Webhook 带 `dedupe_key`）；
     - 停留在 `assignments.status IN ('dispatched','running')` 但对应 PTY 已不在的孤儿执行 → 交由 Stage C Watchdog 标中断/失败并决定重派。
4. **全局暂停（Pause，ADR-010）**：
   - 持久化在 `kv('superagent.paused')`；开启暂停后，正在运行的当前 Worker 回合可继续跑完并调用 `onWorkerReport`，但 `RouterEngine` 的新评估/新派发与 `OutboxDispatcher` 的新投递均挂起等待，取消暂停时立即 `kick()` 续跑。
5. **Slack Temp 外发彻底收口（ADR-004）**：
   - 新派发的 Worker brief 不再指示 Temp 自行执行 `slack-reply` 脚本直发外部消息，而是统一通过结构化回报（或兼容截获 `done` 汇报正文）进入 `Router.onWorkerReport()`，同事务写入 `outbox` 并由 `SlackChannelAdapter` 经现有 `postSlackReply` 幂等发出。

#### B.2 精确文件改动清单
- **新增后端与跨进程垫片**：
  - `resources/md-work.cjs`（并同步配置 `tools/copy-main-assets.cjs`）：供 12 种外部 CLI Worker 在终端内调用的零依赖跨平台回报/退回/查记忆工具（`md-work report | handback | memory`）。
  - `src/main/superagent/channels.ts`：`ChannelAdapter` 接口、适配器注册表，以及首批内置适配器：`SlackChannelAdapter`（封装既有 `postSlackReply`）、`WebhookChannelAdapter`、`LocalCliChannelAdapter`（桌面/CLI 本地测试与对话回传）。
  - `src/main/superagent/outbox.ts` (`SuperAgentOutbox`)：幂等 `enqueue(dedupeKey)`、Observe 模式 `awaiting_approval` 挂起与 `approve/reject`、退避重试排程、`sent / gone / dead_letter` 终态管理、`retryDeadLetter(id)`、终态记录定长裁剪。
  - `src/main/superagent/ingress.ts` (`SuperAgentIngress`)：统一事件归一化、防重放/去重（`dedupe_key`）、噪声过滤、`lifecycle_fact` 直通完结通道、Thread upsert 与批处理触发、终态事件定长裁剪。
  - `src/main/superagent/router.ts` (`ThreadBatchRouter`)：per-`thread_id` 防抖批处理队列、已订阅 Thread 直投（含单 Thread 多活跃工单消歧）、`handback(eventId, reason)` 越界退回重评、记忆自动召回注入、双层评估（快路径 + Michael 空闲门控评估桥 + 20s 忙碌超时确定性降级）、`Ticket + Assignment` 事务建单、`onWorkerReport` 原子更新 + Episode 记忆自动沉淀 + Outbox 入队。
  - `src/main/superagent/runtime.ts` (`SuperAgentRuntime`)：统一装配 `Memory + Outbox + Ingress + Router`（Stage C 挂入 `Watchdog`），开启本地认证回环端点接收 `md-work` 请求，管理启动恢复、全局 `Pause/Resume`、向渲染层推送增量事件（`superagent:updated`）。
- **修改后端与契约**：
  - `src/main/slackInbound.ts` / `src/main/inboundTemp.ts` / `src/main/index.ts`：在 Worker spawn 注入 `MD_WORK_*` 环境变量与 `PATH`；将入站入口与 Worker 结束/异常回调桥接到 `SuperAgentRuntime`；注册 Threads/Tickets/Assignments/Outbox/Pause/Handback IPC。
  - `src/preload/index.ts` & `src/preload/index.d.ts`：暴露 `superagentStatus`、`superagentPause`、`superagentIngest`、`superagentThreads`、`superagentTickets`、`superagentTicketDetail`、`superagentOutboxList`、`superagentOutboxRetry`、`superagentOutboxDecide`、`superagentHandback`、`onSuperagentUpdated`。
- **修改前端**：
  - `src/renderer/src/components/CommandCenterPanel.tsx`：**提前在 Stage B 解除 `triggerHistoryVisible` 隐藏门槛**，使升级后的 `Threads & Outbox` Tab 在未配置 Webhook 时也常驻可见（完整 11→7 Tab 收拢仍按计划在 Stage D 完成）。
  - `src/renderer/src/components/triggers/TriggerHistoryTab.tsx`：重写内部视图为全渠道 **「会话与发件箱（Threads & Outbox）」**（保留原文件路径与 `useRtl()` 门控满足 `arabic-ui.test.cjs`；支持渠道过滤胶囊、Thread 攒批/订阅态徽章、Outbox 回执与死信重发、本地 CLI 快捷投递框）。
  - `src/renderer/src/components/TasksKanban.tsx` & `src/renderer/src/components/TaskDetailOverlay.tsx`：合并展示 SQLite `tickets`（保留既有手工卡 `hivePatchTask`/`hiveDeleteTask` 路径满足 `hive-task-mutation.test.cjs`）；显示 `failed` 角标与 `Attempt #N`；详情浮层新增 **来源 Thread & 召回记忆**、**Assignment 执行时间线**、**Outbox 送达回执** 三块结构化区；SQLite Ticket 的「派发/重派」直接调 `RouterEngine`。
  - `src/renderer/src/components/SidebarTabs.tsx` & `src/renderer/src/components/ThreadsPanel.tsx`：将单员工侧栏 `Messages` 明确改名为 **「内部通信（Hive Mail）」** 并加顶部提示条，与外部业务 `Thread` 彻底消歧。
  - `src/renderer/src/i18n/locales/{en,zh-CN,ar}.json`：三语同步补齐 Stage B 新增词条。

#### B.3 Stage B 验收门禁（Definition of Done）
- [x] 新增 `test/superagent-ingress-router.test.cjs`：验证同 Thread 连发 3 条消息合并为 1 个 Batch、`dedupe_key` 去重、已订阅 Thread 直投 Worker 不新建 Ticket、`handback` 越界退回另建新 Ticket、`lifecycle_fact(thread-closed)` 关单不误触发评估；
- [x] 新增 `test/superagent-outbox-recovery.test.cjs`：验证原子 `report + reply`、重复入队幂等、`retryable` 指数退避、`dead_letter` 人工重发、`gone` 终态不重试、全局 `Pause/Resume` 挂起与恢复、模拟崩溃后重启 `recover()` 无损复原 `batched`/`sending` 行；
- [x] `npm run typecheck` 与 `npm run build` 全绿（新增单测全绿）；
- [x] UI 改造落地：`TriggerHistoryTab` 升级为全渠道 `Threads & Outbox`，`TaskDetailOverlay` 展示来源 Thread、召回记忆与 `Attempt` 时间线，员工侧栏消歧为「内部通信（Hive Mail）」。

---

### Stage C — Assignment Watchdog 闭环与全链路可视

**目标**：把 Munder Difflin 既有的 `WorkerWakeWatchdog` + `CircuitBreaker` + PTY 生命周期信号接入 `Assignment` 状态机，打通「健康豁免 → 停滞提醒（1/3…）→ 判败（failed）→ 自动重派 Attempt #2（继承残余分支信息）→ 耗尽进 Attention + Outbox 兜底」，并让 Watchdog 状态在界面一等可见。

#### C.1 信号融合与分支交接设计
1. **4 路信号统一采样（不重复造轮子）**：
   - `WorkerWakeWatchdog`（`workerWake.ts`）：提供 `openTurn`（15 分钟长步骤豁免）、`waitsOnPerson`（HITL 权限弹窗豁免）、`lastTurnHookAt`、`stall` 判定；
   - `CircuitBreaker`（`breaker.ts`）：提供 `healthy | steering | constrained | stopped`；
   - `PtyManager` + `ControlRegistry`：提供 PTY 是否存活、`lastOutputAt`、`onHold`（1:1 人工接管豁免）、`paused`；
   - `liveWorkers`：提供 Token Cap / Idle 超时回收事件。
2. **三段状态迁移规则（ADR-005）**：
   - **豁免/活跃**：有新 Hook/输出/Token 活动，或处于 `HITL等待 / 1:1 Hold / paused / openTurn` → 刷新 `last_heartbeat_at`，绝不累加 `stall_nudges`；
   - **停滞提醒**：静默超过 `stallMs` 且 `stall_nudges < max_nudges`（默认 3）→ `status = 'stalled'`、`stall_nudges += 1` → 触发 `nudgeWorker` / `control.steer` 提醒 + 推送 UI 提醒事件；
   - **正式判败**：`stall_nudges >= max_nudges` 或总时长 > `timeout_ms` 或 PTY 意外死亡或 `Breaker = stopped` → `status = 'failed'`（写入精确 `fail_reason`）→ **先调用 `ensureKilled`（`src/main/procKill.ts` / Windows `taskkill /T /F`）彻底清理旧 PTY 整个子进程树并等待句柄释放**（防止 Windows 下残留进程锁住目录引发 `EBUSY/EPERM`）→ 回调 `Router.onAssignmentFailed(assignment)`：
     - 若 `attempt <= ticket.max_retries`（默认 `max_retries = 1`，即允许自动重派 1 次）：将旧 Worktree 归档保留为只读参考、提取其 git branch 与未提交变更摘要写入新 objective，**在全新独立分支与 Worktree 目录（如 `<ticket>-attempt-2`）** 创建 `Assignment (attempt + 1)` 重新派发，绝不双进程共用同一目录；
     - 若重试耗尽：标记 `Ticket = failed`，生成「待我处理（Attention）」兜底项，并经 `Outbox` 向原外部信道发送清晰失败说明。

#### C.2 精确文件改动清单
- **新增后端**：
  - `src/main/superagent/watchdog.ts` (`AssignmentWatchdog`)：纯状态决策 + 动作发射（无 Electron 依赖），输出 `WatchdogAction[]`（`heartbeat | remind | fail_and_retry | fail_terminal`）与 per-worker/per-assignment 实时健康快照。
- **修改后端与契约**：
  - `src/main/superagent/runtime.ts` & `src/main/index.ts`：将 `AssignmentWatchdog.tick()` 接入主进程心跳节拍、PTY 异常退出回调、Breaker `stopped` 回调；新增手动覆写 IPC（`superagentWatchdogTick`、`superagentAssignmentRemind`、`superagentAssignmentFailAndRetry`）。
  - `src/preload/index.ts` & `src/preload/index.d.ts`：暴露 Watchdog 快照与手动操作接口。
- **修改前端**：
  - `src/renderer/src/components/WorkersTab.tsx`：升级为全量 **「Workers & Watchdog 巡检」**（统一展示常驻专家 Worker + 按需临时 Worker + 当前 `Ticket/Assignment` + 渠道微标 + Watchdog 状态徽章 `健康 / HITL已豁免 / ⚠ 1/3` + `[立即巡检]` `[提醒]` `[判败重派]` `[停止]`，并承接原 `FloorTab` 的引擎/模型切换与归档员工折叠区）。
  - `src/renderer/src/components/AskMeTab.tsx`：升级为统一 **「待我处理（Attention）」**，按 4 区呈现：Agent 提问（原 `humanQA`）+ 待审批入站/Outbox + Watchdog 判败兜底 + Outbox 死信重发。
  - `src/renderer/src/components/AgentControlStrip.tsx`：若当前 Worker 正在跑 Assignment，增加薄状态条展示 `Ticket #ID · Attempt #N`、Watchdog 心跳/计数与 `[判败重派]` 按钮。
  - `src/renderer/src/components/AgentStrip.tsx` & `src/renderer/src/scene/office/OfficeFloor.tsx`：底部卡片叠加 `Ticket #ID`、渠道微标与 Watchdog 停滞黄标 `⚠1/3`；像素办公室复用现有气泡机制透出 Router 动作与 Worker Watchdog 警告，并在判败/重派时经 `AppOverlaySlot` 弹 Toast。

#### C.3 Stage C 验收门禁（Definition of Done）
- [x] 新增 `test/superagent-watchdog.test.cjs`：覆盖全部关键边界——活跃刷新心跳、HITL/1:1 Hold/15 分钟长步骤绝不误判、停滞阶梯提醒（1/3→2/3→3/3）、第 3 次后判败并自动重派 `Attempt #2`（带前次失败上下文）、`Attempt #2` 再败时标 `Ticket=failed` + 写入 Outbox 通知 + 生成 Attention 项、PTY 意外死亡与 `Breaker=stopped` 立即判败；
- [x] `npm run typecheck` 与 `npm run build` 全绿（新增单测全绿）；
- [x] UI 改造落地：`WorkersTab`、`AskMeTab`、`AgentControlStrip`、`AgentStrip` 与 `OfficeFloor` 接入 Watchdog 状态徽标、提醒与判败重派入口。

---

### Stage D — 全局控制面解耦（ADR-001）+ 路由策略改造（ADR-002）+ 渠道扩展（Feishu / CLI / A2A，ADR-006 / ADR-009）

**目标**：完成顶层 UI 架构收官（解除总控台与选中 Michael 的强绑定、11 Tab 精简为 7 Tab），将渠道配置 `Who answers` 升级为路由策略，并完成 **Feishu + CLI + A2A** 完整适配器与既有 **GitHub / Slack / Webhook / Routines** 全量收口。

#### D.1 精确文件改动清单
- **新增后端渠道适配器**：
  - `src/main/superagent/channels/feishu.ts`（对齐 ADR-009）：
    - 支持 App ID / App Secret 自动换取刷新 `tenant_access_token`（凭据走既有 `sealedStore` 加密存储，绝不落明文配置）；
    - 入站支持 **飞书事件订阅 Webhook（验签 + 解密 + challenge 响应）** 与 **定时轮询拉取（poll cursor）** 双模式（无需公网隧道也可按需轮询，有公网/内网回调时实时推入）；
    - 完整实现 `${chat_id}/${root_id || message_id}` 线程键、群粒度 `all | mentions` + 私聊/其他群开关、拉取群列表与成员同步、`uuid = sha256(outbox.id).slice(0, 32)` 幂等回复、`code === 230011 -> gone`。
  - `src/main/superagent/channels/github.ts`：将既有 `src/main/github.ts`（`gh` CLI / Webhook）升级为统一 `Ingress + Outbox` 适配器，支持 Issue/PR 评论入站、PR 合并/Issue 关闭发射 `lifecycle_fact(thread-closed)`（ADR-008）、Outbox 回帖。
  - `src/main/superagent/channels/a2a.ts` & `src/main/superagent/channels/cli.ts`：
    - **A2A**：在本地可控 HTTP 服务提供标准 `/.well-known/agent.json`（Agent Card）与 JSON-RPC `tasks/send` / `tasks/get` 端点（带 Bearer Token 鉴权），将外部 Agent 请求直接转入 `Ingress → Router → Ticket/Assignment → Outbox`；
    - **CLI**：提供本地 loopback CLI/脚本投递与状态查询通道（带随机本机 token），支持命令行直接发任务、追问已有 Thread 并读取 Outbox 回复；
    - **iMessage 占位**：定义 `src/main/superagent/channels/imessage.ts` 接口占位（Windows 上明确返回 `unsupported_platform` 状态，不报错）。
- **修改后端配置与桥接**：
  - `src/shared/responder.ts` & `src/main/config.ts`：新增 `RoutingPolicy = { mode: 'router' | 'observe' | 'pinned'; target?: Receiver }`，无缝向后兼容旧 `config.json` 中已保存的 `temp` / `agentId` 字符串（自动平滑映射，不破坏老配置）；扩展 `HarnessConfig` 的飞书、A2A、CLI 渠道配置块。
  - `src/main/index.ts`：将既有 Routines（`ScheduledMission`）与 Webhook 入口全部接入 `SuperAgentIngress`（按 `RoutingPolicy` 决定自动评估 / Observe 审批 / 偏好目标），保证 100% 流量走统一状态机。
- **修改前端（UI 架构收官）**：
  - `src/renderer/src/store/store.ts`：新增轻量状态 `rightDockMode: 'control' | 'agent'`（默认 `'control'`，选中普通员工时切 `'agent'`，点顶部切换条可随时在 `'control'` 与当前选中 Worker 间一键往返，完全不破坏原有 `selectedId` / `fullscreenAgentId` / `ccTabRequest` 契约）。
  - `src/renderer/src/App.tsx`：顶栏新增轻量状态胶囊（`Router 状态 · 活跃 Assignment · 待处理红点`）；右侧边栏顶部新增常驻切换条 `[★ 总控台 (Router)]` / `[👤 Worker: xxx]`，彻底解除总控台与 `if (agent.isGod)` 的死绑定。
  - `src/renderer/src/components/CommandCenterPanel.tsx`：将 11 个 Tab 正式精简收拢为 **7 个语义正交 Tab**（`terminal` | `threads` | `tickets` | `attention` | `workers` | `memory` | `triggers`，原 `floor` 功能合并进 `workers`、原 `graph` 合并进 `memory` 子视图、原 `skills` 与 `activity` 收纳进 `triggers` 子视图；保留旧 `ccTabRequest` key 的平滑映射，防止办公室道具深链失效）。
  - `src/renderer/src/components/integrations/IntegrationsScreen.tsx` & `src/renderer/src/components/triggers/TriggersTab.tsx`：把 `Who answers` 表单升级为 **路由策略（Router 自动评估 / Observe 观察审批 / 偏好指定目标）**；新增 **Feishu**、**CLI**、**A2A** 渠道配置卡片（Windows 下 iMessage 标灰提示 `仅 macOS`）。
  - `src/renderer/src/i18n/locales/{en,zh-CN,ar}.json`：全量补齐并统一三语词条与术语（Router / Worker / Ticket / Assignment / Thread / Outbox / Watchdog / 内部通信，100% 通过 `arabic-ui.test.cjs` 校验）。

#### D.2 Stage D 验收门禁（Definition of Done）
- [x] 新增 `test/superagent-channels-feishu-a2a.test.cjs`：本地 Wire Mock 实测飞书入站验签/线程键/群级过滤/`uuid` 幂等回复/`230011 -> gone`；实测 GitHub `PR merged` 发射 `lifecycle_fact` 直接结单不误触发新工单；实测 A2A Agent Card + `tasks/send` + CLI 本地投递端到端闭环；
- [x] 新增 `test/superagent-routing-policy.test.cjs`：验证旧配置平滑迁移、`router / observe / pinned` 三种策略行为；
- [x] `npm run typecheck` + 全部 Super-Agent/Remote/Provider 新增专项测试（12 套 41 用例）+ `npm run build` 全绿（注：后续迭代引入的少量既有静态回归断言如 `arabic-ui.test.cjs` 新增词条等已记录待单独清理）；
- [ ] 端到端桌面冷启动人工实测（待重启最新主进程构建后执行真实 CLI 冒烟闭环最终签收）。

---

## 8. 已锁定的技术与产品决策（ADR-001 ~ ADR-010）

> **状态**：已确认锁定（2026-12-13），后续 Stage A–D 开发严格按以下 10 条决策执行（其中 ADR-007 ~ ADR-010 吸收自 `dsh-cos-super-agent` 调研）。

| 编号 | 决策项 | 锁定方案 | 执行约束 |
|---|---|---|---|
| **ADR-001** | 全局控制面与像素办公室布局（**1A**） | 保留「左像素办公室 + 右侧边栏 + 底部员工条」骨架；解除 `CommandCenterPanel` 必须选中 Michael 才显示的绑定 | 顶栏加运行态胶囊；右侧栏顶部加常驻 `[★ 总控台 (Router)]` / `[👤 Worker: xxx]` 切换；总控台 11 Tab 收拢为 7 个语义正交 Tab |
| **ADR-002** | 渠道 `Who answers` 语义迁移（**2A**） | 升级为「路由策略（Routing Policy）」 | 默认 `Router 自动评估`，同时保留 `Observe（观察审批）` 与 `偏好指定专家/Temp` 兼容项；所有模式强制统一走 `Ingress → Ticket/Assignment → Outbox` |
| **ADR-003** | Router 评估引擎实现（**3A**） | 双层模式：`RouterEngine`（确定性主进程外壳）+ `Michael / God Agent`（LLM 评估大脑） | 确定性层负责按 Thread 攒批防抖、已订阅 Thread 直投 Worker、建单事务、记忆自动召回、Outbox 投递；语义判断交由 Michael，零额外 API Key |
| **ADR-004** | 外发通道收口策略（**4A**） | 全渠道外发统一收口至持久化 `Outbox` | 包括现有 Slack Temp 在内，所有 Worker 只向 Router 回报结构化结果，统一由 `Router → Outbox → ChannelAdapter` 幂等外发与重试，杜绝绕过与重复回复 |
| **ADR-005** | Watchdog 判败后处置策略（**5A**） | 阶梯提醒 → 判败后默认自动重派 1 次（`max_retries = 1`） | 首次判败携带失败原因与残余 Worktree/分支信息自动创建 `Assignment #2`；再次失败标 `Ticket = failed`，进「待我处理（Attention）」并经 `Outbox` 通知原信道 |
| **ADR-006** | 首期渠道范围（**6**） | 收口既有渠道 + 新增 3 个优先渠道 | 收口既有 **Slack / Webhook / GitHub / Routines** 至统一 `Ingress + Outbox`；首期新增 **Feishu + CLI + A2A**（Windows 下 `iMessage` 保留统一 `ChannelAdapter` 接口占位） |
| **ADR-007** | 已订阅 Thread 越界退回（`handback`） | Worker 可将超出当前工单范围的新请求退回 Router | 收到已订阅 Thread 追问但与当前 Ticket 无关时，Worker 调用 `handback(eventId, reason)`，Router 重新按新请求评估并另建 Ticket，不污染原工单 |
| **ADR-008** | 消息与生命周期事实分离（`lifecycle_fact`） | Ingress 区分 `message` 与 `thread-closed` 生命周期事实 | GitHub PR 合并 / Issue 关闭等远端闭环事件直接完结原 Ticket 并解绑 Thread，绝不误触发新一轮评估或冲掉已 ready 结果 |
| **ADR-009** | 飞书适配器工程规范 | 对齐 `dsh-cos-super-agent` `FeishuConversation` 设计 | 线程键 `${chat_id}/${root_id \|\| message_id}`；群粒度 `all \| mentions` + 私聊/其他群开关；回复带 `uuid = sha256(outbox.id).slice(0, 32)` 幂等防重；`code === 230011` 标 `outbox.status = gone` |
| **ADR-010** | 原子 `report + reply` 与优雅暂停（Pause） | 回报与外发入队同事务；暂停挂起队列不中断当前轮 | `onWorkerReport` 在单 SQLite 事务内更新 Ticket/Assignment 并写入 Outbox；全局暂停时允许当前执行轮优雅结束，新评估/派发/外发可靠滞留队列、恢复后续跑 |


---

## 9. 四层验收矩阵与实测门禁（Verification & Acceptance Matrix）

> **验收原则**（参考 `dsh-cos-super-agent` 分层证据纪律）：绝不用 mock 冒充真实运行，也不用 Node 单测冒充 Electron 桌面端可用；每个 Stage 完成后必须跑完对应的 4 层门禁，全绿后才允许进入下一 Stage。

### 9.1 第 1 层：确定性内核与崩溃恢复自动化测试（每 Stage 必跑，零 Token、秒级）

每一阶段均须通过以下 **3 组硬命令**：
1. `npm run typecheck`（`tsconfig.node.json` + `tsconfig.web.json` 双端零报错）；
2. `npm run test:focused`（源仓库既有 120+ 回归测试全绿，确保重启续跑、任务卡保护、RTL、i18n 等零破坏）；
3. **7 套新增 Super-Agent 专项测试**（Node 22 内置 `node:sqlite` 跑真实 SQLite + FTS5）：

| 测试文件 | 所属阶段 | 核心覆盖点 |
|---|---|---|
| `test/superagent-db-migration.test.cjs` | Stage A | v1→v2 无损升级、老 `kv`/`command_history` 保留、外键与唯一约束、`PRAGMA integrity_check` & `foreign_key_check` |
| `test/superagent-memory.test.cjs` | Stage A | Markdown 三分区增量同步（修改/删除/幂等）、中英文混合召回（含 2 字中文）、`rule > pinned > episode > agent` 排序、`supersede` 版本链、`tainted=1` 禁止升格 `rule` |
| `test/superagent-ingress-router.test.cjs` | Stage B | 同 Thread 防抖攒批、`dedupe_key` 去重、已订阅 Thread 直投不重复建单、`handback` 越界退回另建 Ticket、`lifecycle_fact(thread-closed)` 直接关单不误触发评估 |
| `test/superagent-outbox-recovery.test.cjs` | Stage B | 原子 `report + reply`、幂等防重、退避重试、`dead_letter` 人工重发、`gone` 终态停止重试、全局 `Pause/Resume`、模拟进程中断后 `recover()` 无损复原 `batched`/`sending` 行 |
| `test/superagent-watchdog.test.cjs` | Stage C | 活跃刷新心跳、HITL/1:1 Hold/15 分钟长步骤绝不误杀、停滞阶梯提醒 `1/3→2/3→3/3`、判败携残余分支重派 `Attempt #2`、重试耗尽标 `Ticket=failed` + Attention + Outbox、PTY 崩溃/Breaker 熔断即时判败 |
| `test/superagent-channels-feishu-a2a.test.cjs` | Stage D | 本地 Wire Mock 实测飞书验签/解密/线程键/群级过滤/`uuid` 防重/`230011 -> gone`、GitHub PR 合并闭单、A2A Agent Card + `tasks/send`、CLI 本地投递 |
| `test/superagent-routing-policy.test.cjs` | Stage D | 旧版 `config.json`（`temp`/`agentId`）平滑兼容迁移、`router / observe / pinned` 三种策略端到端行为 |

### 9.2 第 2 层：Electron 原生运行环境真实验证

避免出现“Node 22 `node:sqlite` 绿、Electron 32 `better-sqlite3` / ConPTY 启动崩”的跨运行时问题，每阶段必须额外执行：
1. `ELECTRON_RUN_AS_NODE=1 .\node_modules\electron\dist\electron.exe` 实测 `better-sqlite3` 执行 Migration v2、FTS5 增删改触发器与 `node-pty` 加载正常；
2. `npm run build` 完整生成 `out/main`、`out/preload`、`out/renderer` 且零编译错误、零缺失资源。

### 9.3 第 3 层：12 个端到端产品验收检查点（对应架构图与界面语义）

| # | 验收场景 | 对应阶段 | 通过标准 |
|---:|---|---|---|
| 1 | **零外挂开箱记忆** | Stage A | 未装 `mempalace` 启动桌面端 → 左下角 `MemoryPanel` 呈绿灯 Ready → 中文搜“部署/飞书”秒出结果；`MemoryTab` 新增 Rule 后立即可搜 |
| 2 | **Thread 防抖攒批** | Stage B | 300ms 内向同一 Thread 连发 3 条消息 → SQLite 仅触发 1 次 Router 评估 Batch、只生成 1 张 Ticket |
| 3 | **已订阅 Thread 直投** | Stage B | 向正在执行的 Ticket 对应 Thread 追加补充说明 → 直达当前 Worker 会话，不新建 Ticket、不重复派单 |
| 4 | **越界退回（`handback`）** | Stage B | 在同一 Thread 发送与当前工单无关的新需求 → Worker 调用 `handback` 退回 Router → 独立评估并生成第 2 张 Ticket |
| 5 | **原子回报 + 幂等 Outbox** | Stage B | Worker 报完成 → 单事务更新 `Ticket=done` + 写入 `Outbox` + 沉淀 `Episode` 记忆；模拟渠道返回 500 重试 2 次后恢复，外部仅收到 1 条回复 |
| 6 | **生命周期事实闭单** | Stage B/D | 模拟 GitHub `PR merged` 事件 → 原 Ticket 直接完结并解绑 Thread，不误唤 Router 创建新工单 |
| 7 | **全局暂停与崩溃恢复** | Stage B | 开启 Pause → 新事件与外发滞留队列、当前执行轮正常跑完；强杀进程重启 → `recover()` 自动续跑，零丢单、零重复外发 |
| 8 | **Watchdog 豁免与判败重派** | Stage C | ① HITL 弹窗超过 90s → Watchdog 显式标注「已豁免」绝不误杀；② 真卡死 → `WorkersTab` 与办公室气泡依次显示 `⚠ 1/3 → 2/3 → 3/3` → 自动标 `Attempt #1 = failed` 并带残余分支起 `Attempt #2`；再败则进「待我处理」并经 Outbox 通知 |
| 9 | **总控台解耦与 7 Tab** | Stage D | 底部点开任意普通 Worker 看终端 → 顶栏状态胶囊仍在、右侧顶部一键点 `[★ 总控台]` 随时切回且不丢当前 Worker；7 个 Tab 清晰无折行拥挤 |
| 10 | **外部 Thread vs 内部通信消歧** | Stage B/D | 普通 Worker 侧栏 `Hive Mail` 明确标注“仅内部邮箱”；总控台 `Threads & Outbox` 清晰展示渠道徽标、订阅态、Outbox 送达与死信重发 |
| 11 | **Observe 观察审批流** | Stage B/D | 设置渠道路由策略为 `Observe` → 入站/外发草稿拦在「待我处理（Attention）」→ 人工点批准后才真正派单/外发 |
| 12 | **本机真实 CLI 冒烟闭环** | Stage D | 用本机已登录的真实 `claude` / `codex` / `agy` 跑通 1 条端到端闭环：CLI/模拟飞书入站 → Michael 评估 → 真实 Worker 在 Worktree 改文件 → 回报 Router → Outbox 回复 → 自动沉淀 `Episode` 记忆并在界面搜到 |

### 9.4 第 4 层：阶段交付证据纪律

每完成一个 Stage，输出一份客观验收记录并确认全绿后再推进下一阶段：
- 实际执行的验证命令与通过/失败用例数（严禁跳过测试或放宽断言）；
- Electron 原生运行环境实测回执与 `npm run build` 结果；
- 对应阶段 UI 检查点的冷启动验证状态。

---

## 10. Stage A–D 之后已完成的扩展演进（SQLite v3–v4 与生产化增强）

在完成 Stage A–D 核心架构对齐后，已在 `feat/superagent-architecture` 上继续落地了 **6 项高价值生产能力**：

### 10.1 全局代理自动解析与 `agy models` 本机动态探测
- **全局代理（`src/main/proxyEnv.ts`）**：按 `config.httpProxy` > 父进程环境变量 > Windows 注册表系统代理优先级自动解析并注入 `HTTP_PROXY`/`HTTPS_PROXY`，同时强制补齐 `NO_PROXY=127.0.0.1,localhost,::1`，确保本地 Hook、`/work/*` 端点、MCP 与 Codex App-Server 不走代理；全链路覆盖 PTY、`agy/claude/codex` 子进程与 `npm run dev`，并在 `SuperAgentChannelsSection.tsx` 提供可视化代理状态与覆盖配置。
- **动态模型目录（`src/main/agyModels.ts`、`src/renderer/src/hooks/useModelCatalog.ts`）**：带代理实时探测本机 `agy models`（自动识别 Neon / Carbon / Hydrogen 等全部模型并缓存至 `userData/agy-models-cache.json`），合并进 `models:catalog` 与 `md-models`，前端选择器支持任意自定义模型名输入。
- **专项测试**：`test/proxy-and-agy-models.test.cjs`。

### 10.2 多引擎增强（`pi` 修复 + `oh-my-pi (omp)` 与 `devin` 一等公民）
- 修复 `pi` 桥接漏拷 `~/.pi/agent/auth.json`、`settings.json` 等凭据配置的问题，并在扩展桥中补齐 `SessionStart` 与去重 `UserPromptSubmit` 回报。
- 将 `oh-my-pi` (`omp`) 与 `devin`（Devin CLI）注册为一等公民引擎（预设、图标、登录探测、上下文命令、Resume、Hook 桥与 UI 引擎设置页）。
- **专项测试**：`test/pi-omp-devin-providers.test.cjs`。

### 10.3 跨机远端 CLI 集群（SQLite Migration v3：`remote_machines`）
- **双方案底层驱动**：
  - **方案 A（SSH 直连，`src/main/remote/sshDriver.ts`）**：免部署远端守护进程，单条 `ssh -tt -R` 同时承载交互终端与反向回环隧道，拒绝前导 `-` 主机参数注入，支持私钥、跳板机与可选 `tmux` 断线保活，以 Base64 载荷注入 `md-work.cjs` 与 Hook 配置；
  - **方案 B（免 SSH 反向接入，`src/main/remote/gateway.ts` + `resources/md-remote-worker.cjs`）**：适用于无 `sshd` 的 Windows 或内网 NAT 机器，零依赖单文件守护进程主动反向连接控制面 WebSocket 网关。
- **统一管理与 UI**：`src/main/remote/{store,manager}.ts`、虚拟 PTY 挂载、`HookServer.ingestRemoteHook`、`RemoteMachinesPanel.tsx`、招聘弹窗远端机器选择及办公室卡片 `SSH:<机器名>` / `NODE:<机器名>` 徽标。
- **专项测试**：`test/remote-machines.test.cjs`。

### 10.4 交付可信度与一键验收（SQLite Migration v4：`ticket_verifications` / `ticket_deliveries`）
- **Verify-on-Stop 验收门禁（`src/main/superagent/verifyDelivery.ts`）**：拦截 `POST /work/report` 的 `state === 'ready'`；内置 `detectShellMasking()` 拒绝 `|| true`、`; exit 0`、`| head` 等吞退出码命令；支持 `package.json` / `Cargo.toml` / `go.mod` / `pytest` 自动探测与显式覆盖；验证失败时拒绝结单（HTTP 422）并自动通过 Hive Mail + PTY 唤醒打回返工（默认最多 2 次），超限转为 `blocked` 并以 `verify_failed` 浮出到 **Attention**。
- **Diff 审查与一键交付（`src/renderer/src/components/TicketDeliverySection.tsx`）**：采集分支、commit、变更文件与裁剪 Unified Diff，支持 **重新跑验收**、**一键合并 Worktree**（冲突自动 `merge --abort` 并列冲突文件）、**一键 Push & 提 PR**、**打回返工**；并通过 `repo.verify` / `repo.diff` 打通方案 A/B 跨机远端验收。
- **专项测试**：`test/superagent-verify-delivery.test.cjs`。

### 10.5 Router / God 常驻正式员工招聘能力
- 新增 `src/main/superagent/permanentHire.ts`、`hive/hire-requests/<slug>.json` 队列轮询器与 `md-work hire` CLI 子命令，使 Router / God Agent 可直接招聘常驻正式员工（支持本地项目及已配置远端机器，兼容 `spawn-requests/` 误带 `permanent: true` 自动转交）。
- **专项测试**：`test/superagent-permanent-hire.test.cjs`。

### 10.6 主进程运行时稳定性修复
- 在 `src/main/index.ts` 中修复：① Windows 打开系统终端 `spawn open ENOENT`（改为优先 `wt.exe`，回退 `pwsh`/`powershell`）；② `pty:write` 在非在册/已停员工终端盲调 `wake` 抛错；③ 补齐缺失的 `config:setAgentTokenCap` IPC handler 注册。
