## 7. GUI 技术设计

本章是技术设计，不是视觉稿；视觉规范（色板、间距、组件皮肤）后续单独出，但所有界面决策以 `docs/PRD.md` v2.8 §11.1 为唯一依据。GUI 的定位是「应用服务层的投影」：对话流、卡片、右栏都只是运行时事件与资产状态的视图，渲染进程不含业务逻辑，也不直接接触设备、模型与密钥。

### 7.1 GUI 架构

```text
┌────────────────────────────── Renderer（React，sandbox） ─────────────────────────────┐
│  pages/shell · conversation · cards · right rail · secondary sheets                  │
│  zustand stores（§7.8）  ←  window.lingyi（preload 最小 API）                        │
└───────────────────────────────────────┬───────────────────────────────────────────────┘
                                        │ allowlisted invoke / event（Zod）
┌──────────────────────────────── Preload（contextBridge） ─────────────────────────────┐
│  window.lingyi.invoke(channel, payload) · window.lingyi.onRunEvent(listener)          │
│  无 Node 全局、无 fs、无 shell；只转发 §7.2 白名单通道                                  │
└───────────────────────────────────────┬───────────────────────────────────────────────┘
                                        │ ipcRenderer.invoke / webContents.send
┌──────────────────────────────── Main（Electron 主进程） ──────────────────────────────┐
│  ipc/router（通道注册 + Zod 校验 + 错误映射）                                          │
│  app/*：SessionService · RunService · CandidateService · CapabilityService             │
│         ScheduleService · ActivityService                                             │
│  core/*：RunController · Compiler · AssertionEngine · SkillRegistry · store/*          │
│  device/* model/*                                                                     │
│  EventSink → RunEventBroker（批次、seq、环形缓存、快照）                                │
│  自定义协议 lingyi-frame:// → AssetStore 内容寻址 PNG（只读）                          │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

**职责边界**

| 层 | 负责 | 明确不做 |
|---|---|---|
| Renderer | 布局、对话流与卡片渲染、输入、本地 UI 状态 | 不导入 `core/*`、`device/*`、`model/*`、`store/*`；不读文件；不发网络请求；不接触 API Key |
| Preload | 暴露最小、类型化、白名单化的 API | 不暴露通用 `ipcRenderer`；不做业务编排；不持有状态 |
| Main | 全部业务逻辑、契约校验、运行控制、资产与密钥 | 不直接操作 DOM；不把业务规则写进 IPC handler 之外 |
| CLI | 进程内复用同一套 `app/*` 与 `core/*`（契约 §5） | 不复制 GUI 的业务逻辑 |

**安全默认值**（Electron 配置，G4 落地时逐项核验）：

- `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`。
- 只加载打包内的本地页面；`will-navigate` 与 `setWindowOpenHandler` 一律拒绝外部导航与新窗口。
- CSP：`default-src 'self'`；`img-src 'self' lingyi-frame: data:`；`script-src 'self'`；`connect-src 'none'`。Tailwind/Radix 定位需要 `style-src 'self' 'unsafe-inline'`，除此之外不加。
- 单实例锁：第二次启动聚焦已有窗口，不新开进程（避免双份调度器与运行锁冲突）。
- API Key 只存在主进程与操作系统凭据存储（PRD §10.3）；渲染进程只能看到模型档案的名称、能力与价格字段，永远拿不到密钥。
- 截图默认本地；探索/修复会把截图发送到用户配置的模型端点，界面必须明确提示（PRD §10.3，见 §7.6）。

**帧的传递**：截图帧不进 IPC 载荷，也不以 base64 塞进 zustand。主进程注册 `lingyi-frame://<sha256>` 协议，按内容哈希从资产库读取 PNG，只读、限定当前库内存在的哈希、不做路径拼接；渲染进程只持有 `FrameRef`/`frameSha256`，`<img src>` 按需取图。这样事件流保持小载荷，帧缓存与 Trace 的内容寻址一致（05 §5.5）。

**窗口与退出**：首版使用系统原生标题栏，不做自绘标题栏（估算决策，降低可访问性与跨版本风险）。关闭窗口、托盘与运行中退出的行为见 §7.12 待决 1。

### 7.2 IPC 契约

**命名**：`lingyi:<domain>:<verb>`，全小写；domain 限于 `session`、`goal`、`run`、`candidate`、`auth`、`capability`、`budget`、`schedule`、`activity`。动词用 `list/get/open/submit/start/stop/...`，不复用含义模糊的 `send/exec`。

**三类消息**

```ts
type IpcRequest<T> = { requestId: string; payload: T };

type IpcResult<T> =
  | { requestId: string; ok: true; data: T }
  | { requestId: string; ok: false; code: string; detail?: string; message: string };

type SequencedRunEvent = { seq: number; event: RunEvent }; // event 字段以 04 §4.2 为准

type RunEventBatch = {
  runId: string;
  seqFrom: number;
  seqTo: number;
  events: SequencedRunEvent[];   // 升序、连续、无空洞
  emittedAt: string;
};
```

- **请求/响应**：渲染进程 `invoke(channel, payload)`，主进程返回 `IpcResult`。主进程在处理前用 `contracts/ipc.ts` 的 Zod schema 校验请求；响应在返回前校验。渲染进程对响应做防御性校验，失败按 `IPC_RESPONSE_INVALID` 处理并可重试一次。
- **事件**：只允许主进程 → 渲染进程，通道只有 `lingyi:run:event` 与 `lingyi:capability:event`。事件不承载请求语义；渲染进程不得通过事件回传命令。
- **白名单**：preload 冻结一份通道清单与每个通道的请求 schema 引用；清单外通道在 preload 与主进程两层拒绝，返回 `IPC_CHANNEL_UNKNOWN`。不存在「任意主进程调用」通道。
- **错误**：IPC 层只透传契约错误码与中文 `message`；不把异常堆栈、绝对路径、密钥或完整提示词写进响应（NFR-06、LY-16）。未知异常统一 `IPC_INTERNAL_ERROR`，详情只进主进程日志。
- **幂等**：`stop`、`pause`、`resume` 以 `runId` 幂等；重复 `stop` 返回当前边界而不是报错。`publish` 以 `candidateId` 幂等，已发布返回同一 `PublishedRef`。`auth:respond` 以 `authId` 幂等，重复提交返回首次结果。
- **节流与背压**：主进程按「80ms 或累计 16 条，先到者」合批（估算），`budget.updated` 只保留最新值参与批次；`run.state`、`guard.rejected`、`authorization.required`、`side_effect.interrupted`、`run.ended` 不得被合并丢弃。渲染进程若处理不过来，只丢弃可重建的 UI 提示，不丢弃状态迁移事件。

preload 为每次 `invoke` 生成 `requestId` 并包成 `IpcRequest<payload>`；主进程在响应中回显该 ID。下表「请求」列给出的是 `payload` 类型。

**首版通道清单**

| 通道 | 类型 | 请求 → 响应 | 说明 |
|---|---|---|---|
| `lingyi:session:list` | invoke | `{}` → `SessionSummary[]` | 左栏会话列表 |
| `lingyi:session:open` | invoke | `{ sessionId }` → `SessionView` | 会话、消息投影、候选与运行摘要；窗口重开后重建用 |
| `lingyi:goal:submit` | invoke | `GoalSubmitRequest` → `GoalAcceptance` | 一句话目标 + 模式；探索必须带预算 |
| `lingyi:run:subscribe` | invoke | `{ runId, fromSeq }` → `{ lastSeq }` | 订阅后续事件；`fromSeq` 用于重放 |
| `lingyi:run:snapshot` | invoke | `{ runId }` → `RunSnapshot` | 报告 + 最近事件 + `lastSeq` + `pendingSideEffects`；事件缺口时全量重建 |
| `lingyi:run:event` | event | `RunEventBatch` | 运行事件流（04 §4.2 事件表） |
| `lingyi:run:correct` | invoke | `CorrectionRequest` → `CorrectionReceipt` | 运行中纠正；回执标明生效边界 |
| `lingyi:run:stop` | invoke | `{ runId }` → `StopReceipt` | 取消整个 Loop |
| `lingyi:run:interruptStep` | invoke | `{ runId }` → `CancelStepResult` | 「立即中断当前步骤」，返回 04 §4.3 的四种结果 |
| `lingyi:run:pause` | invoke | `{ runId }` → `void` | 暂停并写 checkpoint |
| `lingyi:run:resume` | invoke | `{ runId }` → `ResumeReceipt` | 待确认副作用未清除时错误码 `RUN_RESUME_BLOCKED`，`detail` 含待确认步骤 |
| `lingyi:candidate:get` | invoke | `{ candidateId }` → `CandidateView` | 候选 + 证据可用性 + `publishBlockers` |
| `lingyi:candidate:edit` | invoke | `CandidateEditRequest` → `{ candidateId }` | 卡片内改参数/阈值/超时，生成新 Candidate |
| `lingyi:candidate:publish` | invoke | `{ candidateId, acknowledgedBadges }` → `PublishedRef` | 发布前必须展示「未经 Golden 验证」等徽标并随确认提交 |
| `lingyi:candidate:reject` | invoke | `{ candidateId, reason? }` → `void` | 写入拒绝历史（05 §5.10） |
| `lingyi:auth:respond` | invoke | `AuthorizationDecision` → `AuthReceipt` | 危险动作逐项授权 |
| `lingyi:capability:get` | invoke | `{}` → `CapabilitySnapshot` | 右栏连接与能力 |
| `lingyi:capability:listWindows` | invoke | `WindowFilter?` → `WindowSummary[]` | 窗口选择器 |
| `lingyi:capability:bind` | invoke | `WindowTarget` → `{ jobId }` | 绑定并触发探测；进度走 `capability:event` |
| `lingyi:capability:reprobe` | invoke | `{ reason: 'user_request' \| 'input_anomaly' }` → `{ jobId }` | 用户主动重探测/标记输入异常（PRD §5.1） |
| `lingyi:capability:event` | event | `CapabilityEvent` | 探测进度、窗口丢失、能力状态变化 |
| `lingyi:budget:get` | invoke | `{ runId? }` → `{ policy: BudgetPolicy; snapshot: BudgetSnapshot }` | 右栏预算；缺省取当前运行 |
| `lingyi:schedule:list` | invoke | `{}` → `ScheduleSummary[]` | 右栏定时任务（只读） |
| `lingyi:activity:today` | invoke | `{}` → `ActivitySummary` | 右栏今日活动 |

次级入口（资产、版本、日志、设置）的读取通道归 09 章资产与配置范围，首版只读；合稿时按同一命名规则补 `lingyi:asset:*` 与 `lingyi:settings:get`，本章不展开。

**核心 GUI 载荷**（契约落点：`contracts/ipc.ts`，字段变更须升 `schemaVersion`）：

```ts
type RunMode = 'explore' | 'record' | 'rerun';

type GoalSubmitRequest = {
  sessionId?: string;                          // 缺省新建会话
  text: string;                                // 一句话目标
  mode: RunMode;
  workflowRef?: { id: string; version: string };// rerun 必填
  budget?: BudgetPolicy;                       // explore 必填（PRD §9.2）
  windowBindingId?: string;                    // 缺省用当前绑定
};

type GoalAcceptance = {
  sessionId: string;
  messageId: string;
  runId?: string;
  accepted: boolean;
  warnings?: Notice[];                         // 输入方式未验证、模型能力不足等
  code?: string;
};

type CorrectionRequest = { runId: string; text: string; refs?: EvidenceRef[] };

type CorrectionReceipt = {
  accepted: boolean;
  boundary: 'before_input' | 'waiting' | 'after_input';
  effectAt: 'immediate' | 'next_decision' | 'after_verify';
  maxWaitMs?: number;                          // 仅 after_input：当前步骤 timeoutMs 剩余
};

type StopReceipt = {
  stopRequestedAt: string;
  boundary: 'before_input' | 'waiting' | 'after_input';
};

type ResumeReceipt = {
  resumed: boolean;
  pendingSideEffects: PendingSideEffect[];     // 仅成功恢复时返回；阻断由 RUN_RESUME_BLOCKED 表达
};

type AuthorizationDecision = {
  authId: string;                              // 关联 authorization.required 事件
  scope: { runId: string; stepId: string; workflowVersion?: string };
  decision: 'approve_once' | 'approve_version' | 'deny';
};

type CardRef =
  | { cardType: 'run'; id: string }            // runId
  | { cardType: 'candidate'; id: string }      // candidateId
  | { cardType: 'authorization'; id: string }; // authId

type Notice = {
  severity: 'info' | 'warning' | 'error' | 'privacy';
  code?: string;
  text: string;
  actions?: Array<{ actionId: string; label: string }>;
};

type SessionSummary = {
  sessionId: string;
  title: string;                               // 首条用户目标截断
  mode: RunMode;
  lastRun?: { runId: string; terminal?: TerminalState; at: string };
  updatedAt: string;
};

type RunSummary = {
  runId: string;
  mode: RunMode;
  startedAt: string;
  terminal?: TerminalState;
  reportRef?: string;
};

type RunSnapshot = {
  report: RunReport;                           // 运行报告，字段由 03 章定义
  lastSeq: number;
  recent: SequencedRunEvent[];                 // 最近事件，供重放与卡片重建
  pendingSideEffects: PendingSideEffect[];
};

type SessionView = {
  session: SessionSummary;
  items: ConversationItem[];                   // 对话投影（§7.4）
  runs: RunSummary[];
  candidates: CandidateView[];
  activeRun?: RunSnapshot;
};
```

`RunEvent`、`PendingSideEffect`、`CancelStepResult`、`BudgetPolicy/BudgetSnapshot` 一律引用 04 章定义，不在此复制同形类型（契约 §2）；`TerminalState`、`RunState`、`SideEffectLevel`、`EvidenceRef`、`WorkflowCandidate`、`SkillCandidate` 同理引用 04/05 章。`authId` 为 GUI 关联所需的新增字段，04 的 `authorization.required` 事件需补该字段，列入 §7.12 待决 7。

**合稿登记**：本章新增 IPC 族成员 `IPC_CHANNEL_UNKNOWN`、`IPC_PAYLOAD_INVALID`、`IPC_RESPONSE_INVALID`、`IPC_INTERNAL_ERROR`，需在 00-CONTRACT §7 登记；通道 schema 在 03 章契约中落成 Zod。

### 7.3 布局与导航

首屏即当前会话：三栏同时可见，不设首页或驾驶舱。

| 区域 | 内容 | 宽度（估算） | 交互 |
|---|---|---|---|
| 左栏 | 顶部搜索；会话列表；可折叠的 Workflow 库；底部「资产 / 版本 / 日志 / 设置」次级入口 | 280px，可拖拽 240–360px | 切换会话不丢运行；搜索同时过滤会话与 Workflow |
| 中栏 | 会话标题栏（目标、游戏窗口 chip、模式）；对话流；底部输入区与模式切换 | 自适应，最小 560px | 卡片内完成结构化操作，不跳页 |
| 右栏 | 连接与能力、当前运行与预算、定时任务、今日活动，四段可折叠 | 320px，可折叠为 48px 图标条 | 状态常驻，不打断对话 |

- **会话列表**：一行显示目标标题（首条用户目标的截断）、模式 chip、最近运行状态点、相对时间。一个会话对应一个目标及其全部 Trace、Candidate 与运行记录（PRD §11.1）。
- **Workflow 库**：折叠区，显示已发布版本与 stale 标记；点击在对话流中插入一条只读系统提示 + 快捷「复跑」按钮（不新增卡片类型）。
- **会话标题栏**：目标全文可展开；右侧显示当前绑定窗口（游戏名/窗口标题截断）与连接状态；窗口未绑定时显示「选择窗口」主按钮。
- **中栏结构**：标题栏 → 可滚动对话流 → 底部模式切换 + 输入框 + 发送。输入框上方固定模式切换，符合 PRD §11.1。
- **右栏**：四段均可折叠，折叠状态持久化；「当前运行」段在运行时自动展开。等待授权、待确认副作用时，右栏显示红色徽标与「跳到卡片」。
- **次级入口**：资产、版本、日志、设置、定时任务管理以覆盖式 Sheet 从右侧滑出，覆盖中栏但不销毁对话流；关闭后回到原滚动位置。首版不做拖拽画布、节点编辑和社区页面（PRD §11.1）。
- **空态**：无会话时中栏显示一句引导与模式说明；无绑定窗口时输入框禁用并指向右栏「选择窗口」；无模型档案时探索模式禁用并说明原因。
- **窄窗**：宽度小于 1200px 时右栏折叠为图标条；小于 900px 时左栏折叠为抽屉（估算断点）。首版按 1440×900 设计基准（估算），不做移动端布局。
- **选择窗口**：从标题栏或右栏打开模态，列出可见窗口（标题、类名、客户区、DPI），按游戏档案优先排序；绑定后在同一模态内显示探测进度与结果，失败时给出原因与可行操作（前台模式需在此明确同意，PRD §8.2）。

### 7.4 对话流

对话流是**可重建的投影**，不是第二份事实源：事实在会话记录、运行报告、Trace 与 Candidate 中；`session:open` 与 `run:snapshot` 能重建全部可见内容。

```ts
type ConversationItem =
  | { kind: 'user_goal'; itemId: string; text: string; mode: RunMode; at: string }
  | { kind: 'user_correction'; itemId: string; text: string; receipt?: CorrectionReceipt; at: string }
  | { kind: 'agent_progress'; itemId: string; runId: string; lines: ProgressLine[]; at: string }
  | { kind: 'agent_conclusion'; itemId: string; runId: string; terminal: TerminalState; summary: string; at: string }
  | { kind: 'card'; itemId: string; cardRef: CardRef; anchorItemId?: string }
  | { kind: 'system_notice'; itemId: string; severity: 'info' | 'warning' | 'error' | 'privacy'; text: string; actions?: Notice['actions']; at: string };

type ProgressLine = {
  at: string;
  text: string;                    // 确定性模板渲染，不是模型自由生成
  detailRef?: { traceId: string; stepId: string; seq: number };
  modelReason?: string;            // 探索模式下模型的一句理由，标注来源「模型理由」
};
```

**消息规则**

| 消息 | 来源 | 渲染规则 |
|---|---|---|
| 用户目标 | `goal:submit` 成功 | 一条用户气泡；同时创建绑定的运行状态卡 |
| 用户纠正 | `run:correct` | 一条用户气泡 + 生效边界 chip（§7.6）；不新建运行卡 |
| Agent 进展 | 运行事件 | 按「一次运行一组」追加行，不逐事件刷气泡；复跑/录制模式下由确定性模板生成，探索模式可附「模型理由」，但理由不代替断言结论 |
| Agent 结论 | `run.ended` + 运行报告 | 终止态摘要：耗时、步骤数、重试次数、模型调用数、诊断入口（PRD §4.2） |
| 卡片 | 事件或候选状态 | 见 §7.5；按 `cardRef` 原位更新，不重复插入 |
| 系统提示 | 能力、隐私、兼容性 | 图标 + 文本 + 可选按钮；不使用纯文本问答代替需要拍板的卡片 |

**卡片插入与更新规则**

| 触发 | 卡片 | 位置 | 更新策略 |
|---|---|---|---|
| 目标被接受、运行开始 | 运行状态卡 | 紧跟目标消息 | 同一 `runId` 只有一张，原位更新到终止态后冻结 |
| 编译/修复/进化产出 `ready_for_review` | Candidate 审查卡 | 追加到运行结论之后 | 同一 `candidateId` 一张；编辑生成新 ID 时显示「由上一候选生成」链 |
| `authorization.required` | 危险动作确认卡 | 追加到当前运行卡之后 | 同一 `authId` 一张；版本变化或运行结束置为失效只读 |
| 修复建议、迁移审查 | Candidate 审查卡（只读变体） | 追加 | 只读徽标明示，禁用发布/运行 |

**流式与顺序**

- 运行事件按 `seq` 排序渲染；出现 `seq` 缺口先入缓冲，一个批次后仍无法补齐则停止应用并请求 `run:snapshot`。
- 探索模式的「模型理由」可按 token 流式追加；确定性事件不做打字机效果，按批次出现即可。
- 长进展组默认只显示最近 3 行（估算）+ 「展开全部」；展开后按步骤时间线展示动作、副作用、断言结果、耗时与帧缩略图。
- 「展开证据」是卡片内联展开（Radix Collapsible），不是路由跳转；帧在展开时才通过 `lingyi-frame://` 拉取。
- 事件流断开：对话流顶部显示「与运行服务的连接中断，正在恢复」；按 `lastSeq` 重连并重放，重放完成前卡片显示「最后已知状态」，不假装仍在实时推进。

### 7.5 三种卡片的技术规格

首版只实现运行状态卡、Candidate 审查卡、危险动作确认卡（PRD §11.1）。工具 Trace 卡、断言结果卡、诊断包卡为 G4 后置；首版以运行卡内「展开证据」替代，诊断包导出只在 GUI 显示入口，实际导出走 CLI（LY-11）。

#### 7.5.1 运行状态卡

**绑定**：运行报告契约 + `run.*` 事件（04 §4.2）；卡片状态可由 `RunSnapshot` 完整重建。

| 字段 | 来源 | 展示 |
|---|---|---|
| 目标与模式 | 目标消息、`run.started` | 标题行：目标摘要 + 模式 chip |
| 执行对象 | `workflowRef` 或「探索」 | `Workflow id@version` 或「模型探索」 |
| 状态 | `run.state` | 七步进度条：探测/观察/决策/校验/执行/验证/记录与终止；终止态替换为结果条 |
| 当前步骤 | `stepId`、决策事件 | 步骤名、第 N 轮、动作类型、副作用等级 |
| 预算 | `budget.updated` / `BudgetSnapshot` | 四条细进度条：步数、时长、token、费用（价目未知显示「—」） |
| 重试与无进展 | `attempt`、`no_progress.detected` | 次数徽标；无进展时显示判定依据字段快照 |
| 纠正待生效 | `CorrectionReceipt` | amber chip + 最长等待时间倒计时 |
| 待确认副作用 | `side_effect.interrupted` / `pendingSideEffect` | 红色阻断条 + 步骤、动作摘要、`possibly_executed` / `unknown` |
| 终止 | `run.ended` | Done/Failed/Aborted/BudgetExhausted + 原因码中文说明 + 后续动作 |

**状态**

| 卡片状态 | 触发 | 可用操作 |
|---|---|---|
| 运行中 | 非终止态 | 停止；更多菜单：立即中断当前步骤、暂停、展开证据、打开 Trace |
| 等待授权 | `authorization.required` | 定位到危险动作卡；停止 |
| 已暂停 | `pause` 成功 | 恢复、停止、展开证据 |
| 待确认副作用 | 不可逆/危险输入已发且中断 | 只读确认实际状态、查看证据、保持阻断；确认前禁止恢复 |
| 已完成/失败/已停止/预算耗尽 | `run.ended` | 再次复跑、生成修复 Candidate（失败时）、展开证据、诊断导出入口 |

**交互细节**

- 「停止」始终可见且不弹确认：停止是安全动作，弹确认只会延迟停手。若停在已发不可逆/危险输入，卡片立即转「待确认副作用」。
- 「立即中断当前步骤」收在更多菜单，执行前弹确认并列出三种边界后果（§7.6 表）。
- 待确认副作用的确认流程：先发起只读观察与断言（不发送输入）。确认已执行 → 账本记为已执行，由用户决定后续计划；确认未执行 → 用户可选择恢复或重试，`dangerous` 重试重新逐项授权；无法判定 → 保持阻断，才显示人工确认选项，要求用户先肉眼核对游戏画面并填写备注，记录为审计事件；不允许直接点「继续」跳过。
- 证据抽屉：最近 20 步（估算上限）时间线，可虚拟化；每行显示动作、副作用、断言通过/失败、耗时、帧缩略图；帧点击全图查看。更早步骤经「打开 Trace」在次级 Sheet 查看。
- 「诊断包导出」只显示说明与 CLI 命令入口，不在 GUI 内执行（PRD §11.1）。

**空态/错误态**：报告尚未生成时显示「运行已结束，报告生成中」；报告缺失显示 `STORE_` 错误码与「打开日志」；帧被清理显示哈希占位与「帧不可用」，不渲染破图。

#### 7.5.2 Candidate 审查卡

**绑定**：`WorkflowCandidate` / `SkillCandidate` schema + 证据包（05 §5.7、§5.10）；`CandidateView` 随卡加载。

```ts
type CandidateView = {
  candidate: WorkflowCandidate | SkillCandidate;   // 05 §5.7 / §5.10
  evidence: Array<EvidenceRef & { available: boolean; frameSha256?: string }>;
  publishBlockers: Array<{ code: string; detail?: string; message: string }>;
};

type CandidateEditRequest = {
  candidateId: string;
  edits: Array<
    | { path: string; op: 'replace'; value: unknown }
    | { path: string; op: 'add' | 'remove'; value?: unknown }
  >;                                               // 路径受下方白名单约束
};
```

| 区块 | 内容 | 交互 |
|---|---|---|
| 头部 | 类型（Workflow/Skill）、来源（编译/修复/进化/迁移）、基准版本 → 新版本、状态 | 版本链可展开 |
| 强制徽标 | 「此候选未经 Golden 评测集验证」（所有候选必显）；「Canary 证据不足」「Canary 证据不足且存在重叠」分列；「只读迁移」 | 徽标点击展开解释 |
| 变更 diff | 步骤增删改、断言、副作用等级变化、`progressFields`、`noProgressWindowSteps`；RFC 6902 渲染为分组表格 | 逐条展开证据 |
| 不确定项 | `uncertainty[]`：回退锚点、歧义断言、可选步骤、动态值 | 链接到对应步骤 |
| 证据 | `evidence[]`：Trace 步骤、帧、用户反馈；帧懒加载 | 卡片内展开，不跳页 |
| 验证 | `validation.runs/passRate/performedAt`；编译报告的拒绝与警告 | 未验证时显示「未验证」 |
| Canary（Skill） | 证据 Trace 与 Canary Trace 隔离结果；不足 3 条时显示具体类别 | 只读 |
| 发布阻塞 | `publishBlockers[]`：`CANDIDATE_INVALID` 明细、`progress_fields_missing` 子原因、危险步骤未授权 | 点击定位字段 |

**状态与操作**

| 状态 | 可用操作 |
|---|---|
| `draft` / `verifying` | 查看；编辑禁用（编译/验证未完成） |
| `ready_for_review` | 发布、拒绝、编辑参数/阈值/超时（生成新 Candidate） |
| `published` | 只读；显示发布时间与版本；可发起回滚入口 |
| `rejected` | 只读；显示拒绝原因；同一方向再提案受 05 §5.10 相似度拦截 |
| 只读迁移变体 | 只可查看、导出、回滚；发布/运行/调度按钮禁用并注明原因（PRD §6.4） |

**编辑表单**（PRD §11.1 允许在卡片内改步骤参数、阈值和超时）：首版只对 Workflow 候选开放参数默认值、断言阈值、`timeoutMs`、`maxRetries`、`noProgressWindowSteps`、`progressFields` 的确认或修改；不允许改步骤结构、动作类型、脚本或权限字段。Skill 候选的正文修改只能通过进化候选或导入新版本，不在卡片内直接编辑。保存生成新 Candidate，旧候选保留可追溯，卡片显示版本链。主进程按白名单校验 `path`，越界返回 `CANDIDATE_INVALID`。

**发布**：弹确认对话框，列出版本号变化、是否含 `dangerous` 步骤（需逐项授权）、是否含不确定项、Canary 结论，并固定展示「此候选未经 Golden 评测集验证」；点击发布即视为确认当次展示的徽标，`acknowledgedBadges` 记录展示内容供审计，不额外要求逐项勾选。发布按钮在 `publishBlockers` 非空时禁用，禁用原因可见。拒绝须可选择原因或填写备注，写入拒绝历史。

**空态/错误态**：diff 无法解析时显示 `CANDIDATE_INVALID` 原因并保留原始 JSON 折叠视图；证据帧缺失显示哈希占位；候选已被他人（CLI 或另一窗口）处理时置为只读并提示刷新。

#### 7.5.3 危险动作确认卡

**绑定**：`authorization.required` 事件（04 §4.2）+ 危险动作策略契约（PRD §10.1、LY-15）。

```ts
type AuthReceipt = {
  authId: string;
  decision: 'approve_once' | 'approve_version' | 'deny';
  recordedAt: string;
  boundWorkflowVersion?: string;   // approve_version 时记录；版本变化即失效
};
```

| 字段 | 展示 |
|---|---|
| 动作摘要 | 动作类型、目标（锚点/文案）、参数、按键组合 |
| 副作用等级 | `dangerous`（不可逆项按运行时裁定后的等级显示） |
| 所属运行 | 会话、运行、步骤名、来源（探索/复跑/导入包） |
| 版本绑定 | Workflow `id@version`；版本变化即失效 |
| 风险说明 | 为什么归为危险（充值/购买/删除/退会/交易/发送公开消息等规则命中） |
| 范围选项 | 「仅本次执行」「此版本内允许该步骤」「拒绝」 |

**状态**

| 状态 | 表现 |
|---|---|
| 待确认 | 运行停在 Guarding 等待子状态；卡片高亮，右栏红色徽标；不自动超时、不自动拒绝 |
| 已允许 | 卡片收起为一条记录；显示范围与授权时间 |
| 已拒绝 | 本步骤不执行；按 Workflow 失败去向处理，默认安全停止；卡片保留 |
| 已失效 | 版本变化、运行结束或动作摘要不匹配；只读并注明「授权已失效」 |

**规则**

- 授权绑定 Workflow 版本；版本变化后重新确认（PRD §10.1）。
- 已发输入被中断后的 `dangerous` 重试必须重新逐项授权，原授权不沿用（PRD §11.1）；界面在重试前重新弹卡，不复用旧勾选。
- 无人值守运行不显示此卡、也不请求授权，直接拒绝（PRD §11.2）。
- 卡片必须出现在对话流中，不允许只用系统弹窗或右栏徽标代替。

**空态/错误态**：运行已结束而卡片未响应时显示「运行已结束，授权失效」；动作摘要与当前步骤不匹配时拒绝提交并刷新卡片；`authId` 不存在返回 `IPC_PAYLOAD_INVALID`，不猜测目标。

### 7.6 模式切换与运行中交互

**模式切换**固定在输入框上方（PRD §11.1），三选一：

| 模式 | 决策者 | 可用条件 | 输入框占位（示例） | 结束产出 |
|---|---|---|---|---|
| 探索 | 模型 | 窗口已绑定；模型档案 `imageInput` 且 `structuredOutput != text_only`（PRD §9.1）；预算已设置 | 「描述目标，例如：领取每日奖励并完成一次日常」 | Trace → 编译 Candidate |
| 录制 | 人 | 窗口已绑定 | 「先描述目标，开始后你操作，系统记录」 | 人工 Trace |
| 复跑 | Workflow | 已发布 Workflow；环境指纹兼容 | 「选择要复跑的 Workflow」 | 运行报告 |

- 运行中模式切换禁用，提示「停止本次运行后可切换模式」；输入框保留，但语义变为**纠正**，发送按钮文字改为「发送纠正」。
- 探索模式首次运行时，必须先显示隐私提示：截图会发送到用户配置的模型端点（PRD §10.3）。用户确认后才开始；同一模型档案后续运行以常驻提示条提醒，不再重复弹窗。
- 发送新目标在运行中禁用（避免同一窗口两个 Loop，PRD §5.1）；用户可停止后重发。

**录制模式**：首版按「应用内指令面板」预留——录制控制条提供点击、按键、等待、标记成功、标记失败、标记危险与停止；所有指令经设备层发送并写入 Trace，保证动作结构化（05 §5.5 `RecordedAction`、`UserMark`）。录制期间不调用模型，用户标记用于切分成功段与标注副作用。若最终选择「纯截屏录制 + 事后标注」，编译器无法保证动作结构化，需要另行设计；列入 §7.12 待决 11。

**纠正的边界反馈**（语义来源 04 §4.3；GUI 只做编排与回显，不改变运行时判断）：

| 边界 | 运行状态 | 回执 `effectAt` | 界面文案 | 运行后续 |
|---|---|---|---|---|
| A 未发输入 | Observing / Deciding / Guarding | `immediate` | 「已取消当前计划步骤，纠正将在下一轮采纳」 | 重新观察后继续 |
| B 等待中 | `waitFor` 或加载等待 | `immediate` | 「已结束等待，正在重新观察」 | 继续 |
| C 已发输入 | Verifying | `after_verify` | 「纠正待生效，最长等待 N 秒」 | 等断言成立或 `timeoutMs` 到期，下一轮生效 |
| 立即中断（只读/可逆） | 已发输入 | — | 「当前步骤已中断，正在只读确认状态」 | 重新观察后继续 |
| 立即中断（不可逆/危险） | 已发输入或结果未知 | — | 「已安全停止：该步骤可能已执行，需确认」 | 进入待确认副作用阻断 |

倒计时来自当前步骤 `timeoutMs` 的剩余值，不写死时间；超时后卡面更新为断言结果。每次纠正连同运行、步骤与用户原文写入证据，供 Skill 自进化引用（PRD §11.1、LY-17）。

**「停止」与「立即中断当前步骤」**

| | 停止 | 立即中断当前步骤 |
|---|---|---|
| 作用范围 | 整个 Loop | 当前一步 |
| 入口 | 运行卡主按钮 | 运行卡「更多」菜单 |
| 确认 | 不弹确认；立即执行并显示回执 | 弹确认，列出三种边界后果 |
| 已发输入 | 不撤回；停止后不再发送新输入（NFR-03） | 未发出则取消；已发出标 `interrupted`，后置断言记为未知 |
| 副作用处理 | 不可逆/危险已发 → 账本记待确认并阻断恢复 | 只读/可逆 → 观察后继续；不可逆/危险 → 安全停止并阻断 |
| 结果 | `Aborted` | 视副作用等级：继续运行或 `Aborted`/`Failed` |
| 诊断 | `interrupted` 步进入诊断（LY-21） | 同左 |

**待确认副作用提示条**固定显示在运行卡内与右栏「当前运行」段，文案示例：「步骤 S12 的输入可能已执行，实际状态待确认。确认前不会重试该步骤或执行任何后续副作用步骤。」提供「只读确认实际状态」「查看证据」「保持阻断」三个操作；确认未执行后，`dangerous` 重试需重新逐项授权。

**键盘**：Enter 发送，Shift+Enter 换行；Esc 关闭顶层弹窗/Sheet；卡片内操作全部可 Tab 到达；「停止」提供快捷键（建议 Ctrl+Shift+S，估算），但不作为唯一入口。

### 7.7 右栏

```ts
type CapabilitySnapshot = {
  binding?: { windowTitle: string; windowClass: string; clientArea: ClientArea; dpi: number; windowMode: 'windowed' | 'borderless' };
  probe?: InputProbeResult;                       // 06 §6.1
  cache?: { hit: boolean; keyHash: string; verifiedAt?: string };
  foregroundConsent?: { grantedAt: string; scope: string };
  lastError?: { code: string; detail?: string; message: string };
};

type CapabilityEvent =
  | { type: 'probe.progress'; jobId: string; attempt: ProbeAttempt }
  | { type: 'probe.completed'; jobId: string; result: InputProbeResult }
  | { type: 'window.lost'; code: string };
```

| 段 | 字段 | 数据源 | 操作与空态 |
|---|---|---|---|
| 连接与能力 | 绑定窗口（标题截断、窗口类、客户区、DPI、窗口模式）；输入方式（指针/键盘）与状态；截图方式；缓存命中与验证时间；`AnchoredTouch` 状态；最近探测错误 | `CapabilitySnapshot`、`InputProbeResult`（06 §6.1）、`capability:event` | 「选择窗口」「重新探测」「标记输入异常」；未绑定显示引导；`unverified` 显示「未验证：手动启动前需确认」；`no_accepted_mode` 显示前台模式需用户同意 |
| 当前运行与预算 | 状态、当前步骤、已用/上限（步数、时长、token、费用）、重试数、待授权徽标、待确认副作用 | `run.*`、`budget:get` | 「跳到卡片」；无运行显示「空闲」 |
| 定时任务 | 最近 3 条（估算）：名称、下次时间、上次结果、是否被锁阻止（PRD §11.2） | `schedule:list` | 只读；「管理」打开次级 Sheet；空态显示「暂无定时任务」 |
| 今日活动 | 运行次数、成功/失败/停止、模型调用数、token 与费用估算 | `activity:today` | 只读；费用价目未知显示「—」 |

- 能力状态必须用「图标 + 文字 + 颜色」三重表达，不能只靠颜色。
- 使用 `AnchoredTouch` 时必须在连接段明示：窗口可能短暂置顶并降低不透明度、约 70ms 可见闪烁（PRD §8.2）；探测后未恢复则显示「已停用」及原因。
- 运行中状态常驻右栏，不打断对话（PRD §11.1）；右栏信息是摘要，完整证据仍在运行卡。

### 7.8 状态管理

zustand 按领域切分，store 只保存渲染所需的最小状态；所有跨窗口事实来自 IPC，不把主进程数据复制成第二事实源。

| Store | 内容 | 生命周期 |
|---|---|---|
| `sessionStore` | 会话列表、当前会话、`ConversationItem[]`、草稿 | 会话切换保留；窗口重开经 `session:open` 重建 |
| `runStore` | `Record<runId, RunViewState>`：`phase`、`lastSeq`、`seqBuffer`、当前步骤、预算、待授权 ID、待确认副作用、终止摘要 | 运行期间常驻；终止后保留摘要 |
| `candidateStore` | `Record<candidateId, CandidateView>`、当前打开的候选 | 按需加载；发布/拒绝后更新 |
| `capabilityStore` | `CapabilitySnapshot`、探测任务进度、最近错误 | 全局单例 |
| `uiStore` | 栏宽、Sheet、折叠、虚拟列表滚动锚点、Toast | 本地持久化（仅 UI 偏好） |

```ts
type RunViewState = {
  runId: string;
  phase: RunState;                 // 04 §4.2
  lastSeq: number;                 // 已连续应用的最大 seq
  seqBuffer: Map<number, SequencedRunEvent>;
  currentStep?: { stepId: string; name: string; attempt: number; sideEffect: SideEffectLevel };
  budget?: BudgetSnapshot;
  pendingAuthIds: string[];
  pendingSideEffects: PendingSideEffect[];
  terminal?: { state: TerminalState; errorCode?: string; reportRef?: string };
};
```

**事件归并与重放**

- 事件应用是纯函数：`applyRunEvent(state, event): RunViewState`，按 `(runId, seq)` 幂等；重复事件不重复渲染，乱序事件缓冲到缺口补齐。
- 缺口无法补齐（缓存已淘汰）时调用 `run:snapshot` 全量重建；重建以运行报告为准，卡片按 `runId` 原位替换。
- 窗口重开：`session:open` 恢复会话与卡片骨架；若存在活跃运行，先 `run:snapshot` 取报告、最近事件与 `lastSeq`，再从该 `lastSeq` 订阅后续事件；重建期间显示「恢复中」，快照失败则只读显示最后已知状态。
- 用户操作采用「待确认 + 权威回执」：点击停止/中断/纠正后先显示 pending chip，收到回执或事件后才落定；不在本地伪造终止态。
- 帧不进 store：只存 `FrameRef`/`frameSha256`；组件通过 `lingyi-frame://` 加载并交给浏览器 HTTP 缓存与渲染进程 LRU。
- 本地持久化只允许 UI 偏好与会话草稿，不持久化候选、Trace、密钥或模型配置。

### 7.9 中文界面与可访问性

- **语言**：首发简体中文（NFR-09）。所有用户可见文案来自 `renderer/i18n/zh-CN.ts` 的类型化字典，组件内不写裸字符串；错误码经 `code → 中文句子 + detail` 映射，禁止直接显示英文异常或堆栈。产品术语 Workflow、Skill、Trace、Candidate 保留英文并在首次出现处加中文注释，其余按钮、状态、提示全部中文。
- **字体**：系统字体栈 `"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif`；坐标、哈希、错误码用 `"Cascadia Mono", Consolas, monospace`；不打包第三方字体（许可证与体积风险）。
- **对比度**：正文 ≥ 4.5:1，大字号与组件边界 ≥ 3:1（WCAG AA）；状态色同时配图标与文字；diff 不只靠红绿，增删有 `+/-` 与标签。
- **键盘**：全界面可 Tab 操作；焦点顺序按左栏 → 中栏 → 右栏；弹窗焦点陷阱并在关闭后归还；卡片按钮、下拉、表单可键盘完成；提供快捷键说明面板。
- **读屏**：运行状态变化用 `aria-live="polite"`，危险动作授权与待确认副作用用 `assertive`；卡片使用带标题的 `role="region"`；帧缩略图有替代文本（步骤、时间、断言结果），无文字画面标注「截图」。
- **动效**：尊重 `prefers-reduced-motion`；不添加闪烁、脉冲式警告；进度条动画可关闭。
- **兼容性提示**：Candidate 卡与运行前检查展示 Workflow 声明的分辨率、DPI、语言与 OCR 语言包（NFR-09、PRD §6.1）；不匹配时用中文说明允许/禁止的操作，不把环境不匹配写成 skill 失败。

### 7.10 性能

- **内存**：空闲 RSS ≤ 500MB（PRD §12.1，不含游戏进程，GUI 已启动）。预算分配估算：主进程 ≤ 200MB、渲染进程 ≤ 250MB、GPU/浏览器开销约 50MB；G4 用 `process.getProcessMemoryInfo` 与任务管理器核验并记录。
- **长对话虚拟化**：会话超过 200 项（估算）启用虚拟列表；最近 30 项（估算）始终全量渲染，之外按可变高度测量；卡片离屏后折叠为摘要占位。证据时间线超过 50 行同样虚拟化（估算）。
- **缩略图**：`IntersectionObserver` 懒加载；列表缩略图宽 320px（估算），全图按需；并发解码上限 6（估算）；渲染进程 LRU 缓存 64MB（估算），超限淘汰最早帧；不预加载整段 Trace。
- **事件**：按 §7.2 合批；预算条更新 ≤10Hz（估算）；`run.state` 每次迁移都保留；避免每次事件触发全树重渲染，store 选择器按字段订阅。
- **IPC 载荷**：单批事件序列化后目标 ≤ 256KB（估算）；帧永远走协议，不走 IPC。
- **启动**：窗口先显示骨架再水合，不出现空白窗口；水合完成前禁用发送。
- **稳定性**：监听 `render-process-gone` 与主进程未捕获异常，写本地崩溃记录并提示重启；以 PRD §12.1「100 次运行 0 次崩溃」为验收口径。

### 7.11 验收映射

| 条目 | 契约字段/界面元素 | 测试钩子或验收脚本 |
|---|---|---|
| LY-12 Chat 为主 GUI | `goal:submit`、`run:event`、`candidate:get`、运行状态卡与 Candidate 卡 | IPC 契约测试（合法/非法载荷、未知通道）；对话项与 `applyRunEvent` 纯函数黄金用例（乱序、重复、缺口）；G4 手动清单：对话内下目标 → 看 Trace → 审 Candidate 全流程不跳页 |
| LY-15 危险动作策略 | 危险动作确认卡、`auth:respond`、待确认副作用提示条 | 注入 `authorization.required` 与 `side_effect.interrupted` 事件，断言卡片状态、阻断恢复、重试需重新授权；未授权时发布/运行按钮禁用 |
| LY-21 Loop 状态机 | 停止/中断/纠正回执、`CancelStepResult` 四态、`interrupted` 诊断入口 | 事件重放用例覆盖三种边界与立即中断；回执与 04 §4.3 枚举一一对应；停止后无新 `action.dispatched` |
| LY-04 预算控制 | 运行卡预算条、`BudgetExhausted` 终止态 | 注入预算事件与终止事件，断言 UI 展示与 Trace 入口；预算耗尽后仍可展开证据 |
| NFR-03 取消时效 | 停止按钮与回执 | 点击停止后 UI 在 2 秒内显示「已停止」，且不再渲染新的 `action.dispatched`；IPC 往返与设备层停发分别计时，设备侧 2 秒停发由 06 章测试覆盖 |
| NFR-09 中文与可访问性 | `zh-CN` 字典、对比度令牌、键盘路径、Candidate 卡与预检中的兼容条件（分辨率/DPI/语言/OCR 语言包） | 字典键完整性测试（无缺失/无英文裸串）；对比度令牌审计；键盘走查清单；读屏手动检查（NVDA 或讲述人）；兼容条件缺失时预检阻断或发布按钮禁用 |
| PRD §12.1 空闲资源 | GUI 进程 | G4 启动后空闲 5 分钟（估算采样时长）采样 RSS，记录到验收报告；超 500MB 阻断发布 |
| PRD §12.1 崩溃 | 崩溃捕获与恢复 | 100 次运行（含 GUI 启停）0 次崩溃的统计口径与记录模板 |

GUI 自动化边界：不把真实设备与真实模型放进 CI（08 章结论）；GUI 用例以 IPC 契约、纯函数 reducer、假数据快照为主，视觉与端到端走 G4 手动脚本。是否引入 Electron 端到端框架见 §7.12 待决 2。

### 7.12 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 关闭窗口与托盘行为 | 影响定时任务能否在窗口关闭后运行、运行中退出是否安全 | 运行中关闭窗口需确认并安全停止；空闲时关闭窗口最小化到托盘，托盘菜单显示运行状态与退出；不做开机自启 | MausBot（产品） |
| 2 | GUI 端到端测试框架 | LY-12 的自动化覆盖程度 | G4 引入 Playwright 作为 devDependency，锁定精确版本并提交锁文件；CI 只跑无设备用例 | 测试发布工程师 + MausBot |
| 3 | 探索预算默认值 | 首次探索体验与成本 | GUI 不写死；首次探索必须显式设置，M1 实测后提供档案预设 | MausBot（结合 04/10 章） |
| 4 | Candidate 卡内可编辑范围 | 审查效率与误操作风险 | 仅参数默认值、断言阈值、`timeoutMs`、`maxRetries`、`noProgressWindowSteps`、`progressFields`；不改步骤结构 | 技能编译器工程师 + MausBot |
| 5 | 右栏定时任务的操作深度 | LY-13 首版交付范围 | 右栏只读；次级 Sheet 只查看下次时间与历史；启用/停用与创建后置到设置/调度章节，GUI 首版不提供写操作 | 测试发布工程师 + MausBot |
| 6 | 帧与缩略图保留策略 | 证据可用性与磁盘占用 | 由 09 章资产保留策略统一；GUI 不删除帧，缺失时显示哈希占位 | MausBot（09 章） |
| 7 | `authorization.required` 缺少 `authId` | 授权卡与事件的关联、幂等提交 | 在 04 章事件中补 `authId`，并在 03 章 Zod 契约登记 | Agent工程师 + MausBot |
| 8 | 危险动作授权的有效期 | 授权复用与安全边界 | 绑定 Workflow 版本、不设时间过期；版本变化即失效；中断后的 `dangerous` 重试重新逐项授权 | MausBot（安全口径） |
| 9 | 首版是否提供深色主题 | 设计令牌与对比度验收 | 首版仅浅色，深色后置；令牌结构预留两套值 | UI设计师 + MausBot |
| 10 | 托盘常驻与单实例下 CLI 并发的运行锁交互 | 调度、手动启动与 CLI 同时运行 | 运行锁按窗口归属，GUI 与 CLI 冲突时返回 `RUN_ALREADY_ACTIVE` 并在界面说明持有者 | MausBot（03/09 章） |
| 11 | 录制模式的输入采集方式 | 决定 Trace 是否含结构化动作，直接影响编译可行性 | 应用内指令面板（点击/按键/等待/标记），保证 `RecordedAction` 结构化；纯截屏录制只作备选 | MausBot + 技能编译器工程师 |
