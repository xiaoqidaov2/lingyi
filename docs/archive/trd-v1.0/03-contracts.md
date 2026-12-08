## 3. 核心契约

### 3.1 契约原则

1. **单一来源**：跨模块类型只在 `src/contracts/*` 定义；其他模块导入，不复制同形类型（PRD §5）。
2. **Zod 先行**：每个契约先有 Zod schema，再有 TypeScript 类型（`z.infer`）；所有边界（IPC、文件读取、模型输出、设备返回、包导入）先校验再使用。
3. **严格模式**：默认拒绝未知字段；不接受“多传字段忽略”的宽松解析。唯一例外是明确标注 `passthrough` 的第三方原始载荷（如模型原文），且不得进入业务分支。
4. **不可变**：已发布资产与 Trace 只追加、不覆盖；变更产生新版本或新 Candidate（PRD §5、LY-10）。
5. **版本显式**：每个持久化对象带整数 `schemaVersion`；字段变化必须升版本并给出迁移或拒绝策略（§3.15）。
6. **错误码封闭**：模块间只传 §3.14 登记的错误码；新增必须先登记，再使用。

### 3.2 契约模块与归属

| 契约文件 | 关键类型 | 语义正文 | 主要消费者 |
|---|---|---|---|
| `common.ts` | `RelPoint`、`Region`、`FrameRef`、`EvidenceRef`、`SideEffectLevel`、`TerminalState`、`RunMode`、`JsonPatchOp`、`ContentHash` | §3.3 | 全部 |
| `workflow.ts` | `Workflow`、`Compatibility`、`WorkflowStep`、`WorkflowAction`、`BranchCase`、`Assertion`、`AssertionResult`、`ParamDefinition`、`BackoffPolicy` | §5.1–§5.4 | runtime、compiler、app、renderer |
| `game.ts` | `GameProfile`、`ProbeTarget`、`DangerousElement` | §3.5、§6.4 | device、runtime、app |
| `trace.ts` | `Trace`、`TraceStep`、`RecordedAction`、`ModelCallRecord`、`UserMark` | §5.5 | compiler、repair、context、GUI |
| `device.ts` | `DevicePort`、`DeviceCapabilities`、`WindowBinding`、`Frame`、`InputDispatchResult`、`WindowState`、`ProbeCacheKey`、`ProbeCacheRecord`、`InputProbeResult`、`EnvFingerprint` | §6.1–§6.7 | loop、app、diagnostics |
| `skill.ts` | `SkillManifest`、`SkillPackage`、`SkillSummary`、`SkillQuery`、`RelevanceDecision`、`SkillRegistry`、`PublishedRef`、`ImportResult`、`StrengthEvent` | §5.8–§5.10 | app、compiler、evolve |
| `candidate.ts` | `WorkflowCandidate`、`SkillCandidate`、`CanaryResult`、`AtomicEdit`、`CompileReport`、`ReviewBadge` | §5.6–§5.10 | app、GUI、compiler、repair、evolve |
| `run.ts` | `RunRequest`、`RunEvent`、`RunState`、`RunCheckpoint`、`PendingSideEffect`、`BudgetPolicy`、`BudgetSnapshot`、`CancelStepResult`、`Correction`、`RunReport` | §4.2–§4.7、§3.9 | loop、app、GUI、CLI、scheduler |
| `model.ts` | `ModelProfile`、`ModelPort`、`DecisionPackage`、`AgentAction`、`ActOutput`、`Usage` | §4.8–§4.9 | loop、context、model |
| `ipc.ts` | `IpcRequest`、`IpcResult`、`SequencedRunEvent`、`RunEventBatch`、各通道载荷 | §3.12、§7.2 | main、preload、renderer |
| `reports.ts` | `AcceptanceReport`、`PilotReport` | §3.13、§8.5 | scripts、CI |
| `errors.ts` | `ErrorCode` 联合、`ErrorDetail` 映射、`LingyiError` | §3.14 | 全部 |

§5–§7 中的类型签名与本章同为契约正文；本章固定**跨章新增字段、共享信封、错误码与版本策略**，不重复已在他章完整给出的字段表。

### 3.3 公共类型

