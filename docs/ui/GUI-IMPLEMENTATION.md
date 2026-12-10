# 灵弈 GUI · 首版实现对照（G1 / Issue #14）

- 依据：`docs/ui/DESIGN.md` v0.1、`docs/TRD.md` v1.10 §7、`docs/PRD.md` v2.9 §11.1、§14。
- 范围：三栏壳、三张卡片、IPC 白名单与 preload、令牌落地。示例数据仅用于评审，不接真实设备与模型。
- 状态：首版实现说明；与设计稿的差异见 §5。

## 1. 文件落点

| 关注点 | 文件 |
|---|---|
| 主进程（窗口、安全默认值、单实例锁） | `src/main/main.ts` |
| IPC 路由（白名单注册 + 入口/出口校验） | `src/main/ipc/router.ts`、`src/main/ipc/validate.ts` |
| preload（contextBridge，只暴露白名单） | `src/main/preload.ts` |
| 首版示例服务与数据 | `src/main/services/demo-service.ts`、`demo-fixtures.ts` |
| 三栏壳 | `src/renderer/App.tsx` |
| 三张卡片 | `components/RunCard.tsx`、`CandidateCard.tsx`、`ConfirmCard.tsx` |
| 对话流、输入区、右栏、弹窗 | `components/Conversation.tsx`、`Composer.tsx`、`RightRail.tsx`、`Dialogs.tsx` |
| 状态归并（纯函数） | `state/gui-reducer.ts` + 既有 `state/stores.ts`、`state/apply-run-event.ts` |
| 令牌 | `styles/tokens.css`（值）、`styles/app.css`（组件皮肤） |
| 文案 | `i18n/zh-CN.ts` |

## 2. 令牌对照（DESIGN.md §2 → CSS 变量）

| 设计令牌 | CSS 变量 | 值 | 用途 |
|---|---|---|---|
| `bg` | `--bg` | `#F6F7F9` | 应用底色 |
| `panel` | `--panel` | `#FBFCFD` | 左右栏 |
| `surface` | `--surface` | `#FFFFFF` | 卡片、弹窗、输入区 |
| `subtle` | `--subtle` | `#F1F4F7` | 搜索框、分段控件底 |
| `border` | `--border` | `#E3E7ED` | 常规描边 |
| `borderStrong` | `--border-strong` | `#D2D9E2` | 次级按钮、输入框 |
| `text1` | `--text-1` | `#121820` | 标题、正文 |
| `text2` | `--text-2` | `#5A6675` | 次要信息 |
| `text3` | `--text-3` | `#6B7785` | 元信息（≥9.5px） |
| `accent` | `--accent` | `#0E7C6B` | 运行中、主按钮 |
| `accentSoft` / `accentBorder` | `--accent-soft` / `--accent-border` | `#E8F4F1` / `#B9DDD6` | 运行/成功徽标、激活会话 |
| `amber` / `amberSoft` / `amberBorder` | `--amber` / `--amber-soft` / `--amber-border` | `#955700` / `#FCF3E3` / `#EFD5AC` | 警告、待确认 |
| `red` / `redSoft` / `redBorder` | `--red` / `--red-soft` / `--red-border` | `#B42318` / `#FDF0EE` / `#F0C7C2` | 危险、阻断 |
| `blue` / `blueSoft` | `--blue` / `--blue-soft` | `#1D5FA8` / `#EDF3FB` | 信息、隐私 |
| `ink` | `--ink` | `#1B2430` | 用户气泡 |
| 禁用态 | `--disabled-fg` / `--disabled-bg` | `#98A4B2` / `#E9EDF2` | 非活动控件（旁附禁用原因） |
| 字体栈 | `--font-ui` / `--font-mono` | TRD §7.9 系统栈 | 不打包第三方字体 |
| 字号阶梯 | `--fs-board` 20 / `--fs-title` 13.5 / `--fs-card-title` 12.5 / `--fs-body` 12 / `--fs-body-sm` 11 / `--fs-meta` 10.5 / `--fs-meta-sm` 10 / `--fs-micro` 9.5 | — | 与 §2.2 一致 |
| 间距 | `--sp-2` … `--sp-20` | 2/4/6/8/10/12/14/16/20 | — |
| 圆角 | `--r-badge` 3 / `--r-button` 5 / `--r-input` 7 / `--r-card` 9 / `--r-dialog` 10 | — | 按钮取 4–6 区间的 5 |
| 阴影 | `--shadow-dialog` / `--shadow-menu` | `0 8 24 #1218201F` / `0 8 20 #1218201F` | 只用于浮层 |
| 三栏 | `--rail-left` 280 / `--rail-left-min` 240 / `--rail-left-max` 360 / `--rail-right` 320 / `--rail-right-collapsed` 48 / `--center-min` 560 | — | 断点 1200 / 900 |
| 标题栏 / 输入区 | `--titlebar-h` 48 / `--composer-h` 136 | — | 输入区按内容自适应，136 为设计基准 |

