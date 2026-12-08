## 9. 存储、配置与可观测性

### 9.1 数据根与目录布局

数据根由 `app` 注入，默认 Electron `app.getPath('userData')`；CLI 使用同一根（可用 `--data-root` 覆盖，仅用于测试与便携模式）。`core/*` 不读环境变量定位路径（§2.12-4）。

```text
<dataRoot>/
  assets/
    profiles/<profileId>/<version>.json          # GameProfile
    workflows/<workflowId>/<version>/workflow.json
    skills/<skillId>/<version>/                  # manifest.json、SKILL.md、assets/、CHECKS.json
    candidates/<candidateId>.json
  blobs/sha256/<aa>/<hash>.png                   # 内容寻址帧，同一帧只存一份
  traces/<traceId>/trace.jsonl                   # 只追加
  probes/<keyHash>.json                          # 探测缓存
  checkpoints/<runId>/<seq>.json
  reports/<runId>/report.json                    # RunReport
  diagnostics/<runId>/                           # 诊断包（失败时）
  index/
    assets.json                                  # 资产索引（可重建的缓存）
    versions.json                                # 版本与当前指针
  schedules.json                                 # 本地定时任务
  schedule-history.jsonl                         # 调度历史（只追加）
  locks/                                         # 运行锁
  config.json                                    # 非敏感配置
  secrets.bin                                    # 凭据存储（DPAPI 加密，不经 IPC）
  logs/YYYY-MM-DD.jsonl
  metrics.jsonl                                  # 本地指标（可选开启）
```

规则：

- **文件是真相，索引是缓存**：`index/*` 丢失或损坏时，启动扫描 `assets/`、`traces/`、`reports/` 重建；不得因索引损坏拒绝启动。
- 资产文件不可变；`<id>/<version>` 永不覆盖；当前版本指针只在 `index/versions.json` 中变化（§5.8、LY-10）。
- 帧只按内容哈希存 `blobs/`；Trace、Candidate、报告只存 `FrameRef`/哈希，不内嵌图片（§3.3）。
- 路径校验：任何 `relPath` 必须落在数据根内，拒绝绝对路径、`..`、符号链接逃逸（§7.1、LY-16）。

### 9.2 资产索引与版本指针

```ts
type AssetIndexEntry = {
  schemaVersion: 1;
  assetId: string;
  kind: 'workflow' | 'skill' | 'profile';
  name: string;
  versions: Array<{ version: string; contentHash: ContentHash; createdAt: string; status: 'published' | 'archived' }>;
  currentVersion: string;
  updatedAt: string;
};

type VersionPointer = {
  schemaVersion: 1;
  assetId: string;
  currentVersion: string;
  previousVersion?: string;
  updatedAt: string;
  reason: 'publish' | 'rollback' | 'archive';
};
```

- 发布 = 写入不可变版本目录 → 计算内容哈希 → 原子更新 `versions.json` 与 `assets.json`；任一步失败不得留下“指针指向不存在版本”的状态（§9.3）。
- 回滚 = 切换 `currentVersion`，不删除中间版本；`previousVersion` 用于展示与二次回滚（§5.8、LY-10）。
- 归档 = 状态改 `archived`，从选择候选中排除，历史仍可读、导出、回滚。
- 同一 `assetId@version` 内容哈希不同 → `SKILL_VERSION_CONFLICT`（Workflow 同规则）；同哈希重复发布幂等。

### 9.3 原子写入与崩溃恢复

所有资产、checkpoint、报告、索引写入遵循同一提交协议：

1. 在目标目录创建临时文件 `.tmp-<uuid>`，写入完整内容并 `fsync`。
2. 同卷重命名覆盖目标（Windows `MoveFileEx` 语义；不跨卷）。
3. 更新索引（`assets.json` / `versions.json`）同样走临时文件 + 重命名。
4. 删除临时文件；启动时清理残留 `.tmp-*`。

保证：

- 崩溃不会产生半成品可见文件；旧版本始终可读（NFR-04）。
- 内容寻址 blob 写入幂等：同哈希已存在则跳过；校验和不符 → `STORE_CHECKSUM_MISMATCH`。
- 索引更新失败时，文件仍完整但未登记；下次启动扫描会补登记（文件是真相）。
- checkpoint 保留策略：每个 run 保留最近 3 份 + 最新成功一份；失败运行的最后一 checkpoint 保留供诊断，运行正常结束后按策略清理。
- 写入失败返回 `STORE_ATOMIC_WRITE_FAILED`，不得降级为“内存里先记着”。

