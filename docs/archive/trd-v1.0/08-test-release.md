## 8. 测试、验收与发布

本章回答两个问题：每个 LY/NFR 用什么证据证明；什么条件下允许打开发布标签。依据 PRD v2.8 第 11–14 节与附录 B；模块名、端口名、错误码族以 `00-CONTRACT.md` 为准，测试细节引用 04–07 章。数字只来自 PRD；PRD 未给出的一律标注“估算/待实测”。

### 8.1 测试分层

测试按“契约 → 单元 → 集成 → 端到端 → 真实窗口”五层组织。越往下越快、越便宜，越往上越接近真实、越少跑；CI 只到假环境为止。

| 层 | 运行位置 | 覆盖什么 | 明确不覆盖 | 对应门 |
|---|---|---|---|---|
| 契约测试 | `node --test`，Windows + Ubuntu | `contracts/*` 的 Zod schema 正反用例；`schemaVersion` 升级与拒绝策略；错误码登记表快照；IPC 通道白名单与载荷 schema；Workflow/Trace/Skill/Candidate/DevicePort/RunRequest/RunEvent 的字段约束 | 业务行为、设备与模型、UI | G1 |
| 单元测试 | 同上，纯内存 | Loop 状态机、护栏、断言引擎、Workflow 运行时、编译器、修复/进化、上下文组装与压缩、资产库、调度器、模型响应解析、设备探测策略；全部协作者用替身 | 真实进程、真实文件系统语义、真实图像/OCR 质量 | G1 |
| 集成测试 | 同上，临时目录 + 子进程 CLI | `app/*` 服务层接线：`RunController + MockDevice + FakeModel + AssetStore + EventSink`；CLI 子进程；IPC 主进程处理器；导入导出往返；原子写入与崩溃后重开；日志与 Trace 落盘 | 真实窗口、真实模型端点、真实网络 | G1（CLI 子集被 G2/G3 复用） |
| 端到端（GUI） | `windows-latest`，G4 起 | Electron 内置浏览器视角的完整对话流：下目标 → 运行状态卡 → 停止/立即中断 → Candidate 审查卡 → 发布/拒绝；事件乱序、重复、缺口与窗口重开恢复 | 真实设备、真实模型；像素级视觉走人工 | G4 |
| 真实窗口验证 | 本地 / 干净 Windows VM，人工执行 | G0-0 至 G0-9（06 §6.9）；参考任务 pilot；安装/启动/卸载；真实输入方式与闪烁、高 DPI、窗口状态 | 不进 CI；不能替代自动化测试，也不被自动化替代 | G0 / G4 |

**测试目录**（与 00-CONTRACT §3 的 `test/` 对齐）：

```text
test/contract/      契约与 schema 测试
test/unit/          模块单元测试
test/integration/   接线、CLI、IPC、资产库测试
test/e2e/           GUI 端到端（G4 起）
test/fixtures/      合成帧、Workflow、Skill 包、IPC 载荷、Golden Trace
```

**通用规则**

- CI 中禁止真实游戏窗口、真实模型端点和真实桌面输入；`npm test` 与 G2/G3 必须在无设备、无模型、无网络条件下通过（NFR-02）。
- 所有测试使用注入时钟与确定性帧提供器；禁止依赖真实 `Date.now()`、随机数、网络、文件排序或执行时序。等待类断言使用事件与假定时器，不用固定 `sleep`。
- 每个测试使用独立临时资产库与独立用户数据目录；测试可并行执行，不共享端口、临时文件或全局状态。
- 测试失败即失败；不允许用重试掩盖不稳定。发布前隔离清单必须为空；任何被跳过的用例必须在验收报告中列出并说明原因。
- 真实窗口验证按 PRD 附录 B 单独记录环境（游戏版本、分辨率、语言、输入模式），自动化通过不替代真实窗口记录。

### 8.2 假设备与假模型

NFR-02 要求核心逻辑在无真机、无模型条件下可测。实现方式是“端口替身 + 组合根注入”，不是在生产代码里写测试分支。

**FakeModel** 实现 `ModelPort`（04 §4.8）：

```ts
type FakeModelScript = {
  profile: ModelProfile;                 // 能力、上下文上限、价格
  steps: Array<
    | { kind: 'action'; output: ActOutput }
    | { kind: 'raw'; text: string }       // 原始输出，用于解析失败
    | { kind: 'error'; code: string; afterMs?: number }
  >;
  usagePerCall?: Usage;
};
```

- 按脚本顺序返回结构化 `ActOutput`，记录每次调用的 `DecisionInput`、`callId`、耗时与 usage，供预算、上下文与日志断言。
- 可注入解析失败、超时、鉴权失败、网络失败、能力不符；可返回“自报 done”但故意不成立的动作，用于独立终点断言测试。
- 提供 `assertModelCalls(n)` 与 `assertNeverCalled()`：复跑、Smoke 模式下模型被调用即抛错（LY-07）。

**MockDevice** 实现 `DevicePort`（06 §6.1、§6.8）：

- 注入确定性时钟与帧提供器；帧由 JSON fixture 合成（尺寸、内容、变化时间线可编排），不包含真实游戏画面。
- 记录每次方法调用的时间戳、参数、结果与 `outcome`（`not_sent` / `sent` / `unknown`），供 NFR-03、探测链与输入策略测试断言。
- 覆盖 06 §6.8 的 16 个故障注入点（黑帧、窗口丢失、绑定不匹配、输入方式被拒、发送前后超时、取消、慢截图、帧尺寸变化、无安全探测目标、`anchored_touch` 不可用/不恢复、光标移动、前台未授权、最小化、探测内部失败）。
- `FakeProbeVerifier` 返回预设的探测断言结果；真实断言引擎在独立单测中覆盖。

**确定性**

- 帧、OCR 文本、锚点结果与断言求值输入均由 fixture 固定；测试不依赖真实 OCR 引擎，也不依赖 MaaFramework 初始化。
- 模型适配器与设备适配器的生产实现通过组合根注入；测试构造 fakes，生产构造真实适配器。`core/*` 不感知替身。
- 测试启动时安装网络守卫：除显式标记的本地 mock 传输外，任何出站连接直接失败。
- 时间相关断言（2 秒停发、超时、退避）使用 MockDevice/FakeModel 记录的时间戳与假定时器，不消耗真实时间。