动效：`prefers-reduced-motion` 下动画与过渡时长归零（§8）。

## 3. 三张卡片的事件绑定

渲染进程只用既有纯函数 `applyRunEvent()` 折叠事件；下表是「哪个 `RunEvent` 改哪张卡的哪个字段」。`apply-run-event.ts` 已有测试覆盖幂等/缺口语义，本表只列界面可见结果。

| RunEvent | 运行状态卡 | Candidate 卡 | 危险动作确认卡 |
|---|---|---|---|
| `run.started` | 新建卡：状态「运行中」、执行对象（`id@version` 或「模型探索」）、模式徽标、预算上限与四条预算归零（费用 `null` → 「—」） | — | — |
| `probe.completed` / `context.assembled` | 无可见变化（阶段由 `run.state` 推进） | — | — |
| `run.state` | 七步进度条下标推进；`Paused`/`AwaitingAuthorization`/`CorrectionPending`/`PendingSideEffectConfirmation` 不推进，保留最后主阶段 | — | — |
| `observe.completed` | 记录 `lastFrameSha256`（证据区显示当前帧哈希） | — | — |
| `decision.ready` | 当前步骤行：`stepId`、动作类型、副作用等级、第 N 次尝试；动作摘要缓存供危险卡使用 | — | — |
| `guard.rejected` | 护栏拒绝计数（证据区） | — | — |
| `authorization.required` | 状态转「等待授权」，停止入口保留 | — | **建卡**：按 `authId` 唯一；动作摘要（来自同 `stepId` 的 `decision.ready`）、`dangerous` 徽标、版本绑定、`aria-live="assertive"` |
| `action.dispatched` | 当前步骤标「已发送输入」 | — | — |
| `verify.completed` | 当前步骤尝试次数取权威值；失败计数 +1 | — | — |
| `no_progress.detected` | 黄色提示条：窗口步数与重复次数 | — | — |
| `side_effect.interrupted` | 红色阻断条替换进度条：步骤号 + 「确认前不会重试」；`canConfirmSideEffect` 置真 | — | — |
| `checkpoint.written` / `budget.updated` | 四条预算原位更新（步数/时长/Token/费用） | — | — |
| `model.called` | 模型调用计数 | — | — |
| `run.ended` | 冻结：终止态徽标 + 原因码 + 报告入口；停止消失，出现「再次复跑 / 生成修复 Candidate / 诊断导出」 | — | **失效**：待确认卡转「授权已失效 · 运行已结束」，按钮禁用 |

Candidate 卡不是 `RunEvent` 驱动，而是 `CandidateView` 驱动：

| 输入 | 卡片字段 |
|---|---|
| `candidate:get` / `session:open` 的 `candidates[]` | 头部类型/来源/版本链/状态；`badges` 逐项徽标；`proposed.steps` 中 `dangerous` 计数；`diff` 分组（`+ ~ !`）；`evidence[]` 可用性；`validation` 通过率；`uncertainty.length` |
| `publishBlockers[]` 非空 | 发布按钮禁用 + 阻塞明细可见 |
| `candidate:publish` 回执 | 转「已发布」只读 + 发布时间；`canRerun` 打开 |
| `candidate:reject` 回执 | 转「已拒绝」只读 + 拒绝原因 |
| `candidate:edit` 回执 | 旧卡标「由新候选生成」，新卡随后由 `candidate:get` 填充 |

危险卡状态机：`pending → approved | denied | invalid`。`invalid` 由状态层在 `run.ended`、版本变化、摘要不匹配时置入；组件只显示原因，不自行推断。

## 4. IPC 与安全

- 通道：`IPC_INVOKE_CHANNELS` 34 条全部注册（另有 2 条事件通道），注册函数由 `main.ts` 传 `ipcMain.handle`；`CHANNEL_METHOD` 的类型保证每个通道都有服务落点。
- 入口：`validateInvokeRequest()`（通道白名单 + `ipcRequestSchema` + 通道 request schema）；出口：`validateInvokeResponse()`（`ipcResultSchema` + response schema）。
- 失败一律回契约错误信封；异常只记主进程日志，响应里不带堆栈（NFR-06）。
- preload：`contextIsolation: true`、`sandbox: true`；不暴露 `ipcRenderer`；通道清单用 type-only 的通道名做双向穷尽检查，契约增删通道会编译失败。
- 窗口：`nodeIntegration: false`、`webSecurity: true`、拒绝外部导航与新窗口、拒绝权限请求；CSP 写在 `index.html`（`connect-src 'none'`）。
- 渲染进程只 import React/react-dom、shadcn 基础件与 type-only contracts；`import-boundaries` 检查全部源码文件 0 违规。

