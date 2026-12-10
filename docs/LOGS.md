# 日志只读通道（Issue #42）

本文写给实现者与发布验收：`lingyi:logs:list/read` 能读什么、围栏在哪、上限多少。
日志 Sheet 的交互规范见 `docs/ui/DESIGN.md` §4.1；通道总则见 `docs/TRD.md` §7.10A。

## 通道

| 通道 | 请求 | 响应 | 说明 |
|---|---|---|---|
| `lingyi:logs:list` | `{ area? }`（`settings\|skill\|schedule\|trace\|candidate\|publish`） | `LogFileSummary[]` | 只列登记的相对路径；缺失文件不是错误 |
| `lingyi:logs:read` | `{ fileId, maxLines? }` | `LogReadResponse` | 返回文件末尾行；`maxLines` 默认 200，上限 1000 |

`fileId` 是相对数据根的登记路径，不是任意文件路径。响应不含数据根绝对路径、文件正文
以外的字段或任何密钥；没有清空、写入、删除通道。

## 登记的路径

| 模式 | area |
|---|---|
| `settings-audit.jsonl` | `settings` |
| `skill-selection.jsonl` | `skill` |
| `schedule-history.jsonl` | `schedule` |
| `traces/<runId>/trace.jsonl` | `trace` |
| `candidates/<candidateId>/audit.jsonl` | `candidate` |
| `publish-audits/<assetId>/<version>.json` | `publish` |

目录名与文件名只允许 `[A-Za-z0-9._+-]`，且必须以字母或数字开头。列表每类目录最多扫描
200 个子目录，总结果最多 200 条，按修改时间倒序。

## 围栏与上限

- 请求里的 `fileId` 不能是绝对路径，不能含 `..`、反斜杠或 NUL；先按登记模式匹配。
- 解析后做一次词法包含检查，再 `realpath` 后做第二次包含检查：目录链接/符号链接不能把
  读取带出数据根。
- 目标必须是普通文件；符号链接本身直接拒绝。
- 文件大于 1 MiB（1,048,576 字节）直接拒绝，不返回截断内容冒充成功。
- 响应按 `maxLines` 取尾部，再从尾部按 256 KiB 字符预算收敛；每行最多 2000 字符。
- `truncated=true` 表示尾部之外还有内容，或字符预算截掉了更早的行。

## 错误码

| 场景 | 错误码 |
|---|---|
| 路径越界、未登记、绝对路径、反斜杠、符号链接 | `LOG_PATH_DENIED` |
| 登记的路径在列表之后被删除 | `LOG_FILE_NOT_FOUND` |
| 文件超过 1 MiB | `LOG_FILE_TOO_LARGE` |
| 请求字段非法（area、maxLines、多余字段） | `IPC_PAYLOAD_INVALID` |

错误经路由层回契约信封；日志正文与绝对路径不进入错误消息。

## 界面

左栏底部「日志」打开只读 Sheet：

- 左侧列出登记文件、area、字节数与修改时间；右侧显示末尾行，等宽字体、只读。
- 顶部固定「只读」标识；不提供清空、编辑或删除按钮。
- 列表失败显示错误码与「重试」，不显示空列表；只有主进程返回空集合才显示空态。
- 读取失败保留文件列表并给「重试」；文件过大时显示 `LOG_FILE_TOO_LARGE`。

## 测试

- `test/contract/logs.test.ts`：白名单、请求上限、响应字段边界。
- `test/main/logs-service.test.ts`：真实临时数据根上的列表、尾部行、越界路径、目录链接、
  超大文件、缺失文件、路由出口 Zod。
- `test/renderer/sheets.test.ts`：四态、只读无清空、错误与重试。
