# Harness 能力基线

一份合格的 agent harness 需要什么、我们现在有什么、缺什么。

这份文件的用途：PRD/TRD 写的是**灵弈这个游戏 agent 的需求**，但没有写清它底下那层**通用 harness** 应该具备什么。缺了那一层，游戏能力再完整也无法自举——一个连程序都启动不了、文件都读不了的 agent，打开游戏还得靠人。

## 1. 能力矩阵

按「一个人要有手有脚」的顺序排列。`有` = 已实现且有测试；`部分` = 有但只在游戏窗口内；`缺` = 没有。

### A. 感知（看见）

| 能力 | 状态 | 说明 |
|---|---|---|
| 截取目标窗口 | 有 | `screenshot`，Maa frame_pool |
| 读窗口状态 | 有 | `queryState`、`queryWindowState` |
| 枚举窗口 | 有 | `listWindows` |
| **读文件** | 有 | `readFile`，允许根内、字节上限 1 MB |
| **列目录** | 有 | `listDir`，允许根内、最多 1000 条 |
| **搜索文件内容** | 缺 | 后置：沿用读文件的围栏与结果上限 |
| **读剪贴板** | 有 | `clipboardRead` |

### B. 执行（动手）

| 能力 | 状态 | 说明 |
|---|---|---|
| 点击/按键（绑定窗口内） | 有 | `tap`/`key`，0–1 相对坐标，后台投递 |
| 拖拽（绑定窗口内） | 有 | `drag` |
| **键盘（系统级，任意窗口）** | 有 | `osKey`（SendKeys，前台，逐次授权） |
| **鼠标（系统级，屏幕绝对坐标）** | 有 | `osClick`（SendInput，前台，逐次授权） |
| **启动程序** | 有 | `launchApp`，允许列表 + 不经 shell 的参数数组 |
| **执行 shell 命令** | 有 | `shell`，超时 120s、输出各 16 KB、拒绝模式清单 |
| **写文件 / 编辑文件** | 有 | `writeFile`，允许根内、不跟随符号链接 |
| **写剪贴板** | 有 | `clipboardWrite`，上限 64 K 字符 |

### C. 控制流

| 能力 | 状态 | 说明 |
|---|---|---|
| 七步状态机 | 有 | `Idle→Probing→Observing→Deciding→Guarding→Acting→Verifying` |
| 预算（步/时/token/费用） | 有 | `BudgetMeter` |
| 无进展检测 | 有 | 窗口 5 步、同动作 3 次 |
| 取消 / 中断 / 纠正 | 有 | `RunController` 三边界 |
| **子任务 / 子 agent** | 缺 | 无法把一段探索交给子流程 |

### D. 记忆与持久化

| 能力 | 状态 | 说明 |
|---|---|---|
| Trace 落盘 | 有 | JSONL 追加 + 内容寻址帧 |
| checkpoint / 恢复 | 有 | 原子写，恢复先重观察 |
| 上下文压缩 | 有 | 六层 + token 预算 + 确定性裁剪 |
| Skill 注册表 / 版本 | 有 | 相关性选择、Canary、进化 |
| **跨运行长期记忆** | 缺 | 每次运行都从零开始 |

### E. 安全

| 能力 | 状态 | 说明 |
|---|---|---|
| 工具白名单 | 部分 | 只覆盖游戏动作 |
| 危险动作授权 | 有 | `AuthorizationGate` |
| 坐标边界检查 | 有 | 0–1 校验 |
| **文件路径白名单** | 有 | 护栏词法预检 + 执行器 `realpath` 围栏 |
| **shell 命令约束** | 有 | 超时、输出上限、拒绝模式清单 |
| **进程启动约束** | 有 | 可执行文件允许列表、参数不经 shell |

### F. 可观测

| 能力 | 状态 |
|---|---|
| 事件流（16 类） | 有 |
| 模型调用记录 | 有 |
| 成本 / token 记账 | 有 |
| 运行报告 | 有 |

### G. 装配

