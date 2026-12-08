## 5. Workflow IR、编译与 Skill

依据：`docs/PRD.md` v2.8（唯一需求来源，下称 PRD）与 `docs/trd/00-CONTRACT.md`（下称契约）。本章定义 Workflow IR、断言与锚点、参数、Trace、编译流水线、Candidate 审查、Skill 包与注册表、相关性选择与自进化，不含实现。

与 04 章的分工：04 定义 Agent Loop 如何消费 Workflow 与 Trace；本章定义这些资产的结构、生成、验证与版本。Workflow 是声明式配置，不是脚本；不允许包含任意代码、Shell 命令或网络请求（PRD §1.1、§6）。

### 5.1 Workflow IR 完整 schema

首版 `schemaVersion: 1`。跨模块类型由 `contracts` 模块以 Zod 定义并在所有写入点校验（PRD §5、契约 §6）；以下类型签名表达字段与约束，最终 Zod schema 由 03 章统一落地。

```ts
type Workflow = {
  schemaVersion: 1;
  id: string;                        // 稳定资产标识，发布后不变
  version: string;                   // SemVer，已发布版本内容不可覆盖（5.8）
  name: string;
  compatibility: Compatibility;
  params: ParamDefinition[];
  steps: WorkflowStep[];             // 非空
  entryAssertions: Assertion[];      // 非空，运行前只读预检
  goalAssertions: Assertion[];       // 非空，终点断言，唯一成功判据
  progressFields: string[];          // 非空、必须是账本已知字段且与任务进展相关（5.4）
  noProgressWindowSteps: number;     // 3–20，默认 5（PRD §6）
};

type Compatibility = {
  platform: 'windows';
  gameProfileId: string;
  windowMode: ('windowed' | 'borderless')[];          // 至少一项（PRD §0）
  referenceClientArea: { width: number; height: number };
  aspectRatio: string;                                // 如 "16:9"
  dpi: number;
  locale: string;                                     // 游戏语言 + OCR 语言
  screenshotSpace: { width: number; height: number }; // 模板/ROI 与阈值标定所用截图空间（设备章）
  resolutionRange?: { minWidth: number; maxWidth: number; minHeight: number; maxHeight: number };
  gameVersionRange?: string;
};

type WorkflowStep = {
  stepId: string;                    // 全 Workflow 树唯一（含嵌套）
  name: string;
  action: WorkflowAction;
  preconditions: Assertion[];
  postconditions: Assertion[];
  ledgerWrites: string[];            // readOnly 步骤必须为空（PRD §6.4）
  timeoutMs: number;                 // > 0：执行后在等后置断言的总上限
  maxRetries: number;                // ≥ 0
  backoff: BackoffPolicy;
  sideEffect: SideEffectLevel;
  unattendedAllowed: boolean;
  onFailure: 'retry' | 'branch' | 'skip' | 'stop';   // 默认 stop（PRD §6）
  failureHandler?: WorkflowStep[];   // 仅 onFailure='branch' 时必填，见下方约束
};

type BackoffPolicy = { baseMs: number; factor: number; maxMs: number }; // 默认 500 / ×2 / 8000（估算，对齐 04 章待决 2）
type SideEffectLevel = 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
```

**字段约束**

| 字段 | 约束 | 依据 |
|---|---|---|
| `schemaVersion` | 整数且等于 1；高于 1 直接拒绝（`CONTRACT_SCHEMA_VERSION_UNSUPPORTED`）；缺失按旧包进入 5.4 只读迁移审查 | PRD §6.4、附录 A |
| `id` / `name` | 非空；`id` 导入后不随来源改名 | 契约 §6 |
| `version` | SemVer；同一 `id@version` 已发布后不得改写内容（5.8） | LY-10 |
| `compatibility` | `windowMode` 非空；锚点与断言阈值必须在该兼容范围内标定；不匹配时在产生副作用前停止或降级为只读预检 | PRD §6.1 |
| `steps` | 非空；嵌套仅在 `branch.cases[].steps` 与 `repeat.body` 中允许 | PRD §6 |
| `entryAssertions` | 非空；失败则本次运行不产生任何输入 | PRD §4.2、§6 |
| `goalAssertions` | 非空；模型自报完成、接口成功、点击已发送都不算成功 | PRD §12.1 |
| `progressFields` | 非空、账本已知字段、与任务进展相关；校验与迁移见 5.4 | PRD §6.4、LY-22 |
| `noProgressWindowSteps` | 3–20，默认 5；缺失或越界返回 `CANDIDATE_INVALID` / `progress_config_invalid` | PRD §6、§6.4 |
| `timeoutMs` | 每个步骤必填且 > 0（PRD 硬规则）；纯控制步骤也被该字段约束 | PRD §6 |
| `maxRetries` | ≥ 0；`onFailure='retry'` 时须 > 0 | PRD §6 |
| `backoff` | `baseMs>0`、`factor≥1`、`maxMs≥baseMs` | 04 §4.5、§4.12 |
| `unattendedAllowed` | `dangerous` 步骤必须为 `false`；Workflow 可无人值守当且仅当全部步骤为 `true` 且不含 `dangerous` 步骤 | PRD §10.1、§11.2 |
| `onFailure` | 默认 `stop`；`skip` 仅允许 `readOnly` / `reversible`；`branch` 必须提供 `failureHandler` | PRD §6 |

> `progressFields` 只要求非空（PRD §6.4）；PRD 的 3–20 范围约束作用于 `noProgressWindowSteps`。若需要给 `progressFields` 设上限，列入 5.12 待决。

**8 种步骤动作**

```ts
type WorkflowAction =
  | { kind: 'assert' }                                             // 检查界面状态，不产生输入
  | { kind: 'click'; target: TargetAnchor }
  | { kind: 'key'; keys: string[] }                                // 白名单按键或组合键
  | { kind: 'waitFor'; pollIntervalMs: number }                    // 等待后置断言成立或 timeoutMs 到期
  | { kind: 'branch'; cases: BranchCase[]; defaultCaseId?: string }
  | { kind: 'repeat'; maxIterations: number; body: WorkflowStep[] }
  | { kind: 'checkpoint'; label: string }
  | { kind: 'abort'; reasonCode: string; message: string };

type BranchCase = { caseId: string; when: Assertion[]; steps: WorkflowStep[] };
```

