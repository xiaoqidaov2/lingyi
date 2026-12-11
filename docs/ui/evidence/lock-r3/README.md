# Issue #91 / #92 锁屏真机复测（2026-12-11 第三轮）

- 基线：`origin/main` `0b92963`（含 #97 `29c0c09` 的 GUI verifier 注入、
  #98 `eeb0b4e` 的 `modelTimeoutMs` 120s）。
- 构建：`npm run build` exit 0（18:03），应用 0.1.0，Electron 45.6.1；
  运行 `electron dist/src/main/main.js --remote-debugging-port=9333`，数据根
  `%TEMP%\lingyi-lock-r1-20261211\data`（隔离）。
- 锁屏：Windows 10.0.26300，会话 1 全程 `WTS_SESSIONSTATE_LOCK`（`SessionFlags=1`，
  见 `lock-timeline.txt`）。未解锁、未发送 Ctrl+Alt+Del、未改动用户桌面。
- 目标：Slay the Spire 2 v0.107.1（`--rendering-driver opengl3`，窗口类 `Engine`），
  识别器 `none`（只用像素断言），`modelTimeoutMs: 120000`。
- 驱动：渲染进程 CDP 调用与界面相同的 `window.lingyi.invoke` 通道；没有在锁屏桌面上
  点击，也没有伪造页面状态。

## 结论

| 项 | 结果 | 关键证据 |
|---|---|---|
| 1. 锁屏下 GUI 绑定探测 | **通过** | 两次探测均 `verified`；18:14 由 `anchored_touch` 接受，18:37 由 `post_message` 接受；点击使游戏从主菜单进入 Settings，像素断言 `#7b1b15` 通过 |
| 2. 真实模型调用 < 120s | **通过** | 锁屏期间 3 次 `model.called` 成功：60.475s、52.313s、48.683s；无 `MODEL_TIMEOUT` |
| 3. 杀 GUI→重启→从 checkpoint 重建 | **通过** | 第 1 步后终止进程（无 terminal），重启后 `run:resume fromCheckpoint` 返回 `{kind:"rebuilt",resumedFrom:1}`；Trace 第 1 步只出现一次，新分段第 2 步 `resumedFrom:1`，checkpoint 账本连续 |

## 1. 锁屏下 GUI 绑定探测

第一次（18:13–18:14，`gui-probe-anchored-touch.png`）：

- `capability:bind` → `capability:get`：`status: verified`，`inputMode: anchored_touch`，
  `anchoredTouch: verified`，`captureMode: frame_pool`。
- `attempts`：`post_message` 未改变状态；`send_message_with_window_pos` 未改变状态；
  `anchored_touch` `accepted:true, stateChanged:true`。
- before/after 帧：`d08d8924…` → `6743bd61…`，after 帧的
  `#7b1b15` 返回箭头像素断言通过（`expectChange`），说明点击已送达并进入了 Settings。

第二次（18:36–18:37，`gui-probe-post-message.png`，进程重启后重新绑定）：

- 单次 `post_message` 即 `accepted:true, stateChanged:true`，`status: verified`，
  `keyMode: post_message`；事件原文见 `probe-event.json`、`probe-result.json`。
- GUI 右栏显示「探测状态 已验证 / 指针输入 post_message / 截图方式 frame_pool」。

锁屏下真实输入可用，且 `#97` 之后不再出现「点击实际生效但报 no_accepted_mode」的误报。
本游戏没有独立的次级顶层窗口：Settings 是同一 `Engine` 窗口内的页面切换，
由红色返回箭头的像素断言和 `game-settings-frame.png` 证明。

**注意（真实负例，不是 #97 回归）**：GUI 绑定探测会点击主菜单的 Settings 按钮，
探测成功后游戏停在 Settings 页。此时若立刻提交一次运行，运行组合根会用自己的
probe 再次点击「主菜单 Settings 按钮」，但画面上已不在主菜单，状态不变，
运行以 `ENVIRONMENT_UNSUPPORTED`（三种模式均 no_state_change）失败
（run `run-mxiu36da-1`，18:19）。这是目标点假设的时序问题；先把游戏回到主菜单后，
同一 probe 正常通过（见下文 run `run-mxiue1h4-1`）。

## 2. 真实模型调用（120s 上限）

恢复后的运行在锁屏下完成 3 次真实模型调用，均 `outcome: ok`：

| 事件 seq | latencyMs | 结果 |
|---|---|---|
| 8 | 60475 | ok |
| 21 | 52313 | ok |
| 34 | 48683 | ok |

来源：`run-events.json`（`lingyi:run:event` 的 `model.called`）。第一步 step 用时
40.3s，恢复后第一步 step 用时 61.75s；旧版固定 30s 会在 60.475s 这次直接
`MODEL_TIMEOUT`，现在成功完成。`gui-runtime.json` 中 `modelTimeoutMs: 120000`。

## 3. 杀 GUI → 重启 → 从检查点重建

- 18:27:41 启动 `run-mxiue1h4-1`；18:28:24 第 1 步提交，写入
  `checkpoints/run-mxiue1h4-1/1.json`（seq 1、traceSeq 1、stepsUsed 1；
  原文见 `checkpoint-1-at-kill.txt`）。
- 18:28:27 强杀全部 Electron 进程；`gui/sessions.json` 中该 run 的 `terminated`
  仍为 `null`（运行未结束），见 `gui-recovery-card.png` 的「已中断 / Trace #1」。
- 18:30:47 同一数据根重启；`run:resume {runId, fromCheckpoint:true}` 返回
  `{resumed:true, pendingSideEffects:[], kind:"rebuilt", resumedFrom:1}`。
- Trace（`trace-steps.jsonl`）：
  - `seq:1` `resumedFrom:null`（仅一次）；
  - `seq:2` `resumedFrom:1`（重建后的第一段新决策）；
  - checkpoint 2：`seq:2`、`traceSeq:2`、`stepsUsed:2`、`ledgerHash`
    `119372d2…`（与 checkpoint 1 相同）。
- GUI 运行卡显示「续接 Trace #1」（`gui-resumed-trace1.png`）。
- 证据收集后手动 `run:stop`：`boundary: before_input`，终态 `Aborted`（`stop-receipt.json`）。

## 未验证 / 限制

- 桌面级截图在锁屏下是 DWM 的旧帧，未用作证据；本次证据是 GUI 渲染进程截图
  （CDP）与游戏窗口帧（`frame_pool`）。
- 恢复后的运行没有跑到目标完成：收集证据后手动停止；第 3 次模型调用后 step 3/4
  已提交，足以证明续接与不重复，但未验证完整目标收敛。
- `checkpoint 1.json` 在恢复后写 2.json 时被运行清理；其原文在清理前读取并保存在
  `checkpoint-1-at-kill.txt`。

## 文件

- `lock-timeline.txt`、`build-info.txt`、`gui-runtime.json`
- `probe-result.json`、`probe-event.json`、`gui-probe-*.png`
- `run-events.json`、`run-evidence.json`、`trace-steps.jsonl`、`checkpoint-*.json`
- `gui-recovery-card.png`、`gui-resumed-trace1.png`
- `game-settings-frame.png`、`game-main-menu-frame.png`
- `stop-receipt.json`
