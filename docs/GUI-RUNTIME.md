# GUI 真实服务与运行配置（Issue #27）

GUI 默认走真实服务：`RealGuiService` 把 `GuiService` 接到真实设备、模型与运行循环。
演示数据只在显式 `--demo` 下使用，任何未接线的能力都会返回带「未接线」说明的错误，
不会回退到 `demo-fixtures.ts`。

## 三种启动方式

| 启动 | 服务 | 用途 |
|---|---|---|
| `npm run dev:gui` | `DemoGuiService`（`--demo`） | 设计评审、离线演示 |
| `npm run start:gui` | `RealGuiService` | 真实设备/模型/Loop |
| `灵弈.exe --smoke` | 不打开窗口 | 打包冒烟：加载 Maa 与 pi-ai，打印版本后退出 |

`--smoke` 把结果写到 `LINGYI_SMOKE_OUT`（缺省 `<userData>/smoke.json`），退出码 0/1
比 stdout 可靠（Windows GUI 子系统进程没有稳定 stdout）。`piRuntimeLoaded` 无条件
验证 pi-ai 的 OpenAI 兼容模块已被装进产物；`modelConfigured` 单独表示本机有没有配密钥，
不影响 G0-6 的证据。

## 数据根

优先级：`LINGYI_DATA_ROOT` 环境变量 → Electron `userData/data`。
目录布局（TRD §9.1）：

```
<dataRoot>/
  gui-runtime.json          运行配置（下节）
  gui/sessions.json         会话、对话投影与运行摘要（原子写）
  assets/                   本地资产库（CLI --root 指向同一个 dataRoot 即可共享）
  frames/  traces/  checkpoints/
```

## `gui-runtime.json`

放在 `<dataRoot>/gui-runtime.json`。相对路径按**配置文件所在目录**解析。

```json
{
  "executable": "../../../game/SlayTheSpire2.exe",
  "executableArgs": [],
  "gameProfilePath": "../../../game/game-profile.json",
  "allowRoots": ["../../../game"],
  "hostIntegrity": "medium",
  "taskGoalType": "custom",
  "goalAssertions": [
    {
      "kind": "pixel",
      "mode": "point",
      "color": "#7b1b15",
      "region": { "x": 0, "y": 0, "width": 1, "height": 1 },
      "point": { "x": 0.05, "y": 0.2 },
      "ledgerField": "screen.settings_open"
    }
  ],
  "budget": { "maxSteps": 12, "maxDurationMs": 600000, "maxTokens": 200000 },
  "model": {
    "baseUrl": "https://api.deepseek.com",
    "endpointId": "local-endpoint",
    "modelId": "auto",
    "apiKeyFile": "model-key"
  },
  "settleMs": 0,
  "foreground": false
}
```

必填：`executable`、`gameProfilePath`、`goalAssertions`（至少一条；探索运行必须有目标
断言）。`hostIntegrity` 缺省 `medium`；`budget` 缺省 12 步 / 600 秒 / 200k token。

模型配置与 CLI 相同：`apiKeyFile` 是单行密钥文件；也可以走 `LINGYI_API_KEY` /
`DEEPSEEK_API_KEY` / `.secrets/`。密钥只在主进程模型适配层读取，永不进入 IPC。

## 已接线 / 未接线

已接线：会话与对话投影、目标提交（`explore`）、运行事件（seq 合批 + 重放）、停止、
授权卡（危险动作逐项确认）、窗口能力/列表/绑定/重探测、预算、今日活动、资产库里的
候选读取与发布（要求资产版本带 `candidate.json`）。

显式「未接线」（返回 `IPC_INTERNAL_ERROR`，`detail: "unwired"`）：

| 通道 | 原因 |
|---|---|
| `run:correct` | `runLoop` 没有外部纠正注入点（no-progress 纠正只来自运行内部） |
| `run:pause` / `run:resume` | `runLoop` 没有暂停点；checkpoint 恢复未接进 GUI |
| `run:interruptStep` | `RunController.cancelStepRequested` 不被 `runLoop` 消费 |
| `goal:submit` 的 `record` / `rerun` | 组合根只装配 `explore`；录制与复跑未接 |
| `candidate:edit` / `reject` | 没有 Candidate 记录写回存储 |

`schedule:list` 返回空数组：调度器核心存在，但 GUI 没有创建入口与持久化，空列表是
事实而不是演示数据。左栏 Workflow 库与资产/版本/日志/设置入口已移除：没有 IPC 通道，
按 TRD §7.10A 不进入首版。

## 打包

`npm run build:gui` 会：

1. 编译主进程/preload/渲染进程；
2. `scripts/build/stage-gui.mjs` 复制运行时需要的文件到 `dist-pack/`。
   `node_modules` 放在 `dist-pack/dist/node_modules`——Node 的解析会从
   `dist/src/main` 逐级向上找到它，而 electron-builder 对 app 根下的 `node_modules`
   有硬编码排除；
3. 运行 electron-builder，产物在 `dist-gui/win-unpacked`；
4. `check:directml` 扫描产物（DirectML.dll 不得出现）；
5. `gui-package` 断言 `app.asar` 含 pi-ai/Maa JS、`app.asar.unpacked` 含
   `MaaFramework.dll` / `MaaNode.node`。

`beforeBuild` 返回 `false`：node_modules 由暂存脚本外部处理，跳过 electron-builder
的依赖树校验（pi-ai 声明了本机未安装的可选 Provider，只有懒加载时才会 import）。

## 验证命令

```bash
npm run verify          # lint/typecheck/boundaries/directml/faults + 504 tests
npm run build:gui       # 含打包断言
LINGYI_SMOKE_OUT=./smoke.json "dist-gui/win-unpacked/灵弈.exe" --smoke
```

`--smoke` 输出示例（无需密钥）：

```json
{
  "ok": true,
  "maaFrameworkVersion": { "major": 5, "minor": 14, "patch": 2 },
  "binding": { "package": "@maaxyz/maa-node", "version": "5.14.2" },
  "piVersion": "1.8.0",
  "piRuntimeLoaded": true,
  "modelConfigured": false
}
```

## 已知缺口（不属 #27 范围）

- 识别引擎仍是 `none`（`NoRecognition`）：OCR/模板/元素断言必然失败，像素断言可用。
- `run:snapshot` 在运行中无法满足契约：`RunReport.terminal/envFingerprint/traceRef` 都是
  结束态字段。真实服务在运行中明确报「报告未生成」，不做假报告。
- 授权事件目前由 GUI 授权门先发、循环随后重复的那条按 `authId` 丢弃；长期应在
  `runLoop` 里改为「先发事件、再等待决定」。
- G4 合规产物（`resources/maa/`、LICENSES、SBOM、LGPL-COMPLIANCE、BUILD-INFO）尚未生成。