| 步骤 | 必填字段与约束 | 前置断言 | 后置断言 | 副作用上限 |
|---|---|---|---|---|
| `assert` | 无动作参数；检查内容即后置断言 | 可选 | 必填 | `readOnly` |
| `click` | `target` 按 5.2 解析 | 必填（锚点可见性/界面状态） | 必填（状态变化） | `dangerous`（按目标裁定） |
| `key` | `keys` 属于按键白名单，非空 | 必填（界面状态） | 必填 | `dangerous`（按动作裁定） |
| `waitFor` | `pollIntervalMs > 0`（默认 250ms，估算，待实测） | 可选 | 必填（等待条件） | `readOnly` |
| `branch` | `cases` 非空；`caseId` 分支内唯一；按声明顺序求值，`when` 全真即进入；无匹配且无 `defaultCaseId` 则按 `onFailure` 处理 | 可选 | 可空（由选中分支的首步承接） | 子树最大等级 |
| `repeat` | `maxIterations ≥ 1`；`body` 非空；禁止无界循环；体内 `abort`/`stop` 立即向外传播 | 可选 | 可空（由末次迭代承接） | 子树最大等级 |
| `checkpoint` | `label` 非空；写入恢复点（04 §4.6） | 可选 | 可空 | `readOnly` |
| `abort` | `reasonCode` 属于受控枚举，`message` 非空；以明确原因安全停止 | 可选 | 可空 | `readOnly` |

**通用规则**

- **断言必填矩阵**按上表执行。PRD §6 要求每步含前置与后置断言；`branch` / `repeat` / `checkpoint` / `abort` 四个控制步骤可由子步骤或终止语义承接，属于本章显式解释，列入 5.12 待决 1。
- **执行类步骤（`click` / `key`）的后置断言不得为空**：接口返回成功、点击已发送都不算步骤成功（PRD §5.1-5、§12.1）。
- **容器约束**：`branch` / `repeat` 的 `ledgerWrites` 必须为空，账本写入只发生在叶子步骤；容器的 `sideEffect` 不得低于子树最大等级；容器的 `unattendedAllowed` 不得为 `true` 而存在 `false` 的后代。
- **失败处理步骤**：`failureHandler` 只允许 `readOnly` / `reversible` 步骤，用于诊断与安全回退，防止失败恢复路径引入新的不可逆副作用；步数上限列入 5.12 待决。
- **`stepId`** 由编译器确定性生成（段序号 + 动作摘要），不含语义承诺；导入包不得依赖其含义；重复或缺失即 `CANDIDATE_INVALID`。
- **三层校验**：写入/发布时做结构校验（Zod）；发布前做语义校验（本节 + 5.4）；运行时在执行前做护栏校验（04 §4.4）。任一层失败不得静默降级（契约 §6）。
- **Workflow 的无人值守资格**是派生属性，不是独立字段：调度器与运行入口按步骤聚合判定（PRD §11.2）。

### 5.2 断言与锚点契约

**区域（ROI）**：所有几何量使用 0–1 归一化、相对游戏客户区的 `Region`，绝对屏幕坐标禁止作为定位依据（PRD §6.1）。

```ts
type Region = { x: number; y: number; w: number; h: number }; // 四项均为 0–1

type DiagnosticCapture = 'full_frame' | 'region_crop' | 'ocr_dump' | 'ledger_snapshot';

type Assertion =
  | { kind: 'template'; templateId: string; region: Region; threshold: number; timeoutMs?: number; ledgerField?: string; onFailCapture?: DiagnosticCapture[] }
  | { kind: 'ocr'; mode: 'contains' | 'equals' | 'regex'; text: string; region: Region; threshold?: number; timeoutMs?: number; ledgerField?: string; onFailCapture?: DiagnosticCapture[] }
  | { kind: 'pixel'; mode: 'ratio' | 'point'; color: string; region: Region; ratio?: number; point?: { x: number; y: number }; timeoutMs?: number; ledgerField?: string; onFailCapture?: DiagnosticCapture[] }
  | { kind: 'element'; state: 'appears' | 'disappears'; target: TargetAnchor; region?: Region; timeoutMs?: number; ledgerField?: string; onFailCapture?: DiagnosticCapture[] }
  | { kind: 'all' | 'any'; of: Assertion[]; region?: Region; timeoutMs?: number }
  | { kind: 'not'; of: Assertion; region?: Region; timeoutMs?: number };

type TargetAnchor =
  | { strategy: 'template'; templateId: string; region: Region; offset?: { dx: number; dy: number }; threshold: number }
  | { strategy: 'ocr'; text: string; mode: 'contains' | 'equals' | 'regex'; region: Region; offset?: { dx: number; dy: number }; threshold?: number }
  | { strategy: 'normalized'; x: number; y: number }                                  // 0–1，相对客户区
  | { strategy: 'fixed'; x: number; y: number; reviewRef: string };                    // 仅经用户审查的固定坐标回退
```

**断言类型**（PRD §6.2）：

| 类型 | 字段与语义 | 约束 |
|---|---|---|
| `template` | `templateId` 指向 Workflow 依赖中的模板资源；`threshold` 为最小置信度 | 模板资源、阈值、参考截图空间随包校验（PRD §6.2） |
| `ocr` | `contains` / `equals` / `regex`；`text` 为匹配文本；`threshold` 为可选的识别置信度下限 | OCR 语言包属于依赖；`regex` 仅允许受限子集，评估超时即判失败（待实测） |
| `pixel` | `ratio`：区域内目标颜色像素比例 ≥ `ratio`；`point`：指定点颜色匹配 | 用于状态色，不替代文本/模板断言的语义判断 |
| `element` | 元素 `appears` / `disappears`，元素用 `TargetAnchor` 描述 | 等待上限由 `timeoutMs` 或步骤 `timeoutMs` 决定 |
| `all` / `any` / `not` | 组合断言 | 组合节点的 `region` 编译期规范化为子节点包围盒，运行时不推断 |

**规则**