```ts
type ContentHash = string;                    // sha256，小写十六进制

type RelPoint = { x: number; y: number };     // 0–1，相对客户区左上角
type Region = { x: number; y: number; width: number; height: number }; // 0–1，相对截图空间

type FrameRef = {
  sha256: ContentHash;
  relPath: string;                            // 资产库相对路径
  width: number;
  height: number;
  space: 'screenshot';
  kind: 'full' | 'crop';
  region?: Region;
  capturedAt: string;
};

type EvidenceRef = {
  traceId?: string;
  stepId?: string;
  seq?: number;
  frameSha256?: ContentHash;
  feedbackId?: string;
};

type SideEffectLevel = 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
type TerminalState = 'Done' | 'Failed' | 'Aborted' | 'BudgetExhausted';
type RunMode = 'explore' | 'record' | 'rerun';
type JsonPatchOp = { op: 'add' | 'remove' | 'replace'; path: string; value?: unknown };
```

约束：

- `RelPoint` 与 `Region` 只使用 0–1 归一化值；像素换算只发生在设备层（§6.5）。
- `FrameRef` 只引用资产库内的内容哈希；禁止绝对路径与 `..` 段（§7.1、§9.1）。
- `EvidenceRef` 至少包含一个定位字段；空引用在 Candidate 校验中拒绝。

### 3.4 Workflow 契约（补齐 PRD 附录 A）

`Workflow`、`Compatibility`、`WorkflowAction`、`BranchCase`、`Assertion`、`ParamDefinition` 的字段与约束以 §5.1–§5.3 为准。PRD 附录 A 的 `WorkflowStep` 补齐以下字段后成为 v1 契约：

```ts
type WorkflowStep = {
  stepId: string;                    // 全树唯一，编译器确定性生成
  name: string;
  action: WorkflowAction;
  preconditions: Assertion[];
  postconditions: Assertion[];
  ledgerWrites: string[];
  timeoutMs: number;
  maxRetries: number;
  backoff: BackoffPolicy;            // 新增：PRD 附录 A 缺省；默认 500 / ×2 / 8000（估算）
  sideEffect: SideEffectLevel;
  unattendedAllowed: boolean;
  onFailure: 'retry' | 'branch' | 'skip' | 'stop';
  failureHandler?: WorkflowStep[];   // 仅 onFailure='branch'；唯一的分支失败机制
};

type BackoffPolicy = { baseMs: number; factor: number; maxMs: number };
```

规则：

- `failureHandler` 是失败分支的唯一机制；不另设 `onFailureBranchCaseId` 字段。`branch` 步骤内部的跳转由 `BranchCase.caseId` 表达（§5.1）。
- `backoff` 默认值 500ms / ×2 / 8000ms 为估算，G1 校准后回填；字段本身不可省略。
- 容器步骤（`branch`、`repeat`）的 `sideEffect` 取子树最大等级；`ledgerWrites` 必须为空（§5.1）。
- 写入与发布时执行结构校验（Zod）与语义校验（§5.1、§5.4）；运行时执行护栏校验（§4.4）。三层任一失败不得静默降级。

### 3.5 GameProfile 契约（新增）

游戏档案是设备探测、危险元素判定与兼容性预检的输入。它属于本地资产，随版本发布，不可变。

```ts
type GameProfile = {
  schemaVersion: 1;
  id: string;
  name: string;
  exeIdentity: { pathStem: string; version?: string };
  windowClass?: string;
  windowMode: ('windowed' | 'borderless')[];      // 至少一项
  referenceClientArea: { width: number; height: number };
  dpi: number;
  locale: string;                                  // 游戏语言 + OCR 语言
  screenshotSpace?: { width: number; height: number };
  probeTargets?: ProbeTarget[];                    // 缺失则只能走 unverified（§6.4）
  dangerousElements?: DangerousElement[];
  inputPreferences?: {
    allowForeground?: boolean;                     // 默认 false
    preferredMode?: 'post_message' | 'send_message_with_window_pos' | 'anchored_touch';
  };
  createdAt: string;
};

type DangerousElement = {
  elementId: string;
  description: string;
  region?: Region;
  category: 'payment' | 'delete' | 'trade' | 'account' | 'other';
};

type ProbeTarget = {
  description: string;
  point: RelPoint;
  expectChange: Assertion[];                       // 必须是状态变化断言
  dangerousElementCheck: Assertion[];
  recover: { strategy: 'auto' | 'restore_click'; restorePoint?: RelPoint; timeoutMs?: number };
};
```