### 9.4 配置与密钥

`config.json`（非敏感，Zod 校验，`schemaVersion: 1`）：

```ts
type Config = {
  schemaVersion: 1;
  locale: 'zh-CN';
  modelProfiles: Array<{
    id: string;
    name: string;
    baseUrl: string;
    model: string;
    capabilities: { imageInput: boolean; structuredOutput: 'json_schema' | 'tool_call' | 'text_only'; contextWindowTokens: number; maxOutputTokens: number };
    pricing?: { inputPerMTok: number; outputPerMTok: number; imagePerImage?: number; currency: 'USD' };
  }>;
  defaultModelProfileId?: string;
  budgets: { explore: BudgetPolicy; rerun: BudgetPolicy };
  scheduler: { enabled: boolean; missedPolicy: 'skip' | 'run_once' | 'fail'; retryLimit: number };
  ui: { theme: 'system' | 'light' | 'dark' };
  dataRoot?: string;                        // 仅便携模式；默认不写
};
```

- 优先级：CLI 参数（仅数据根、日志级别等非敏感项）> `config.json` > 内置默认值。模型密钥不参与优先级，只从凭据存储读取。
- 密钥：主进程用 Electron `safeStorage`（Windows DPAPI）加密后写 `secrets.bin`，按 `modelProfileId` 索引；渲染进程与 CLI 输出永远拿不到明文（LY-16）。
- 密钥不得出现在 `config.json`、环境变量、Trace、日志、报告、IPC 响应与错误消息中；测试使用 `FakeModel`，不需要真实密钥（NFR-02）。
- 配置变更走原子写；非法配置拒绝启动并给出字段级错误，不静默回退到默认值。
- `modelProfiles` 的 `baseUrl` 与 `model` 是用户数据，不写死任何厂商；示例配置不包含真实密钥。

### 9.5 日志

- 格式：JSONL，一行一事件；字段固定 `ts`、`level`、`msg`，可选 `runId`、`stepId`、`code`、`detail`、`durationMs`（NFR-06）。
- 分级：`error`、`warn`、`info`、`debug`；默认 `info`；`debug` 只在用户开启时写入。
- 脱敏：键名匹配 `key`、`token`、`secret`、`authorization`、`cookie` 的字段一律替换为 `[redacted]`；模型提示词与截图内容不写日志，只记录 token 数与帧哈希。
- 轮转：按天切分；保留 14 天（估算），单日上限 50 MB（估算），超限丢弃 `debug` 并保留 `error`。
- 日志与 Trace 分离：日志是运维记录，可轮转删除；Trace 是证据，按 §9.8 保留（§2.8、§5.5）。
- 崩溃：主进程未捕获异常写 `logs/crash-<timestamp>.json`，含版本、环境指纹、最近事件序号；不含密钥与完整截图。

### 9.6 运行报告与诊断包

- 每次运行结束写 `reports/<runId>/report.json`（`RunReport`，§3.9），原子提交；GUI 卡片、CLI 与调度历史只读它。
- 失败运行额外写 `diagnostics/<runId>/`：失败步骤、期望与实际断言、前后帧引用、环境指纹、`progressFields` 快照、最近事件、预算消耗、错误码与 detail。
- 诊断包只读消费：修复环节读取它生成 Candidate，不接触设备输入（§4.5、LY-08）。
- 导出：CLI 提供诊断包与 Trace 导出（LY-11）；GUI 只显示导出入口（§7.5）。
- 报告与诊断包不包含密钥；截图以哈希引用，导出时按用户选择是否包含原帧。

### 9.7 调度、运行锁与历史

- `schedules.json` 保存本地定时任务：`{ id, workflowRef, cron/at, missedPolicy, retryLimit, enabled, unattendedAllowed }`；只允许已发布且无人值守资格为真的 Workflow（PRD §11.2）。
- 运行锁按窗口绑定键（`gameProfileId + hwnd + processStartedAt`）建立文件锁，内容含 `runId`、`pid`、`startedAt`；进程存活检查用于清理陈旧锁。
- 调度与手动启动互斥：锁被占返回 `SCHED_LOCK_CONFLICT`，写调度历史，不排队重试（PRD §11.2、LY-13）。
- 错过任务按 `missedPolicy`：`skip` 记一条跳过；`run_once` 补跑一次；`fail` 返回 `SCHED_MISSED_POLICY_REJECTED` 并记历史。
- 含 `dangerous` 步骤的 Workflow 不得无人值守运行；调度器在入队前拒绝并记录（PRD §10.1、§11.2）。
- 历史：`schedule-history.jsonl` 只追加，含任务 id、触发时间、runId、结果、错误码；供右栏“今日活动”读取（§7.7）。

