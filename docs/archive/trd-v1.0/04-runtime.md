## 4. Agent 运行时

依据：`docs/PRD.md` v2.8（唯一需求来源，下称 PRD）与 `docs/trd/00-CONTRACT.md`（下称契约）。本章定义 Agent Loop 的状态、事件、接口与判定规则，不含实现。

### 4.1 职责与边界

**Loop 负责：** 一次运行的生命周期——Probing、七步循环、Trace 记录、checkpoint 与恢复、预算裁定、取消与纠正；把 `ModelPort`、`DevicePort`、`AssertionEngine`、`EventSink` 组装成可控状态机。

**Loop 不含业务智能。** 决策者由运行模式决定（PRD §5.1）：

| 模式 | 决策者 | 说明 |
|---|---|---|
| 探索 | 模型（经 `ModelPort`） | 每次决策是一次受限的结构化调用 |
| 复跑 | Workflow 配置（确定性运行时） | 正常路径零模型调用（LY-07） |
| 录制 | 人 | 人工操作经设备层，Loop 只记录并标注 |

Loop 只做三件事：校验决策是否合法（护栏）、按契约执行、用后置断言判定结果。它不选择"该点哪里"、不解释游戏语义、不生成补丁。

**Loop 之外的离线环节：**

- 编译（`Compiler`）：Trace → Workflow Candidate（PRD §7.2）；
- 修复：失败诊断 → 修复 Candidate（PRD §4.3）；
- 进化：Trace 与反馈 → Skill Candidate（PRD §9.4）。

三者只读取 Trace 与诊断，不驱动设备输入；Candidate 通过验证并经用户确认发布后，才在下一轮运行中生效（PRD §5.1 末段）。修复与进化不是 Loop 状态，运行中也不得直接修改已发布资产。

**依赖方向：** Loop → `ModelPort` / `DevicePort` / `AssertionEngine` / `EventSink`；帧与 Trace 经 `AssetStore` 追加写入。Loop 不直接调用 MaaFramework 或任何模型 SDK；业务代码不得出现厂商名与模型名（PRD §9.1、契约 §6）。

**不在本章范围：** 编译与断言求值实现、设备探测实现（设备章）、Skill 相关性选择（`SkillRegistry`，PRD §9.3）、调度与运行锁策略（应用服务层发起启动请求，Loop 只裁定能否开始）。

### 4.2 状态机

```text
Idle → Probing → Observing → Deciding → Guarding → Acting → Verifying
                   ↑                                      │
                   └──────── 记录 + 终止检查后继续 ────────┘
终止：Done / Failed / Aborted / BudgetExhausted
```

每轮固定七步，不可跳步（PRD §5.1）。第 6、7 步在 `Verifying` 的提交阶段（`Verifying.commit`）内先后完成；离开 `Verifying` 前必须提交记录并做终止检查——即使第 3 步护栏已拒绝，也要执行第 6、7 步。

| 轮内步骤 | 状态 | 内容 | 落盘/事件 |
|---|---|---|---|
| 1 观察 | `Observing` | 截图，提取锚点、OCR 与断言结果，更新状态账本（PRD §5.1-1、§9.5） | 帧引用、断言结果、账本差异、`observe.completed` |
| 2 决策 | `Deciding` | 决策者输出结构化动作；自由文本不得直接驱动执行（PRD §5.1-2） | `decision.ready`（含来源与模型调用 ID） |
| 3 护栏 | `Guarding` | 五项校验（见 4.4）；任一不通过则拒绝本步、不发送输入（PRD §5.1-3） | `guard.passed` / `guard.rejected` |
| 4 执行 | `Acting` | 经设备层发送输入，单步有超时；取消到达后不再发送新输入（PRD §5.1-4、NFR-03） | `action.dispatched` |
| 5 验证 | `Verifying` | 等待并检查后置断言；通过才算本步成功，接口返回成功不算（PRD §5.1-5） | `verify.completed` |
| 6 记录 | `Verifying.commit` | 帧引用、动作、断言结果、耗时与预算消耗追加写入 Trace（PRD §5.1-6） | `traceSeq` 递增、`budget.updated` |
| 7 终止检查 | `Verifying.commit` | 终点断言、预算、用户停止、无进展分别判定（PRD §5.1-7） | `run.ended` 或进入下一轮 |

**状态迁移表**