规则：

- `probeTargets` 缺失、为空或 `expectChange` 只是静态元素存在性时，探测视为“无安全目标”，不得执行探测点击（§6.4、PRD §5.1）。
- `dangerousElements` 参与护栏的副作用升级；运行时按动作目标与清单计算最低等级，模型声明低于计算值时按计算值执行（§4.4）。
- 档案内容属于 G0 实测产物，本 TRD 只固定结构与校验，不填具体坐标。

### 3.6 Trace 契约

字段以 §5.5 为准，本章固定跨章不变量：

- `schemaVersion: 1`；`traceId` 创建后不变；`steps[].seq` 从 1 单调递增，不允许空洞。
- `FrameRef` 内容寻址；Trace 文件不内嵌图片；同一帧只存一份（§9.1）。
- `modelCalls` 在录制模式下为空数组；复跑 Trace 的 `source='replay'`，不参与编译（§5.6）。
- `env: EnvFingerprint` 的字段由 §6.4 固定；恢复运行时不一致即触发重新探测（§4.6）。
- Trace 只追加；任何后处理写新文件并引用原 Trace，不改原文件。

### 3.7 Skill 契约

`SkillManifest`、`SkillPackage`、`SkillRegistry` 的字段与语义以 §5.8 为准。本章固定：

- `permissions` 首版唯一取值 `'readOnlyText'`；包内脚本一律不执行（PRD §1.1、§10.2）。
- 版本身份 = 内容哈希；`<id>/<version>` 永不覆盖；同版本不同哈希返回 `SKILL_VERSION_CONFLICT`（§5.8）。
- `SkillRegistry.select` 返回的 `RelevanceDecision` 必须带可离线复算的审计字段：硬过滤结果、三个分项得分、总分、阈值、平局规则、最终选择（§5.9、LY-09）。
- `import` 只生成待审查记录，不自动发布；校验顺序为结构 → 校验和 → 权限 → 兼容性 → 依赖（§5.8、LY-14）。

### 3.8 Candidate 契约

`WorkflowCandidate`、`SkillCandidate`、`CanaryResult`、`AtomicEdit`、`ReviewBadge` 的字段以 §5.7、§5.10 为准。本章固定：

- 所有模型补丁只能进入 Candidate，不能直接发布或运行（PRD §1.2、LY-08、LY-17）。
- `origin` 四类：`compile`、`repair`、`evolution`、`migration`；`migration` 固定只读徽标，不可发布、运行或调度（§5.4）。
- `badges` 必须包含 `not_golden_validated` 时，审查卡必须展示“此候选未经 Golden 评测集验证”；Canary 证据不足且存在重叠时使用 `canary_insufficient_with_overlap`，不得降级为普通“证据不足”（§5.7、LY-18）。
- 发布生成新版本；拒绝写入拒绝历史，供进化相似度拦截使用（§5.10）。

### 3.9 Run 契约

状态机、事件与 checkpoint 的语义以 §4.2–§4.6 为准。本章固定以下跨模块形状：

```ts
type RunRequest = {
  schemaVersion: 1;
  sessionId: string;
  mode: RunMode;
  goal: { text: string; taskGoalType?: string };
  workflowRef?: { id: string; version: string; contentHash: ContentHash }; // rerun 必填
  gameProfileId: string;
  windowBindingId: string;
  budget: BudgetPolicy;                 // explore 必填；rerun 可为默认策略
  modelProfileId?: string;              // explore / repair 必填
  allowForeground?: boolean;            // 默认 false
};

type RunReport = {
  schemaVersion: 1;
  runId: string;
  sessionId: string;
  mode: RunMode;
  workflowRef?: { id: string; version: string; contentHash: ContentHash };
  startedAt: string;
  endedAt?: string;
  terminal: TerminalState;
  terminalReason?: string;
  modelCalls: number;                   // rerun 必须为 0（LY-07）
  steps: { total: number; succeeded: number; failed: number; interrupted: number; skipped: number };
  budget: BudgetSnapshot;
  envFingerprint: EnvFingerprint;
  traceRef: { traceId: string; path: string };
  pendingSideEffects: PendingSideEffect[];
  errorCode?: string;
};
```

