# Issue #62 复跑：重启后从 checkpoint 重建（2026-12-11 第二轮）

- 构件：`main` @ `08367c6`，`npm run build:gui` exit 0（15:32），
  `dist-gui/win-unpacked/灵弈.exe`。
- 环境：Windows 10.0.26300，用户桌面已解锁；Slay the Spire 2 v0.107.1，
  `--rendering-driver opengl3`（D3D12 在本机报 `DXGI_ERROR_DEVICE_HUNG`），
  窗口类 `Engine`，客户区 1922×1080，DPI 96，无边框。
- 数据根：`%TEMP%\lingyi-62-e2e-20261211\data`（隔离，不触碰仓库数据）。

## 1. 输入探测：GUI 绑定探测仍是 no_accepted_mode，但输入实际有效

绑定窗口后 GUI 显示「没有可接受的输入方式」（`no_accepted_mode`，截图
`62-r2-probe-blocked.png`）。但同一次探测的点击**确实送达**：主菜单 Settings
被点开，游戏停在设置页，左缘红色返回箭头就是探测目标要的 `#7b1b15`。

根因（代码层）：

- GUI 绑定探测走 `RealGuiService.runProbeJob`，使用的是
  `src/main/services/real-service.ts` 里 `private device ??= new WindowsDevice()`
  创建的设备；没有注入 `verifier`。
- `WindowsDevice.runProbe` 只有 `this.probeVerifier !== undefined` 时才调用
  `verifyStateChanged`，否则 `stateChanged` 恒为 `false`
  （`src/device/windows/windows-device.ts`，`runProbe` 内）。
- CLI 组合根 `createCliPorts` 明确注入 `StateChangeVerifier`
  （`src/cli/composition.ts`，`new WindowsDevice({ query, verifier })`），所以同机
  CLI 探测成功：`probe.completed input=post_message capture=frame_pool`。

结论：这不是桌面/游戏不接受合成输入，而是 **GUI 绑定探测缺少 verifier 的结构性
误报**。它让 #62 之前两次看起来都像环境阻塞。本次未改代码，作为后续修复项。

## 2. 当前格式 checkpoint

GUI 内首轮决策受 30s 模型超时限制（`MODEL_TIMEOUT: model call exceeded 30000ms`，
真实端点单次带图调用约 25–45s），无法在 GUI 内跑到第 2 步。为得到 ≥2 步的当前
格式 checkpoint，用同仓 CLI（同一数据根/档案/模型/目标断言，
`--model-timeout-ms 120000`）跑 explore：

- runId `run-mxiq2bh8-1`，完成 2 步后在第三步决策中强杀进程（无 terminal）。
- checkpoint `checkpoints/run-mxiq2bh8-1/2.json`：`schemaVersion:1`、`seq:2`、
  `traceSeq:2`、`ledgerHash:119372d29b702cc28cec043592c9dbab64d8b3bb89bd259d59b9c9b813ffca95`、
  `pendingSideEffects:[]`、`budget.stepsUsed:2`。

**测试夹具说明**：CLI run 不会写 `gui/sessions.json`。为使 GUI 能投影并重建该
run，在隔离数据根里按 `StoredSession` 结构补了一条会话记录（无 `terminated`，
`goalText` 与 CLI 目标一致）。仓库代码与真实数据根未改；下方 GUI 截图均为真实
运行产生的界面。

## 3. 杀 GUI → 重启 → 恢复卡

- 16:36 结束 GUI 进程 pid 22424；同一 `LINGYI_DATA_ROOT` 重启（pid 20848）。
- 左栏显示该会话「运行中」，运行卡状态「已中断」，正文：
  「进程重启前的运行未结束。可从最近检查点续接（Trace #2）。重建会先重新观察
  画面，已提交的步骤不会重发。」
- 截图：`62-r2-recovery-card.png`。

## 4. 点击「从检查点重建」

- 点击后 `run:resume {fromCheckpoint:true}` 返回 `{kind:"rebuilt", resumedFrom:2}`。
- 卡片出现「续接 Trace #2」，回执「已从检查点重建：续接 Trace #2」。
- 截图：`62-r2-rebuilt.png`。

重建后的分段在当前端点仍撞 GUI 的 30s 模型超时（`MODEL_TIMEOUT`），在第一次决策
前结束；因此该分段没有新增 action。此时 `runExtras.terminated`：
`modelCalls:3`、`steps:3`、`budget.stepsUsed:2`，trace 仍只有原来的 2 个 action step。

## 5. Trace 的 resumedFrom 与不重复派发

为验证 trace 标记（GUI 分段未走到记录步），用同仓 CLI 对**同一个 checkpoint**
执行 `run --resume run-mxiq2bh8-1`（`--model-timeout-ms 120000`），提交一步后强杀：

- `62-r2-trace.jsonl`：
  - `seq:1` tap `(0.429,0.135)`，`resumedFrom:null`
  - `seq:2` tap `(0.046,0.727)`，`resumedFrom:null`
  - `seq:3` tap `(0.425,0.135)`，**`resumedFrom:2`**
- 第 1、2 步没有重复出现；checkpoint `3.json` 的 `traceSeq:3`、`ledgerHash` 与 2.json
  相同，预算续接为 `stepsUsed:3`。

## 结论

- #62 的「杀进程 → 重启 → 恢复卡 → 从 checkpoint 重建」入口可用，`resumedFrom=2`
  可见，已提交步骤没有重复派发（GUI 回执 + trace step 3）。
- GUI 分段未能在 30s 模型超时内提交新步；这是端点时延与 GUI 固定超时的组合限制，
  不是 #62 的恢复逻辑。
- GUI 绑定探测的 `no_accepted_mode` 是缺少 `StateChangeVerifier` 的误报，输入本身
  可用（CLI 探测 `post_message` 成功；GUI 探测点击确实打开了 Settings）。建议单独
  开 issue 修复 GUI 组合根的 verifier 注入。