| 当前态 | 触发事件 | 下一态 | 落盘字段 | 是否可恢复 |
|---|---|---|---|---|
| `Idle` | `RunController.start`：请求通过契约校验且获得窗口运行锁 | `Probing` | `runId`、`mode`、`workflowRef`、`modelProfileId`、`budgetPolicy`、`envFingerprint`（初始） | 是（checkpoint 0） |
| `Probing` | 探测完成（缓存命中或探测通过） | `Observing` | `inputMode`、`captureMode`、`cacheHit`、探测证据帧引用 | 是 |
| `Probing` | 探测失败或环境不支持 | `Failed` | `errorCode=ENVIRONMENT_UNSUPPORTED` 及 `detail` | 否（可修复环境后新运行） |
| `Observing` | 截图、断言与账本更新完成 | `Deciding` | `frameRef`、`assertions[]`、`ledgerDiff`、`observeDurationMs` | 是（重新观察） |
| `Deciding` | 决策产出并通过 Action 契约校验 | `Guarding` | `action`、`decisionSource`、`callId?`、`usage?` | 是（未发输入，重新决策） |
| `Deciding` | 决策输出无法解析（解析重试 1 次后仍失败） | `Failed` | `MODEL_PARSE_FAILED`、原始输出引用 | 否 |
| `Guarding` | 五项校验全部通过 | `Acting` | `guardChecks[]`、升级后的 `sideEffect` | 是（未发输入） |
| `Guarding` | 任一校验拒绝 | `Verifying`（仅提交：记录拒绝并做终止检查） | `guard.rejected`：`check`、`code`、`detail` | 是（未发输入） |
| `Guarding` | 危险动作等待用户授权（阻塞子状态，不发送输入） | `Guarding` | `AUTHORIZATION_REQUIRED`、动作摘要、授权记录 | 是（未发输入） |
| `Acting` | 输入已发送，或只读动作完成 | `Verifying` | `actionDispatchedAt`、`inputMode`、`dispatchMs` | 条件（按副作用等级，见 4.3、4.6） |
| `Acting` | 发送失败（超时、窗口丢失） | `Acting`（按重试策略重试）或 `Failed` | 设备层错误码、`attempt` | 是（未发输入） |
| `Verifying` | 后置断言成立且未到终点 | `Observing` | `verify.completed`、`attempt`、`traceSeq`、预算快照 | 是 |
| `Verifying` | 终点断言成立 | `Done` | 终点断言结果、`reportRef`、`traceSeq` | 否（正常结束） |
| `Verifying` | 后置断言不成立且可重试或可分支 | `Acting`（重试）或按 `onFailure` 进入分支目标 | 失败证据、`attempt`、分支目标 `stepId` | 是 |
| `Verifying` | 断言失败且无路可走 | `Failed` | `WORKFLOW_ASSERTION_FAILED`、诊断包引用 | 否（转离线修复） |
| `Verifying` | 无进展达阈值，或同动作重复且 `progressFields` 无变化达 3 次 | 复跑：`Failed` 并标记 stale；探索：强制换策略一次，仍无进展则 `Failed` | `no_progress.detected`、`progressFields` 快照 | 是（换策略）/ 否 |
| `Verifying` | 终止检查发现预算耗尽 | `BudgetExhausted` | 预算快照、`traceSeq` | 否（Trace 保留） |
| 任意非终止态 | 用户或调度取消整个 Loop | `Aborted`；若存在待确认副作用，同时写账本并阻断恢复 | 取消时间、最后边界、`pendingSideEffect` | 条件（见 4.3） |
| 任意非终止态 | 暂停或进程崩溃 | 恢复入口（见 4.6） | `RunCheckpoint` | 是 |

**四种终止状态**

- `Done`：终点断言成立。这是唯一成功判据；模型自报完成、接口返回成功、点击已发送都不算（PRD §12.1）。
- `Failed`：不可恢复失败（断言失败、环境不支持、模型解析失败等）；保留诊断包与 Trace。
- `Aborted`：用户或调度主动取消；存在待确认副作用时，恢复入口保持阻断直至确认（见 4.3）。
- `BudgetExhausted`：步数、时长、token 或费用任一耗尽；Trace 必须完整保留并可编译或诊断（PRD §9.2、LY-04）。

**运行事件清单**

公共字段（契约 §8）：`runId`、`stepId`、`state`、`timestamp`、`errorCode?`、`durationMs?`。