- **叶子断言必须带 `region`**；组合节点可省 `region`，但编译产物中必须已规范化，运行时不做几何推断。
- **每条断言必须记录搜索区域、阈值、超时与失败诊断字段**（PRD §6.2）：`region`、`threshold`、`timeoutMs`、`onFailCapture` 共同构成失败诊断输入。
- **`ledgerField` 可选**：声明该断言结果写入哪个状态账本字段；字段必须存在于账本契约。5.4 的进展关联校验只使用 `goalAssertions[].ledgerField` 与副作用步骤的 `ledgerWrites`/断言 `ledgerField`。
- **锚点解析顺序**（PRD §6.1）：① 模板或 OCR 锚点 + 相对偏移 → ② 归一化坐标 → ③ 经用户审查的固定坐标。`fixed` 锚点必须携带 `reviewRef`（审查记录），编译器不得静默产出未审查的固定坐标。
- **参考基准统一在 `compatibility` 声明**（参考客户端尺寸、DPI、语言、截图空间），每个锚点另带自己的搜索区域、模板资源与阈值，避免逐锚点重复环境字段。
- **兼容性门禁**：分辨率或语言超出兼容范围时，运行时必须在产生副作用前停止或降级为只读预检（PRD §6.1）。跨分辨率容差与跨 aspect 行为列入 5.12 待决。
- **正则安全**：`regex` 模式只允许线性时间安全的子集；评估设超时，超时与编译失败同等处理（判定失败并记录诊断）。具体子集与超时值待实测。

### 5.3 参数与变量

参数只能使用声明过的类型（PRD §6.3）；运行时变量只能由断言结果、计数器和参数产生，不允许任意表达式求值。

```ts
type ParamDefinition = {
  key: string;
  type: 'string' | 'integer' | 'boolean' | 'enum' | 'duration';
  required: boolean;
  default?: string | number | boolean;
  range?: { min?: number; max?: number };   // integer / duration
  enumValues?: string[];                    // enum
  description?: string;
};

type ParamValues = Record<string, string | number | boolean>;
```

| 类型 | 校验 |
|---|---|
| `string` | 长度与空值按 `required`；不允许承载密码、令牌等密钥（PRD §10.3） |
| `integer` | 整数；`range.min/max` 闭区间 |
| `boolean` | 布尔值 |
| `enum` | 必须属于 `enumValues` |
| `duration` | 非负整数毫秒；`range` 约束上下限 |

**默认值与覆盖优先级**

1. 运行请求（GUI / CLI / 调度共用 `RunRequest.params`）显式传入的值；
2. `ParamDefinition.default`；
3. `required=true` 且无默认值的参数缺失 → 运行开始前拒绝，返回 `CONTRACT_PARAM_INVALID`，不产生任何输入。

类型校验在 Candidate 发布前与运行开始时各做一次；运行中参数不可变。

**变量作用域**

- 只存在三类变量：参数值、具名断言结果（最近一次求值）、`repeat` 迭代计数器。
- 变量引用仅允许出现在白名单位置，以 `{ "$param": "<key>" }` 形式绑定：`ocr.text`、`repeat.maxIterations`、`abort.message`、步骤 `timeoutMs`（仅 `duration` 参数）。其他字段禁止插值。
- 不允许字符串拼接、算术表达式、脚本或环境变量读取。模型输出与 Skill 正文都不能定义变量。
- 参数与变量值进入 Trace 前须过敏感字段检查；密钥类值不得进入资产、Trace 或日志（PRD §10.3、LY-16）。

### 5.4 `progressFields` 校验与迁移

`progressFields` 是已发布 Workflow 的必填非空声明，列出参与无进展检测的状态账本字段名（PRD §5.1、§6、§6.4）。运行时只看这些字段；`waitFor`、加载等待与 `interrupted` 步骤不计入无进展步数（04 §4.5）。

**校验规则**

```ts
type ProgressValidation =
  | { ok: true; progressFields: string[]; noProgressWindowSteps: number }
  | { ok: false; code: 'CANDIDATE_INVALID';
      detail: 'progress_fields_missing' | 'progress_config_invalid';
      subReason?: 'missing' | 'empty' | 'unknown_field' | 'unrelated' };
```

| 情况 | 返回 | 子原因 | 处置 |
|---|---|---|---|
| 字段缺失（旧资产/旧包） | `CANDIDATE_INVALID` / `progress_fields_missing` | `missing` | 只读迁移审查，不发布、不运行、不调度 |
| 为空数组 | 同上 | `empty` | 同上 |
| 含账本契约中不存在的字段 | 同上 | `unknown_field` | 同上 |
| 与任务进展无关联（见下） | 同上 | `unrelated` | 同上 |
| `noProgressWindowSteps` 缺失或不在 3–20 | `CANDIDATE_INVALID` / `progress_config_invalid` | — | 同上 |
| `schemaVersion` 高于当前支持 | `CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | — | 直接拒绝，不猜测迁移 |
| `schemaVersion` 缺失 | 按旧包处理 | `missing` | 同一只读审查流程 |

**关联校验（可计算）**（PRD §6.4）：

- 目标字段集 `T = { a.ledgerField | a ∈ goalAssertions, a.ledgerField 存在 }`；
- 副作用字段集 `S = ⋃ { step.ledgerWrites ∪ step.preconditions[].ledgerField ∪ step.postconditions[].ledgerField | step.sideEffect ≠ "readOnly" }`；
- 旧资产缺少 `ledgerWrites` 时按空数组处理；
- `readOnly` 步骤的 `ledgerWrites` 必须为空；
- 通过条件：`progressFields ∩ (T ∪ S) ≠ ∅`。仅声明当前页面、时钟、动画状态等与目标和副作用无关的字段不通过。

**建议字段生成**（编译器，PRD §5.1、§6.4）：候选按证据强度排序，并附证据计数进入审查卡：

1. `goalAssertions[].ledgerField`（目标直接相关，最强）；
2. 副作用步骤的 `ledgerWrites` 及其前置/后置断言的 `ledgerField`；
3. Trace 中变化频率高的账本字段（按值发生变化的次数排序，要求跨至少 2 个步骤出现）；
4. 当前观察中出现的页面类字段。

建议只是建议：用户必须在 Candidate 审查卡中确认或修改后才能发布。编译器无法给出建议且用户未选择时，按上表拒绝；不得静默补字段。

**旧资产与导入迁移**（PRD §4.4、§6.4）：

- 导入旧包只生成**只读迁移审查卡**，不写入已发布资产，不修改导入原件；审查卡展示资产标识、版本、拒绝子原因、建议字段及证据来源。
- 本地已发布旧资产在升级检查中被发现不合格时，标记为待迁移并转为只读：保留查看、导出与回滚，禁用运行与调度。
- 用户确认或修改后生成**新的 Candidate**，经正常验证后发布为新版本；不覆盖旧版本、不静默补字段。
- 没有可用 Trace 或编译器无法建议时，用户只能从状态账本契约中手动选择，或重新录制、重新编译。

**已发布 Workflow 的升级检查**纳入 `AssetStore` 打开资产时的校验路径；`noProgressWindowSteps` 与 `progressFields` 任一不合格都会使运行与调度被禁用（LY-22）。

### 5.5 Trace 契约

Trace 是一次运行或录制的完整证据，只追加、不改写（PRD §1.1、§7.1）。帧以文件存储，Trace 只保存引用与校验和；截图引用内容寻址，同一帧只存一份。

```ts
type Trace = {
  schemaVersion: 1;
  traceId: string;
  source: 'exploration' | 'recording' | 'replay' | 'probe';
  gameProfileId: string;
  goal?: { text: string; taskGoalType: string; goalAssertions: Assertion[] };
  env: EnvFingerprint;               // 客户区、DPI、窗口模式、输入模式、截图空间、框架完整版本（06 章定字段）
  startedAt: string;
  endedAt?: string;
  result: 'success' | 'failure' | 'aborted' | 'budget_exhausted' | 'incomplete';
  steps: TraceStep[];
  modelCalls: ModelCallRecord[];     // 录制时为空
  userMarks: UserMark[];
  retention: { pinned: boolean };    // 默认保留最近 20 次完整 Trace（PRD §7.1）
};

