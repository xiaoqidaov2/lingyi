# Checkpoint 与恢复运行（LY-21 / TRD §4.6）

一次运行每提交一轮都会原子写 `<data-root>/checkpoints/<runId>/<seq>.json`，并追加同一轮
的 Trace。进程被杀后，可以从最新的 checkpoint 重建这个 runId，而不是从头再跑一遍。

## 恢复保证

- **先重新观察**：恢复门调用设备截图，再按调用方给的入口断言校验画面；绝不复用
  checkpoint 里的旧帧。
- **不重复动作**：replay / rerun 由 checkpoint 的 `budget.stepsUsed` 跳过已提交轮次；
  explore 从新观察重新决策，不会重发 checkpoint 之前的输入。
- **预算续接**：步数、token、费用从 checkpoint 的 `budget` 继续累计，时长从原
  `startedAt` 续算，不重置。
- **Trace 新分段**：新进程的第一条 Trace 步骤带 `resumedFrom`（checkpoint 的
  `traceSeq`），`run.started` 事件同样带 `resumedFrom`。Trace 只追加，不改写。
- **待确认副作用阻断**：`pendingSideEffects` 中存在 `confirmation: "pending"` 时恢复
  返回 `RUN_RESUME_BLOCKED`，不截图、不启动、不写 Trace。
- **完整性校验**：checkpoint `schemaVersion`、mode / workflowRef、`ledgerHash`
  （账本规范化 JSON 的 sha256）与 Trace 连续性都要匹配。账本或 Trace 对不上返回
  `STORE_CHECKSUM_MISMATCH`；版本、mode 或 workflowRef 对不上返回
  `WORKFLOW_CHECKPOINT_MISMATCH`。两种都在发输入前停止。

## CLI

```bash
lingyi run --resume <runId> \
  --executable <path> --game-profile <file> \
  --goal <same goal> --goal-assertion <same json> \
  --data-root <same dir> --host-integrity <level>
```

- `--resume <runId>` 必须配合与原运行相同的数据根、目标与断言；否则恢复门会因
  workflowRef/模式不符或 Trace 缺失而拒绝。
- 预算上限仍来自本次旗标（`--max-steps`、`--max-duration-ms`、`--max-tokens`）；
  checkpoint 只提供已用计数。要让上限与原运行一致，请传同样的值。
- `mode` 取自 checkpoint（`explore` / `record` / `replay`）；`record`/`replay` 仍需
  原来的 `--trace-in`。CLI 不重建 `rerun`（由 GUI 解析已发布 Workflow 后重建）。
- 退出码与普通运行一致：`Done` 为 0，其余为 1；错误码打印在 stderr。

## GUI

`lingyi:run:resume`（`resumeRun`）现在区分两条路径：

| 场景 | 回执 `kind` | 行为 |
|---|---|---|
| 运行仍在内存中且处于 `Paused` | `continued` | 解除暂停锁，从暂停点继续 |
| 进程重启后没有活跃运行 | `rebuilt` | 读磁盘 checkpoint、重新绑定并观察，异步启动新循环 |

`run:resume` 请求可带 `fromCheckpoint: true` 明确要求重建；活跃运行收到该标志会
返回 `CONTRACT_PARAM_INVALID`，提示先停止。重建回执带 `resumedFrom`，界面提示
“已从检查点重建：续接 Trace #N”。待确认副作用在两条路径都返回
`RUN_RESUME_BLOCKED`。

重启后的 GUI 由 `session:open` 的 `runs[].recovery` 驱动：未终止运行会带
`available`、`resumedFrom`、`pendingSideEffects` 与 `blockedReason`。渲染层只在
`available` 且没有待确认副作用时启用「从检查点重建」；没有 checkpoint、checkpoint
损坏、record/replay 未接线都在卡上直接标明并禁用按钮。点击后发
`run:resume { fromCheckpoint: true }`，成功先收起恢复卡并显示续接点，再从新分段的
`run.started` 开始应用事件；同一 `runId` 的重建在途时按钮置忙，不重复派发。

## 证据

`npm test` 中的 `test/integration/checkpoint-resume.test.ts`：

1. 子进程跑到第 2 步后 `process.exit(23)`；
2. 新进程读 checkpoint 恢复并完成，Trace 第 3 步带 `resumedFrom: 2`；
3. 恢复后的 `action.dispatched` 只有 `step-003`/`step-004`，前两步不重发；
4. pending 副作用、账本篡改、版本不符分别在写 Trace 之前失败并返回对应错误码。