| 事件 | 触发点 | 关键字段（除公共字段外） | 消费者 |
|---|---|---|---|
| `run.started` | `Idle → Probing` | `mode`、`workflowRef`、`modelProfileId`、`budgetPolicy`、`envFingerprint` | `EventSink`（GUI/CLI）、Trace、运行报告 |
| `run.state` | 每次状态迁移 | `from`、`to`、`reason` | `EventSink`、Trace |
| `probe.completed` | `Probing → Observing` | `inputMode`、`captureMode`、`cacheHit`、`evidenceRefs` | Trace、资产库缓存、GUI 右栏 |
| `observe.completed` | `Observing → Deciding` | `frameRef`、`assertions[]`、`ledgerDiff` | Trace、上下文组装、诊断 |
| `decision.ready` | `Deciding → Guarding` | `source`（model/workflow/human）、`action`、`callId?`、`usage?` | Trace、GUI |
| `guard.rejected` | `Guarding` 拒绝 | `check`、`code`、`detail` | Trace、诊断、GUI |
| `authorization.required` | 危险动作等待授权 | `actionDigest`、`sideEffect`、`workflowVersion` | GUI 危险动作确认卡、Trace |
| `action.dispatched` | `Acting → Verifying` | `inputMode`、`sideEffect`、`dispatchMs` | Trace |
| `verify.completed` | 提交前 | `passed`、`assertions[]`、`attempt` | Trace、诊断 |
| `no_progress.detected` | 终止检查 | `windowStepCount`、`progressFieldsSnapshot`、`repeatedActionCount` | 诊断、Trace |
| `side_effect.interrupted` | 取消或立即中断 | `boundary`、`pendingSideEffect` | 诊断、GUI、状态账本 |
| `checkpoint.written` | 每轮提交及显式 checkpoint | `seq`、`ledgerHash`、`stepId`、`budget` | `AssetStore`、恢复入口 |
| `context.assembled` | 决策前 | `layerTokens`、`totalTokens`、`compressed`、`degraded` | 指标、Trace |
| `model.called` | 每次模型调用 | `purpose`（act/summarize）、`callId`、`latencyMs`、`usage`、`outcome` | 指标、Trace |
| `budget.updated` | 每轮提交 | `stepsUsed`、`durationMs`、`tokensUsed`、`costUsed` | GUI 右栏、Trace |
| `run.ended` | 进入终止态 | `terminal`、`reason`、`errorCode`、`reportRef` | `EventSink`、调度器、运行报告 |

### 4.3 取消与纠正语义

**两个操作，语义不同：**

- **取消当前步骤**（`cancelStep`）：只作用于当前一轮，不结束运行。取消后仍执行本轮的记录与终止检查，然后回到决策。
- **取消整个 Loop**（`cancel`）：终止运行，不再产生新的决策轮次；立即停止发送新输入（NFR-03：2 秒内）。若停在已发输入且副作用未知的边界，按下方待确认副作用规则处理。

**三种边界**（PRD §11.1）：

| 边界 | 所处状态 | 输入是否已发 | 取消当前步骤 | 取消整个 Loop | 纠正何时生效 |
|---|---|---|---|---|---|
| A 未发输入 | `Observing` / `Deciding` / `Guarding` | 否 | 立即取消该计划步骤，不进入 `Acting` | 立即终止为 `Aborted` | 立即：重新观察后于下一轮决策生效 |
| B 等待中 | `waitFor` 或加载等待 | 否 | 立即结束等待并重新观察 | 立即终止为 `Aborted` | 重新观察后于下一轮决策生效 |
| C 已发输入 | `Verifying` | 是，或结果未知 | 默认不撤回：等待后置断言成立或本步 `timeoutMs` 到期，在下一轮决策前注入纠正；界面显示"纠正待生效"与最长等待时间 | 立即停止发送新输入；本步按副作用等级处置 | 同左；"立即中断"时停止等待，撤销尚未实际发出的发送 |

**"立即中断当前步骤"**：若输入尚未实际发出，取消发送；若已发出或发送结果未知，停止等待并把该步标记 `interrupted`，其后置断言记为未知、不假设成立（PRD §11.1）。

**待确认副作用**：`irreversible` 或 `dangerous` 步骤在输入已发出或发送结果未知时，不得仅标记 `interrupted` 后继续。必须：

1. 安全停止整个 Loop，终止态记 `Aborted`（用户停止）或 `Failed`（其他触发）；
2. 在状态账本写入 `pendingSideEffect`；
3. 确认前禁止重试该步及任何后续副作用步骤；恢复只能先做只读观察与断言（PRD §5.1、LY-15、LY-21）。

```ts
type PendingSideEffect = {
  stepId: string;
  actionDigest: string;
  sideEffect: 'irreversible' | 'dangerous';
  sentAt?: string;                    // 能确认发送时间时记录
  status: 'possibly_executed' | 'unknown';
  confirmation: 'pending' | 'executed' | 'not_executed';
  recordedAt: string;
};
```

确认结果只有三种去向：

- 断言确认已执行：账本记为已执行，由用户决定后续计划；
- 确认未执行：用户可选择恢复或重试；`dangerous` 步骤重试须重新逐项授权，原授权不沿用（PRD §11.1）；
- 无法确认：保持阻断，要求人工确认。

`readOnly` 或 `reversible` 步骤被中断后，只读重新观察并确认状态，再按纠正内容继续 Loop。

`interrupted` 步骤不计入无进展步数，但必须进入诊断（LY-21）。用户纠正同时作为 Skill 自进化的证据（PRD §11.1）。

**运行控制接口（契约签名）**