type TraceStep = {
  seq: number;
  workflowStepId?: string;           // 复跑时关联 Workflow.stepId
  startedAt: string;
  durationMs: number;
  beforeFrame: FrameRef;
  afterFrame?: FrameRef;
  action: RecordedAction;
  assertionResults: AssertionResult[];
  ledgerDiff?: Record<string, { from: unknown; to: unknown }>; // 供 5.4 建议与诊断
  status: 'success' | 'failed' | 'interrupted' | 'skipped';
  modelTextRef?: string;             // 模型原文引用，仅探索
};

type FrameRef = {
  sha256: string;                    // 内容寻址键
  relPath: string;                   // 资产库路径（09 章）
  width: number;
  height: number;
  space: 'screenshot';               // 截图空间，非屏幕坐标
  kind: 'full' | 'crop';
  region?: Region;
  capturedAt: string;
};

type RecordedAction = {
  kind: 'tap' | 'key' | 'wait' | 'queryState' | 'screenshot' | 'fetchEvidence' | 'done';
  target?: { strategy: 'normalized' | 'template' | 'ocr'; x?: number; y?: number; templateId?: string; text?: string; region?: Region };
  keys?: string[];
  until?: Assertion[];
  sideEffect: SideEffectLevel;
  reason?: string;                   // 模型一句理由，仅探索
};

type ModelCallRecord = { callId: string; purpose: 'act' | 'summarize' | 'repair' | 'evolve'; usage: { inputTokens: number; outputTokens: number }; cost?: number | null; at: string };
type UserMark = { seq: number; mark: 'success' | 'failure' | 'dangerous'; note?: string };
```

**一次运行与一次录制的差异**（PRD §7.1）：

| 维度 | 探索运行 | 人工录制 |
|---|---|---|
| 决策者 | 模型 | 人 |
| `steps[].action.reason` / `modelTextRef` | 有 | 无 |
| `modelCalls` | 有（含工具调用、token、费用估算） | 空数组 |
| `goal` | 探索目标与终点断言 | 需要用户标记成功并附终点断言，否则编译时 `goal_not_verified` |
| `userMarks` | 用户可标成功/失败/危险步骤 | 同一机制，危险步骤必须标注 |
| 编译器消费 | 是（5.6） | 是（5.6） |
| 复跑 Trace | 只用于运行报告、统计与 Canary，不参与编译 | 同左 |

**其他规则**

- 截图以内容哈希去重；Trace 文件只存 `FrameRef` 与 `AssertionResult`，不得内嵌图片数据。
- 用户固定保留的 Trace 不受 20 次滚动清理影响；用户可立即删除（PRD §7.1）。
- Trace 为证据、日志为运维记录，两者分离（契约 §8）；Trace 不记录密钥（NFR-06、LY-16）。

### 5.6 编译流水线

编译器按“确定性规则先行、模型辅助标注”的顺序工作（PRD §7.2），是一个带拒绝码的纯函数：

```ts
interface Compiler {
  compile(trace: Trace, opts: CompileOptions): CompileResult;
}

type CompileOptions = {
  compilerVersion: string;          // 等价判定的作用域之一
  assist: 'off' | 'annotations_only'; // 模型只允许产出展示名称/断言建议标注，不进入可执行字段
};

type CompileResult =
  | { ok: true; candidate: WorkflowCandidate; report: CompileReport }
  | { ok: false; code: RejectionCode; detail: string; report: CompileReport };