| 能力 | 状态 | 说明 |
|---|---|---|
| 模型发现与选择 | **有（本轮新写）** | `src/model/runtime.ts`，`GET {base}/models` |
| 模型调用（OpenAI 兼容） | **有（本轮新写）** | `src/model/port.ts` |
| 配置与凭据 | **有（本轮新写）** | `src/model/config.ts` |
| **组合根（把各层接成可运行程序）** | **有** | `src/app/bootstrap.ts` 与 `src/cli/composition.ts`；`test/app/bootstrap.test.ts`、`test/cli/composition.test.ts` |

## 2. 结论

缺的是 **A 的文件内容搜索**、**C 的子任务**、**D 的跨运行长期记忆**。B 的通用执行能力与 E 对它的约束在本轮已落地，G 的组合根已接通。

游戏动作集没错，但它是第二层。第一层是「能用这台电脑」——启动程序、跑命令、读写文件、在任意窗口上按键。没有第一层，第二层永远是靠人喂到指定界面的玩具。

## 3. 两层动作模型

### 第 1 层：通用电脑操作（手和脚）

| 动作 | 参数 | 副作用等级 | 约束 |
|---|---|---|---|
| `launchApp` | 可执行文件、参数、工作目录 | `reversible` | 可执行文件必须在允许列表；不得 shell 注入 |
| `shell` | 命令、cwd、超时 | `dangerous` | 默认需要授权；超时上限；输出截断；拒绝破坏性命令模式 |
| `readFile` | 路径、最大字节 | `readOnly` | 路径必须在允许根下 |
| `writeFile` | 路径、内容 | `dangerous` | 路径必须在允许根下；需要授权 |
| `listDir` | 路径 | `readOnly` | 同上 |
| `searchFiles` | 模式、路径 | `readOnly` | 同上；结果条数上限 |
| `osClick` | 屏幕绝对坐标 | `reversible` | 坐标必须在某个显示器内 |
| `osKey` | 按键组合 | `reversible` | 需要前台或明确授权 |
| `clipboardRead` | — | `readOnly` | — |
| `clipboardWrite` | 文本 | `reversible` | 长度上限 |

### 第 2 层：游戏动作（已有，不变）

`tap` / `key` / `wait` / `queryState` / `screenshot` / `fetchEvidence` / `done`。

区别：第 2 层全部作用于**一个已绑定的窗口**，坐标 0–1 相对截图空间；第 1 层作用于**整台电脑**。

## 4. 安全模型

通用执行能力把攻击面从「一个游戏窗口」扩大到「整台机器」。三条硬规则：

1. **分层授权**：`shell`、`writeFile` 恒为 `dangerous`，每次执行都要授权；`launchApp` 与 `osClick`/`osKey` 默认需要授权，只有在显式配置的无人值守策略下才放行。
2. **路径围栏**：所有文件动作只能落在配置的根目录内；`..` 与绝对路径越界一律拒绝。
3. **命令约束**：`shell` 有超时上限、输出上限、以及一个拒绝模式清单（删除根目录、改权限、关机、改注册表启动项等）。

这三条不是可选项。没有它们的 `shell` 等于把机器交给模型。

## 5. 实施顺序

1. 模型层（本轮已写）——让 agent 真的能被模型驱动。
2. 通用执行层前四个动作：`launchApp`、`shell`、`readFile`、`writeFile`（含路径围栏与命令约束）。**已完成**：九个动作全部实现，护栏两项预检接线，`test/device/host-actions.test.ts` 与 `test/loop/host-guard.test.ts` 覆盖。
3. 组合根：一个能真正跑起来的入口（模型 + 设备 + 循环 + 授权）。**已完成**：`src/app/bootstrap.ts`、`src/cli/composition.ts` 与 `test/app/bootstrap.test.ts`、`test/cli/composition.test.ts`。
4. 系统级输入：`osClick` / `osKey`。**执行器已实现**（前台授权回调）；组合根在 `foreground=true` 时向 `WindowsHost` 注入 `foregroundConsent`，缺省/false 仍拒绝前台输入。
5. 子任务与长期记忆。