```ts
type CancelStepResult =
  | 'cancelled_before_input'          // 边界 A
  | 'wait_ended'                      // 边界 B
  | 'deferred_to_verify_boundary'     // 边界 C，待断言或超时后生效
  | 'interrupted_pending_confirmation'; // 已发输入且副作用待确认

interface RunController {
  start(request: RunRequest): Promise<RunHandle>;   // 运行锁被占 → RUN_ALREADY_ACTIVE
  pause(runId: string): Promise<void>;
  resume(runId: string): Promise<RunHandle>;        // 待确认副作用未清除 → RUN_RESUME_BLOCKED
  cancelStep(runId: string, opts: { immediate: boolean }): Promise<CancelStepResult>;
  cancel(runId: string): Promise<void>;             // 取消整个 Loop → Aborted
  correct(runId: string, correction: Correction): Promise<void>;
}

type Correction = {
  text: string;             // 用户纠正原文
  applyAt: 'nextDecision';  // 固定语义：不撤回已发输入
  refs?: EvidenceRef[];
};
```

### 4.4 护栏

执行前按固定顺序校验，首个不通过即返回该错误码，其余检查不再执行（避免越权与预算错误互相掩盖）。护栏只做只读查询，不发送任何输入。

| 顺序 | 校验项 | 校验内容 | 拒绝码（族） | `detail` |
|---|---|---|---|---|
| 1 | 工具白名单 | 动作类型属于 PRD §9.2 白名单（截图、点击、按键、等待、查询状态、结束任务）及 §9.5 证据取回；未登记的动作一律拒绝 | `MODEL_TOOL_NOT_ALLOWED`（MODEL_） | `unknown_tool` |
| 2 | 坐标边界 | 目标锚点可解析且落在客户区内：模板/OCR 锚点 + 相对偏移、0–1 归一化坐标、经审查的固定坐标（PRD §6.1）；超出兼容分辨率或语言时不产生副作用 | `MODEL_ACTION_INVALID`（MODEL_） | `coordinate_out_of_bounds`、`anchor_not_found` |
| 3 | 危险动作授权 | `dangerous` 动作必须有绑定当前 Workflow 版本的逐项授权；无人值守运行禁止（PRD §10.1、§11.2）；未授权进入等待授权子状态 | `AUTHORIZATION_REQUIRED`（PRD 原文码） | `dangerous_step_unconfirmed` |
| 4 | 预算余量 | 步数、时长、token、费用任一余量不足则不执行（PRD §9.2） | `BUDGET_EXCEEDED`（PRD 原文码） | `step_budget_exceeded`、`model_budget_exceeded`、`duration_budget_exceeded`、`cost_budget_exceeded` |
| 5 | 窗口状态 | 目标窗口存在且绑定匹配、非最小化不可输入态、窗口模式与 DPI 在兼容范围、缓存的输入方式仍有效（PRD §5.1、§8.1） | `DEVICE_WINDOW_LOST`（DEVICE_）、`ENVIRONMENT_UNSUPPORTED`（PRD 原文码） | `window_lost`、`window_mode_mismatch`、`capture_unavailable`、`input_not_accepted` |

**规则**

- 任一不通过：拒绝本步、记录 `guard.rejected`（`check`、`code`、`detail`）、不发送输入（PRD §5.1-3）。
- 被拒绝的决策轮次计入步数预算（它消耗了一次决策与 token），但不计入无进展步数——没有发送输入，也没有进展证据；拒绝不重置无进展计数，由预算上限兜底。
- **副作用等级以运行时裁定为准**：模型声明的 `sideEffect` 只是建议。运行时按动作类型与游戏档案中的危险元素清单计算最低等级；声明低于计算值时按计算值执行，并记录 `sideEffectEscalated`（PRD §9.2、§10.1）。
- 探查类动作（截图、查询状态、证据取回、等待）副作用恒为 `readOnly`，不改变账本进展字段。

**错误码登记**：PRD 原文码 `AUTHORIZATION_REQUIRED`、`BUDGET_EXCEEDED`、`ENVIRONMENT_UNSUPPORTED` 保持原文。本章新增以下码，合稿时需在契约 §7 登记：`MODEL_TOOL_NOT_ALLOWED`、`MODEL_ACTION_INVALID`、`MODEL_PARSE_FAILED`、`MODEL_TIMEOUT`、`MODEL_AUTH_FAILED`、`MODEL_REQUEST_FAILED`、`MODEL_CAPABILITY_UNSUPPORTED`、`DEVICE_WINDOW_LOST`、`WORKFLOW_ASSERTION_FAILED`、`WORKFLOW_CHECKPOINT_MISMATCH`、`STORE_CHECKSUM_MISMATCH`、`RUN_ALREADY_ACTIVE`、`RUN_RESUME_BLOCKED`。`detail` 一律用 snake_case，不新增顶层码。