```

**流水线步骤**（PRD §7.2）：

1. **稳定界面状态切分**：以帧哈希与断言/账本签名为边界，合并连续无变化或仅动画变化的截图；选取以 `goalAssertions` 成立收尾的段；有多段成功路径时取最后一次成功段。
2. **等待与重复截图合并**：连续等待合并为一个 `waitFor`；重复截图只保留状态变化点；合并规则必须确定性。
3. **锚点生成**：为每个动作生成模板/OCR 锚点 + 相对偏移，或归一化坐标；无法相对化（只有绝对坐标）→ `CANDIDATE_INVALID` / `anchor_not_found`。
4. **断言候选生成**：动作前后帧对比生成前置与后置断言候选；`click` / `key` 必须有非空后置断言；候选阈值与区域写入 Workflow。
5. **分支与不确定步骤识别**：识别弹窗、加载、重试与可选步骤，生成有限 `branch`；无法判定的步骤标记为不确定项进入审查，不静默编造。
6. **副作用标注与输出**：标注四级副作用与 `unattendedAllowed`；输出 Candidate、编译报告与拒绝码。`dangerous` 步骤缺授权语义时按 5.7 审查处理。

**动作映射**（探索/录制 → Workflow）：

| Trace 动作 | Workflow 步骤 |
|---|---|
| `tap` | `click`（锚点按 5.2 解析） |
| `key` | `key` |
| `wait` | `waitFor` |
| `queryState` / `screenshot` / `fetchEvidence` | `assert` 或 `checkpoint`（只读） |
| `done` | 不生成步骤；终点由 `goalAssertions` 判定 |
| 人工危险操作 | 对应步骤 + 用户标记的 `dangerous` 副作用 |

**同一 Trace 两次编译等价的判定口径**（PRD §7.2、LY-05）：

- **规范化**：坐标保留 4 位小数，时长按 100ms 量化，阈值保留 2 位小数（估算）；对象键排序、数组顺序固定；剔除时间戳、模型原文、费用与展示名称。
- **确定性标识**：`stepId` 由“段序号 + 动作摘要”生成；`candidateId` 由 `traceId + compilerVersion + executableHash` 派生；同一输入重复编译对资产库幂等。
- **可执行哈希**：`executableHash = sha256(canonical JSON of 可执行字段)`。两次编译等价当且仅当 `executableHash` 相同。
- **模型辅助标注隔离**：`assist='annotations_only'` 时，模型产出的名称与说明存入 `annotations[]` 并带来源，不参与 `executableHash`；可执行部分必须与 `assist='off'` 的编译结果一致。模型建议不得绕过结构校验与用户审查（PRD §7.2 末段）。
- **测试钩子**：`npm run accept:compile` 对同一 Golden Trace 编译两次并断言哈希相同；对篡改过的 Trace 断言哈希变化或返回拒绝码。

**拒绝码全表**（PRD §7.3；首版只有 5 个顶层码，细分原因在 `detail`）：

| 拒绝码 | 含义 | `detail`（PRD 原文 + 本章补充） | 处置 |
|---|---|---|---|
| `TRACE_INSUFFICIENT` | Trace 不足以生成可验证步骤 | `incomplete`、`goal_not_verified`、`state_not_repeatable`；本章补充：`action_unstructured`、`no_success_segment`、`ambiguous_segment` | 保留 Trace 与编译报告；不生成 Candidate；提示重新录制或重新探索 |
| `CANDIDATE_INVALID` | Candidate 结构或断言不合法 | `anchor_not_found`、`assertion_ambiguous`、`edit_budget_exceeded`、`rejected_direction_repeat`、`progress_fields_missing`、`progress_config_invalid`；本章补充：`region_missing`、`postcondition_missing`、`duplicate_step_id`、`container_constraint_violation`、`variable_unbound`、`evidence_ref_missing` | 保留 Candidate 为已拒绝并记录原因；Trace 不删除；修正后新 Candidate |
| `AUTHORIZATION_REQUIRED` | 危险动作缺用户授权 | `dangerous_step_unconfirmed` | 进入危险动作确认卡；未授权不得发布或运行（PRD §10.1） |
| `ENVIRONMENT_UNSUPPORTED` | 环境不满足运行条件 | `capture_unavailable`、`input_not_accepted`、`window_mode_mismatch` | 按 8.2 降级或停止；不得把不可用环境写成可运行资产 |
| `BUDGET_EXCEEDED` | 模型或探索预算耗尽 | `model_budget_exceeded`、`step_budget_exceeded` | 进入 `BudgetExhausted`；Trace 必须完整保留（LY-04） |

`progress_fields_missing` 的子原因 `missing` / `empty` / `unknown_field` / `unrelated` 写入诊断与审查卡，但不新增顶层码（PRD §6.4）。本章补充的 `detail` 值合稿时在契约 §7 登记；顶层码不扩。

### 5.7 Candidate 与审查

Candidate 是编译、修复、进化、迁移的共同产出形态；所有模型补丁只能进入 Candidate，不能直接发布（PRD §1.2、§5.1）。

```ts
type WorkflowCandidate = {
  schemaVersion: 1;
  candidateId: string;
  kind: 'workflow' | 'skill';
  origin: 'compile' | 'repair' | 'evolution' | 'migration';
  baseRef?: { id: string; version: string; contentHash: string };  // 修订/修复的基准版本
  proposed: unknown;                 // Workflow 或 Skill 包负载，按 kind 校验
  diff: JsonPatchOp[];               // RFC 6902，路径限定在负载白名单子树
  evidence: EvidenceRef[];           // Trace 步骤、帧、用户反馈
  compileReport?: CompileReport;
  validation?: { runs: number; passRate: number; performedAt?: string };
  uncertainty: UncertaintyFlag[];    // 不确定步骤、回退锚点、歧义断言
  canary?: CanaryResult;             // 仅 Skill
  badges: ReviewBadge[];
  status: 'draft' | 'verifying' | 'ready_for_review' | 'published' | 'rejected';
  createdAt: string;
};

type EvidenceRef = { traceId?: string; stepId?: string; seq?: number; frameSha256?: string; feedbackId?: string };
type UncertaintyFlag = { stepId: string; kind: 'fallback_anchor' | 'ambiguous_assertion' | 'optional_step' | 'dynamic_value'; note: string };
type ReviewBadge = 'not_golden_validated' | 'canary_insufficient' | 'canary_insufficient_with_overlap' | 'migration_read_only';
```

**审查卡**（Candidate schema + 证据包，PRD §11.1）：

- 展示步骤、断言、副作用等级、`progressFields`、危险动作、与基准版本的 diff、证据引用与不确定项；
- **必须显示“此候选未经 Golden 评测集验证”**（PRD §9.4-5）；Skill Canary 为“证据不足且存在重叠”时，单独显示该警告，不得只显示普通“证据不足”；
- 迁移审查卡固定只读：不可发布、不可运行、不可调度，只可查看、导出与回滚（5.4）；
- 发布/拒绝必须由用户确认，发布生成新版本；拒绝写入拒绝历史（Skill 用于 5.10 的相似度拦截）。

**验证与发布**：Candidate 必须通过 5.6 的结构与语义校验；发布前验证次数与通过率按 08 章发布门执行（旧 `docs/SKILL.md` 的“回放 ≥3 次、pass_rate 1.0”作为历史参考，不直接作为本章数字）。验证失败保留旧版本继续可用，Candidate 标为已拒绝（PRD §4.3）。

**diff 约束**：路径不得指向 `permissions`、`version`、`schemaVersion` 等元数据字段；企图扩大权限的 diff 直接 `CANDIDATE_INVALID`（PRD §9.4-2）。

### 5.8 Skill 包与注册表

Skill 是模型读取的文本资产：`SKILL.md` 正文 + 清单 + 可选静态资源；首版权限固定为只读文本，不执行包内脚本（PRD §1.1、§9.3）。

**包结构**（Agent Skills 风格，清单为唯一权威）：

```text
<skill-id>/
  manifest.json      # SkillManifest
  SKILL.md           # 正文；YAML frontmatter 若存在仅供展示，冲突时以 manifest 为准
  assets/            # 可选静态资源：文本、图片
  CHECKS.json        # 文件清单、sha256、包校验和
