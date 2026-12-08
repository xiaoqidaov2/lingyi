# TRD 共享契约锚点

状态：v1.0 写作中
依据：`docs/PRD.md` v2.8（唯一需求来源）
历史文档：`docs/REQUIREMENTS.md`（v1.0）与 `docs/ARCH.md`（v0.1）是旧稿，只作历史参考，不得作为设计依据；合稿后移入 `docs/archive/`。

## 1. 交付物与章节归属

最终交付 `docs/TRD.md`；分章原稿在 `docs/trd/`，由各章负责人直接写入。

| 章 | 标题 | 文件 | 负责人 |
|---|---|---|---|
| 1 | 文档定位与依据 | 合稿时写入 TRD.md | MausBot |
| 2 | 系统架构与模块划分 | `02-architecture.md` | MausBot |
| 3 | 核心契约 | `03-contracts.md` | MausBot |
| 4 | Agent 运行时 | `04-runtime.md` | Agent工程师 |
| 5 | Workflow IR、编译与 Skill | `05-workflow-skill.md` | 技能编译器工程师 |
| 6 | 设备层 | `06-device.md` | 设备工程师 |
| 7 | GUI 技术设计 | `07-gui.md` | UI设计师 |
| 8 | 测试、验收与发布 | `08-test-release.md` | 测试发布工程师 |
| 9 | 存储、配置与可观测性 | `09-storage-observability.md` | MausBot |
| 10 | 交付计划、里程碑与风险 | `10-delivery.md` | MausBot（合稿时写） |

## 2. 写作规则

- 每章以 `## N. 标题` 开头，小节用 `### N.x`，与上表编号一致。
- 允许 TypeScript 类型签名与接口签名；不写实现代码、不贴完整函数体、不写伪代码超过 15 行。
- 每个非显然的设计选择注明依据：`PRD §x`、`LY-xx`、`NFR-xx`。PRD 没有的数字只能标“估算”或“待实测”，不得写成结论。
- 跨模块数据一律先定义 Zod 契约再进入实现（PRD §5）；模块内不得复制一份同形类型。
- 每章末尾必须有 `### N.z 验收映射`：一行一个 LY/NFR 编号，对应到契约字段、测试钩子或验收脚本。
- 未决问题集中在 `### N.y 待决`，写清影响、建议默认值、需要谁拍板；不得自行扩大 PRD 范围。
- 不改 PRD，不改别人的章节文件，不改仓库其他文件。

## 3. 仓库布局（重建后，最终以 §2 为准）

```text
package.json            Node >=22.19，type: module
tsconfig.json           strict + NodeNext
src/
  contracts/            Zod schema 与类型：workflow / trace / skill / device / run / errors
  core/
    loop/               Agent Loop 状态机与 RunController
    runtime/            Workflow 确定性运行时、断言引擎、状态账本
    compiler/           Trace → Candidate 编译
    repair/             诊断 → Candidate 修复
    evolve/             Skill 进化提案
    context/            决策包组装与压缩
    guard/              护栏校验
    store/              本地资产库、版本指针、原子写入
    scheduler/          本地定时、运行锁
  device/               DevicePort、MaaDevice、MockDevice、能力探测
  model/                ModelPort、OpenAI 兼容适配器、FakeModel
  app/                  应用服务层（GUI 与 CLI 共用）
  cli/
  main/                 Electron 主进程
  renderer/             React 界面
scripts/                验收脚本（accept:compile / accept:repair / accept:pilot）
test/                   node:test
```

## 4. 固定模块名与端口名

各章必须使用下列名字，不得另起别名：

| 名称 | 职责 | 所属层 |
|---|---|---|
| `contracts` | 所有跨模块类型的唯一来源 | 基础 |
| `DevicePort` | 截图、输入、窗口绑定、能力探测、取消 | 设备层接口 |
| `ModelPort` | 一次结构化模型调用 | 模型适配层接口 |
| `AssetStore` | 资产读写、版本指针、原子提交、回滚 | 存储 |
| `RunController` | 启动/暂停/恢复/取消/纠正一次运行 | 运行时 |
| `EventSink` | 运行事件输出到 GUI、CLI、日志 | 应用服务 |
| `AssertionEngine` | 断言求值与状态账本更新 | 运行时 |
| `Compiler` | Trace → Candidate | 编译 |
| `SkillRegistry` | Skill 包加载、版本与相关性选择 | 资产 |