```ts
type GuardCheck = 'tool_whitelist' | 'coordinate_bounds' | 'dangerous_authorization' | 'budget' | 'window_state';

type GuardResult = {
  passed: boolean;
  checks: Array<{ check: GuardCheck; passed: boolean; code?: string; detail?: string }>;
  effectiveSideEffect: 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
};
```

### 4.5 验证与失败处理

**唯一成功判据是后置断言**（PRD §5.1-5）。设备接口返回成功、模型声称完成、`done` 动作本身都不算成功；`done` 必须由运行时独立求值 `goalAssertions` 后才能进入 `Done`（PRD §12.1）。

**单步重试：**

- 次数由步骤 `maxRetries` 决定，尝试次数 = 1 + `maxRetries`（PRD §6）。
- 退避按契约的退避字段执行；`WorkflowStep` 附录 A 目前缺少退避字段，字段定义与默认参数见 4.12 待决 2。
- 重试前重新观察并校验前置断言，不盲目重发。
- `irreversible` / `dangerous` 步骤不自动重试，除非上一次输入确定未发出，或待确认副作用已确认"未执行"（见 4.3）。

**三级失败处理**（PRD §5.1）：

1. **单步重试**：按上限与退避执行；
2. **失败分支或修复**：复跑按 `onFailure` 走 Workflow 失败分支；探索可在预算内由模型换策略（仍走同一套护栏与验证）；无运行内修复路径时，停止并把诊断包交给离线修复，修复只产出 Candidate（LY-08）；
3. **安全停止**：无路可走时进入 `Failed`，保留诊断与 Trace，不生成半成品已发布资产。

**无进展检测只看 `progressFields`**（PRD §5.1、LY-22）：

- `waitFor`、加载等待与 `interrupted` 步骤不计入无进展步数；
- 同一动作重复执行且 `progressFields` 无变化达 3 次，或连续达到 `noProgressWindowSteps`（默认 5，范围 3–20）个非等待步骤仍无任何 `progressFields` 变化，判定无进展；
- 复跑：直接停止并标记 stale；探索：先强制换策略一次，仍无进展则停止并生成诊断；
- 界面状态指纹只用于重复动作诊断，不单独证明有进展，也不能掩盖卡死。

**诊断包**（PRD §4.3、§7.1）：失败步骤、期望与实际、截图序列、环境指纹、`progressFields` 快照、最近事件与预算消耗；修复环节只读消费，不接触设备输入。

### 4.6 checkpoint 与恢复

**保存内容：**

```ts
type RunCheckpoint = {
  runId: string;
  seq: number;
  mode: RunMode;
  schemaVersion: number;
  workflowRef?: { id: string; version: string; contentHash: string };
  workflowState: { stepId: string; attempt: number; counters: Record<string, number> };
  ledger: StateLedger;                 // 状态账本快照
  pendingSideEffects: PendingSideEffect[];
  budget: BudgetSnapshot;              // 步数、时长、token、费用
  envFingerprint: string;
  traceSeq: number;                    // 已提交的 Trace 序号
  createdAt: string;
};
```

**写入时机：**

- 每轮 `Verifying.commit` 提交账本、步号与预算（轻量记录）；
- Workflow `checkpoint` 步骤（PRD §6）；
- 暂停时；
- `irreversible` / `dangerous` 步骤发送前与结束后。

写入经 `AssetStore` 原子提交，崩溃不破坏上一份可用 checkpoint（NFR-04）。

**恢复流程：**

1. 校验 checkpoint 完整性与版本；不匹配返回 `WORKFLOW_CHECKPOINT_MISMATCH` 或 `STORE_CHECKSUM_MISMATCH`，拒绝恢复；
2. 重新获取窗口运行锁（同一窗口同时只允许一个 Loop，契约 §5）；
3. 校验 `envFingerprint`；不一致或探测缓存失效时重新探测（PRD §5.1）；
4. **重新观察并校验起始断言**，不假设画面停在原地（PRD §5.1）；
5. 若有 `pendingSideEffect`：只许只读观察与断言，按 4.3 的三种确认结果处理，未清除前禁止重试该步及任何后续副作用步骤；
6. 预算从 checkpoint 继续累计，不重置；Trace 以新分段追加并记录 `resumedFrom` 序号；
7. 恢复后第一轮照常走完七步，不跳步。

### 4.7 预算

```ts
type BudgetPolicy = {
  maxSteps: number;        // 最大步数
  maxDurationMs: number;   // 最大时长
  maxTokens: number;       // 最大 token
  maxCost?: { amount: number; currency: 'USD' };  // 可选费用上限
};

type BudgetSnapshot = {
  stepsUsed: number;
  durationMs: number;
  tokensUsed: number;
  costUsed: number | null; // 价目未知时为 null
  exhaustedBy?: 'steps' | 'duration' | 'tokens' | 'cost';
};
```