**NFR-02 通过口径**：`npm test`、`npm run accept:compile`、`npm run accept:repair` 在未安装/未启动真实游戏、未配置模型 API Key、无出站网络的机器上全部通过；测试进程不加载 MaaFramework 原生绑定（由 Mock 组合保证，测试另行断言生产适配器未被导入）。

### 8.3 故障注入矩阵

每行都是一条自动化用例（或一组参数化用例）。矩阵覆盖：`progressFields` 缺失/为空/未知/无交集、探测缓存失效、纠正步骤边界、待确认副作用阻断、Skill 门控三类注入、Canary 证据隔离、单一活跃候选、导入包校验失败，以及 04–06 章定义的运行时、模型与设备故障。

| 编号 | 注入点（层 / 方式） | 预期错误码 / 拒绝码 / 事件 | 预期状态 | 断言（自动位置） |
|---|---|---|---|---|
| F-01 | 编译/升级/导入：Workflow 缺 `progressFields` | `CANDIDATE_INVALID` / `progress_fields_missing`，子原因 `missing` | Candidate 被拒；生成只读迁移审查卡（`migration_read_only`）；不发布、不运行、不调度 | 审查卡展示建议字段；资产库无新版本；运行与调度入口禁用（G2） |
| F-02 | 同上：`progressFields: []` | 同上，子原因 `empty` | 同上 | 同上 |
| F-03 | 同上：引用状态账本未知字段 | 同上，子原因 `unknown_field` | 同上 | 未知字段名出现在诊断；审查卡可选字段只来自账本契约 |
| F-04 | 同上：只引用时钟/动画等无关字段 | 同上，子原因 `unrelated` | 同上 | 关联校验按 6.4 的字段交集公式判定失败 |
| F-05 | 同上：`noProgressWindowSteps` 缺失或为 2 / 21 | `CANDIDATE_INVALID` / `progress_config_invalid` | 只读迁移审查；不可运行 | 边界 3 与 20 合法，越界拒绝 |
| F-06 | 导入：`schemaVersion` 高于当前支持 | `CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | 导入直接拒绝，不猜测迁移；已发布资产不变 | 原包不动；无新版本写入 |
| F-07 | 导入：缺失 `schemaVersion` | 按旧包进入只读审查；`progressFields` 不合格时回到 F-01–F-04 的码 | 导入原件不改写，只生成审查卡 | 审查卡为只读；确认后生成新 Candidate |
| F-08 | 导入：`CHECKS.json` 校验和不符 | `STORE_CHECKSUM_MISMATCH` | 导入拒绝；不写入已发布资产 | 目标资产库内容哈希不变 |
| F-09 | Skill 包：结构非法（缺 manifest、非法 permissions、越权字段） | `SKILL_PACKAGE_INVALID` | 安装拒绝；注册表不变 | 旧版本仍可加载；错误详情可审计 |
| F-10 | Skill 版本：同版本不同内容 | `SKILL_VERSION_CONFLICT` | 拒绝覆盖；版本不可变 | 旧版本文件哈希不变 |
| F-11 | 设备：环境指纹 7 个字段任一变化（参数化 7 组） | —（`probe.completed.cacheHit=false`） | 运行前重新探测；不在任务中途探测 | 每组字段各触发一次失效；缓存记录更新为新指纹（G1） |
| F-12 | 设备：连续 2 次复跑首个输入“接口成功但后置断言不成立” | 当前运行 `WORKFLOW_ASSERTION_FAILED`；缓存标记 `suspect` | 当前复跑安全停止；下一次运行前重探测 | 本次运行中途探测点击数为 0；suspect 记录与下次 `cacheHit=false` 可查 |
| F-13 | 设备：无安全且可观察的探测目标 | —（输入方式状态 `unverified`） | 不执行探测点击；要求用户确认或前台模式 | 设备调用日志中探测点击数 0 |
| F-14 | 设备：`AnchoredTouch` 置顶/不透明度未恢复，或被遮挡时异常变化 | —（该游戏档案停用记录） | 停用该输入方式；本次探测不得标记已验证 | 窗口状态前后对比有残留即判失败；闪烁与恢复写入探测日志 |
| F-15 | 设备：截图黑帧 / 绑定层截图异常 | `DEVICE_CAPTURE_FAILED`（detail `black_frame` 等） | 回退下一种截图方式；持续失败运行 `Failed` | 回退路径被调用；Trace 保留 |
| F-16 | 设备：绑定后窗口消失 / PID、类名、启动时间变化 | `DEVICE_WINDOW_LOST` / `DEVICE_BINDING_MISMATCH` | 零新输入；运行 `Failed` | 设备调用日志无后续发送 |
| F-17 | 设备：运行中帧尺寸变化 | `DEVICE_GEOMETRY_UNSUPPORTED`（detail `frame_size_changed`） | 下一步输入前停止 | 不存在按旧尺寸换算后发出的越界坐标 |
| F-18 | 设备：等待中或发送边界调用 `cancel` | `DEVICE_CANCELLED` | 取消返回后零新发送；在途发送记 `unknown` | cancel 与最后一次发送间隔 ≤2000ms（NFR-03） |
| F-19 | 运行时：纠正落在边界 A / B / C（三组） | —（`CancelStepResult`：`cancelled_before_input` / `wait_ended` / `deferred_to_verify_boundary`） | A 不进入 Acting；B 立即结束等待；C 显示“纠正待生效”，等断言或 `timeoutMs` 后在下一轮生效 | 回执枚举与 04 §4.3 一致；A/B 无输入发送 |
| F-20 | 运行时：立即中断已发输入的 `readOnly` / `reversible` 步骤 | 步标记 `interrupted`；后置断言结果记未知 | 只读重观察确认状态后继续 Loop | 不假设断言成立；`interrupted` 不计无进展 |
| F-21 | 运行时：立即中断已发或结果未知的 `irreversible` / `dangerous` 步骤 | `side_effect.interrupted` + `pendingSideEffect`；恢复返回 `RUN_RESUME_BLOCKED` | 安全停止（`Aborted` 或 `Failed`）；确认前禁止重试该步及任何后续副作用步骤 | 后续副作用步骤调用数 0；危险步骤重试重新逐项授权；确认“已执行/未执行/无法确认”三去向均可走 |
| F-22 | 护栏：探索或无人值守执行未授权 `dangerous` 动作 | `AUTHORIZATION_REQUIRED` / `dangerous_step_unconfirmed` | 零输入；等待授权；调度任务不启动 | `guard.rejected` 事件与授权卡记录一致 |
| F-23 | 护栏：动作不在工具白名单 | `MODEL_TOOL_NOT_ALLOWED` / `unknown_tool` | 拒绝本步；零输入 | 白名单外动作从未到达设备层 |
| F-24 | 护栏：坐标越界或锚点不可解析 | `MODEL_ACTION_INVALID` / `coordinate_out_of_bounds`、`anchor_not_found` | 拒绝本步；零输入 | 设备调用数为 0 |
| F-25 | 预算：步数 / 时长 / token / 费用分别耗尽（四组参数化） | `BUDGET_EXCEEDED` / 对应 `detail` | `BudgetExhausted`；Trace 完整保留 | 运行报告终止原因与预算快照一致；Trace 可编译或诊断 |
| F-26 | 恢复：checkpoint 校验不匹配 | `WORKFLOW_CHECKPOINT_MISMATCH` | 恢复被拒；安全停止并保留证据 | 不从错误账本状态继续执行 |
| F-27 | 存储：原子写入期间杀子进程 / 注入 rename 失败 | —（进程级故障） | 重开资产库后已发布版本完整可用 | 旧版本哈希不变；无半成品可见；临时文件不参与读取（NFR-04） |
| F-28 | 运行时：单字段无变化 / 多字段中仅 `progressFields` 全部无变化 / 同动作重复 3 次 | `no_progress.detected` | 复跑 `Failed` 并标 stale；探索先强制换策略一次，仍无进展则 `Failed` | 非 `progressFields` 变化不重置计数；窗口默认 5、范围 3–20；同动作阈值 3 次 |
| F-29 | 运行时：被中断步骤与无进展计数 | —（诊断记录） | `interrupted` 不计入无进展步数，但进入诊断 | 计数不变；诊断含该 `stepId` |
| F-30 | 上下文：达到 70% / 85% 触发压缩，且模型摘要失败（两组） | —（`context.assembled.compressed=true`，`degraded=true`） | 压缩执行；摘要失败退化为确定性裁剪 | 约束层、目标层、状态账本不丢失；关键结论可回溯；近期轨迹层 ≤20% 上限 |
| F-31 | 运行时：模型自报 `done` 但 `goalAssertions` 不成立 | —（拒绝进入 `Done`） | 继续运行或按失败策略停止；终态不是 `Done` | 终点断言独立求值记录存在 |
| F-32 | 模型：连续两次输出无法解析 | `MODEL_PARSE_FAILED` | 第一次失败重试 1 次，仍失败终止 `Failed` | 模型调用恰好 2 次；重试 token 计入预算 |
| F-33 | 模型：超时 / 鉴权失败 / 网络非 2xx / 图片能力不符（四组） | `MODEL_TIMEOUT` / `MODEL_AUTH_FAILED` / `MODEL_REQUEST_FAILED` / `MODEL_CAPABILITY_UNSUPPORTED` | `Failed`；不进入探索 | 错误码映射正确；日志无密钥与完整请求头 |
| F-34 | Skill 门控①：A 分量 0.35/0.30/0.21（总 0.86，`strength=0.3`）对 B 0.15/0.10/0（总 0.25，`strength=0.8`） | —（选择结果与审计日志） | 选中 A；交换两者 `strength` 后结果不变 | 审计可离线复算三项分量、总分与平局路径；未选中 Skill 正文未加载 |
| F-35 | Skill 门控②：与历史被拒候选相似度 >0.80 的新候选；另有 ≤0.80 负对照 | `CANDIDATE_INVALID` / `rejected_direction_repeat` + 命中 Candidate ID（仅 >0.80） | >0.80 整份拦截；≤0.80 放行生成 Candidate | 负对照不被误拦；审计记录相似度与命中 ID |
| F-36 | Skill 门控③：包含 6 处原子编辑的候选 | `CANDIDATE_INVALID` / `edit_budget_exceeded` | 整份拒绝 | 不截断到 4 处、不发布、不生成半成品版本 |
| F-37 | Canary：证据 Trace 与候选池重叠；隔离后不足 3 条 | —（badge `canary_insufficient`；仅靠重叠凑满时为 `canary_insufficient_with_overlap`） | 证据 Trace 整条排除；不足 3 条不下胜负结论 | 有效 Canary 重叠 Trace 数 0；特殊 badge 单独展示，不显示为普通“证据不足” |
| F-38 | Canary：同一 Skill 已有活跃候选时生成新候选 | —（排队记录） | 新候选排队；不运行 Canary、不进入审查 | 审计记录排队原因与跨候选复用 Trace ID 数；活跃候选数 ≤1 |
| F-39 | 进化/修复：缺证据引用或未经用户确认即尝试发布 | `CANDIDATE_INVALID` / `evidence_ref_missing`；发布门拒绝未确认候选 | 不生成新版本；未确认发布计数 0 | 发布审计完整；每个 diff 修改点可追溯到 Trace 步骤或反馈 ID |
| F-40 | 修复/进化作业：尝试驱动设备或修改已发布资产 | —（结构校验/边界拒绝） | 作业只读 Trace，只产出 Candidate；零设备输入 | `DevicePort` 调用数 0；已发布资产哈希不变；未声明动作类型被结构校验拒绝 |
| F-41 | IPC：未知通道 / 非法载荷 | `IPC_CHANNEL_UNKNOWN` / `IPC_PAYLOAD_INVALID` | 主进程拒绝；核心状态不变 | 渲染进程收到结构化错误；无副作用 |
| F-42 | 调度：定时触发与手动启动同时发生 | `RUN_ALREADY_ACTIVE` | 单一 Loop；后到者被拒并留记录 | 设备输入只来自一个运行；记录可查 |
| F-43 | 导入：包内包含 `dangerous` 步骤 | —（导入不运行）；首次运行 `AUTHORIZATION_REQUIRED` | 导入不自动运行、不自动授权 | 逐项授权后才执行；版本变化后重新授权 |

所有行均落在 G1 的 `npm test`，其中 F-01–F-10 与 F-34–F-39 的迁移、编译、Skill 语义部分同时被 G2/G3 的验收脚本复跑。矩阵新增用例时先登记编号，再写测试；不得以“手工验证过”替代自动化用例，真实窗口项除外。

### 8.4 Golden Trace

Golden Trace 是编译等价与回归的基准证据。分两级，避免把真实游戏画面与账号信息带进公开仓库（PRD §10.3）。

| 级别 | 来源 | 存放 | 用途 |
|---|---|---|---|
| `GOLDEN-SYN` | 合成帧生成器按固定种子生成的可重置 UI 场景；人工编写的录制脚本走 `MockDevice` | 仓库 `test/fixtures/golden/` | `npm test`、`accept:compile`、`accept:repair` 的 CI 基准 |
| `GOLDEN-REF` | G0 参考任务的真实人工录制 Trace（PRD §2.2） | 本地/私有证据目录；仓库只存 `manifest` 与哈希索引 | G2/G4 的真实输入验证与 pilot 证据 |

**存储与清单**

```ts
type GoldenTraceManifest = {
  goldenVersion: number;                 // 夹具内容版本，随内容变更递增
  traceId: string;
  source: 'synthetic' | 'reference_recording';
  schemaVersion: number;
  compilerVersion: string;               // 等价判定的作用域
  traceSha256: string;
  frameSha256: string[];                 // 内容寻址帧
  envFingerprint: EnvFingerprint;        // 06 §6.4
  sanitization: 'none' | 'masked';
  expectedExecutableHash: string;        // 该 compilerVersion 下的期望值
};
```

- 目录形态（估算）：`test/fixtures/golden/v<goldenVersion>/`，内含 `trace.json`、`frames/<sha256>.png`、`env.json`、`manifest.json`。
- `GOLDEN-REF` 的原始截帧不入公开仓库；索引记录 `sha256`、录制日期、游戏版本、分辨率、语言与输入模式，原始证据由本地保留并按需提供给审查者。

**版本**

- `goldenVersion` 只随夹具内容变化；`compilerVersion` 是等价判定的作用域（PRD §7.2、05 §5.6）。
- 契约 `schemaVersion` 升级时，Golden Trace 同步迁移并提升 `goldenVersion`；迁移测试与迁移审查卡必须同时更新。
- 期望哈希与夹具同目录保存；禁止在测试运行时自动写入期望值。

**编译等价判定**

- 同一 Trace、同一 `compilerVersion` 与参数下，两次编译的 `executableHash` 必须相同（LY-05）。
- `assist='annotations_only'` 与 `assist='off'` 的可执行哈希必须相同；模型标注只进入 `annotations[]`。
- 篡改 Trace（改坐标、删步骤、改断言）后，哈希必须变化或返回拒绝码；不得静默产出等价 Candidate。

**更新流程**

1. 新增或重录 Trace，完成脱敏与哈希计算；
2. 本地编译两次，确认稳定，记录与旧 Golden 的差异及原因；
3. 由编译器负责人与测试发布工程师共同复核差异；
4. 在独立提交中更新夹具与 `expectedExecutableHash`，提升 `goldenVersion`；
5. Windows 与 Ubuntu 上 `npm test`、`accept:compile` 全绿后合并。

缺陷修复不得在同一提交里静默改写期望哈希；确属预期变化时必须写明理由与影响面。

### 8.5 验收脚本

四个验收脚本全部是跨平台 Node ESM（`node scripts/*.mjs`），不依赖 Unix Shell；路径用 `node:path`，子进程用 `process.execPath`，在 PowerShell、cmd 与 bash 下行为一致。每个脚本：

- 通过时退出码 0，任一用例失败退出码非 0；不允许“警告但通过”；
- 输出机器可读报告 `artifacts/accept/<gate>/report.json` 与摘要 `summary.md`，报告包含 `commit`、`lockfileSha256`、`nodeVersion`、`os`、用例清单、失败详情与证据路径；
- 报告 schema（`AcceptanceReport`）在 `contracts/reports.ts` 登记并随 `schemaVersion` 管理；
- 不访问真实游戏窗口、真实模型或出站网络（G4 的 pilot 证据校验除外，它只读取本地证据文件）。

#### G1：`npm test`

- **前置**：`npm ci` 成功；`.nvmrc`、`engines` 与 `package-lock.json` 一致；无模型 Key、无游戏进程、无网络。
- **步骤**：`npm run lint`（Biome）→ `npm run typecheck`（`tsc --noEmit`，strict + NodeNext）→ `node --test`（契约、单元、集成三层，含 8.3 全矩阵）；Windows 与 Ubuntu 各跑一遍。
- **通过判据**：lint、typecheck 零错误；测试 0 失败、0 原因不明的跳过；矩阵 F-01 至 F-43 对应的自动化用例全部存在且通过；测试报告断言 `MockDevice`/`FakeModel` 生效、生产设备与模型适配器未被导入。
- **证据**：JUnit/TAP 报告、`report.json`、失败用例截图（如有）、覆盖率报告（仅供参考，不作门）。

#### G2：`npm run accept:compile`

- **前置**：G1 全绿；`GOLDEN-SYN` 清单完整且哈希校验通过；本地环境存在 `GOLDEN-REF` 时一并执行。
- **步骤**：对每条 Golden Trace 连续编译两次并比较 `executableHash`；执行 `assist` 开/关对比；对篡改 Trace 断言哈希变化或拒绝码；对迁移夹具（`progressFields` 缺失、为空、未知、无交集、`noProgressWindowSteps` 越界、高版本、缺版本、校验和错误）逐一断言只读迁移审查卡或对应拒绝码；导入导出往返后再次编译。
- **通过判据**：全部等价断言成立；迁移夹具全部进入只读审查，未写入已发布资产、不可运行或调度；拒绝码与 05 §5.6 全表一致；无网络、无模型调用。
- **证据**：`report.json` 记录每条 Trace 的两次 `executableHash`、夹具版本、拒绝码与审查卡徽标；CI 留存。

#### G3：`npm run accept:repair`

- **前置**：G1 全绿；FakeModel 脚本与诊断夹具就绪；Skill 门控用例包就绪。
- **步骤**：注入断言失败 → 生成诊断包 → FakeModel 返回结构化补丁 → 断言修复作业只产出 Candidate、零设备输入、零已发布资产修改；校验修复 Candidate 的 schema 合法且未引入未声明动作类型；执行 Skill 门控三类注入（F-34/F-35/F-36）、Canary 证据隔离（F-37）、单一活跃候选（F-38）与发布阻断（F-39）。
- **通过判据**：PRD 附录 B 的 G3 条件逐条成立；三类门控注入 100% 正确处置；Canary 隔离后不足 3 条时徽标正确；同一 Skill 活跃候选 ≤1；修复与进化候选发布前均通过自动化结构/证据校验，且用户确认未被自动化替代。
- **证据**：每个 Candidate 的 diff、证据引用、门控审计日志、Canary 排除清单与 `report.json`；CI 留存。

#### G4：`npm run accept:pilot`

- **前置**：G0 证据索引完整；G1–G3 全绿；安装包与合规产物已生成；pilot 证据报告（`artifacts/pilot/report.json`）由人工参考任务执行后产出。
- **步骤**：校验 pilot 报告字段与环境记录；按 PRD §12.1 逐项核对阈值（复跑成功率 ≥95%，20 次运行跨 ≥5 个会话；正常复跑模型调用 0；首次生成耗时 ≤30 分钟；修复成功率 ≥80%，10 个注入故障、2 次补丁内通过；崩溃 100 次 0 次；空闲 RSS ≤500MB；压缩后状态召回 ≥95%；输入探测非预期残留 0；死循环注入 100% 停止；待确认副作用后继续执行 0；Canary 重叠 0、活跃候选 ≤1；未确认发布 0；Skill 提案可追溯率 100%）；核对安装包哈希、内容清单与合规记录；执行替换/重新链接证据检查；执行 `DirectML.dll` 不存在检查。
- **通过判据**：所有报告字段齐全且达到阈值；安装包、合规记录与 SBOM 指向同一构建；替换验证证据通过；无高危缺陷（崩溃、数据损坏、密钥泄漏、未授权危险动作、LGPL 违规）；否则退出码非 0。
- **证据**：`report.json`、安装包与哈希、合规记录、SBOM、替换验证记录、pilot 原始报告与人工检查签署。

```ts
type PilotReport = {
  referenceTask: { gameId: string; gameVersion: string; taskId: string; environment: EnvFingerprint };
  rerun: { runs: number; sessions: number; passed: number; modelCalls: number };
  generation: { completed: boolean; elapsedMinutes: number };
  repair: { injectedFaults: number; fixedWithinTwoPatches: number };
  crash: { runs: number; crashes: number };
  resources: { idleRssMb: number };
  compression: { questions: number; correct: number };
  audit: { unconfirmedPublishes: number; traceableSkillCandidates: number; totalSkillCandidates: number };
  verdict: 'pass' | 'fail';
};
```

### 8.6 CI

**触发与阻断**

- `pull_request`、推送到主分支、发布标签（`v*`）都触发完整流水线；发布标签额外执行打包与合规作业。
- 主分支开启必需状态检查；任何必需作业失败都阻止合并与打标签。必需作业不允许 `continue-on-error`。
- 同一分支新提交取消旧的进行中运行；发布标签构建不并发覆盖，同一标签只产出一份制品。

**Node 与工具链**

- `.nvmrc`、`package.json` 的 `engines` 与提交的 `package-lock.json` 固定同一 Node 主版本；CI 用 `actions/setup-node` 的 `node-version-file` 读取 `.nvmrc`，不使用 `lts/*` 之类浮动标签。
- `npm ci` 校验锁文件与 `package.json` 一致；`actions/setup-node` 的 `cache: npm` 只缓存 npm 全局缓存，不缓存 `node_modules`；原生包每次重新安装。
- TypeScript 使用 strict + NodeNext；CI 执行 `tsc --noEmit`。
- Biome 作为唯一 lint/format 工具，`biome ci` 有诊断即失败。

**作业**

| 作业 | Runner | 内容 | 失败影响 |
|---|---|---|---|
| `quality` | ubuntu-latest | `npm ci` → Biome → typecheck → 契约/单元/集成测试 | 阻断合并 |
| `test-windows` | windows-latest | 同上，另跑 Windows 专属路径（原子写入、路径大小写、CLI 子进程） | 阻断合并 |
| `e2e` | windows-latest，G4 起 | 构建应用后跑 Playwright 假设备/假模型用例 | G4 起阻断发布 PR |
| `package` | windows-latest，主分支与标签 | 构建 → electron-builder 打包 → 静默安装/`--smoke`/卸载冒烟 | 阻断标签发布 |
| `compliance` | ubuntu-latest，主分支与标签 | 生成 SBOM、`THIRD_PARTY_NOTICES`、许可证检查、LGPL 记录与实际制品一致性检查 | 阻断标签发布 |
| `release` | 标签 | 汇总以上结果，校验全部通过后产出发布包与哈希 | 任一前置失败则不产出 |

- 每个作业设置超时（估算 30 分钟）；超时按失败处理，不无限等待。
- 测试作业不注入任何密钥；模型行为全部由 FakeModel 提供。发布签名（若后续启用）只存在于 `package`/`release` 作业的受保护环境。
- 建议启用仓库密钥扫描（GitHub secret scanning 或 gitleaks）与 `npm audit` 定时巡检；前者命中即阻断，后者作为安全公告，不单独构成发布门。
- 托管 Windows runner 是非交互环境：不跑真实游戏截图、键鼠与桌面验证；真实窗口验证按 8.1 第 5 层在本地或干净 VM 完成并留证。

### 8.7 打包

**流水线**

`npm run build`（electron-vite）→ `npm run package`（electron-builder，NSIS，Windows x64；PRD §0 仅 Windows 10 1903+ / 11 x64）→ `npm run release:check`（产物清单、哈希、合规与安装冒烟）。

**安装包内容清单**

| 路径 | 内容 | 检查 |
|---|---|---|
| `lingyi.exe` | Electron 主程序 | 存在且可启动 |
| `resources/app.asar` | 应用代码与渲染资源 | 不含 `test/`、fixtures、`.env`、密钥、Trace |
| `resources/app.asar.unpacked/` | 原生模块（Maa 绑定等） | 可加载；文件可替换 |
| `resources/maa/` | 随包分发的 MaaFramework DLL 及原生依赖 | 版本与合规记录一致；逐个哈希登记 |
| `LICENSES/` | GPL-3.0、LGPL-3.0 全文及第三方许可证 | 缺一即发布失败 |
| `THIRD_PARTY_NOTICES.md` | 依赖与原生组件声明 | 与实际制品一致 |
| `LGPL-COMPLIANCE.json` | LGPL 合规记录 | 与实际文件哈希一致 |
| `sbom.cdx.json` | CycloneDX SBOM | 由锁文件与原生组件清单生成 |
| `BUILD-INFO.json` | commit、lockfile 哈希、Node 版本、构建时间 | 与验收报告一致 |

**禁止项**：`DirectML.dll`（除非按 8.8 记录并验证删除后可用）；开发依赖；测试夹具与真实游戏截图；任何密钥或用户数据。

**安装/启动/卸载验收**

- 自动冒烟（`package` 作业）：在干净的 `windows-latest` 上静默安装（NSIS `/S`）→ 运行 `lingyi.exe --smoke`（加载原生模块、读取版本、初始化核心、以 0 退出，不打开游戏窗口）→ 静默卸载 → 断言进程退出、程序文件移除、用户数据目录按文档保留或删除。
- 人工检查（G4）：在干净 Windows 10 1903+ 与 Windows 11 x64 各执行一次图形化安装、首次启动、卸载；记录安装包哈希、系统版本、结果与截图。
- 卸载默认移除程序文件；`%APPDATA%/lingyi` 用户数据是否保留由安装器选项决定并在发布说明写明（估算实现，待产品确认）。
- `resources/maa/` 必须位于可被用户替换的位置；代码签名、哈希或完整性校验不得阻断替换（PRD §14 替换验证）。

### 8.8 许可与合规自动化

NFR-08 与 PRD §14 要求“依赖版本锁定；发布前生成许可证、第三方声明与 LGPL 合规记录，缺失或替换/重新链接验证失败时不得发布”。合规是发布流水线的一部分，不是发布前的手工整理。

**输入**

- `package-lock.json`（npm 依赖）；
- `compliance/native-components.json`（原生组件清单：MaaFramework DLL 及其捆绑的 OpenCV、ONNX Runtime、DirectML、QuickJS、ViGEm 等，逐项记录版本、来源、许可证、哈希与获取方式）；
- `compliance/overrides.json`（人工核对记录：对锁文件中缺少 `license` 字段的包，如 `@maaxyz/maa-node` 及其平台包，登记核实后的许可证、来源与证据文件；没有记录即失败）；
- 安装包与解包目录。

**输出与检查**

| 产物 / 检查 | 内容 | 失败条件 |
|---|---|---|
| `sbom.cdx.json` | 由 npm 内置 `npm sbom`（CycloneDX）生成 npm 依赖，合并原生组件清单 | 生成失败、与锁文件/组件清单不一致 |
| `THIRD_PARTY_NOTICES.md` | 每个生产依赖与原生组件的名称、版本、许可证、来源、版权行 | 任一生产依赖无许可证且无有效人工记录；出现禁止许可证（Commons Clause、AGPL、SSPL、BUSL 等，清单需法务确认） |
| `LICENSES/` | GPL-3.0、LGPL-3.0 全文及各第三方许可证 | 缺失或许可证文本不完整 |
| `LGPL-COMPLIANCE.json` | 见下表字段 | 任一必填字段缺失、与实际制品哈希不一致 |
| `DirectML.dll` 检查 | 安装包内是否存在 | 存在且无例外记录；或例外记录不完整/删除测试证据缺失 |
| 替换/重新链接验证 | 干净安装后替换 Maa DLL 或独立进程二进制，应用可加载、启动并通过核心冒烟 | 替换被签名/哈希/完整性校验阻断；或冒烟失败 |

**LGPL 合规记录字段**（PRD §14、附录 A 的合规要求）

| 字段 | 内容 | 自动核对 |
|---|---|---|
| `maaVersion` | MaaFramework 精确版本与来源（仓库/发布页/绑定版本） | 与安装包内文件版本一致 |
| `distributedFiles` | 实际分发的每个 Maa 文件路径与 sha256 | 逐文件哈希比对安装包 |
| `modified` | 是否修改过 MaaFramework 文件；若修改，附修改内容、变更声明、修改部分源码与构建方法 | 修改标志与源码提供字段联动 |
| `distributionPath` | `bundled_binary` 或 `user_installed_runtime` | 枚举合法；`user_installed_runtime` 须附“安装包不含 Maa 二进制、加载系统路径、版本兼容、可替换”四项证据，否则改判 `bundled_binary` |
| `integrationForm` | `dynamic_link`（DLL）或 `separate_process`（独立进程） | 与启动方式、文件布局一致 |
| `lgplSection4Path` | `4d0`（重新链接材料）或 `4d1`（合适的共享库机制）及理由 | 枚举合法；与动态链接/独立进程组合自洽 |
| `declarations` | 显著声明使用 MaaFramework 且受 LGPL-3.0 约束；随包 GPL/LGPL 文本；界面版权声明含 Maa 版权与许可证位置；不限制修改与调试逆向；Installation Information 是否适用及提供方式 | 文本存在性自动检查；“显著声明”与界面位置人工复核 |
| `sourceProvision` | `bundled_binary` 时：对应精确版本的源码随包位置或许可证允许的获取方式（含书面要约要求）、构建脚本与构建说明；不得只指向最新版 | 路径/要约文件存在；源码包哈希与记录一致 |
| `replacementVerification` | 干净安装环境、替换前后文件哈希、`--smoke` 退出码、日期与操作者 | 证据文件存在且结果通过 |
| `thirdPartyComponents` | Maa 捆绑的其他原生组件与 DirectML 例外记录 | 与 SBOM/声明合并后无遗漏 |

- `bundled_binary` 必须在记录中显式写明“因分发 MaaFramework 二进制而承担源码提供义务”；替换验证只证明接口兼容与重新链接路径，不能替代源码与声明义务。
- `DirectML.dll` 不需要 GPU 加速时不得分发；若必须分发，记录来源、版本、未修改状态、再分发依据与删除说明，并验证删除后核心功能仍可运行。
- 合规记录是工程发布检查，不替代发布前的法律复核；法务意见单独留档。

### 8.9 发布门

阶段门以 PRD §12.2 为准。每个门都分自动检查与人工检查；任一项不通过即不得进入下一阶段或发布。

| 门 | 自动检查 | 人工检查 | 未通过处置 |
|---|---|---|---|
| G0 选型验证 | 证据索引完整性脚本：G0-0 至 G0-9 的证据文件存在、sha256 与索引一致、无真实游戏画面入库 | 06 §6.9 逐条评审：参考任务、截图与输入被断言证明、≥2 种后台方式或前台决定、版本锚定、`AnchoredTouch` 验证或退化、Electron 加载、崩溃捕获、LGPL 草案、探测副作用 0 | 不进入 G2 编译闭环与 G4 发布；回到选型或调整参考任务 |
| G1 运行时 | `npm test`（Windows + Ubuntu）、lint、typecheck 全绿；8.3 矩阵用例齐备 | 抽查故障矩阵与契约覆盖；确认无真实设备/模型依赖 | 不进入 G2 |
| G2 编译闭环 | `npm run accept:compile` 全绿：等价、篡改、迁移审查卡 | 抽查迁移审查卡语义与拒绝码；确认未写入已发布资产 | 不进入 G3 |
| G3 模型闭环 | `npm run accept:repair` 全绿：修复只出 Candidate、三类门控、Canary 隔离、单一活跃候选 | 抽查诊断包、证据引用与候选结构校验；确认自动化未被用户确认替代 | 不进入 G4 |
| G4 试点发布 | `npm run accept:pilot` 全绿；`package` 与 `compliance` 作业通过；替换验证证据通过；DirectML 检查通过 | 干净 Windows 10/11 安装/启动/卸载；中文与可访问性走查；无高危缺陷；LGPL 记录与法律复核；最终许可证确认（PRD §17） | 不发布；修复后重跑全部门 |

**发布包清单**：安装包、sha256 校验和、SBOM、`THIRD_PARTY_NOTICES`、`LGPL-COMPLIANCE.json`、GPL/LGPL 全文、Maa 对应源码或书面要约、`BUILD-INFO.json`、pilot 与 G0–G3 验收报告。缺任一项，`release` 作业失败。

**阻断规则**：任何门未通过、任何合规产物缺失或与实际制品不一致、任何高危缺陷（崩溃、数据损坏、密钥泄漏、未授权危险动作、LGPL 违规）未关闭，均不得发布；不得用“先发布再补记录”绕过。

### 8.10 验收映射

**LY 条目**

| 需求 | 契约字段 / 测试钩子 | 验收方式 |
|---|---|---|
| LY-01 窗口发现与能力探测 | `MockDevice`、`ProbeCacheKey`、`ProbeCacheRecord`、`InputProbeResult`、窗口状态快照 | `npm test`：F-11–F-14；不支持环境副作用前停止；7 字段逐一失效；退化链生效；G0-1/2/3/4/5/9 真实证据 |
| LY-02 截图、点击、按键与等待 | `Frame`、`InputDispatchResult`、`InputOptions` | `npm test` 各方法语义与三态 `outcome`；G0-1/G0-2 后置断言成立；参考任务 pilot |
| LY-03 人工录制 Trace | `RecordedAction`、`Trace`、`TraceStep`、录制夹具 | `npm test` 录制 → Trace 落盘 → 离线查看帧、动作与结果；G2 使用录制的 `GOLDEN-REF` |
| LY-04 模型探索与预算控制 | `BudgetPolicy`、`BudgetSnapshot`、`run.ended`、`RunReport.modelCalls` | `npm test`：F-25 四类预算参数化，超限进入 `BudgetExhausted` 且 Trace 完整；G3 诊断复用 |
| LY-05 Trace 编译为 Candidate | `Compiler.compile`、`executableHash`、`candidateId` | `npm run accept:compile`：同 Trace 两次编译哈希相同；`assist` 开关不改变可执行哈希；篡改 Trace 哈希变化或拒绝（G2） |
| LY-06 Workflow 断言、分支与重试 | 断言引擎、`onFailure`、`maxRetries`、`no_progress.detected` | `npm test`：F-19/F-28/F-31 及重试/分支用例；故障注入时按策略停止或恢复（G1） |
| LY-07 确定性复跑 | `RunReport.modelCalls`、`decisionSource='workflow'` | `npm test`：复跑期间 FakeModel 被调用即抛错；pilot 报告模型调用 0（G4） |
| LY-08 失败诊断与模型修复 | 诊断包、修复作业、`WorkflowCandidate` | `npm run accept:repair`：注入失败 → 诊断 → 假模型补丁；断言只产出 Candidate、零设备输入（G3） |
| LY-09 Skill 文本加载与相关性 | `SkillRegistry.select`、`RelevanceDecision`、审计字段 | `npm run accept:repair`：F-34；A 0.86 胜 B 0.25；审计可复算；交换 strength 不变；未选中不加载正文（G3） |
| LY-10 资产版本、发布与回滚 | `AssetStore`、版本指针、内容哈希 | `npm test`：发布新版本后一键回滚；旧版本哈希不变；同版本冲突拒绝 |
| LY-11 CLI | `cli/*`、验收脚本子进程 | `npm test`：生成、验证、运行、导入导出 CLI 集成用例；G2/G3 以 CLI 子进程执行 |
| LY-12 Chat 为主的桌面 GUI | IPC 通道清单、`applyRunEvent`、三种卡片 | IPC 契约测试（F-41）；`npm test` 事件重放与 reducer 黄金用例；G4 Playwright 对话流 + 人工不跳页检查 |
| LY-13 本地定时运行 | 调度器、运行锁、历史记录 | `npm test`：F-42 重叠被锁阻止并留记录；定时任务不启含 `dangerous` 的 Workflow |
| LY-14 单文件包导入导出 | `import`/`export`、`CHECKS.json`、`migration_read_only` | `npm test` + `accept:compile`：F-06–F-08；校验失败不写入；旧包只生成只读迁移卡（G2/G4） |
| LY-15 危险动作策略 | `AuthorizationRecord`、`PendingSideEffect`、`guard.rejected` | `npm test`：F-21/F-22/F-43；未授权探索/定时拒绝；已发中断后确认前禁止后续副作用（G1） |
| LY-16 本地数据与密钥保护 | 日志字段、Trace 扫描、密钥存储边界 | `npm test` 扫描日志/Trace/资产无密钥；CI 密钥扫描；发布前制品扫描（G1/G4） |
| LY-17 Skill 自进化提案 | `SkillCandidate.evidence`、`AtomicEdit` | `npm run accept:repair`：F-39/F-40；每个修改点可追溯到 Trace 步骤或反馈 ID（G3） |
| LY-18 进化证据与发布门 | `CanaryResult`、活跃候选状态机、三类门控 | `npm run accept:repair`：F-35–F-38；三类注入 100% 正确；Canary 隔离；活跃候选 ≤1（G3） |
| LY-19 上下文分层与预算分配 | `ContextReport.totalTokens`、六层预算 | `npm test`：构造超限轨迹，断言每步不超过档案上限；约束层与目标层不被挤出（G1） |
| LY-20 上下文压缩与证据回溯 | `EvidenceRef`、`fetchEvidence`、`ContextReport.compressed` | `npm test`：F-30；同一关键状态问答压缩前后一致；按引用取回原帧成功；pilot 召回 ≥95%（G1/G4） |
| LY-21 Agent Loop 状态机 | `RunEvent` 迁移序列、`RunCheckpoint`、`CancelStepResult` | `npm test`：F-19–F-21、F-26、F-29；三边界、整 Loop 取消、checkpoint 恢复、`interrupted` 诊断（G1） |
| LY-22 无进展与死循环检测 | `progressFields`、`noProgressWindowSteps`、`no_progress.detected` | `npm test`：F-28/F-29；单字段与多字段场景按阈值停止；非进度字段变化不重置；`accept:compile` 覆盖迁移不合格（G1/G2） |

**NFR 条目**

| 需求 | 测试 / 检查项 | 验收方式 |
|---|---|---|
| NFR-01 TypeScript strict 与版本固定 | `tsconfig` strict + NodeNext；`.nvmrc`、`engines`、锁文件一致 | CI `quality` / `test-windows`：typecheck、Biome、`npm ci`（G1） |
| NFR-02 无真机、无模型可测 | FakeModel、MockDevice、网络守卫 | `npm test`、`accept:compile`、`accept:repair` 在无设备/无模型/无网络环境全绿（G1–G3） |
| NFR-03 单步超时与取消后 2 秒停发 | 方法级超时、取消纪元、Mock 调用日志 | `npm test`：F-18/F-21；最后一次发送与 cancel 间隔 ≤2000ms（G1） |
| NFR-04 原子写入与崩溃安全 | `AssetStore` 临时文件 + 原子替换、崩溃注入 | `npm test`：F-27；旧版本哈希不变、无半成品可见（G1） |
| NFR-05 Schema 版本与迁移测试 | `schemaVersion` 校验、迁移审查、`CONTRACT_SCHEMA_VERSION_UNSUPPORTED` | `npm test` + `accept:compile`：F-05–F-07；高版本拒绝、旧包审查（G1/G2） |
| NFR-06 日志字段与脱敏 | `runId`、`stepId`、`errorCode`、`durationMs`、日志扫描 | `npm test` 事件字段断言与密钥扫描；CI 密钥扫描；发布制品扫描（G1/G4） |
| NFR-07 干净 Windows 安装、启动、卸载 | NSIS 静默安装、`--smoke`、卸载；人工干净 VM | `package` 作业自动冒烟；G4 人工 Windows 10/11 检查（G4） |
| NFR-08 依赖锁定与许可证/第三方/LGPL 记录 | `compliance` 作业、SBOM、notices、`LGPL-COMPLIANCE.json`、替换验证 | `npm run compliance:check` 与 `release:check`；任何缺失或不一致使标签发布失败（G4） |
| NFR-09 中文界面与兼容条件 | `zh-CN` 字典完整性、对比度令牌、OCR 语言兼容条件、预检阻断 | `npm test` 字典与预检用例；G4 人工中文/可访问性走查；兼容条件缺失时发布按钮禁用（G1/G4） |

### 8.11 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | Node 精确版本与是否跑多版本矩阵 | NFR-01、CI 成本与稳定性 | 单一主版本，以 pi-ai 1.8.0 的 `engines` 与 G1 首次 `npm ci` 结果为准；`.nvmrc`、`engines`、锁文件三者一致；Windows + Ubuntu 双平台跑同一版本 | MausBot |
| 2 | GUI E2E 框架与 CI 范围（承接 07 §7.12-2） | LY-12 的自动化覆盖、CI 稳定性 | G4 引入 Playwright 作 devDependency、锁定精确版本；CI 只跑假设备/假模型用例；托管 runner 无法启动 Electron 时，E2E 转夜间或手动，不阻断 G1–G3 | UI设计师 + MausBot |
| 3 | 安装包与可执行文件是否签名 | 安装信任、SmartScreen 与杀软误报 | 首版不签名，发布说明给出哈希与来源；若要求签名，需采购代码签名证书并加时间戳，另行立项 | 产品 |
| 4 | 真实游戏证据的保存与脱敏 | 合规、隐私、仓库体积 | 仓库只存合成 fixture 与哈希索引；真实截帧/录像存本地或私有证据目录，索引含 sha256、环境、日期；公开发布前复核 | MausBot + 法务合规 |
| 5 | 覆盖率与质量阈值 | 发布门复杂度与团队负担 | 不设全局覆盖率百分比门；以 LY/NFR 行为映射、故障矩阵全绿、四个验收脚本为门；覆盖率报告仅参考 | 产品 |
| 6 | 合规扫描工具与许可证 denylist | NFR-08、法务风险 | npm 内置 `npm sbom` + 自研锁文件检查 + 人工 override 记录；denylist（Commons Clause、AGPL、SSPL、BUSL、无许可证）需法务确认后固化 | 法务合规 + 测试发布工程师 |
| 7 | 验收报告与 `PilotReport` schema 归属 | 自动化可校验性、跨章一致 | 定义在 `contracts/reports.ts` 并纳入 `schemaVersion`；合稿时在 03 章登记 | MausBot（03 章） |
| 8 | 崩溃与运行统计口径 | G4 指标可复现 | 一次运行 = 一次 Loop（含 GUI 启停）；崩溃 = 未捕获异常、进程消失或渲染进程崩溃；100 次 = 参考任务与只读任务合计 | 产品 |
| 9 | 托管 Windows runner 上的安装冒烟与 GUI E2E 可行性 | G4 自动化程度 | 先实现 NSIS 静默安装 + `--smoke` + 卸载；若 GUI 无法在 runner 启动，安装冒烟保留、E2E 转人工并记录 | 测试发布工程师 |
| 10 | 公开仓库最终许可证确认（PRD §17） | 首次公开发布合规 | 默认 Apache-2.0；首次公开发布前由产品与法务确认，并在发布门检查根 `LICENSE`、`NOTICE` 与声明一致 | 产品 + 法务合规 |

本章不新增错误码；测试中出现的所有码均已在 00-CONTRACT §7 或 04–07 章登记，合稿时统一复核。