- `RunEvent` 为 §4.2 事件表的判别联合；公共字段 `runId`、`stepId`、`state`、`timestamp`、`errorCode?`、`durationMs?` 必须存在。
- `authorization.required` 事件必须带 `authId`，与 GUI 的授权卡及 `auth:respond` 幂等提交关联（§7.2）。
- `RunCheckpoint`、`PendingSideEffect`、`BudgetPolicy`、`BudgetSnapshot`、`CancelStepResult`、`Correction` 以 §4.3、§4.6、§4.7 为准，不在此复制。
- `RunReport` 是运行结束后的唯一摘要；GUI 卡片、CLI 输出与调度历史都读它，不各自拼装。

### 3.10 Device 契约

`DevicePort` 的方法、请求/响应类型、超时与错误码以 §6.1 为准。本章固定：

- `DevicePort` 只暴露截图、输入、窗口绑定、能力探测与取消；不暴露通用 Win32 操作。
- 输入结果三态 `sent` / `not_sent` / `unknown`；只有 `not_sent` 允许安全重试，`unknown` 按待确认副作用处理（§4.3、LY-15）。
- `EnvFingerprint` 与 `ProbeCacheKey` 的字段以 §6.4 为准；PID、窗口标题、`bindingId` 不进入缓存键。
- `probeTargets` 由 `GameProfile` 提供；设备层不内置游戏特定坐标（§3.5）。
- 只读窗口状态查询按 §2.10 登记为例外；实现不得扩展为通用窗口库。

### 3.11 Model 契约

`ModelProfile`、`ModelPort`、`DecisionPackage`、`AgentAction`、`ActOutput` 以 §4.8–§4.9 为准。本章固定：

- 只接 OpenAI 兼容 API；业务代码、事件、Trace、日志不出现厂商名、模型名与密钥（PRD §9.1、LY-16）。
- 结构化输出优先 `json_schema`，其次 `tool_call`；两者都不可用的档案不能进入探索（§4.8）。
- 解析失败只重试 1 次；重试计入 token 预算；仍失败终止为 `MODEL_PARSE_FAILED`（§4.8）。
- 模型原文只落 Trace，供审计与诊断；任何字段不得绕过护栏（§4.8）。

### 3.12 IPC 契约

`IpcRequest`、`IpcResult`、`RunEventBatch` 与通道清单以 §7.2 为准。本章固定：

- 命名 `lingyi:<domain>:<verb>`；domain 限于 `session`、`goal`、`run`、`candidate`、`auth`、`capability`、`budget`、`schedule`、`activity`、`asset`、`settings`。
- 请求与响应双向 Zod 校验；通道白名单在 preload 与主进程两层执行；清单外返回 `IPC_CHANNEL_UNKNOWN`。
- 事件只允许主进程 → 渲染进程；渲染进程不得通过事件回传命令。
- 错误只透传契约错误码与中文消息；堆栈、绝对路径、密钥、完整提示词不进入响应（NFR-06、LY-16）。

§7.2 的 24 个通道之外，§9 增加以下只读通道（首版）：

| 通道 | 请求 → 响应 | 用途 |
|---|---|---|
| `lingyi:asset:list` | `{ kind?: 'workflow' \| 'skill'; query?: string }` → `AssetSummary[]` | 次级入口的资产列表 |
| `lingyi:asset:get` | `{ assetId: string; version?: string }` → `AssetView` | 资产详情与版本 |
| `lingyi:asset:versions` | `{ assetId: string }` → `VersionSummary[]` | 版本与回滚入口 |
| `lingyi:settings:get` | `{}` → `SettingsView` | 非敏感设置（模型档案名称、预算默认值、语言） |

密钥永远不经 IPC；设置的写入与密钥录入在 G4 前单独设计，首版只读。

### 3.13 报告契约

```ts
type AcceptanceReport = {
  schemaVersion: 1;
  gate: 'G1' | 'G2' | 'G3' | 'G4';
  commit: string;
  lockfileSha256: ContentHash;
  nodeVersion: string;
  os: string;
  startedAt: string;
  endedAt: string;
  cases: Array<{ id: string; name: string; status: 'pass' | 'fail' | 'skip'; detail?: string; evidence?: string }>;
  verdict: 'pass' | 'fail';
};
```

`PilotReport` 以 §8.5 的定义为准。两类报告都写入 `artifacts/accept/<gate>/report.json` 与 `artifacts/pilot/report.json`，由 CI 与发布门读取；报告本身纳入 `schemaVersion` 管理。

