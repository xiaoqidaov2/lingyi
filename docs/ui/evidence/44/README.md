# Issue #44 追加真机走查：work 会话复用 × 授权卡允许/拒绝

2026-12-11，Windows 10.0.26300，`main` `d0d1d80`（含 #81 / #82）构建的打包版
`dist-gui/win-unpacked/灵弈.exe`（electron-builder `--dir`）。真实 OpenAI 兼容端点
（本机 `127.0.0.1:3425/v1` 转发；API key 只由主进程读取，未在界面、日志或本文出现）。

**隔离环境**：`%TEMP%\lingyi-44-e2e-r2\data`（全新数据根）、
`%TEMP%\lingyi-44-e2e-r2\workspace`（最小 `package.json`，`test` 初始为
`node -e "process.exit(1)"`）。模型预算 16 步；未绑定游戏窗口，只走 work。
未改产品代码。

## 结果

| 轮 | 目标 | 结果 |
|---|---|---|
| 1 | 读取 `package.json` 并报告 test 脚本 | ✅ `Done`，2/16 步，2,754 token；提交后左栏会话数 1、标题立即出现；展开证据显示 `step-001 · readFile` 摘要与文件内容 |
| 2 | `applyPatch` 改 test 并跑 `npm test` | ✅ `Done`，3/16 步，4,844 token；同一 `ses-mxin1pr5-1`，未新建会话。`applyPatch` 授权卡出现，点「允许本次执行」→ `patched package.json: 1 replacement(s)`；`shell` 第二次授权点允许 → `exit=0`，stdout 为 `node -e "process.exit(0)"` |
| 3 | 把 test 改回 `exit(1)` 并跑 `npm test` | ⛔ 拒绝路径：`applyPatch`/`shell` 共 5 张授权卡全部点「拒绝」，`package.json` 哈希不变（`6d3cdbfa…`），Trace 对应步骤 `status=failed` 且无 `toolResult`；模型在拒绝后继续重提，手动「停止运行」，终态 `Aborted / cancelled` |

`data/gui/sessions.json` 收尾只有 1 个会话、3 个 run：

```text
ses-mxin1pr5-1  runs=3
  run-mxin1pr5-1:Done  run-mxin2whz-2:Done  run-mxin5nx9-3:Aborted
```

## 截图

- 工作区校验通过、模式为「工作」：`44r2-work-ready.png`
- 轮 1 左栏 1 个会话 + 标题 + 展开证据（`readFile` 摘要/全文）：`44r2-run1-evidence.png`
- 轮 2 `applyPatch` 授权卡「已允许本次执行」（按钮已置灰）：`44r2-auth-approved.png`
- 轮 2 证据：`step-001 applyPatch`、`step-002 shell exit=0`：`44r2-run2-evidence.png`
- 轮 3 拒绝路径：多张「已拒绝本次执行」授权卡：`44r2-auth-denied.png`
- 三次提交同一会话全貌（左栏 1、标题、3 轮、证据、拒绝卡）：`44r2-full-session.png`

## Trace 关键内容

<details>
<summary>轮 2 `run-mxin2whz-2`：允许后执行</summary>

```text
step-001 applyPatch dangerous status=success
  authorizationRef=auth-run-mxin2whz-2-step-001-1
  summary: patched package.json: 1 replacement(s), now 113B
step-002 shell dangerous status=success
  summary: exit=0 duration=500ms
  stdout:
  > test
  > node -e "process.exit(0)"
```

</details>

<details>
<summary>轮 3 `run-mxin5nx9-3`：拒绝后不执行</summary>

```text
step-002 applyPatch dangerous status=failed   (无 hostAction / toolResult)
step-004 shell     dangerous status=failed
step-005 shell     dangerous status=failed
step-008 applyPatch dangerous status=failed
step-009 applyPatch dangerous status=failed
```

拒绝前后 `package.json` SHA-256 均为
`6d3cdbfae4ebaabc559f277e16f99bc4923e12592bde26df7e0f6504bf75b3d2`；
轮 2 允许后的文件内容为 `"test": "node -e \"process.exit(0)\""`。

</details>

## 仍存在的 UI 观察（不阻塞本次验收）

1. 授权卡「查看动作证据」按钮无响应：点击前后卡片文本一致；`ConfirmCard` 中该按钮没有 `onClick`。
2. 标题栏轮次固定显示「轮次 3」（`src/renderer/App.tsx` 传入常量 3），首轮完成时也显示 3。
3. 输入区预算显示「0/12 步」，运行卡显示「/16」：`gui-runtime.json` 的 `maxSteps` 为 16。
4. 跨轮次不保留已处理授权卡：轮 2 的两张「已允许」卡在轮 3 开始后从对话流消失；
   `sessions.json` 中 authorization 卡计数为 0。拒绝路径的 5 张卡在停止后仍显示。
5. 拒绝后模型连续重提危险动作（5 次）直到手动停止；UI 没有「拒绝即终止本步/本轮」的硬约束。

## 验证

- `npm run build` exit 0；`stage-gui` + `electron-builder --dir` 产物可启动并完成上述三轮。
- 按任务说明跳过 `build:gui` 末尾的 `gui-package` 检查（#85 修复项），未改 compliance 文件。
- 点击/输入走真实 Chromium 输入事件（CDP `Input`），未插入控件或改写应用状态；截图来自真实渲染。
