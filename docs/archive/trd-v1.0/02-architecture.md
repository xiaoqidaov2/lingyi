## 2. 系统架构与模块划分

### 2.1 架构原则

1. **契约先行**：所有跨模块数据先有 Zod schema，再有实现；`contracts` 是唯一类型来源（PRD §5）。
2. **端口与适配器**：运行时只依赖 `DevicePort`、`ModelPort`、`AssetStore` 接口；MaaFramework 与模型供应商细节留在适配层（PRD §5、§8.3）。
3. **单一应用服务层**：GUI 与 CLI 共用 `app/*`，不各自实现业务逻辑（PRD §5）。
4. **资产不可变**：文件按内容寻址，已发布版本不覆盖；发布状态与当前版本指针在元数据里（PRD §5、LY-10）。
5. **确定性优先**：复跑不调模型；同一 Trace 重复编译结果等价；压缩与选择算法可复算（PRD §5.1、LY-05、LY-07）。
6. **后台优先**：设备输入按消息级方式优先，前台方式必须用户明确同意（PRD §8.2）。
7. **失败安全**：危险或不可逆输入发送结果未知时，先阻断再确认，不猜、不重试（PRD §5.1、LY-15）。
8. **依赖克制**：不引入第二套设备库、通用 Agent 框架或通用工作流引擎（PRD §14）。

### 2.2 进程与部署形态

```text
┌──────────────────────── Electron 应用 ────────────────────────┐
│ Renderer（sandbox，React）                                      │
│   ↕ preload 白名单 API（Zod 校验）                              │
│ Main（Node）                                                    │
│   ipc/router → app/* → core/* → device/* / model/* / store/*    │
│   EventSink → 事件批次 → Renderer；日志与运行报告               │
└─────────────────────────────────────────────────────────────────┘
        │ 可选（G0 拍板）                    │ 进程内复用
┌───────▼──────────────┐          ┌─────────▼─────────┐
│ 设备宿主进程（可选）   │          │ CLI（Node 进程）   │
│  MaaFramework 绑定     │          │ app/* + core/*     │
└───────────────────────┘          └───────────────────┘
```

- **Electron 主进程**承载全部业务逻辑、运行控制、资产与密钥；渲染进程只做界面（§7.1）。
- **设备宿主**有两种形态：Node 绑定在主进程内，或独立进程经本地 IPC 暴露 `DevicePort`。G0 按崩溃隔离、打包体积、延迟与 LGPL 记录拍板（§6.6、§6.11-1）。两种形态下运行时只看到 `DevicePort`。
- **CLI** 以进程内方式复用 `app/*` 与 `core/*`；不启动 Electron，不复制业务逻辑（LY-11）。
- **单实例**：桌面应用使用单实例锁；第二次启动聚焦已有窗口，避免双份调度器与运行锁冲突。
- **无服务端**：除用户配置的模型端点外不访问网络；不上传 Trace、截图或资产（PRD §10.3）。

### 2.3 模块图

```text
                         ┌──────────────┐
                         │  contracts   │  Zod schema + 类型 + 错误码
                         └──────┬───────┘
        ┌───────────────┬───────┼────────┬───────────────┐
        ▼               ▼       ▼        ▼               ▼
   ┌─────────┐    ┌─────────┐ ┌──────┐ ┌────────┐  ┌──────────┐
   │  app/*  │───▶│ core/*  │ │model │ │ device │  │  store   │
   │ 服务层  │    │ 运行时  │ │ 适配 │ │ 适配   │  │ 资产库   │
   └────┬────┘    └────┬────┘ └──────┘ └────────┘  └──────────┘
        │              │
        ▼              ▼
   ┌─────────┐    ┌──────────────┐
   │ main/cli│    │ scheduler/*  │
   └─────────┘    └──────────────┘
```

`core/*` 内部按职责分包：`loop`（状态机与 RunController）、`runtime`（Workflow 执行、断言引擎、账本）、`compiler`、`repair`、`evolve`、`context`、`guard`、`store`（资产库实现）、`scheduler`。

### 2.4 模块职责与边界

