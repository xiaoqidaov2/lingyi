## 10. 交付计划、里程碑与风险

### 10.1 阶段与门

阶段只表示开发顺序与依赖，不改变 PRD §3.1 的首版范围；触发停止条件时缩范围或停，不加功能（PRD §0、§12.2）。

| 门 | 目标 | 进入条件 | 退出条件（硬性） | 主要交付 | 负责人 |
|---|---|---|---|---|---|
| G0 选型验证 | 证明设备层与参考任务可行 | PRD v2.8 与 TRD 冻结 §2–§3 | §6.9 的 G0-0 至 G0-9 全部有证据；参考任务可被截图与输入断言证明；≥2 种后台输入方式或明确前台决定；Maa 完整版本锚定；`AnchoredTouch` 验证或退化；Electron 加载 Maa；崩溃捕获；LGPL 草案；探测副作用 0 | G0 证据索引、版本锚定表、参考游戏档案 v0 | 设备工程师 + MausBot |
| G1 运行时 | 无模型、无真机可测的确定性运行时 | G0 通过；`contracts` 与 Mock/Fake 就绪 | `npm test` 全绿（Windows + Ubuntu）；故障矩阵 F-01–F-43；七步状态机、取消三边界、checkpoint、无进展、预算、原子写、密钥保护用例通过 | `core/loop`、`core/runtime`、`core/store`、`device/mock`、`model/fake`、测试基线 | Agent工程师 + 测试发布工程师 |
| G2 编译闭环 | Trace → Candidate 可复现、可迁移 | G1 通过；Golden Trace 就绪 | `npm run accept:compile` 全绿；同一 Trace 两次编译等价；旧包 `progressFields` 不合格只生成只读迁移卡；篡改检测有效 | `core/compiler`、Candidate 审查、迁移流程 | 技能编译器工程师 |
| G3 模型闭环 | 探索与修复只产出 Candidate | G2 通过；假模型脚本与诊断夹具就绪 | `npm run accept:repair` 全绿；修复零设备输入、零已发布资产修改；Skill 三类门控注入 100% 正确；Canary 证据隔离；单一活跃候选 | `core/repair`、`core/evolve`、Skill 注册表与相关性、诊断包 | Agent工程师 + 技能编译器工程师 |
| G4 试点发布 | 可安装、可复跑、合规可发布 | G1–G3 全绿；安装包与合规产物生成 | `npm run accept:pilot` 全绿；PRD §12.1 指标达标；干净 Windows 10/11 安装/启动/卸载；LGPL 记录与实际制品一致；替换/重新链接验证通过；无高危缺陷 | Electron GUI、打包、SBOM、合规记录、pilot 报告 | 测试发布工程师 + UI设计师 + MausBot |

### 10.2 工作分解

| 工作包 | 内容 | 负责人 | 主要章节 | 完成门 |
|---|---|---|---|---|
| 契约与骨架 | `contracts/*`、`package.json`、`tsconfig`、Biome、导入边界、CI 骨架 | MausBot | §2、§3 | G1 前 |
| 运行时 | 七步状态机、护栏、断言引擎、账本、checkpoint、预算、无进展 | Agent工程师 | §4 | G1 |
| 存储与调度 | 资产库、版本指针、原子写、日志、报告、锁与定时 | MausBot | §9 | G1（调度 G2） |
| 设备层 | `DevicePort`、Maa 适配、探测链、窗口状态、Mock | 设备工程师 | §6 | G0/G1 |
| 编译与 Skill | Workflow IR、Trace 编译、Candidate、注册表、相关性、进化 | 技能编译器工程师 | §5 | G2/G3 |
| 修复 | 诊断包 → 修复 Candidate、门控 | Agent工程师 | §4.5、§5.7 | G3 |
| GUI | Electron 壳、IPC、对话流、三种卡片、右栏、状态管理 | UI设计师 | §7 | G4 |
| 测试与发布 | 测试分层、故障矩阵、Golden Trace、验收脚本、CI、打包、合规 | 测试发布工程师 | §8 | G1–G4 |
| 集成与合稿 | 跨模块联调、TRD 维护、待决收敛 | MausBot | 全部 | 持续 |

### 10.3 关键路径与依赖顺序

```text
TRD 冻结 §2–§3
  → G0 设备选型（Maa 形态、探测链、窗口状态、参考任务）
  → contracts + MockDevice/FakeModel + 运行时骨架
  → G1 运行时（状态机、护栏、断言、存储、预算）
  → G2 编译（Trace → Workflow → Candidate、迁移）
  → G3 修复与进化（诊断、门控、Canary）
  → G4 GUI + 打包 + 合规 + pilot
```

