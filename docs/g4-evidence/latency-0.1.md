# 0.1 复跑延迟实测（Issue #108）

状态：**已测量**。结论先行：**每步 p95 = 2.62s，不能宣称“毫秒级”**。
复跑本身确定性成立：3 次复跑全部 `Done`，`modelCalls = 0`。

- 被测资产：`wf.latency.settings-tour@1.0.0`，10 步真实点击，已发布
  （contentHash `23b7395184dc664b5771017baace7c244920c3096b1825a788a4e77eeaf59fc9`，
  executableHash `6e2419ab1a873cabd3c1e6adad394b1ab13be62c38c098600e91644fcaa3a9d3`）。
- 复跑样本：3 次 × 10 步 = 30 步；每步 `durationMs` p50 **2586ms**、p95 **2620ms**。
- 截图口径：同窗口连截 100 帧，`captureMs` p50 **60ms**、p95 **80ms**（首帧冷启动 482ms）。
- 稳定帧：10 次等待全部超时（`stable=false`），`elapsedMs` p50 **1048ms**、p95 **1149ms**。
  菜单/设置背景持续动画，“先变化、后连续两帧相同”在这类画面上不收敛。

## 1. 环境与代码

| 项 | 值 |
|---|---|
| 测量代码 | `origin/main` `531f813206e6de0fc58a9501f85e437c3e5f6551` + 本 PR 的 `scripts/accept/latency.mjs`（不改运行时） |
| OS | Windows 11 专业工作站版 10.0.26300（x64） |
| Node | v25.8.0 |
| 游戏 | Slay the Spire 2 v0.107.1（Godot 4，Vulkan） |
| 窗口 | `Engine`，windowed，客户区 1912×1032，DPI 96 |
| 截图空间 | 1334×720，`frame_pool` |
| 设备 | `WindowsDevice`（MaaFramework 5.14.2），输入 `post_message` |
| 运行配置 | `settleMs = 1200`，稳定帧超时 1000ms，断言超时 2000ms |

`settleMs = 1200` 是本次复跑的运行配置；它不改变延迟统计口径，只决定点击后到开始等稳定帧之间的固定等待。
每步 `durationMs` 包含：观察截图 → 点击派发 → `settleMs` → 稳定帧等待 → 后置断言 → Trace/checkpoint 写入。

## 2. 被测 Workflow

仓库里没有 10 步的已发布资产。按 #108 用参考任务生成了一条固定 10 步候选：

1. 主菜单 → Settings
2. Settings → Graphics
3. Graphics → Sound
4. Sound → General
5. General → 返回主菜单
6. 主菜单 → Settings（第二遍）
7. Settings → Graphics
8. Graphics → Sound
9. Sound → General
10. General → Input（终点：Input 页的绿色 “Steam Input Detected” 提示）

每一步都是 `post_message` 真实点击，后置断言是像素区域占比（红色返回箭头 / Graphics 的 Reset 粉色按钮 /
Sound 的橙色滑杆 / General 的语言下拉蓝色 / Input 的绿色提示）。录制来自真实窗口，
`scripts/golden/record.mjs`，记录时 10/10 步通过；没有使用 mock 设备或 mock 断言。

发布过程：

- 编译：`scripts/accept/latency.mjs prepare`，candidate `cand_55418c0555c9e63d880f278263239580`；
- 验证：3 次复跑 `Done`、`modelCalls=0`、`passRate=1`；
- 审查 + 发布：`scripts/accept/latency.mjs publish`，发布后读回 `status=published`。
  发布审计见 `publish.json`。

## 3. 命令

```bash
# 录制 10 步（真实窗口；settleMs 见 steps.json）
node scripts/golden/record.mjs --hwnd 0x012F0918 \
  --out artifacts/latency/rec3 \
  --script artifacts/latency/steps.json --goal-file artifacts/latency/goal.json

# 编译候选并写入资产库（未发布）
node scripts/accept/latency.mjs prepare \
  --trace artifacts/latency/rec3/trace.json \
  --asset-root artifacts/latency/asset-root \
  --workflow-id wf.latency.settings-tour --version 1.0.0 \
  --workflow-name "Settings tour latency reference" \
  --progress-fields screen,dialog \
  --out artifacts/latency/publish

# 发布前验证：3 次复跑
node scripts/accept/latency.mjs runs \
  --workflow artifacts/latency/publish/workflow.json --hwnd 0x012F0918 \
  --out artifacts/latency/validation --runs 3 --settle-ms 1200 \
  --reset-x 0.057 --reset-y 0.725

# 审查 + 发布
node scripts/accept/latency.mjs publish \
  --asset-root artifacts/latency/asset-root \
  --workflow-id wf.latency.settings-tour --version 1.0.0 \
  --validation artifacts/latency/validation/summary.json \
  --out artifacts/latency/publish

# 已发布资产的 3 次复跑（本报告的样本）
node scripts/accept/latency.mjs runs \
  --asset-root artifacts/latency/asset-root \
  --workflow-id wf.latency.settings-tour --version 1.0.0 \
  --hwnd 0x012F0918 --out artifacts/latency/published --runs 3 \
  --settle-ms 1200 --reset-x 0.057 --reset-y 0.725

# 同窗口连截 100 帧 + 10 次稳定帧等待
node scripts/accept/latency.mjs frames --hwnd 0x012F0918 \
  --out artifacts/latency/frames --count 100 --stable-runs 10
```

每次复跑开始前都会用 Workflow 的 `entryAssertions` 检查主菜单；上一次复跑结束停在 Input 页时，
harness 在**样本之外**点一次返回箭头回到主菜单，然后重新校验入口断言。