- 每次探索必须设置步数、时长、token 上限与可选费用上限（PRD §9.2）。
- 检查点固定三处：决策前（时长）、每次模型调用后（token/费用）、护栏内（余量）；终止检查做最终裁定。
- 任一预算耗尽即停止，进入 `BudgetExhausted`，返回码 `BUDGET_EXCEEDED`，`detail` 标明耗尽维度（PRD §7.3、LY-04）。
- 预算统计包含图片 token、解析重试与失败调用；未知价目时 `costUsed` 为 `null`，不伪造 0，费用上限在无价目时不生效（待实测，见 4.12）。
- 预算耗尽时 Trace 必须完整保留，可编译或可诊断（PRD §9.2 末段）。
- 运行报告输出 `modelCalls`（正常复跑必须为 0，LY-07）与预算消耗。

### 4.8 ModelPort 契约

`ModelPort` 是运行时唯一的模型出入口，只接 OpenAI 兼容 API（PRD §14、§9.1）。模型适配器按 PRD §14 使用锁定版本的依赖实现，该依赖只出现在适配层；业务代码与事件、Trace、日志中不得出现厂商名、模型名与密钥（契约 §6、LY-16、NFR-06）。

```ts
type ModelProfile = {
  id: string;
  capabilities: {
    imageInput: boolean;                                   // 是否支持图片输入
    structuredOutput: 'json_schema' | 'tool_call' | 'text_only'; // 严格结构化输出方式
    contextWindowTokens: number;
    maxOutputTokens: number;
    streaming: boolean;
  };
  pricing?: {
    inputPerMTok: number;
    outputPerMTok: number;
    imagePerImage?: number;
    currency: 'USD';
  };
};

interface ModelPort {
  readonly profile: ModelProfile;
  act(input: DecisionInput, opts: CallOptions): Promise<ActOutput>;
  summarize(input: SummaryInput, opts: CallOptions): Promise<SummaryOutput>; // 仅阶段叙事摘要（PRD §9.5）
}

type CallOptions = { signal: AbortSignal; timeoutMs: number; parseRetries: 0 | 1 };

type DecisionInput = {
  package: DecisionPackage;      // 六层决策包（见 4.9）
  tools: ToolName[];             // PRD §9.2 白名单 + §9.5 证据取回
  budgetRemaining: BudgetSnapshot;
  lastResult?: VerifyResult;     // 上一步断言结果与纠正
};
```

**结构化 Action**（PRD §5.1-2：动作类型、目标锚点、预期后置断言、副作用等级、一句理由；具体 Zod 契约由 03 章定义）：

```ts
type AgentAction = {
  kind: 'tap' | 'key' | 'wait' | 'queryState' | 'screenshot' | 'fetchEvidence' | 'done';
  target?: TargetAnchor;          // tap：模板/OCR 锚点 + 相对偏移，或 0–1 归一化坐标
  keys?: string[];                // key：白名单按键或组合键
  until?: Assertion[];            // wait：等待的断言
  timeoutMs?: number;             // wait
  query?: QuerySpec;              // queryState：账本查询
  refs?: EvidenceRef[];           // fetchEvidence：按引用取回原帧裁剪图或原始结果
  expectedPost: Assertion[];      // 预期后置断言
  sideEffect: 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
  reason: string;                 // 一句理由
};

type ActOutput = {
  action: AgentAction;
  rawText: string;                // 模型原文，仅落 Trace，不进业务逻辑
  usage: Usage;                   // token、图片数与费用估算；未知字段为 null
  callId: string;
};
```

**规则：**

- 所有输出经 Zod 校验（契约 §6）；`json_schema` 不可用时退回 `tool_call`，两者都不可用的档案只能做文本分析，不能进入探索（PRD §9.1）。
- 解析失败重试 1 次（可附解析错误摘要），仍失败则终止运行，返回 `MODEL_PARSE_FAILED`；重试调用计入 token 预算。
- 超时映射 `MODEL_TIMEOUT`；鉴权失败映射 `MODEL_AUTH_FAILED`；网络或非 2xx 映射 `MODEL_REQUEST_FAILED`；档案声明支持图片但实际被忽略时映射 `MODEL_CAPABILITY_UNSUPPORTED`。以上 `MODEL_REQUEST_FAILED`、`MODEL_CAPABILITY_UNSUPPORTED` 需在契约 §7 登记。
- 用户取消导致的 abort 记为 `Aborted`，不算模型错误。
- 模型原文只用于审计与诊断，任何字段都不得作为执行依据绕过护栏。

### 4.9 上下文组装

本节同时满足 LY-19（单步上下文不超过模型档案上限）与 LY-20（压缩后关键状态可核对、原帧可找回）。