并行边界：

- G0 期间 UI设计师可完成 §7 的交互与技术设计、静态原型；不写生产代码，不阻塞设备验证。
- G1 期间测试发布工程师搭 CI、故障矩阵与验收脚本骨架；不等待功能齐全。
- G2 与 G3 的公共部分（Candidate schema、审查卡、证据引用）由 §3 先冻结，避免两边各写一套。

关键依赖：

- `contracts` 不冻结，运行时、编译、GUI 都会返工；§3 是 G1 的前置。
- `DevicePort` 不冻结，运行时无法用 Mock 测试；G0 的接口评审必须先于 G1。
- `Candidate` 与 `RunReport` 不冻结，GUI 卡片与验收脚本无法定稿。

### 10.4 阶段交付物

| 门 | 交付物 | 存放 |
|---|---|---|
| G0 | 证据索引、版本锚定表、参考游戏档案 v0、探测日志、LGPL 草案 | `artifacts/g0/`、`assets/profiles/` |
| G1 | 可运行运行时、Mock/Fake、测试报告、CI 绿 | `src/`、`artifacts/accept/G1/` |
| G2 | 编译器、Golden Trace 清单、迁移夹具、验收报告 | `src/core/compiler/`、`test/golden/`、`artifacts/accept/G2/` |
| G3 | 修复与进化、门控审计、Canary 隔离证据、验收报告 | `src/core/repair/`、`src/core/evolve/`、`artifacts/accept/G3/` |
| G4 | 安装包、SBOM、`THIRD_PARTY_NOTICES`、`LGPL-COMPLIANCE.json`、pilot 报告、用户文档 | `dist/`、`compliance/`、`artifacts/pilot/` |

### 10.5 风险登记

| # | 风险 | 触发信号 | 影响 | 对策 | 负责人 |
|---|---|---|---|---|---|
| R1 | 参考游戏拒绝所有后台输入方式 | G0 探测全部 `no_accepted_mode` | 首版可用性不成立 | 换参考游戏或任务；前台方式需用户同意并明确提示；不得伪装后台可用 | 设备工程师 + 产品 |
| R2 | MaaFramework 版本漂移或 API 变更 | 升级后探测/截图/输入失败 | 缓存失效、运行时不可用 | 完整版本锚定；升级过契约测试与 golden trace；缓存随版本失效（§6.6） | 设备工程师 |
| R3 | LGPL 合规记录与实际制品不一致 | 发布检查字段缺失或哈希不符 | 不能发布 | 合规记录由打包检查生成；替换验证在干净环境执行；缺失即失败（§8.8） | 测试发布工程师 + 法务 |
| R4 | 界面变化导致 Workflow 快速失效 | 复跑断言失败率上升 | 维护成本高、体验差 | 锚点与断言分级；stale 标记；修复闭环只出 Candidate；参考任务选稳定界面 | 技能编译器工程师 |
| R5 | 模型成本或上下文超限 | 探索预算频繁耗尽、单步超限 | 探索不可用或成本高 | 六层决策包与预算；压缩确定性优先；预算四类上限；失败保留 Trace（§4.7、§4.9） | Agent工程师 |
| R6 | 无进展误判或死循环 | 动画/时钟变化掩盖卡死，或正常等待被判无进展 | 误停或空转 | 只看 `progressFields`；等待与 `interrupted` 不计；阈值 3–20 可配（§4.5） | Agent工程师 |
| R7 | 待确认副作用处理错误 | 已发不可逆输入后继续执行 | 账号或资产损失 | 账本 `pendingSideEffect`；确认前阻断；危险步骤逐项授权（§4.3、LY-15） | Agent工程师 + 产品 |
| R8 | 范围蔓延（后置项提前） | 出现 Android、社区、可视化编辑器需求 | 首版延期 | 以 PRD §3.1 为界；后置项只保证接口不封死，不实现 | 产品（MausBot） |
| R9 | GUI 与 CLI 业务逻辑分叉 | 同一操作两端结果不一致 | 维护成本与缺陷 | 单一 `app/*`；GUI 只经 IPC 调用；CLI 进程内复用（§2.5） | MausBot + UI设计师 |
| R10 | 存储损坏或迁移失败 | 启动索引重建失败、旧资产打不开 | 数据丢失 | 文件为真相、索引可重建；原子写；迁移前备份；失败只读不覆盖（§9.3） | MausBot |
| R11 | 模型供应商锁定 | 业务代码出现厂商名/模型名 | 换模型需改代码 | `ModelPort` 隔离；OpenAI 兼容；业务层零厂商名（§4.8） | Agent工程师 |
| R12 | 测试只覆盖假设备，真实窗口未验 | G4 pilot 失败 | 发布受阻 | G0 与 G4 必须真实窗口证据；自动化测试不能替代（PRD 附录 B） | 测试发布工程师 |

