# 2026-12-11 更新计划

把 PRD/TRD 已经承诺但没做完的 Must、以及 2026-12-11 Harness 审计确认的通用 Work 缺口，收成可派工、可验收的波次。Issue 是派工与收口的唯一入口；本文件只定顺序、依赖和负责人。

## 0. 基线

> 本节是 2026-12-11 早间的历史基线；最新代码/文档基线与 Phase A 状态见 §6–§7。

当前基线：`main` `056cfda`（PRD v3.0 / TRD v1.12；#40/#41/#42/#43/#45/#46 已合并）。

- 代码基线：`main` `537156c`（含 #36 的文档纠正）。
- 文档基线：PRD v2.9、TRD v1.10、`docs/HARNESS.md` 2026-12-11 复核（PR #37）。
- 已核实、不再重复排查：
  - LY-09 Skill 选择器有，运行时注入无生产者。
  - LY-21 checkpoint 每步写，生产链没有读回恢复；`resumeRun` 只在测试调用。
  - PRD §11.1 的资产/版本/日志/设置入口、左栏 Workflow 列表均未实现；`asset:*`/`settings:*` 通道已有，日志没有通道。
  - PRD §14：shadcn 基础件已在 PR #38（未合入 main）迁移 Radix Slot/ToggleGroup + Tailwind utilities；Dialog/DropdownMenu/Tooltip、zustand、electron-vite 仍缺。
  - 工具结果进模型只剩 200 token 前缀；`writeFile` 只能整文件覆盖；无 `searchFiles`/补丁/删除/移动。
- 审计里两条已过时，不作为工作项：`osClick/osKey` 的前台授权已接线；工具白名单已覆盖全部 16 个动作。

## 1. 范围决策

- **Phase A（G4 收口）**：只做 PRD/TRD 已写的 Must。做完才谈扩展。
- **Phase B（PRD v3.0 / G5）**：work 模式、多轮历史、工具结果可用。先把规格写进 PRD/TRD，再写代码；未登记不开工。
- **Phase C（P1/P2）**：成本、可靠性、记忆、子代理、计划模式、MCP。等 A/B 稳定后再拆。
- 不做：先接 MCP/子代理/向量记忆。上下文和工具结果没解决时，接得越多越难调试。

## 2. 波次与负责人

| 波次 | Issue | 工作 | 负责人 | 依赖 |
|---|---|---|---|---|
| 0 | #45 | PRD v3.0 / TRD v1.12：登记 Work 范围与 G5 判据 | MausBot + Agent工程师 | —（已完成） |
| 1 | #41 | LY-09 Skill 运行时注入 | 技能编译器工程师 + Agent工程师 | —（已完成） |
| 1 | #40 | LY-21 checkpoint 生产恢复 | Agent工程师 + 测试发布工程师 | —（CLI 已完成；GUI 入口 #62） |
| 2 | #42 | LY-12 次级入口与左栏 Workflow 列表 | UI设计师 + Agent工程师 | UI v0.2 视觉冻结（已完成） |
| 2 | #43 | PRD §14 渲染栈：Radix 组件 + zustand（electron-vite 拆到 #56） | UI设计师 + Agent工程师 + 测试发布工程师 | #38 合入；UI v0.2；#42（已完成） |
| 3 | #46 | 工具层：补丁/删除/移动/mkdir/searchFiles + 结果通道 | 设备工程师 + Agent工程师 | —（已完成） |
| 3 | #44 | work 模式 + 历史进 messages + work prompt | Agent工程师 + 设备工程师 | #45；验收依赖 #46 |
| 4 | #47 | 摘要接线 + prompt cache + token 校准 + 网络重试 | Agent工程师 | #44、#46 |
| 5 | #48 | P2：记忆/子代理/计划模式/MCP（只拆分） | Agent工程师 | #44、#46、#47 |
| 并行 | #62 | GUI 重启后从 checkpoint 重建运行卡 | UI设计师 + Agent工程师 | #40 |
| 并行 | #56 | electron-vite 构建迁移 | 测试发布工程师 + Agent工程师 | #43 |

## 3. 执行规则

- 一项一个 PR；分支 `feat/<issue>-<slug>` 或 `fix/<issue>-<slug>`；PR 首行 `Closes #N`。
- 每项先补测试再改实现；验收命令写进 issue，证据（提交哈希、测试输出、产物路径）贴回 issue 再关闭。
- 跨模块契约只在 `src/contracts/*` 改；先改契约与错误码，再改实现。
- Phase A 全部关闭后跑一次 `npm run verify`、`npm run package`、CI 双平台，作为 G4 收口证据。
- Phase B 开工前，PRD 的 G5 判据必须能逐条执行；否则退回 #45。