## 5. 进程与并发模型

- Electron 主进程承载 `core/*`、`device/*`、`model/*`、`store/*`；渲染进程只做界面，不直接接触设备与模型。
- CLI 以进程内方式复用同一套 `app/*` 与 `core/*`，不复制业务逻辑（PRD §5）。
- 同一游戏窗口同时只允许一个 Loop；调度与手动启动互斥（PRD §5.1）。
- 设备操作单步有超时；取消后 2 秒内停止发送新输入（NFR-03）。

## 6. 契约与版本策略

- `schemaVersion` 为整数，出现在 Workflow、Trace、Skill、Candidate、资产元数据上。
- 字段变更必须提升 `schemaVersion`，并提供迁移或明确拒绝策略（PRD 附录 A）。
- 资产文件不可变；发布状态与当前版本指针保存在元数据中（PRD §5）。
- 核心代码不得出现厂商名、模型名、API Key（PRD §9.1、LY-16）。
- 所有跨模块数据先过 Zod 校验；校验失败按错误码拒绝，不得静默降级。

## 7. 错误码族

命名：`FAMILY_REASON`，全大写，原因用 snake_case。PRD 已定义的码保持原文。

| 族 | 归属 | 已知成员（不限于） |
|---|---|---|
| `CONTRACT_` | contracts | schema 校验失败、未知 schemaVersion |
| `DEVICE_` | 设备层 | 窗口丢失、截图失败、输入方式不可用、探测失败 |
| `MODEL_` | 模型层 | 超时、鉴权失败、结构化解析失败、预算耗尽 |
| `WORKFLOW_` | 运行时 | 断言失败、步骤超时、无进展、checkpoint 不匹配 |
| `CANDIDATE_` | 编译/修复 | `CANDIDATE_INVALID`、`progress_fields_missing` |
| `SKILL_` | 注册表 | 包非法、版本冲突、相关性审计失败 |
| `RUN_` | 运行时 | 已被占用、已取消、恢复被阻断 |
| `AUTH_` | 护栏 | `AUTHORIZATION_REQUIRED`、`dangerous_step_unconfirmed` |
| `BUDGET_` | 运行时 | 步数/时长/token 超限 |
| `STORE_` | 存储 | 原子写入失败、版本不存在、校验和不符 |
| `SCHED_` | 调度 | 运行锁冲突、错过任务策略拒绝 |
| `IPC_` | 主进程/渲染进程 | 通道未知、载荷校验失败 |

新增错误码必须登记；最终登记表见 `docs/trd/03-contracts.md` §3.14（合稿后为 `docs/TRD.md` §3.14）。本表只列族与归属，具体成员以 §3.14 为准；不得用字符串字面量在模块间传递。

## 8. 事件与日志

- 运行事件至少包含：`runId`、`stepId`、`state`、`timestamp`、`errorCode?`、`durationMs?`。
- 日志不得记录密钥、模型 API Key、完整请求头（NFR-06、LY-16）。
- Trace 与日志分离：Trace 是证据，日志是运维记录；Trace 落盘格式由 §3 契约固定。

## 9. 术语对照（与 PRD §2 一致）

| 术语 | 本 TRD 中的用法 |
|---|---|
| Harness | 产品本体，包在模型外的运行时 |
| Workflow | 声明式执行图，确定性运行时执行 |
| Skill | 模型读取的文本资产包，含 manifest 与正文 |
| Candidate | 编译/修复/进化产出、未发布的候选版本 |
| Trace | 一次运行或录制的完整证据 |
| 状态账本 | 运行时维护的结构化界面状态字段集合 |
| 决策包 | 送给模型的分层上下文视图 |
