# 第三方声明（THIRD_PARTY_NOTICES）

本文件由 `scripts/build/compliance.mjs` 从实际打包暂存目录生成；不要手工编辑。
生成时间：2026-12-10T02:59:37.142Z；源码提交：`f5d93fe6af658e5c85d91829c70c09092602f59b`。

## 灵弈使用 MaaFramework（LGPL-3.0）

灵弈（LingYi）v0.1.0 随包分发 **MaaFramework v5.14.2** 的未修改二进制
（`MaaFramework.dll`、`MaaToolkit.dll`、`MaaUtils.dll`、各控制单元、`MaaNode.node` 等，
完整清单见 `LGPL-COMPLIANCE.json` 的 `distributedFiles`）。
MaaFramework 受 **GNU Lesser General Public License v3.0** 约束；许可证全文见
`LICENSES/LGPL-3.0.txt`，GPL-3.0 全文见 `LICENSES/GPL-3.0.txt`。
灵弈未修改 MaaFramework 源码或二进制；通过其公开 N-API 绑定动态加载 DLL。

### 对应源码的书面要约（LGPL-3.0 §4(d)）

因分发 MaaFramework 二进制，灵弈承担提供对应源码的义务。依据 LGPL-3.0 §4(d)，
在此向任何接收者提供 MaaFramework **v5.14.2** 精确版本的完整对应源码：

- 源码归档：<https://github.com/MaaXYZ/MaaFramework/archive/refs/tags/v5.14.2.tar.gz>
- 源码标签：<https://github.com/MaaXYZ/MaaFramework/tree/v5.14.2>
- 绑定包源码：同一仓库的 `@maaxyz/maa-node` 工程（版本 5.14.2）
- 构建说明：上游仓库该标签下的 CMake 工程与 `docs/` 构建文档；灵弈不附加补丁

该要约不指向“最新版”，只指向 v5.14.2。获取源码如遇困难，可在项目仓库
<https://github.com/xiaoqidaov2/lingyi/issues> 提出，由维护者提供同版本归档。

### 替换与重新链接

随包 DLL 位于安装目录 `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/`，
是可单独替换的共享库；灵弈不做哈希或签名校验来阻止替换。替换步骤与验证证据见
`LGPL-COMPLIANCE.md` 与 `LGPL-COMPLIANCE.json` 的 `replacementVerification`。

## npm 运行时依赖

| 包 | 版本 | 许可证 | purl |
|---|---|---|---|
| `zod` | 4.6.7 | MIT | pkg:npm/zod@4.6.7 |
| `partial-json` | 0.1.7 | MIT | pkg:npm/partial-json@0.1.7 |
| `openai` | 7.59.0 | Apache-2.0 | pkg:npm/openai@7.59.0 |
| `@maaxyz/maa-node` | 5.14.2 | LGPL-3.0 | pkg:npm/%40maaxyz/maa-node@5.14.2 |
| `@maaxyz/maa-node-win32-x64` | 5.14.2 | LGPL-3.0 | pkg:npm/%40maaxyz/maa-node-win32-x64@5.14.2 |
| `@earendil-works/pi-ai` | 1.8.0 | MIT | pkg:npm/%40earendil-works/pi-ai@1.8.0 |
| `@earendil-works/pi-schema` | 1.8.0 | MIT | pkg:npm/%40earendil-works/pi-schema@1.8.0 |
| `@earendil-works/pi-telemetry` | 1.8.0 | MIT | pkg:npm/%40earendil-works/pi-telemetry@1.8.0 |
| `react` | 19.3.1 | MIT | pkg:npm/react@19.3.1 |
| `react-dom` | 19.3.1 | MIT | pkg:npm/react-dom@19.3.1 |

Electron 45.6.1（MIT）随包分发；其 Chromium/Node 第三方许可证见安装目录
`LICENSES.chromium.html` 与 `LICENSE.electron.txt`。

## 原生组件

| 文件 | 版本 | 许可证 | 安装包内路径 |
|---|---|---|---|
| `fastdeploy_ppocr_maa.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/fastdeploy_ppocr_maa.dll` |
| `MaaAdbControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaAdbControlUnit.dll` |
| `MaaAgentClient.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaAgentClient.dll` |
| `MaaAgentServer.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaAgentServer.dll` |
| `MaaCustomControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaCustomControlUnit.dll` |
| `MaaFramework.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaFramework.dll` |
| `MaaGamepadControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaGamepadControlUnit.dll` |
| `MaaNode.node` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaNode.node` |
| `MaaNodeServer.node` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaNodeServer.node` |
| `MaaRecordControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaRecordControlUnit.dll` |
| `MaaReplayControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaReplayControlUnit.dll` |
| `MaaToolkit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaToolkit.dll` |
| `MaaUtils.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaUtils.dll` |
| `MaaWin32ControlUnit.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaWin32ControlUnit.dll` |
| `onnxruntime_maa.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/onnxruntime_maa.dll` |
| `opencv_world4_maa.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/opencv_world4_maa.dll` |
| `MaaPluginDemo.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/plugins/MaaPluginDemo.dll` |
| `ViGEmClient.dll` | 5.14.2 | LGPL-3.0 | `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/ViGEmClient.dll` |

其中 `onnxruntime_maa.dll` 来自 ONNX Runtime（MIT），`opencv_world4_maa.dll` 来自
OpenCV（Apache-2.0），`fastdeploy_ppocr_maa.dll` 来自 FastDeploy/PaddleOCR（Apache-2.0），
`ViGEmClient.dll` 来自 ViGEmClient（MIT）；均为 MaaFramework 官方 Windows 包内构建产物。

`DirectML.dll` 是 MaaFramework Windows 包的 GPU 推理组件，**不分发**；
打包时由 `files: !**/DirectML.dll` 排除，并由 `scripts/check/directml.mjs` 与
`scripts/accept/pilot.mjs` 复核。

## OCR 模型

| 文件 | 版本 | 许可证 | 安装包内路径 |
|---|---|---|---|
| `det.onnx` | ppocr_v3/zh_cn | Apache-2.0 | `resources/maa/ocr/det.onnx` |
| `keys.txt` | ppocr_v3/zh_cn | Apache-2.0 | `resources/maa/ocr/keys.txt` |
| `rec.onnx` | ppocr_v3/zh_cn | Apache-2.0 | `resources/maa/ocr/rec.onnx` |

模型来自 <https://github.com/MaaXYZ/MaaCommonAssets>（MIT）的 `OCR/ppocr_v3/zh_cn`，
底层为 PaddleOCR PP-OCRv3 模型（Apache-2.0）。ONNX 文件不入 git，由
`scripts/dev/fetch-ocr-models.mjs` 下载后随安装包分发。

## 自有代码

灵弈自有代码暂定 Apache-2.0（PRD §17：最终许可证在首次公开发布前确认）。
本声明不改变该待决项。