```

```ts
type SkillManifest = {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  applicableGames: string[];     // 空数组或 ["*"] 表示通用
  taskGoalTypes: string[];       // 空数组或 ["*"] 表示通用
  tags: string[];
  version: string;               // SemVer
  author: string;
  permissions: 'readOnlyText';   // 首版唯一取值
  assets?: Array<{ path: string; sha256: string; kind: 'text' | 'image' }>;
};
```

**注册表**（固定名 `SkillRegistry`，契约 §4）：

```ts
interface SkillRegistry {
  list(query: SkillListQuery): SkillSummary[];
  get(id: string, version?: string): SkillPackage;          // 缺省取当前已发布版本
  select(query: SkillQuery): RelevanceDecision;             // 5.9
  publish(candidate: SkillCandidate, review: ReviewRecord): PublishedRef;
  rollback(id: string, toVersion: string): PublishedRef;    // 一键恢复旧版本为当前版
  archive(id: string): void;
  import(pack: PackageFile): ImportResult;                  // 只生成待审查记录，不自动发布
  export(id: string, version: string): PackageFile;
  recordStrength(event: StrengthEvent): void;               // 5.10，只记录不决策
}
```

**版本与回滚**（LY-10）：

- 已发布版本内容不可变：`<id>/<version>` 文件永不覆盖；版本身份以内容哈希为准；同一哈希重复发布幂等，同一版本不同哈希返回 `SKILL_VERSION_CONFLICT`。
- 发布状态与当前版本指针保存在元数据中；资产文件经 `AssetStore` 原子写入（临时文件 + 原子替换，NFR-04）。
- 回滚 = 切换当前版本指针，不删除中间版本；Workflow 与 Skill 共用同一版本语义。
- 归档 = 从选择候选中排除，历史版本仍可查看、导出与回滚。

**导入导出与包信任**（PRD §4.4、§10.2、LY-14）：

- 单文件包：zip 容器，含 `manifest.json`、负载、`CHECKS.json`、兼容范围、依赖清单；Workflow 包另含危险步骤清单。
- 导入依次校验：结构（Zod）→ 校验和 → 权限 → 兼容性 → 依赖（OCR 语言包、模板资源、阈值）。任一步失败不写入已发布资产。
- **校验和只证明文件未损坏，不证明作者可信**；导入界面必须展示来源、权限、危险步骤、依赖与兼容范围（PRD §10.2）。
- 导入不自动运行，不自动授予危险动作权限；首次运行前执行只读预检，预检失败不写入已发布资产（PRD §4.4）。
- 旧包缺少或误填 `progressFields` / `noProgressWindowSteps` 时走 5.4 只读迁移审查，不直接发布、运行或调度。
- 首版不执行包内脚本，不允许包声明任意文件、网络或进程权限；签名机制后置，签名只证明发布者身份，不自动授予运行权限（PRD §10.2）。

**错误码**：包结构/权限/资源非法 → `SKILL_PACKAGE_INVALID`；版本冲突 → `SKILL_VERSION_CONFLICT`；校验和不符 → `STORE_CHECKSUM_MISMATCH`（04 章已登记）。以上合稿时在契约 §7 登记。

### 5.9 相关性选择

Skill 选择由确定性相关性排序完成，不由模型自由挑选，不使用向量相似度（PRD §9.3）。查询上下文固定为：游戏档案 ID、任务目标类型、用户目标文本。

**硬过滤**（先于评分）：

| 条件 | 处置 |
|---|---|
| 非已发布或已归档 | 排除 |
| 权限不是 `readOnlyText` | 排除（首版不会出现，防御性校验） |
| 声明了适用游戏且不含当前游戏、未声明通用 | 排除 |
| 声明了任务目标类型且不含当前类型、未声明通用 | 排除 |
| 同一 Skill 多版本 | 只有当前已发布版本参与排序 |

**评分**（`relevanceScore`，0–1）：

```text
gameScore  = 0.35 精确匹配当前游戏 | 0.15 通用（applicableGames 为空或 ["*"]）
taskScore  = 0.30 精确匹配当前任务类型 | 0.10 通用或未声明
termScore  = 0.35 × |命中词项| / |用户目标词项|        （用户目标无词项时为 0）
total      = gameScore + taskScore + termScore
```

**词项切分（确定性）**：Unicode 小写；标点和符号替换为空格；ASCII 字母数字连续序列为一个词项；连续 CJK 字符生成全部相邻二字组，单个 CJK 字符生成自身。两侧词项集合去重后取交集作为命中词项。名称、描述、标签、关键词使用同一规则切分。

**选择与平局**：取总分最高且 ≥ 0.30 的 Skill 加载正文；无候选达到阈值时不加载任何 Skill。平局依次比较 `gameScore`、`taskScore`、`termScore`，仍相同则按 Skill ID 字典序升序。`strength`、衰减值、作者与版本号不参与总分或平局（PRD §9.3）。

**用户覆盖**：用户显式指定 Skill 时记为“用户覆盖”，加载指定 Skill，不冒充相关性选择结果；审计日志分别记录覆盖行为与排序结果。

**审计日志（可复算）**（LY-09）：每次选择写入以下字段，任一审计者可离线重算：

- 查询上下文：`gameProfileId`、`taskGoalType`、`userGoalText`；
- 规范化词项：`userTokens`（排序后）与每个候选的 `matchedTerms`、`userTokenCount`；
- 全部候选：Skill ID、版本、硬过滤结果与排除原因、三项分量分、总分；
- 平局判定路径：参与平局的候选序列与比较结果；
- 最终选中 ID 或“无选择”；
- `strength` 快照（记录，但不参与决策）。

```ts
type SkillQuery = { gameProfileId: string; taskGoalType: string; userGoalText: string; explicitSkillId?: string };