## 5. 与设计稿的差异（实现决定）

本表同时登记 PRD/TRD 明确要求、但实现尚未落地的项；未在此表出现的差异按缺陷处理。

| # | 设计稿 / 要求 | 实现 | 原因与状态 |
|---|---|---|---|
| 1 | 组件映射 shadcn/ui（Radix + Tailwind）；PRD §14 列为 G4 组件 | 基础件已接入 shadcn/ui：Button、Badge、ToggleGroup（模式切换）；Dialog / DropdownMenu / Tooltip 及其余组件仍是手写等价件 | 2026-12-11 起 `prepare-gui.mjs` 按真实 require 图解析第三方 CJS，Radix/CVA/clsx/tailwind-merge 可加载；Tailwind 只产出 utilities，全局重置进 `@layer base`。Portaled 组件需要真实 DOM 测试环境，未迁。旧记录误写「PRD §16 未列」；PRD §14 已列。状态：基础件完成，Portal 组件随 DOM 测试环境迁移 |
| 2 | 卡片阴影 | 卡片只用 1px 描边，无阴影 | 与设计稿一致（§2.3）；浮层才用阴影 |
| 3 | 自绘 36px 标题条 | 不画标题条，中栏标题栏 48px 是应用内容 | TRD §7.1 使用系统原生标题栏 |
| 4 | 右栏可折叠 48px | 断点与折叠宽度按令牌实现，折叠状态由 `uiStore.rightCollapsed` 控制 | 与 §3.1 一致 |
| 5 | 资源/版本/日志/设置 Sheet；PRD §11.1 要求它们作为次级入口从左栏或右栏进入 | **未实现**：左、右栏都没有这四个入口，也没有 Sheet | TRD §7.10A 要求入口必须同时具备 IPC 通道、失败/取消事件、重连查询与验收，否则删除入口。现状：`asset:list/get/versions`、`settings:get/set` 通道已实现但无界面；日志没有通道。因此入口先删除，缺口如实登记为未实现，而不是「只保留入口按钮」。状态：待 v0.2 补 Sheet |
| 6 | 帧缩略图 | 证据区显示缩略图 | `lingyi-frame://` 已落地；Candidate 证据与运行卡当前帧都走协议 URL，缺失时仍显示哈希占位 |
| 7 | 录制控制条 | 已实现：模式切换、录制条（recordingId / Trace / 首帧提示）、停止回执、刷新恢复（`components/RecordingBar.tsx`） | TRD §7.12 #11 已定稿并接线 |
| 8 | 状态管理 zustand；PRD §14 与 TRD §7.8 均指定 | 未引入：React `useReducer` + 纯 reducer（`state/stores.ts`、`gui-reducer.ts`） | 现有归并逻辑是可单测的纯函数，G4 收口期不换状态容器；偏差在此登记，随 v0.2 与第 1、9 项同批评估 |
| 9 | 构建 electron-vite；PRD §14 与 TRD §8.7 均指定 | `tsc -p tsconfig*.json` → `scripts/build/prepare-gui.mjs` → electron-builder | 当前无打包器构建能通过 G4；第 1 项的基础件已用它接上（按 require 图注册 + Tailwind CLI），electron-vite 整体迁移仍未做 |
| 10 | 左栏「会话与 Workflow 列表、搜索」；PRD §11.1 明确要求 | **部分实现**：左栏只有会话列表与搜索，没有 Workflow 列表；搜索只过滤会话 | `asset:list({kind:'workflow'})` 已实现，缺的是左栏列表与两侧联合搜索。`T.app.workflowLibrary` 字典键存在但未使用。状态：待 v0.2 补，不写成「已移除即合规」 |

## 6. 复现

```bash
npm run verify      # lint + typecheck(3 份 tsconfig) + boundaries + directml + node --test
npm run build:gui   # tsc → preload → 渲染包 → electron-builder --dir → dist-gui/
npm run dev:gui     # 构建后用真实服务启动窗口（示例数据用 npm run dev:gui:demo）
```

- 渲染进程无打包器：`scripts/build/prepare-gui.mjs` 把 CommonJS 产物与 React/ReactDOM/Scheduler 的 production 构建注册进一个极小模块表，拼成单个 `dist/renderer/app.js`（`<script src>` 加载，不 eval）。
- preload 落成 `dist/preload/main/preload.cjs`：`sandbox: true` 只接受 CJS。
- 示例数据经主进程出口 Zod 校验，因此也是「渲染层看到的载荷」的形状证明。