### 3.14 错误码登记

**规则**

- 顶层码全大写、族前缀加下划线；模块间只传码，不传字符串字面量（§2.8）。
- `detail` 全小写 snake_case，只作细分与展示；控制流只允许按顶层码分支，`detail` 不得成为第二套状态机。
- 新码先登记、后使用；未登记的码在契约测试中失败。
- PRD 原文码保持原文，不改前缀。

**顶层码**

| 族 | 码 | 定义处 | 含义 |
|---|---|---|---|
| CONTRACT_ | `CONTRACT_VALIDATION_FAILED` | §3.16 | Zod 结构校验失败 |
| CONTRACT_ | `CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | §3.15 | `schemaVersion` 高于当前支持 |
| CONTRACT_ | `CONTRACT_PARAM_INVALID` | §5.3 | 参数绑定或类型非法 |
| MODEL_ | `MODEL_TOOL_NOT_ALLOWED` | §4.4 | 动作不在工具白名单 |
| MODEL_ | `MODEL_ACTION_INVALID` | §4.4 | 动作结构或坐标非法 |
| MODEL_ | `MODEL_PARSE_FAILED` | §4.8 | 结构化输出解析重试后仍失败 |
| MODEL_ | `MODEL_TIMEOUT` | §4.8 | 模型调用超时 |
| MODEL_ | `MODEL_AUTH_FAILED` | §4.8 | 鉴权失败 |
| MODEL_ | `MODEL_REQUEST_FAILED` | §4.8 | 网络或非 2xx |
| MODEL_ | `MODEL_CAPABILITY_UNSUPPORTED` | §4.8 | 档案能力不满足（如图片被忽略） |
| DEVICE_ | `DEVICE_WINDOW_LOST` | §4.4、§6.1 | 目标窗口丢失 |
| DEVICE_ | `DEVICE_WINDOW_NOT_FOUND` | §6.1 | 未找到匹配窗口 |
| DEVICE_ | `DEVICE_BINDING_MISMATCH` | §6.1 | 绑定与实际窗口不一致 |
| DEVICE_ | `DEVICE_MAA_LOAD_FAILED` | §6.1 | Maa 绑定或宿主加载失败 |
| DEVICE_ | `DEVICE_VERSION_UNANCHORED` | §6.6 | 读不到完整 Maa 版本 |
| DEVICE_ | `DEVICE_CAPTURE_FAILED` | §6.1 | 截图失败（黑帧、解码、最小化） |
| DEVICE_ | `DEVICE_GEOMETRY_UNSUPPORTED` | §6.1 | 比例、DPI 或帧尺寸不兼容 |
| DEVICE_ | `DEVICE_INPUT_UNAVAILABLE` | §6.1 | 输入方式不可用 |
| DEVICE_ | `DEVICE_FOREGROUND_NOT_ALLOWED` | §6.1 | 未获前台授权 |
| DEVICE_ | `DEVICE_COORDINATE_OUT_OF_BOUNDS` | §6.1 | 坐标越界 |
| DEVICE_ | `DEVICE_TIMEOUT` | §6.1 | 设备方法超时 |
| DEVICE_ | `DEVICE_CANCELLED` | §6.1 | 取消后拒绝新发送 |
| DEVICE_ | `DEVICE_PROBE_FAILED` | §6.1 | 探测流程失败 |
| — | `ENVIRONMENT_UNSUPPORTED` | PRD §7.3 | 环境不支持（detail：`capture_unavailable`、`input_not_accepted`、`window_mode_mismatch`） |
| WORKFLOW_ | `WORKFLOW_ASSERTION_FAILED` | §4.2 | 后置或终点断言失败 |
| WORKFLOW_ | `WORKFLOW_CHECKPOINT_MISMATCH` | §4.6 | checkpoint 与当前资产不匹配 |
| — | `CANDIDATE_INVALID` | PRD §6.4 | Candidate 不合法（detail：`progress_fields_missing`、`progress_config_invalid`） |
| SKILL_ | `SKILL_PACKAGE_INVALID` | §5.8 | 包结构、权限或资源非法 |
| SKILL_ | `SKILL_VERSION_CONFLICT` | §5.8 | 同版本不同内容 |
| RUN_ | `RUN_ALREADY_ACTIVE` | §4.3 | 同一窗口已有运行 |
| RUN_ | `RUN_RESUME_BLOCKED` | §4.3 | 待确认副作用未清除，拒绝恢复 |
| — | `AUTHORIZATION_REQUIRED` | PRD §10.1 | 危险动作缺授权（detail：`dangerous_step_unconfirmed`） |
| — | `BUDGET_EXCEEDED` | PRD §9.2 | 预算耗尽（detail：`step_budget_exceeded`、`model_budget_exceeded`、`duration_budget_exceeded`、`cost_budget_exceeded`） |
| STORE_ | `STORE_CHECKSUM_MISMATCH` | §4.6、§5.8 | 文件校验和不符 |
| STORE_ | `STORE_ATOMIC_WRITE_FAILED` | §9.3 | 临时文件或原子替换失败 |
| STORE_ | `STORE_VERSION_NOT_FOUND` | §9.2 | 请求的版本不存在 |
| SCHED_ | `SCHED_LOCK_CONFLICT` | §9.7 | 调度与运行锁冲突 |
| SCHED_ | `SCHED_MISSED_POLICY_REJECTED` | §9.7 | 错过任务策略拒绝执行 |
| IPC_ | `IPC_CHANNEL_UNKNOWN` | §7.2 | 通道不在白名单 |
| IPC_ | `IPC_PAYLOAD_INVALID` | §7.2 | 请求载荷校验失败 |
| IPC_ | `IPC_RESPONSE_INVALID` | §7.2 | 响应载荷校验失败 |
| IPC_ | `IPC_INTERNAL_ERROR` | §7.2 | 未分类内部错误 |

**detail 登记（节选，完整表在 `contracts/errors.ts`）**

| 顶层码 | detail | 含义 |
|---|---|---|
| `CANDIDATE_INVALID` | `progress_fields_missing` | `progressFields` 缺失、为空、含未知字段或与进展无交集 |
| `CANDIDATE_INVALID` | `progress_config_invalid` | `noProgressWindowSteps` 越界或配置非法 |
| `ENVIRONMENT_UNSUPPORTED` | `capture_unavailable` / `input_not_accepted` / `window_mode_mismatch` | 截图不可用 / 输入被拒 / 窗口模式不兼容 |
| `DEVICE_CAPTURE_FAILED` | `black_frame` / `decode_failed` / `minimized` | 截图失败细分 |
| `DEVICE_GEOMETRY_UNSUPPORTED` | `aspect_mismatch` / `dpi_virtualized` / `frame_size_changed` | 几何不兼容细分 |
| `MODEL_ACTION_INVALID` | `coordinate_out_of_bounds` / `anchor_not_found` | 坐标或锚点非法 |
| `MODEL_TOOL_NOT_ALLOWED` | `unknown_tool` | 动作类型未登记 |
| `AUTHORIZATION_REQUIRED` | `dangerous_step_unconfirmed` | 危险步骤未逐项确认 |

### 3.15 schemaVersion 与迁移

| 持久化对象 | 当前版本 | 迁移策略 |
|---|---:|---|
| Workflow | 1 | 旧版本有迁移器则迁移；`progressFields` 不合格只生成只读迁移审查卡（§5.4） |
| Trace | 1 | 只追加；旧版本只读；不迁移、不改写 |
| SkillManifest / SkillPackage | 1 | 旧包重新导入并生成待审查记录，不自动发布（§5.8） |
| Candidate | 1 | 未发布候选可直接拒绝；已发布版本按资产迁移 |
| RunCheckpoint | 1 | 不匹配则拒绝恢复（`WORKFLOW_CHECKPOINT_MISMATCH`） |
| ProbeCacheRecord | 1 | 版本不符即视为未命中，重新探测（§6.4） |
| EnvFingerprint | 1 | 不一致即触发重新探测（§4.6） |
| GameProfile | 1 | 旧档案只读；补齐 `probeTargets` 前不得探测 |
| RunReport / AcceptanceReport / PilotReport | 1 | 只读；读取方按版本拒绝未知字段 |

规则：

- 读取：版本等于当前 → 正常；低于当前 → 有迁移器则迁移并写新版本，无迁移器则只读或拒绝；高于当前 → `CONTRACT_SCHEMA_VERSION_UNSUPPORTED`。
- 写入：永远写当前版本；不得写出低版本对象。
- 迁移必须幂等、可重跑、失败不破坏原文件（§9.3）。
- 迁移不静默补业务字段；`progressFields` 一类语义字段只能由用户确认（§5.4）。

**规范化与内容哈希**（供 `executableHash`、版本身份使用）：

- 键按字典序排序；UTF-8、无 BOM、`\n` 换行；省略 `undefined`，保留 `null`。
- 坐标保留 4 位小数；时长按 100ms 量化；阈值保留 2 位小数（估算，G2 校准）。
- 哈希排除评审元数据（`candidateId`、`createdAt`、`badges`），只覆盖可执行负载；具体排除清单由 §5.6 固定。

### 3.16 校验层次与拒绝规则

| 层 | 时机 | 内容 | 失败结果 |
|---|---|---|---|
| 结构 | 每次跨边界 | Zod：字段、类型、枚举、范围 | `CONTRACT_VALIDATION_FAILED` 或具体码 |
| 语义 | 发布前、导入时 | §5.1、§5.4、§5.8 的跨字段规则 | `CANDIDATE_INVALID` / `SKILL_PACKAGE_INVALID` |
| 运行时 | 每次输入前 | 护栏五项（§4.4） | 对应拒绝码，不发送输入 |

- 三层都不得“修正后继续”：结构失败不猜默认值，语义失败不自动补字段，护栏失败不降级发送。
- 未知字段默认拒绝；模型原文等第三方载荷可 `passthrough`，但只能落 Trace，不进入业务分支。
- 校验失败的原始载荷可写入诊断目录，供排查；不得写入已发布资产。

### 3.17 验收映射

| 需求 | 契约落点 | 验收 |
|---|---|---|
| LY-05 编译等价 | `executableHash`、规范化规则（§3.15） | `accept:compile` 两次编译哈希一致 |
| LY-10 版本与回滚 | 版本指针、不可变文件、`PublishedRef` | 发布后回滚测试；旧版本哈希不变 |
| LY-14 导入导出 | `SkillPackage`、`CHECKS.json`、迁移徽标 | 导入校验失败不写入；旧包只读审查 |
| LY-16 密钥保护 | 错误与日志字段、IPC 响应约束 | 日志/Trace/资产/IPC 扫描无密钥 |
| LY-22 无进展 | `progressFields`、`noProgressWindowSteps`、`progress_config_invalid` | 单字段/多字段注入；迁移不合格拒绝 |
| NFR-01 strict | Zod 类型推断、严格模式 | `typecheck` 与契约测试 |
| NFR-04 原子写 | §9.3 的提交协议 | 崩溃注入后旧版本可用 |
| NFR-05 版本与迁移 | §3.15 版本表 | 高版本拒绝、旧版迁移/只读用例 |

### 3.18 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | `backoff` 默认 500 / ×2 / 8000ms | 重试节奏与失败恢复 | 采用；G1 校准后回填 | 技能编译器 + Agent工程师 |
| 2 | 控制步骤（`branch`/`repeat`/`checkpoint`/`abort`）断言可为空，与 PRD §6 字面要求存在解释空间 | IR 结构校验 | 按 §5.1 矩阵：`click`/`key` 前后置必填，`assert`/`waitFor` 后置必填，控制步骤可空 | 产品（MausBot），补入 PRD 修订 |
| 3 | `progressFields` 数量上限 | 账本与审查卡呈现 | PRD 只要求非空；建议 ≤8（估算） | 产品 + MausBot |
| 4 | `taskGoalType` 固定枚举 | 相关性硬过滤与审计 | G0 选参考任务时确定；未声明按通用处理 | 产品，G0 前 |
| 5 | Skill 正文长度上限 | 上下文预算与进化清理 | 16 KB（估算，待校准） | 产品 + MausBot |
| 6 | 规范化精度（坐标 4 位、时长 100ms、阈值 2 位） | 编译等价判定 | 采用；G2 用 Golden Trace 校准 | 技能编译器 + MausBot |
| 7 | 设置写入与密钥录入的 IPC 设计 | G4 前的配置体验 | 首版只读；密钥只经主进程凭据存储，不经 IPC | MausBot + UI设计师，G4 前 |
| 8 | `GameProfile` 存放位置与版本策略 | 档案迁移与导入导出 | 作为本地资产存 `assets/profiles/<id>/<version>.json`，随版本不可变 | MausBot，G0 |