### 10.6 跨章阻塞决策汇总

以下决策会阻塞对应阶段，必须先拍板；其余待决见各章末表。

| # | 决策 | 阻塞 | 建议 | 拍板人 |
|---|---|---|---|---|
| D1 | 设备宿主形态：主进程内绑定 vs 独立进程 | G0 结束、G1 设备适配 | 主进程内绑定优先，按崩溃与 soak 结果定 | MausBot + 设备工程师 |
| D2 | `SendMessageWithWindowPos` 与锁定绑定层的实际映射 | G0 探测链 | G0 版本锚定表登记；无等价项则退化为 1→3→4 | 设备工程师 |
| D3 | 只读窗口状态查询适配器 | G0 副作用判据 | 仅只读 Win32 查询，登记为 §14 例外 | MausBot |
| D4 | `GameProfile.probeTargets` 与参考游戏档案 | G0 探测、G1 测试 | 按 §3.5 落地；缺失走 `unverified` | MausBot + 产品 |
| D5 | 控制步骤断言可为空的解释 | G1 契约冻结 | 按 §5.1 矩阵；PRD 下次修订同步 | 产品 |
| D6 | `backoff` 默认值与 `progressFields` 上限 | G1 契约冻结 | 500/×2/8000；`progressFields` ≤8（估算） | 技能编译器 + Agent |
| D7 | Node 精确版本与 CI 矩阵 | G1 CI | 单一主版本，Windows + Ubuntu；以 `pi-ai` 与 `npm ci` 为准 | MausBot |
| D8 | 规范化精度（坐标/时长/阈值） | G2 编译等价 | 4 位 / 100ms / 2 位；Golden Trace 校准 | 技能编译器 + MausBot |
| D9 | 索引 JSON vs 嵌入式数据库 | G2 资产规模 | JSON + 启动重建；超 1 万条再评估 | MausBot |
| D10 | Skill 正文上限与 `taskGoalType` 枚举 | G3 相关性 | 16 KB；枚举 G0 后定 | 产品 + MausBot |
| D11 | GUI E2E 框架 | G4 测试 | Playwright，G4 引入；runner 不支持则转人工 | UI设计师 + 测试发布 |
| D12 | 安装包签名与最终许可证 | G4 发布 | 首版不签名；Apache-2.0 待法务确认 | 产品 + 法务 |

### 10.7 验收映射

| 门 | 自动证据 | 人工证据 |
|---|---|---|
| G0 | G0 证据索引与哈希校验脚本 | §6.9 逐条评审；真实窗口记录 |
| G1 | `npm test`、lint、typecheck、故障矩阵报告 | 抽查契约覆盖与无真实依赖 |
| G2 | `accept:compile` 报告、等价哈希、迁移夹具 | 抽查审查卡语义 |
| G3 | `accept:repair` 报告、门控审计、Canary 隔离 | 抽查诊断包与候选结构 |
| G4 | `accept:pilot`、`package`、`compliance:check`、`release:check` | 干净安装、中文与可访问性走查、法务复核 |

### 10.8 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 各门的日历排期与人力投入 | 交付节奏 | 不写死日期；按 §10.1 依赖顺序推进，G0 通过后再排后续 | 产品（MausBot） |
| 2 | G0 参考游戏与参考任务的最终选择 | 全部真实证据与 pilot | 由 G0 按 PRD §2.2 标准选定并记录理由 | 产品 + 设备工程师 |
| 3 | 是否在 G2 前引入 CI 夜间真实窗口任务 | 回归速度与机器占用 | 首版不引入；真实窗口只在 G0/G4 人工执行 | 测试发布工程师 |
| 4 | TRD 冻结后 PRD 变更的受理流程 | 范围与契约稳定 | 变更必须同时给出受影响 LY/NFR 与验收调整，否则不受理 | 产品 |
