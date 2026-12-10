# 灵弈（LingYi）

灵弈是一个面向游戏界面的 Agent Harness。它不靠模型每一步临场发挥：一次成功操作会被沉淀为带断言的 Workflow，之后由确定性运行时复跑；失败时模型读取诊断、提出修复候选，经审查后发布。

当前状态：Windows 原型已跑通核心链路，正在补齐通用 Work 能力与上下文管理，尚未正式发布。

## 开发计划

- 补齐通用 Work 能力：文件增删改查、搜索、补丁与命令执行
- 会话复用与历史进模型，补上下文压缩和提示词缓存优化
- 重做工具结果回填，避免截断关键信息
- 完善 Skill 自进化，发布前须经审查确认
- 完成干净机验证与合规记录后正式发布

详细波次、负责人与逐项验收：`docs/UPDATE-PLAN-2026-12-11.md`（Issues #39–#48）。

## 文档

| 文档 | 内容 |
|---|---|
| `docs/PRD.md` | 产品需求 v2.9，范围、行为与阶段门的唯一产品依据 |
| `docs/TRD.md` | 技术设计 v1.10，架构、契约、接口与验收 |
| `docs/archive/` | 历史稿：PRD v2.1、TRD v1.0、REQUIREMENTS v1.0、ARCH v0.1 |
| `docs/PROCESS.md` | 工作流：Issue 驱动、阶段门里程碑、派活与收口约定 |

冲突时以 PRD 的产品范围与 TRD 的技术结构为准，按 TRD §1.2 处理。

## 命令

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run verify   # lint + typecheck + 边界检查 + 故障矩阵 + 测试 + DirectML 检查（扫描 dist，排在测试的构建之后）
```

## 依赖

依赖按阶段锁定，不一次性铺满：

| 包 | 版本 | 阶段 | 用途 |
|---|---|---|---|
| `zod` | 4.6.7 | G1 | 跨模块契约校验 |
| `@maaxyz/maa-node` | 5.14.2 | G0 | 设备层 MaaFramework 绑定（LGPL-3.0） |
| `@earendil-works/pi-ai` | 1.8.0 | G3 | 模型适配层（MIT） |
| `react` / `react-dom` | 19.3.1 | G4 | 渲染层 |
| `electron` | 45.6.1 | G4 | 桌面壳（开发依赖） |
| `electron-builder` | 26.18.0 | G4 | NSIS 打包（开发依赖） |

与 PRD §14 的 G4 栈有三项偏差：未引入 shadcn/ui、zustand、electron-vite；界面样式与状态为手写 React + `useReducer`，构建为 `tsc -p tsconfig.json` + `scripts/build/prepare-gui.mjs` + electron-builder。偏差原因、已验证的迁移路径与迁移窗口登记在 `docs/ui/GUI-IMPLEMENTATION.md` §5。`@maaxyz/maa-node` 未声明包级许可证，核实记录在 `compliance/overrides.json`；其 Windows 包内含 `DirectML.dll`，发布打包时必须排除。

## 结构

```text
src/contracts/     Zod schema 与类型，跨模块唯一来源
src/core/          运行时、编译、修复、进化、上下文、护栏、存储、调度
src/device/        DevicePort、Maa 宿主客户端、探测、Mock
src/model/         ModelPort、OpenAI 兼容适配器、FakeModel
src/app/           应用服务层（GUI 与 CLI 共用）
src/main/          Electron 主进程
src/renderer/      React 界面
src/cli/           命令行入口
test/              app / cli / compiler / contract / device / fixtures / g0 / loop / main / model / probe / renderer / scheduler / skill / store / trace / verify / workflow
scripts/           验收与合规脚本
resources/maa/     运行时二进制目录（不提交二进制）
compliance/        原生组件与许可证记录
```

完整布局与依赖规则见 TRD §2.5、§2.7。

## 约束

- 只支持窗口化或无边框的 UI 型游戏；首版 Windows 10/11。
- 不注入进程、不读内存、不改包、不做账号托管。
- 跨模块数据先定义 Zod 契约；错误码只在 `contracts/errors.ts` 登记。
- 设备层只经 MaaFramework；不引入第二套设备库、通用 Agent 框架或通用工作流引擎。

## 许可

自有代码 Apache-2.0，全文见根目录 `LICENSE`，第三方组件声明见 `NOTICE` 与 `compliance/THIRD_PARTY_NOTICES.md`；首次公开发布前仍需法务确认（PRD §14）。
