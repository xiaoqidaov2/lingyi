# GOLDEN-REF：真实参考录制

`index.json` 是唯一入库的部分：哈希、环境、步骤与结论。原始 Trace 与截帧含游戏画面，按 PRD §10.3 只留在本地。

## 位置

| 内容 | 路径 | 入库 |
|---|---|---|
| 索引与哈希 | `docs/golden-ref/index.json` | 是 |
| 原始 Trace | `artifacts/golden-ref-v1/trace.json` | 否（`artifacts/` 已忽略） |
| 原始帧 | `artifacts/golden-ref-v1/frames/` | 否 |

审查者拿到本地原始文件后，可用 `index.json` 的 `traceSha256` 与 `frameSha256[]` 逐项核对。

## 这份录制证明了什么

- 真实游戏窗口（Slay the Spire 2 v0.107.1，`borderless` 1922×1080，截图空间 1281×720）上，`post_message` 点击送达且后置断言成立
- `modelCalls` 为 0：人工录制，无模型参与
- 后置断言用 `pixel` 的区域占比，不依赖 OCR 或模板，可离线复算
- **编译后受控复跑成功**：`terminal: Done`、`modelCalls: 0`、七步事件链完整（`run.started → probe.completed → observe.completed → decision.ready → action.dispatched → verify.completed → run.ended`）

## 复跑

```
node scripts/accept/rerun.mjs --workflow artifacts/golden-ref-v1/workflow.json --hwnd <hex>
node scripts/accept/rerun.mjs --workflow artifacts/golden-ref-v1/workflow.json --dry-run
```

`--dry-run` 只装配与校验请求，不发送输入。真实复跑要求游戏**处于录制时的起始界面**（设置页），否则终点断言不成立——这是正确行为，不是缺陷。

## 这份录制没有证明什么

**没有证明「非前台下的后台点击」。** 录制全程游戏持有系统焦点，而这台机器无法可靠把前台焦点移走：`SetForegroundWindow` 返回 `false`，加 `AttachThreadInput` 与 `BringWindowToTop` 仍被拒绝，Alt 键欺骗只成功过一次。

所以后台能力这件事仍是未验证项，见 issue #20。复跑时不要假设「后台点击一定送达」——送达与否只能由后置断言判定。

## 复现

```
node scripts/golden/record.mjs --list
node scripts/golden/record.mjs --hwnd <hex> --out artifacts/golden-ref-v1 \
  --script artifacts/steps-final.json --goal-file artifacts/goal-final.json
```

`--script` 的每步必须带 `expectChange`（写入 `action.until`，编译器据此产出后置断言），且至少一条断言带 `ledgerField`，否则编译会以 `postcondition_missing` 或 `progress_fields_missing` 拒绝。
