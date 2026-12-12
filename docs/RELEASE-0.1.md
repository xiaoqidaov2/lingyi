# 灵弈 0.1 发版说明（候选稿）

状态：**未发布**。0.1 安装包与 tag 暂缓；本文件描述 0.1 的实际能力与边界，发布前按文末清单复核。
核对基线：`main` @ `f82395e`（2026-12-12）。适用平台：Windows 10/11 x64。

## 0.1 包含（均有代码与验收证据）

1. **录制 → 编译 → 候选审查**：被动钩子把真实输入记成 Trace；`lingyi compile --trace … --out …` 生成带断言的 Workflow 候选。候选只有在 `ready_for_review`、无发布阻塞、资产版本内容哈希一致时才可发布。
2. **确定性复跑**：已发布 Workflow 按 `id@version + contentHash` 解析，执行 `runWorkflowReplay`，正常路径 `modelCalls=0`；模型不在热路径里。
3. **可回放诊断**：动作、断言、模型调用、证据帧与预算都落 Trace；事件流可按 `seq` 重放，运行报告落盘。
4. **危险动作授权**：`shell`、`writeFile`、`applyPatch`、`deletePath`、`movePath` 恒为危险动作，逐次确认；无人值守运行遇到危险或未确认步骤直接拒绝，不静默放行。
5. **work 模式**：不绑定游戏窗口即可跑文件/命令任务；同一会话多轮，历史进模型；进程中断后可从 checkpoint 续跑（`work --resume`）。G5 真机三轮已通过（#74）；checkpoint 恢复有 CLI（explore/work）与 GUI explore 重建入口的证据（#40/#62/#65）。
6. **定时任务复跑**：绑定已发布 Workflow 的定时任务按 `workflowRef` 构建 rerun，`modelCalls=0`；重启后恢复步骤，危险步骤仍由 `findUnattendedViolation` 拦截（#106）。
7. **发布前自动验证**：候选发布前自动连续 ≥3 次 rerun，逐次记录 `validation.attempts`；发布门只认 `status=passed`、`runs≥3`、`passRate=1`，手填 `--runs/--pass-rate` 不再可用（#107）。

## 0.1 不包含 / 不作宣称

- **不含 G3 自进化门**：Skill 自动进化/修复链（canary、单一活跃候选、自动修复）未接入 0.1 的发布门，也不作为 0.1 能力宣称。`npm run accept:repair` 脚本保留作历史回归，**不属于 0.1 门**。
- **不宣称“毫秒级”或“快 N 倍”**：10 步设置浏览 Workflow 实测 p50 2.59s/步、p95 2.62s/步（#108）；确定性复跑只保证 `modelCalls=0`，不保证毫秒级。
- 不含子任务/子 agent、跨运行长期记忆、MCP/插件（#48）。
- GUI 录制后仍需走 CLI `lingyi compile`，录制直达编译未接线。

## 环境与安装

- Windows 10/11 x64；开发需要 Node.js 22.19.0（`.nvmrc`）。
- `npm run package` 产出 `lingyi-0.1.0-setup.exe`；**未签名**（无 Authenticode 证书），首次运行会出现 SmartScreen 提示。
- “静默安装 → 安装版 `灵弈.exe --smoke` → 静默卸载”已在 Windows 11 本机通过（#15）；`release.yml` 已在 CI 中加入同一走查。
- OCR 模型需在打包前就绪：`npm run check:ocr` 缺失即失败，补齐用 `node scripts/dev/fetch-ocr-models.mjs`。

## 已知限制

- 只支持窗口化或无边框的 UI 型游戏；不注入进程、不读内存、不改包、不做账号托管。
- 真机走查只覆盖 Windows 11 + 一个模型端点；Windows 10 干净机与多端点泛化未验。
- 拖拽不录制；部分动作 replay 会返回 `TRACE_INSUFFICIENT`。
- LGPL 记录是工程检查，不替代发布前法务复核；安装包签名是外部条件。

## 发布前检查

- [x] `npm run verify` 与 CI（Windows + Ubuntu）全绿
- [x] 延迟报告 `docs/g4-evidence/latency-0.1.md`（#108）已完成，README 与本说明的速度表述与实测一致
- [ ] Windows 10 干净机“安装 → 冒烟 → 卸载”走查
- [x] Authenticode 签名，或在本说明中明确未签名（本版未签名，见上）
- [ ] 法务确认 Apache-2.0 与 LGPL-3.0 动态链接边界
- [x] 确认发布说明与 README/CONTRIBUTING 不含未实现能力、G3 自进化或毫秒级宣称