## 4. 复跑结果

3 次复跑：`Done / Done / Done`，`modelCalls = 0`，每次 10 步，单次约 26.1–26.4s。

### 每步（30 样本）

| 指标 | min | p50 | p95 | max | mean |
|---|---:|---:|---:|---:|---:|
| `durationMs` | 2513 | **2586** | **2620** | 2677 | 2582 |
| `dispatchMs` | 90 | 99 | 106 | 108 | 99 |
| 观察帧 `captureMs` | 27 | 47 | 56 | 71 | 45 |
| 稳定帧 `elapsedMs` | 1001 | 1076 | 1101 | 1102 | 1067 |
| 稳定帧最后一次 `captureMs` | 32 | 35 | 55 | 57 | 40 |

### 按步序号（每步 3 样本）

| 步 | 动作 | p50 durationMs | p95 durationMs |
|---:|---|---:|---:|
| 1 | 打开 Settings | 2566 | 2584 |
| 2 | Graphics | 2614 | 2677 |
| 3 | Sound | 2586 | 2620 |
| 4 | General | 2587 | 2609 |
| 5 | 返回主菜单 | 2591 | 2620 |
| 6 | 打开 Settings | 2605 | 2609 |
| 7 | Graphics | 2574 | 2589 |
| 8 | Sound | 2567 | 2585 |
| 9 | General | 2588 | 2615 |
| 10 | Input | 2529 | 2596 |

30 个样本的稳定帧判定全部是 `stable=false`，但 30/30 都 `observedChange=true`：
画面确实变了，只是动画背景让“连续两帧相同”永远不成立，所以每次输入步都吃满 1s 的稳定帧预算。

## 5. 连截 100 帧（截图口径）

| 指标 | min | p50 | p95 | max | mean |
|---|---:|---:|---:|---:|---:|
| `captureMs` | 32 | **60** | **80** | 482 | 63 |
| 调用墙钟 `wallMs` | 86 | 125 | 154 | 566 | 129 |

第 1 帧是冷启动（`captureMs=482ms`、`wallMs=566ms`），第 2 帧起回落到 51–87ms。
10 次稳定帧等待：`elapsedMs` p50 1048ms / p95 1149ms，`polls` p50 8，
`stable=0/10`，`observedChange=10/10`。

## 6. 2.0s 与 69ms 的口径矛盾

两组数不是同一层指标，不能互相校验：

- **69ms 是截图层**：本次 100 帧的 `captureMs` p50 60ms、p95 80ms；69ms 落在这个分布内。
  首帧冷启动 482ms，也远小于 2.0s。
- **2.0s 是端到端步耗时**：本次每步 `durationMs` p50 2586ms、p95 2620ms（含 `settleMs=1200`）。
  即使把 `settleMs` 从 2.6s 里扣掉，剩余 ~1.4s 仍来自稳定帧等待（~1.05s）与观察/校验/落盘。

因此：**“69ms”可以说“单次截图约 60–80ms”；“2.0s”只能用于“一次点击的端到端步耗时”，
不能写成截图延迟，也不支持“毫秒级复跑”**。本次没有复现 2.0s 的单帧截图（最大首帧 482ms）。

## 7. 宣传口径

实测数字出来前，README 没有“毫秒级/快多少倍”的句子；本 PR 增加一条带数字的实测说明，
把“模型不在回路里”和“每步仍是秒级”分开写：

> 复跑延迟（实测）：10 步设置浏览 Workflow 3 次复跑 p50 2.59s/步、p95 2.62s/步；
> 单次截图 captureMs p50 60ms/p95 80ms，稳定帧等待约 1.05s。模型调用为 0。
> 详见 `docs/g4-evidence/latency-0.1.md`。

不得使用“毫秒级响应”“比模型快 N 倍”一类表述；当前证据只支持
“确定性复跑、模型调用为 0”，不支持速度优势的量化。

## 8. 原始数据

| 文件 | 内容 |
|---|---|
| `latency-0.1/published-runs.jsonl` | 已发布资产 3 次复跑的 30 条逐步记录 |
| `latency-0.1/validation-runs.jsonl` | 发布前 3 次验证复跑的 30 条逐步记录 |
| `latency-0.1/published-summary.json` | 3 次复跑汇总（含每步 p50/p95、分位算法为最近秩） |
| `latency-0.1/frames.jsonl` | 100 帧 `captureMs` 与墙钟 |
| `latency-0.1/stable.jsonl` | 10 次稳定帧等待的 `elapsedMs/polls/captureMs` |
| `latency-0.1/frames-summary.json` | 100 帧与稳定帧汇总 |
| `latency-0.1/workflow.json` | 被测已发布 Workflow 原文 |
| `latency-0.1/publish.json` | 候选、发布回执与资产文件哈希 |

JSONL 每行字段：`run / step / stepIndex / actionKind / durationMs / status / verifyPassed /
dispatchMs / verify.frameStability / observeCaptureMs / stable{elapsedMs,polls,captureMs,frames}`。
原始帧与 Trace 留在本机 `artifacts/latency/`（含游戏画面，不入库）。

## 9. 限制

- 只测了一条 10 步设置浏览 Workflow；不含战斗内操作、拖拽与 OCR/模板断言。
- 稳定帧在动画背景上永不收敛，因此每个输入步固定消耗约 1s；换成静态界面时这项成本会下降，
  但本次没有静态界面样本，不做推断。
- 复跑之间有一次样本外的“返回主菜单”点击；它不计入 30 个样本，但属于真实环境的一部分。
- 未测量冷启动后的首步（每次复跑的第一步已包含观察截图，未单独统计首帧 482ms 的冷启动影响）。