决策包六层，按优先级组装，低层不得挤占高层（PRD §9.5）：

| 层 | 内容 | 预算上限 | 压缩规则 |
|---|---|---:|---|
| 约束层 | 系统策略、危险动作、预算、工具白名单 | 与目标层共 15% | 永不压缩、永不摘要 |
| 目标层 | 任务目标、终点断言、已确认授权 | 同上 | 永不压缩，只可结构化 |
| Skill 层 | 已选中 Skill 正文 | 20% | 超限只加载相关章节，保留目录与引用 |
| 状态账本 | 当前页面、任务进度、资源与计数、冷却、已执行的不可逆动作、待确认事项 | 15% | 结构化字段维护，禁止用自由文本摘要替代 |
| 当前观察 | 最新截图、锚点与 OCR 结果、断言结果 | 30% | 只保留最新帧；历史帧不进决策包 |
| 近期轨迹 | 最近若干步的动作与结果、阶段小结 | 20%（硬上限） | 超窗压成阶段小结加证据引用 |

**压缩顺序：确定性优先、模型摘要兜底**（PRD §9.5）：

1. 帧去重：连续无变化或仅动画变化的截图只保留状态变化点，历史帧降级为锚点、OCR 文本、断言结果与帧引用；
2. 区域裁剪：历史画面只送相关区域裁剪图或缩略图；
3. 工具结果截断：长列表只保留相关条目与总数，原文留在 Trace；
4. 阶段小结：每个子目标或每 N 步压成"已完成、当前状态、失败与绕行、未决事项"四段；单份 ≤300 token，最多保留最近 2 份；
5. 模型摘要只处理阶段叙事，不得改写约束层、目标层与状态账本字段；摘要结果须通过结构校验与不变量检查（目标、预算、授权、已执行不可逆动作不得丢失或变样）。

**触发时机：** 决策包达到模型档案上下文上限 70% 时预压缩，85% 时强制压缩；场景切换、子目标完成、进入修复或进化模式时做阶段压缩。修复与进化的决策包只带失败窗口前后若干步、相关断言与状态账本（PRD §9.5）。

**状态账本规则：** 每条记录字段、值、来源步骤、证据引用、置信度；新观察与账本冲突时以最新观察为准并覆盖；场景切换后页面类字段标记 `stale`，下次观察重新确认；未知字段写"未知"，禁止编造。已发输入后被中断的 `irreversible` / `dangerous` 步骤按 4.3 记录待确认事项。

**回溯：** 小结与账本中的每条关键结论携带 Trace 步骤或帧引用；模型可通过 `fetchEvidence` 白名单工具按引用取回原帧裁剪图或原始工具结果，取回内容计入当步预算（PRD §9.5）。压缩质量按 PRD §12.1 的 Golden 任务口径验收：压缩前后关键状态问答、终点断言判断与下一步动作选择保持一致。

```ts
type ContextReport = {
  totalTokens: number;
  layerTokens: { constraints: number; goal: number; skill: number; ledger: number; observation: number; trajectory: number };
  compressed: boolean;
  degraded: boolean;   // 摘要失败时退化为确定性裁剪
};
```

### 4.10 模式差异表

| 模式 | 决策者 | 模型调用数 | 输入来源 | 允许的副作用 | 产出物 |
|---|---|---|---|---|---|
| 探索 | 模型 | 每步 1 次 `act`；解析重试最多 +1；压缩摘要按触发计 | 模型结构化 Action，经同一套护栏 | `readOnly` / `reversible` 直接执行；`irreversible` / `dangerous` 执行前逐次确认，无人值守禁止 | Trace |
| 录制 | 人 | 0 | 人工操作经设备层 | 不拦截人工操作；危险与不可逆步骤标注后写入 Trace | Trace |
| 复跑 | Workflow | 0（LY-07） | Workflow 步骤 | 按 Workflow 声明；`dangerous` 需绑定版本授权，无人值守禁止（PRD §10.1、§11.2） | 运行报告 + Trace |
| 修复 | 模型 | 诊断摘要 1 次 + 补丁生成 1 次（估算） | 只读 Trace 与诊断包 | 无设备输入、无已发布资产修改 | 修复 Candidate |
| 进化 | 模型 | 按提案任务计，少量（估算） | 只读 Trace、用户反馈与 Canary 证据 | 无设备输入、无已发布资产修改 | Skill Candidate |
| Smoke | 无 | 0 | 只读断言（PRD §11.2） | 仅 `readOnly` | 健康状态 |

修复与进化是 Loop 之外的离线作业，不经过 `Acting`，也不产生设备输入；其 Candidate 必须经用户确认与验证后才能发布（PRD §5.1、§4.3、§9.4）。

### 4.11 验收映射