| 模块 | 职责 | 明确不做 | 主要依据 |
|---|---|---|---|
| `contracts` | 全部跨模块 schema、类型、错误码、`schemaVersion` | 不含业务逻辑、不读文件、不调模型 | PRD §5、附录 A |
| `core/loop` | RunController、七步状态机、取消/纠正、checkpoint | 不做断言求值、不发设备输入 | §4 |
| `core/runtime` | Workflow 解释执行、AssertionEngine、状态账本、无进展检测 | 不做模型决策、不编译 | §4.5、§5 |
| `core/compiler` | Trace → Candidate、等价判定、拒绝码 | 不发布、不运行 | §5.6 |
| `core/repair` | 诊断包 → 修复 Candidate | 不直接驱动设备 | §4.5、LY-08 |
| `core/evolve` | Skill 进化提案、编辑预算、Canary 隔离 | 不自动发布 | §5.10 |
| `core/context` | 六层决策包、压缩、证据取回 | 不改 Trace、不删证据 | §4.9 |
| `core/guard` | 五项护栏校验 | 不发送输入 | §4.4 |
| `core/store` | 资产读写、版本指针、原子提交、回滚、GC | 不做业务判定 | §9 |
| `core/scheduler` | 本地定时、错过策略、运行锁、历史 | 不运行未发布或含 `dangerous` 的 Workflow | §11.2、LY-13 |
| `device/*` | `DevicePort` 实现、窗口绑定、截图、输入、探测、Mock | 不依赖 `core/*`，不做运行仲裁 | §6 |
| `model/*` | `ModelPort` 实现、OpenAI 兼容适配、FakeModel | 不出现厂商名/模型名于业务层，不绕过护栏 | §4.8 |
| `app/*` | 会话、运行、候选、能力、调度、活动等服务编排 | 不含设备与模型细节 | §5、§7 |
| `main` | Electron 生命周期、IPC 路由、窗口、密钥存储 | 不写业务规则 | §7.1 |
| `renderer` | 界面、对话流、卡片、状态管理 | 不接触设备、模型、文件、密钥 | §7 |
| `cli` | 命令解析与输出，进程内调用 `app/*` | 不复制业务逻辑 | LY-11 |

### 2.5 依赖规则

允许的导入方向（`A → B` 表示 A 可导入 B）：

| 模块 | 允许导入 | 禁止导入 |
|---|---|---|
| `contracts` | `zod` | 其余全部 |
| `core/*` | `contracts`、Node 内置 | `electron`、`react`、具体设备/模型实现 |
| `device/*` | `contracts`、Maa 绑定 | `core/*`、`app/*`、`electron` |
| `model/*` | `contracts`、Pi 适配依赖 | `core/*`、`device/*`、`electron` |
| `core/store` | `contracts`、Node 内置 | `electron`（路径由 app 注入） |
| `app/*` | `core/*`、`contracts` | `electron`、`react` |
| `main` | `app/*`、`core/*`、`device/*`、`model/*`、`electron` | `renderer` |
| `renderer` | `contracts` 的类型（type-only）、React、shadcn | `core/*`、`device/*`、`model/*`、`store/*`、Node 内置 |
| `cli` | `app/*`、`core/*`、`contracts` | `electron`、`renderer` |

强制方式：Biome 的导入边界规则 + CI 检查；跨层导入直接失败（§8.6）。

### 2.6 一次运行的数据流

```text
用户目标 / 调度触发
  → app: 创建会话与 RunRequest（模式、预算、Workflow 引用、窗口绑定）
  → core/loop: 运行锁 → Probing（能力探测/缓存）
  → 循环：Observing → Deciding → Guarding → Acting → Verifying → 记录 → 终止检查
  → Trace 追加写入；事件经 EventSink 到 GUI/CLI/日志
  → 运行报告（RunReport）原子落盘
  → 失败时：诊断包 → 离线修复 → Candidate
  → 编译/修复/进化产出 Candidate → 用户审查 → 发布新版本
  → 复跑：Workflow 决策，模型调用 0
```

关键约束：

- 运行锁按游戏窗口绑定；调度与手动启动互斥（PRD §5.1）。
- 每次决策前重新观察；不假设上一帧仍有效（PRD §5.1）。
- Trace 是证据，日志是运维记录；两者分离，均不含密钥（§9.5、NFR-06）。
- 模型只能通过 `ModelPort` 产出结构化 Action；不得获得 Shell、任意文件或任意网络访问（PRD §5）。

### 2.7 目录布局（重建后）

```text
package.json              Node >=22.19，type: module
tsconfig.json             strict + NodeNext
biome.json                格式与导入边界
.nvmrc                    CI 与本地统一的 Node 版本
src/
  contracts/
    common.ts             RelPoint、Region、FrameRef、EvidenceRef、SideEffectLevel、TerminalState
    workflow.ts           Workflow、WorkflowStep、WorkflowAction、Assertion、BackoffPolicy
    game.ts               GameProfile、ProbeTarget、DangerousElement
    trace.ts              Trace、TraceStep、RecordedAction、ModelCallRecord
    device.ts             DevicePort、Frame、InputDispatchResult、ProbeCacheKey/Record、EnvFingerprint
    skill.ts              SkillManifest、SkillPackage、SkillRegistry、RelevanceDecision
    candidate.ts          WorkflowCandidate、SkillCandidate、CanaryResult、CompileReport
    run.ts                RunRequest、RunEvent、RunCheckpoint、PendingSideEffect、Budget、RunReport
    model.ts              ModelProfile、ModelPort、AgentAction、DecisionPackage
    ipc.ts                IpcRequest/Result、RunEventBatch、通道载荷
    reports.ts            AcceptanceReport、PilotReport
    errors.ts             错误码联合与 detail 映射
  core/
    loop/ runtime/ compiler/ repair/ evolve/ context/ guard/ store/ scheduler/
  device/
    port.ts               DevicePort 接口与类型出口
    maa/                  MaaFramework 适配（绑定或独立进程客户端）
    probe/                探测链、缓存、窗口状态适配
    mock/                 MockDevice 与故障注入
  model/
    port.ts               ModelPort 接口
    openai-compatible/    适配器（Pi）
    fake/                 FakeModel 与脚本
  app/
    session/ run/ candidate/ capability/ schedule/ activity/ settings/
  main/
    index.ts ipc/ security/ secrets/ window/
  renderer/
    app/ pages/ components/ cards/ stores/ i18n/
  cli/
scripts/                  accept-compile / accept-repair / accept-pilot / compliance
test/
  contract/ unit/ integration/ fixtures/ golden/
compliance/               native-components.json、overrides.json
resources/maa/            运行时二进制目录（可替换）
```