type RelevanceDecision = {
  selectedSkillId: string | null;
  candidates: Array<{
    skillId: string; version: string;
    hardFilter: 'passed' | 'unpublished' | 'archived' | 'permission' | 'game_mismatch' | 'task_mismatch';
    gameScore: number; taskScore: number; termScore: number; total: number;
    matchedTerms: string[]; userTokenCount: number;
    strengthSnapshot: number;
  }>;
  threshold: 0.30;
  tieBreakPath: string[];
  userOverride: boolean;
  auditId: string;
};
```

**加载边界**：模型只接收排序结果与被选中 Skill 的正文；未选中的 Skill 正文不加载。Skill 内容视为不可信输入，不能覆盖系统权限、预算和危险动作策略（PRD §9.3）。

### 5.10 自进化

Skill 自进化只能提出候选，不能绕过证据与审查直接修改已发布版本（PRD §9.4）。机制借鉴 skillmem / xskill / EvoSkill / SkillOpt 的设计，存储与检索按灵弈自身资产库实现，不直接集成。

**触发与门槛**（PRD §9.4）：

- 触发来源：探索发现可复用新路径；失败诊断定位到方法缺失/判断错误/过时经验；用户明确纠正或接受修复；同一绕行/弹窗处理/失败模式重复出现。
- 门槛：用户明确纠正可单次触发；模型自行归纳至少 2 条独立 Trace，或 1 条失败 Trace + 1 次已验证修复；单次偶然成功不得写成通用规则。
- 输出只能是：新建、修订、合并、拆分、标记过时待删除，或“不进化”及理由；每次提案附证据包（来源 Trace、结果标签、用户反馈、diff、预期收益、可能回归面）。
- 只沉淀可复用方法、边界与判断条件；账号、密钥、一次性活动日期、单局状态等情景事实不得写入 Skill；补丁不得包含具体坐标或账号状态（PRD §9.4）。

**编辑预算与拒绝历史**（PRD §9.4-2、§9.4-3）：

```ts
type AtomicEdit = { section: string; op: 'add' | 'replace' | 'remove' | 'move'; path?: string; normalizedText: string };

type SkillCandidate = {
  schemaVersion: 1;
  candidateId: string;
  skillId: string;
  baseVersion: string;
  kind: 'create' | 'revise' | 'merge' | 'split' | 'obsolete' | 'no_evolution';
  edits: AtomicEdit[];                 // 最多 4 处
  evidence: EvidencePackage;
  expectedBenefit: string;
  regressionSurface: string[];
  canary?: CanaryResult;
  status: 'queued' | 'active' | 'ready_for_review' | 'published' | 'rejected' | 'shelved';
  rejectionHistoryRefs: string[];
};
```

- **编辑预算**：单次 diff 最多 4 处原子编辑；超过则整份 Candidate 以 `CANDIDATE_INVALID` / `edit_budget_exceeded` 拒绝，要求拆分或重新生成；不得静默截断。
- **拒绝历史相似度**：把新旧 diff 规范化为原子编辑序列（章节、操作类型、规范化文本），相似度 `1 - 编辑距离 / max(新序列长度, 历史序列长度)`。与任一已拒绝候选相似度 **大于 0.80** 时拦截，返回 `CANDIDATE_INVALID` / `rejected_direction_repeat`、命中的历史 Candidate ID 与拒绝原因；**不高于 0.80** 放行并记录最近历史候选及相似度供审计。
- **证据可追溯**：证据包必须为每处 diff 修改点列出直接支持的 Trace ID 与步骤 ID 或用户反馈 ID；缺失即 `CANDIDATE_INVALID` / `evidence_ref_missing`（LY-17）。

**Canary 对比**（PRD §9.4-4）：

- 不在真实账号流量上做 A/B；在最近 3 条同类 Trace 上离线对比新旧 Skill 的预期探索步数与失败风险，条件允许时可在只读或低风险任务上试用。
- “同类 Trace”：同一游戏档案、同一任务目标类型、`entryAssertions` 兼容，三者同时匹配。
- **证据隔离**：含提案证据步骤的整条 Trace 不得进入 Canary 样本。先排除证据 Trace，再取最近 3 条同类 Trace；记录证据 Trace ID、Canary Trace ID 与重叠检查结果。
- 隔离后不足 3 条时不下胜负结论：若不排除也凑不满 3 条 → “证据不足”；只有把证据 Trace 算进来才凑满 3 条 → “证据不足且存在重叠”，审查卡单独标注，不得呈现为有效 Canary。
- **同一 Skill 任意时刻最多一个活跃 Canary 候选**：活跃包括 Canary 待运行、Canary 完成但用户审查未结束。新候选只能排队，不得运行 Canary 或进入审查；审计记录每个候选使用的 Trace ID、与历史候选复用的 Trace ID 数量与排队原因。复用数量只审计、不设硬阈值；单一活跃候选是硬约束。
- 对比信号：探索步数、复跑成功率、用户是否手动纠正；不使用交互 UX 分数。

```ts
type CanaryResult = {
  status: 'not_run' | 'insufficient_evidence' | 'insufficient_evidence_with_overlap' | 'completed';
  evidenceTraceIds: string[];
  candidatePoolTraceIds: string[];
  canaryTraceIds: string[];
  overlapTraceIds: string[];
  metrics?: { oldExplorationSteps: number; newExplorationSteps: number; oldReplayPassRate: number; newReplayPassRate: number; userCorrections: number };
  verdict?: 'new_better' | 'old_better' | 'inconclusive';
};
```

**审查与发布**：展示 diff、证据、Canary 结果及隔离状态；首版不自动发布，用户确认后才生成新版本；确认界面必须显示“此候选未经 Golden 评测集验证”。发布后失败率上升时一键回滚，并把该候选标记为已拒绝、写入拒绝历史（PRD §9.4-6）。

**strength 与预算**（PRD §9.4）：

- `strength` 初始参数（待真实数据校准）：复跑后置断言通过 +0.15、用户确认接受 +0.15、应用后复跑失败 ×0.7；长期未使用按 Ebbinghaus 衰减，`pinned` 豁免。
- **首版 strength 只记录、不决策**：不参与相关性排序、不触发自动归档，只在界面展示并积累校准数据。
- 同一 Skill 一次会话内最多生成 1 个候选；跨会话仍受单一活跃 Canary 约束；无新证据不重复改写；正文长度上限列入 5.12。

**三类门控注入测试**（PRD §9.4 末段，LY-18）：

1. **相关性与 strength**：构造 Skill A 分量分 0.35 / 0.30 / 0.21，总分 0.86，`strength=0.3`；Skill B 为 0.15 / 0.10 / 0，总分 0.25，`strength=0.8`。必须选 A，且审计可复算两组分量分；交换二者 strength 后选择不变。
2. **拒绝历史**：注入与历史被拒候选相似度 >0.80 的新候选 → 必须拦截并返回命中 ID；注入 ≤0.80 的候选作为负对照 → 必须放行。
3. **编辑预算**：注入 6 处原子编辑的候选 → 必须整份拒绝，不得截断、发布或生成半成品版本。

### 5.11 验收映射

| 需求 | 契约字段 / 测试钩子 | 验收方式 |
|---|---|---|
| LY-05 Trace 编译为 Candidate，同一 Trace 重复编译等价 | `Compiler.compile`、`CompileOptions.compilerVersion`、`executableHash`、`candidateId` | `npm run accept:compile`：同一 Golden Trace 连编两次断言哈希相同；`assist` 开关不改变可执行哈希；篡改 Trace 后哈希变化或返回拒绝码（G2） |
| LY-09 Skill 相关性选择与审计 | `SkillRegistry.select`、`RelevanceDecision`、审计字段 `userTokens`/`matchedTerms`/分量分/`tieBreakPath` | 注入测试 ①：A 0.86 胜过 B 0.25，审计离线复算一致；交换 strength 结果不变；断言未选中 Skill 正文未被加载（G3） |
| LY-10 资产版本、发布与回滚 | `SkillRegistry.publish` / `rollback`、版本指针元数据、内容哈希 | 发布新版本后一键回滚为旧版本；旧版本文件哈希不变；同版本不同内容返回 `SKILL_VERSION_CONFLICT`（`npm test`） |
| LY-14 单文件包导入导出与迁移 | `import` / `export`、`CHECKS.json`、`ReviewBadge.migration_read_only` | 校验和错误不写入已发布资产；旧包缺 `progressFields` 只生成只读迁移审查卡，不运行、不调度；导入不自动运行（G2/G4） |
| LY-17 Skill 进化提案可追溯 | `SkillCandidate.evidence`、`AtomicEdit` 与证据引用逐条对应 | 注入缺失证据引用的候选 → `CANDIDATE_INVALID` / `evidence_ref_missing`；正常候选每处编辑均可回溯到 Trace 步骤或反馈 ID（G3） |
| LY-18 进化证据与发布门 | `CanaryResult`、单一活跃候选状态机、三类注入测试 | 注入测试 ②（>0.80 拦截、≤0.80 放行）与 ③（6 处编辑整份拒绝）；构造证据 Trace 与候选池重叠 → 标记“证据不足且存在重叠”；前一候选未审查结束时新候选必须排队（`npm run accept:repair`，G3） |
| LY-22 无进展与旧资产迁移 | `progressFields` 校验、`ProgressValidation`、`CANDIDATE_INVALID` / `progress_fields_missing`、`progress_config_invalid` | `npm test`：缺失/为空/未知字段/无关字段四种情况均拒绝且子原因正确；旧资产转为只读禁用运行；`accept:compile` 覆盖迁移审查卡路径（G1/G2） |
| NFR-05 元数据与 Schema 版本及迁移测试 | `schemaVersion` 校验、迁移审查、`CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | 高版本直接拒绝；缺版本按旧包审查；迁移测试随 `npm test`（G1） |