| 需求 | 契约字段 / 测试钩子 | 验收方式 |
|---|---|---|
| LY-04 模型探索与预算控制 | `BudgetPolicy`、`BudgetSnapshot`、`run.ended(terminal=BudgetExhausted)`、`RunReport.modelCalls` | `FakeModel` 固定返回动作，超出 `maxSteps` 后断言进入 `BudgetExhausted` 且 Trace 保留完整步骤；`npm test`（G1） |
| LY-07 确定性复跑 | `RunReport.modelCalls`、`decisionSource='workflow'` | 复跑期间 `FakeModel` 被调用即抛错，断言全程零调用；`npm test` |
| LY-08 失败诊断与模型修复 | 修复作业仅输出 `Candidate`；诊断包结构 | 注入断言失败 → 诊断包 → 假模型补丁；断言修复作业无 `DevicePort` 输入调用、输出类型为 Candidate；`npm run accept:repair`（G3） |
| LY-15 危险动作策略 | `AuthorizationRecord`、`PendingSideEffect`、`guard.rejected` | 注入未授权 `dangerous` 动作，断言 `AUTHORIZATION_REQUIRED` 且零输入；注入已发输入后中断的 `irreversible` 步骤，断言后续副作用步骤零调用直至确认；`npm test` |
| LY-19 上下文分层与预算分配 | `ContextReport.totalTokens`、`ModelProfile.contextWindowTokens` | 构造超限轨迹，断言每步决策包不超过档案上限，且约束层与目标层不被挤出；`npm test` |
| LY-20 上下文压缩与证据回溯 | `EvidenceRef`、`ContextReport.compressed`、`fetchEvidence` 结果 | Golden 任务压缩前后关键状态问答一致；按引用取回原帧裁剪图成功；`npm test` |
| LY-21 Agent Loop 状态机 | `RunEvent` 迁移序列、`RunCheckpoint`、`CancelStepResult` | 覆盖三边界取消、取消整个 Loop、checkpoint 恢复、`interrupted` 不计无进展但进入诊断；`npm test` |
| LY-22 无进展与死循环检测 | `progressFields`、`noProgressWindowSteps`、`no_progress.detected` | 注入单字段无变化与多字段中仅 `progressFields` 全部无变化两种死循环，断言在阈值内停止且非进度字段变化不重置计数；`npm test` |
| NFR-03 取消后停止输入 | `FakeDevice` 记录每次输入时间戳 | 取消整个 Loop 后断言无新输入，且最后一次输入间隔不超过 2000ms；`npm test` |
| NFR-06 日志字段与脱敏 | 事件公共字段、日志扫描 | 断言事件含 `runId`、`stepId`、`errorCode`、`durationMs`；扫描日志与 Trace 无密钥、无完整请求头；`npm test` + 发布检查 |

### 4.12 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | `irreversible` 在探索与复跑中的授权语义（PRD §10.1 只写了 `dangerous`） | 护栏第 3 项与危险动作策略；影响 Candidate 审查项 | 探索中与 `dangerous` 同级：执行前逐次确认、无人值守禁止；复跑按 Workflow 版本授权 | 产品（MausBot），补入 PRD §10.1 |
| 2 | `WorkflowStep` 退避字段缺失（附录 A 只有 `timeoutMs`、`maxRetries`） | 4.5 的重试退避无法落到契约 | 新增 `backoff: { baseMs, factor, maxMs }`，默认 500ms 起、×2、上限 8000ms（估算，待实测） | MausBot（03 契约） |
| 3 | 步数预算的计数口径：按决策轮次还是按实际发送输入次数；解析重试与摘要调用是否计步 | 探索预算与无进展统计 | 步数按决策轮次计；token 与费用按全部模型调用计；解析重试与摘要调用不另计步 | 产品（MausBot） |
| 4 | 模型能力"探测"方式（PRD §9.1）：独立探测调用会产生费用 | ModelPort 初始化与档案校验 | 档案声明 + 首次真实调用后校验 usage 与图片是否被接受，不做独立探测调用 | MausBot（模型章） |
| 5 | 滑动/滚动是否进入首版工具白名单（PRD §6 步骤表与 §9.2 均未列入） | 参考任务若含列表滚动则无法探索 | 首版不加，G0 选参考任务时避开必须滚动的流程 | 产品，G0 前 |
| 6 | checkpoint 频率与磁盘开销 | 恢复粒度与 IO 成本 | 每轮提交轻量账本；完整 checkpoint 在 `checkpoint` 步骤、暂停、高危步骤前后 | MausBot（并与 09 存储章对齐） |
| 7 | 模型摘要失败时的降级 | 4.9 压缩兜底 | 退化为确定性裁剪到硬上限，事件标记 `degraded`，证据不删除 | Agent 与测试发布工程师 |
