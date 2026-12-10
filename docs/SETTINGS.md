# 设置与资产只读通道（TRD §3.12）

本文写给实现者与发布验收：`lingyi:settings:get/set` 写什么、审计长什么样、密钥边界在哪；
`lingyi:asset:list/get/versions` 只返回什么。资产库的目录与版本规则见 `docs/TRD.md` §5.8、§9.1–§9.3。
只读日志通道（含 `settings-audit.jsonl`）的围栏与上限见 `docs/LOGS.md`。

## 通道

| 通道 | 请求 | 响应 | 说明 |
|---|---|---|---|
| `lingyi:asset:list` | `{ kind?: 'workflow' \| 'skill'; query?: string }` | `AssetSummary[]` | `query` 匹配 `assetId` 子串；`profile` 资产可出现在响应中，但不能用作过滤条件 |
| `lingyi:asset:get` | `{ assetId; version? }` | `AssetView` | 省略 `version` 取 `CURRENT` 指针；只读元数据 |
| `lingyi:asset:versions` | `{ assetId }` | `VersionSummary[]` | 版本号、内容哈希、状态、创建/发布时间 |
| `lingyi:settings:get` | `{}` | `SettingsView` | 缺省不发文件，返回默认值 |
| `lingyi:settings:set` | `SettingsUpdate` | `SettingsView` | 至少一个字段；原子写 + 审计 |

契约在 `src/contracts/ipc.ts`：请求与响应双向 Zod，`strictObject` 拒绝多余字段。
`asset:get` 的 `files` 只有 `path` / `sha256` / `bytes`，文件正文永不过 IPC（NFR-06、LY-16）；
导出仍走 `lingyi export`。

## `settings.json`

位置：`<dataRoot>/settings.json`，原子写（同目录临时文件 + fsync + rename，TRD §9.3）。

```json
{
  "schemaVersion": 1,
  "modelProfileName": "本地模型",
  "defaultBudget": { "maxSteps": 12, "maxDurationMs": 600000, "maxTokens": 200000 },
  "language": "zh-CN",
  "updatedAt": "2026-12-10T10:00:00.000Z"
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `schemaVersion` | 是 | 首版固定 `1` |
| `modelProfileName` | 否 | 模型档案的展示名称，不是 baseUrl/模型名/密钥 |
| `defaultBudget` | 是 | 默认预算；缺省 12 步 / 600 秒 / 200k token，字段与 `budgetPolicySchema` 一致 |
| `language` | 是 | 首版只有 `zh-CN` |
| `updatedAt` | 是 | 最后一次实际写入时间 |

缺文件是正常状态：`settings:get` 返回默认值，不创建文件。文件存在但不合法（JSON 坏、
字段缺失、未知字段）时读取与写入都拒绝，错误码 `CONTRACT_PARAM_INVALID`，原文件保持
不变——不静默回退默认值（TRD §9.4）。

`settings.json` 是 TRD §9.4 `config.json` 的非敏感切片：`modelProfiles` 的 `baseUrl`、
模型名、`scheduler`、`ui` 等字段不在首版范围内；等 `config.json` 落地时按同一
`schemaVersion` 迁移，字段名保持不变。

## 审计 `settings-audit.jsonl`

每次**实际改变**字段的写入追加一行（JSONL、只追加、fsync）：

```json
{"schemaVersion":1,"at":"2026-12-10T10:00:00.000Z","who":"cli","changed":["defaultBudget"],"before":{"defaultBudget":{"maxSteps":20,"maxDurationMs":900000,"maxTokens":100000}},"after":{"defaultBudget":{"maxSteps":8,"maxDurationMs":900000,"maxTokens":100000}}}
```

- `who`：`gui`（主进程设置通道）或 `cli`（`lingyi settings set`）；身份由服务端固定，
  不接受 IPC 载荷自报。
- `changed`：实际变化的字段名；同值写入是 no-op，不写文件也不追加审计。
- `before` / `after`：只包含 `changed` 中的字段。
- 审计与 `settings.json` 都只含上面三个非敏感字段；密钥、token、baseUrl 没有入口，
  因此不可能被写入或回显。

## 写入口与权限

- 只有本机主进程的 `ipcMain` 路由（`RealGuiService`）与同进程 CLI 能写；没有 HTTP /
  socket 入口。
- 数据根由服务注入，请求里不接受 `dataRoot`、文件路径或操作者身份。
- `DemoGuiService` 明确拒绝 `settings:set`（错误 detail `unwired`，界面显示中文原因），
  不伪造写入；`settings:get` 返回示例值供评审。
- 写顺序：先原子写 `settings.json`，再追加审计。审计追加失败会返回错误，但设置文件
  已经是新值；单进程内读改写串行化，跨进程并发由原子 rename 保证文件完整。

## CLI

```bash
lingyi settings get [--root <dir>]
lingyi settings set --model-profile 本地模型 \
  --max-steps 24 --max-duration-ms 120000 --max-tokens 9000 --language zh-CN
```

预算三个旗标可只给一个，未给的沿用当前值；至少给一个字段，否则退出码 1。整数旗标
只接受正整数。`settings set` 与 GUI 共用 `SettingsStore`，审计 `who=cli`。

## 错误语义

| 场景 | 错误码 |
|---|---|
| 资产或版本不存在 | `STORE_VERSION_NOT_FOUND` |
| 请求字段非法（kind、空 query、多余字段） | `IPC_PAYLOAD_INVALID` |
| 设置字段非法 / `settings.json` 坏 | `CONTRACT_PARAM_INVALID` |
| 演示模式写设置 | `CONTRACT_PARAM_INVALID`（detail `unwired`） |
