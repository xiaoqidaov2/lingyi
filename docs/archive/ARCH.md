# 灵弈 · 架构 v0.1（仅 API，无本地推理）

## 范围

- **只接兼容 API**：OpenAI Chat/Responses 兼容端点，经 Pi 统一多 provider。
- **不做**本地推理、不做 GPU 依赖、不绑定任何具体模型。
- 模型只是配置项，换模型不改上层代码。

## 模块

```
┌─────────────┐     ┌──────────────┐     ┌────────────┐
│  ModelPort  │────▶│  AgentLoop   │────▶│   Device   │
└─────────────┘     └──────┬───────┘     └────────────┘
                           │
                    ┌──────▼───────┐
                    │  Recorder    │  trace: frames + actions
                    └──────┬───────┘
                    ┌──────▼───────┐
                    │  Compiler    │  trace → skill
                    └──────┬───────┘
                    ┌──────▼───────┐
                    │  Verifier    │  replay + assertions
                    └──────────────┘
```

| 模块        | 职责                                | 边界                           |
| ----------- | ----------------------------------- | ------------------------------ |
| `ModelPort` | 调模型，返回结构化动作              | 只认 OpenAI 兼容协议           |
| `AgentLoop` | observe→decide→act 循环，超时与重试 | 不感知具体模型                 |
| `Device`    | 截图、键鼠/触屏输入                 | Windows、Android(ADB) 两个实现 |
| `Recorder`  | 落盘 trace                          | 只写不读                       |
| `Compiler`  | trace → skill                       | 确定性步骤，模型只留 fallback  |
| `Verifier`  | 回放 + 断言                         | 无断言不得通过                 |

## ModelPort

```ts
type Action =
  | { op: 'tap'; x: number; y: number }
  | { op: 'swipe'; from: [number, number]; to: [number, number]; duration_ms: number }
  | { op: 'key'; code: string; down: boolean }
  | { op: 'wait'; ms: number }
  | { op: 'done' };

interface ModelPort {
  act(input: { screenshot: Uint8Array; goal: string; history: Action[] }): Promise<Action>;
}
```

- 输入只有截图 + 目标 + 历史，不传游戏内部状态。
- 输出必须是上面这个联合类型；解析失败重试一次，仍失败则 `done`。

## 配置（换模型只改这里）

```json
{
  "provider": "openai-compatible",
  "base_url": "https://api.example.com/v1",
  "model": "any-vision-model",
  "api_key_env": "LINGYI_API_KEY"
}
```

Pi 负责把不同厂商都映射成这个形状；我们自己的代码不出现任何厂商名。

## 关键设计

1. **热路径零模型**：验证过的 skill 直接跑，模型只在 fallback 触发。
2. **相对坐标**：0–1，分辨率无关。
3. **断言优先**：没有断言的流程不允许发布。
4. **单点模型调用**：每个 skill 最多一个 fallback 调用点，成本可控。

## 尚未验证

- 反作弊对纯视觉+模拟输入的实际检测边界。
- 手机端触屏精度在 ADB 下的稳定性。

## UI 选型（v0.2）

**结论：Electron + React + TypeScript + shadcn/ui（完整项目，GUI 与 CLI 同时交付）。**

PRD §12.2 已改为“CLI + 图形界面”同属完整项目范围；CLI 与 GUI 共用同一核心，CLI 用于自动化与排障。

理由：核心是 Node/TS（Pi、Agent 循环、Maa 绑定），Electron 让 UI 和核心共用一个运行时；Tauri 需要 Rust 壳 + Node sidecar，多一层 IPC 和打包复杂度。Android 不需要 UI——手游由 PC 通过 ADB 控制，壳始终在 Windows 上。

| 方案                 | 体积/内存          | 与 Node 核心           | 判断                     |
| -------------------- | ------------------ | ---------------------- | ------------------------ |
| **Electron**         | ~150MB / 300–400MB | 原生同运行时           | **选**                   |
| Tauri 2              | ~15MB / 60–100MB   | Rust 壳 + Node sidecar | 备选，仅当内存成为问题   |
| Tauri/Wails 重写核心 | —                  | 需放弃 TS 生态         | 不选                     |
| 本地 Web + 浏览器    | 最小               | 同运行时               | 降级方案（无桌面壳体验） |

组件库：shadcn/ui（MIT，复制进仓库，不引运行时依赖）；状态用 zustand；trace 查看器只读，React 组件 + 截图 + JSON。

迁移条件：若实测 Electron 常驻内存 >500MB 且影响游戏，再评估 Tauri sidecar。

## UI 设计方向

**组件系统：shadcn/ui + Radix + Tailwind（全部 MIT，源码复制进仓库）。**

| 候选          | 优点                                                        | 缺点                           | 判断               |
| ------------- | ----------------------------------------------------------- | ------------------------------ | ------------------ |
| **shadcn/ui** | 源码可控、无运行时依赖、暗色桌面工具气质、Tailwind 改样式快 | 表格/表单要从 Radix 拼         | **选**             |
| Ant Design    | 表格/表单开箱即用，中文生态好                               | 企业后台观感重，定制要覆盖主题 | 备选（表单密集时） |
| Arco Design   | 现代，中文文档                                              | 社区小于 AntD                  | 不选               |
| MUI           | 组件全                                                      | Material 风格强，改造成本高    | 不选               |

**布局（三栏 + 底部日志）**

```
┌──────────┬─────────────────────────────┬──────────────┐
│ 侧栏      │ 主区                        │ 详情          │
│ 游戏/流程 │ skill 列表（状态徽章）       │ 步骤 / 断言    │
│ 运行历史  │ 运行按钮 / 进度              │ trace 截图     │
├──────────┴─────────────────────────────┴──────────────┤
│ 日志：时间 · 步骤 · 断言结果 · 模型调用次数            │
└───────────────────────────────────────────────────────┘
```

- 状态色只三档：绿通过、黄降级、红失败/ stale。
- trace 查看器只读：左帧缩略图、右步骤 JSON，点步骤跳帧。
- 首屏不放设置，设置收进侧栏底部。