### 5.12 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 控制步骤（`branch`/`repeat`/`checkpoint`/`abort`）前后置断言可为空，与 PRD §6“每步必须包含前置与后置断言”的字面要求存在解释空间 | IR 结构校验 | 按 5.1 断言必填矩阵：`click`/`key` 前后置均必填，`assert`/`waitFor` 后置必填，控制步骤可空 | 产品（MausBot），补入 PRD 或 03 契约 |
| 2 | 编译规范化的精度：坐标 4 位小数、时长 100ms 量化、阈值 2 位小数 | LY-05 等价判定与跨版本比较 | 采用上述值（估算，待实测） | MausBot（03 契约 / 编译） |
| 3 | 分支嵌套深度、`failureHandler` 步数与 Workflow 总步骤上限 | 编译器、运行时与审查卡规模 | 嵌套 ≤2 层、`failureHandler` 1–5 步、总步骤 ≤256（估算） | MausBot |
| 4 | `progressFields` 数量上限 | 状态账本与审查卡呈现 | PRD 只要求非空；建议 ≤8 个（估算） | 产品（MausBot） |
| 5 | Skill 正文长度上限（PRD 只说“有长度上限”，未给数值） | 上下文预算与进化清理 | 暂定 16 KB 正文（估算，待校准） | 产品 + MausBot |
| 6 | `taskGoalType` 词表：自由字符串还是固定枚举 | 相关性匹配、硬过滤与审计一致性 | 固定枚举，G0 选参考任务时确定；未声明按通用处理 | 产品，G0 前 |
| 7 | 旧 `SKILL.md` v0.1 的 `stable` 状态是否保留（PRD v2.8 未定义） | 资产状态机与界面展示 | 首版不引入；状态 = candidate / published / archived，稳定性用运行统计展示 | 产品 |
| 8 | 编译期断言阈值默认值（模板与 OCR 置信度） | 编译产物可用性与 flaky 率 | 模板 0.90、OCR 0.80（估算，待实测校准） | 技能编译器 + 产品 |
| 9 | 模板/静态资源是否允许来自 Skill 包并被 Workflow 引用 | 包信任与依赖边界 | 不允许：Skill 资源仅供模型阅读；断言模板随 Workflow 包分发 | 产品 + MausBot |
| 10 | 单文件包容器格式细节（扩展名、压缩算法） | 导入导出互操作与安全扫描 | zip + deflate，包内 `CHECKS.json`（估算实现选择） | MausBot 与 08 发布章 |