## 4. 每项的最小验收

- **#41**：两条已发布 Skill，goal 只命中 A；决策包只含 A 正文；审计可复算；CLI 真跑有证据。
- **#40**：跑到第 2 步杀进程 → 重启恢复；`resumedFrom` 入 Trace；无重复派发；待确认副作用先确认。
- **#42**：四个入口打开真实数据；失败/重连/空态可见；左栏列出已发布 Workflow 并可搜索；键盘可达。
- **#43**：Radix 组件与 zustand 两阶段各自 CI 绿；Portaled DOM 测试；对比度与视觉无回归。
- **#56**：electron-vite 接管构建；`build:gui`/`package`/`--smoke` exit 0；产物清单差异逐项记录。
- **#62**：GUI 重启后运行卡出现；`fromCheckpoint` 重建；`resumedFrom` 入 Trace、无重复派发。
- **#46**：500 行文件改 3 行只发补丁；测试失败能看到尾部；重复读取命中缓存；围栏拒绝四类越界。
- **#44**：同一 session 三轮任务（读 → 改 → 跑并修）；无游戏窗口；第 2 轮引用第 1 轮内容。
- **#47**：长 run 触发摘要；cache hit 可观测；429 重试成功；token 估算误差 <20%。
- **#48**：只拆 issue，不合并代码。

## 5. 进度记录

每次收口在对应 issue 留一条：日期、提交、验证命令与结果、剩余风险。阶段门 epic #39 只在 Phase A/B 全部关闭后关闭。

## 6. 2026-12-11 阶段 A 审计后的修订

基线更新为 `main` @ `056cfda`（PRD v3.0 / TRD v1.12；#43/#45/#46 已合并）。逐条证据、缺口与派工表见 [AUDIT-2026-12-11.md](./AUDIT-2026-12-11.md)。

- 已合并、待补齐证据：#40（CLI 恢复链 + GUI 服务层重建；GUI 重启入口 #62 已派）、#41（选择器/审计/组合根；CLI 真跑决策包证据仍缺）、#42（通道/Sheet/左栏；真实数据 G4 走查仍缺）、#43（Radix + zustand 已收口）、#45、#46。
- Phase B：#44 已派（后端/CLI，GUI 入口待 #43 后补）；LY-24/G5 等 #44；#47 等 #44/#46；#48 等 #44/#46/#47。
- 文档同步：HARNESS/PRD §9.5/TRD §8.10/本文件已按 056cfda 更新（见本次 PR）；工具 artifact 回读与左栏 `asset:versions` 失败回退仍待派。
- #43 与 #56 范围已拆分：#56 独占 electron-vite，#43 只保留 Radix + zustand；#56 已派测试发布工程师。

## 7. 2026-12-11 收口：#43 阶段 B / C

- 阶段 B（PR #59 / `ba099a4`）：Dialog / DropdownMenu / Tooltip 迁到 Radix，Portaled 内容进 jsdom DOM 测试。
- 阶段 C（PR #60 / `703f154`）：zustand 接管 `App.tsx` 的 reducer 状态，`useReducer` 容器删除。
- 文档收口（PR #61 / `056cfda`）：TRD / README / 本计划去掉“未引入 Radix/zustand”的旧说法。
- 阶段 A 按 §6 建议由 #56 独占；Issue #43 已关闭，不再重复跟踪 electron-vite。
- 后续已派：#62 GUI checkpoint 重建（UI设计师）、#56 electron-vite（测试发布工程师）。

## 8. 2026-12-11 收口复核（main `7c23c6e`）

- Phase A/B 子 issue #40–#47、#56、#62、#65、#69、#75 均已合并关闭；#74 真实模型三轮证据齐，issue 待关闭。
- G5 判据满足：逐条证据见 [AUDIT-2026-12-11.md](./AUDIT-2026-12-11.md)「收口复核」节；main CI `48694632677` 双平台绿（921 + 8）。
- 剩余非门项：GUI work 真机端到端、#62 桌面重建受输入探测阻塞（环境）、artifact 回读（P2-1）、左栏版本回退（P2-2）、#45 评审记录。
- #48（子任务/长期记忆/MCP/计划模式）按 PRD §3.3 留到 G5 之后评估。