### 2.8 横切机制

- **标识**：`runId`、`traceId`、`candidateId`、`sessionId` 用 `crypto.randomUUID()`；`stepId` 由编译器确定性生成（§5.1）；Trace 内序号单调递增。
- **时钟**：业务代码不直接读系统时间；注入 `Clock` 接口，测试用假时钟；事件与 Trace 使用 ISO 8601 UTC。
- **取消**：统一 `AbortSignal` + 设备层取消纪元；取消后不再发起新输入（NFR-03，§6.7）。
- **错误**：模块间只传错误码与 `detail`；禁止字符串字面量做控制流（§3.12）。
- **配置**：非敏感配置 JSON，密钥进操作系统凭据存储；优先级与字段见 §9.4。
- **原子写**：所有资产、checkpoint、报告经临时文件 + 同卷重命名提交（NFR-04，§9.3）。
- **日志**：JSONL，含 `runId`、`stepId`、`errorCode`、`durationMs`；密钥与提示词不落日志（NFR-06）。
- **测试替身**：`MockDevice`、`FakeModel`、`FakeProbeVerifier`、假时钟；核心逻辑在无真机、无模型、无网络下可测（NFR-02）。

### 2.9 安全边界

- 渲染进程：`contextIsolation`、`sandbox`、无 Node 全局、无任意 IPC；只通过 preload 白名单（§7.1）。
- 密钥：只存在主进程与操作系统凭据存储；不进入渲染进程、Trace、日志、资产与事件（LY-16）。
- 模型工具：只有 PRD §9.2 白名单与证据取回；无 Shell、无任意文件、无任意网络（PRD §5）。
- 导入包：不执行脚本、不自动授予危险权限；校验和只证明完整性，不证明作者可信（PRD §10.2）。
- 截图外发：探索/修复会把截图发送到用户配置的模型端点，界面必须明确提示（PRD §10.3，§7.6）。

### 2.10 已登记的只读查询例外

PRD §14 禁止引入第二套设备库。设备层需要读取 Z-order、置顶、图层样式、不透明度、前台窗口与光标位置，用于探测副作用判据（§6.4、PRD §5.1）。若 Maa 绑定不暴露这些查询：

- 允许设备层内置一个**只读** Win32 查询适配器：不注入进程、不读内存、不截图、不发送输入；
- 实现与依赖在 G0 决定并记录；不得扩展为通用窗口操作库；
- 这是对 §14“不引入第二套设备库”的唯一登记例外（§6.11-3）。

### 2.11 验收映射

| 需求 | 架构落点 | 验收 |
|---|---|---|
| PRD §5 架构约束 | §2.4–§2.5 模块与依赖规则 | CI 导入边界检查；评审核对 |
| LY-11 CLI | CLI 复用 `app/*`，不复制逻辑 | CLI 集成用例；同一服务层覆盖率 |
| LY-16 密钥保护 | §2.9、§9.4 | 日志/Trace/资产扫描；渲染进程无密钥测试 |
| NFR-01 strict 与版本固定 | `tsconfig`、`.nvmrc`、锁文件 | `npm run typecheck` + CI |
| NFR-02 无真机可测 | 端口与测试替身 | 无设备/模型/网络环境全绿 |
| NFR-04 原子写入 | §2.8、§9.3 | 崩溃注入测试 |
| NFR-06 日志字段 | §2.8、§9.5 | 事件字段断言与脱敏扫描 |

### 2.12 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 设备宿主最终形态：主进程内绑定 vs 独立进程 | 崩溃隔离、延迟、打包与 LGPL 记录 | 主进程内绑定优先，G0 按崩溃与 soak 结果拍板 | MausBot + 设备工程师，G0 |
| 2 | 只读窗口状态适配器的实现与依赖 | 探测副作用判据能否落地 | 仅只读 Win32 查询；G0 验证可得性 | MausBot + 设备工程师，G0 |
| 3 | 调度器与手动运行是否共用一个进程内的锁服务 | 单实例、锁一致性 | 主进程内单例锁服务，CLI 通过文件锁互斥 | MausBot，G1 |
| 4 | `core/store` 是否允许直接读环境变量定位数据目录 | 可测试性与路径注入 | 禁止；由 `app` 注入根路径 | MausBot，G1 |