### 9.8 保留、清理与导出

| 对象 | 保留策略 | 依据 |
|---|---|---|
| Trace | 每个游戏档案保留最近 20 次完整 Trace；用户固定的不受清理影响 | PRD §7.1 |
| 帧 blob | 被保留 Trace、Candidate 证据、已发布 Workflow 模板引用；无引用超过 24h 后清理（估算） | 内容寻址、磁盘可控 |
| Candidate | 未发布候选保留最近 100 个/资产；拒绝历史保留 90 天（估算，供进化相似度拦截） | §5.10 |
| 运行报告 | 保留最近 200 次/游戏档案；更早的只保留汇总计数 | 本地磁盘与审计平衡 |
| 日志 | 14 天（估算） | NFR-06 运维需要 |
| checkpoint | 每个 run 最近 3 份 + 最新；失败 run 保留最后一份 | §9.3 |
| 诊断包 | 随运行报告保留；用户可单独删除 | 修复证据 |

- 清理采用标记-清扫：先扫描所有引用（Trace、Candidate、报告、Workflow 模板、固定项），再删除无引用 blob；清理过程写日志，不删除正在被运行引用的对象。
- 导出：单文件包（zip + `CHECKS.json`）包含资产、版本元数据与校验和，不含密钥、日志、配置中的端点凭据；导入按 §5.8 校验。
- 备份：用户可直接复制数据根；`secrets.bin` 与 DPAPI 绑定当前 Windows 用户，跨机不可解密，备份说明需注明。

### 9.9 可观测性指标

- 本地 `metrics.jsonl`（默认开启、不上传）：运行结果计数、模型调用数与 token、步骤耗时、探测结果与缓存命中、编译拒绝码、Candidate 发布/拒绝数。
- PRD §12.1 的指标从 `RunReport` 与 `PilotReport` 计算，不从日志猜测；口径见 §8.5。
- 不采集遥测、不上传使用数据；用户可关闭 `metrics.jsonl`，不影响功能（PRD §10.3）。
- 诊断所需的最小信息：`runId` 串联日志、Trace、报告与诊断包；任何一条日志都能定位到运行与步骤。

### 9.10 验收映射

| 需求 | 落点 | 验收 |
|---|---|---|
| NFR-04 原子写入 | §9.3 提交协议、索引重建 | 崩溃注入：旧版本可读、无半成品可见 |
| NFR-05 版本与迁移 | §9.2、§3.15 | 版本指针、迁移与拒绝用例 |
| NFR-06 日志字段与脱敏 | §9.5 | 字段断言 + 密钥扫描 |
| LY-03 录制 Trace | `traces/` 只追加、帧引用 | 录制→落盘→离线查看 |
| LY-10 版本与回滚 | `versions.json`、不可变目录 | 发布/回滚/归档用例 |
| LY-11 CLI | 报告与诊断导出 | CLI 集成用例 |
| LY-16 密钥保护 | `secrets.bin`、脱敏、IPC 边界 | 扫描配置/日志/Trace/报告/IPC |
| PRD §7.1 保留 | 最近 20 次 + 固定项 | 保留与清理测试 |
| PRD §11.2 调度 | 锁、错过策略、无人值守限制 | F-42 与调度用例 |

### 9.11 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 索引采用 JSON 文件还是嵌入式数据库 | 启动扫描成本与并发写 | JSON + 启动重建（不新增依赖）；资产规模超过 1 万条再评估 | MausBot，G2 |
| 2 | 日志保留 14 天、单日 50 MB | 磁盘与排障 | 采用；G4 按真实使用校准 | MausBot + 测试发布工程师 |
| 3 | 拒绝历史保留 90 天 | 进化相似度拦截的有效期 | 采用；可配置 | 技能编译器 + MausBot |
| 4 | 帧 GC 的 24h 宽限期 | 与正在进行的编译/审查竞态 | 采用；清理前检查运行与 Candidate 引用 | MausBot，G2 |
| 5 | `secrets.bin` 跨机迁移 | 用户换机与备份 | 不支持解密迁移；换机重新录入；文档写明 | 产品 |
| 6 | 运行报告保留 200 次 | 审计与磁盘 | 采用；可按游戏档案配置 | 产品 |
