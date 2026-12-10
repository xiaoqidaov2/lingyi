# 灵弈运行资源（resources/maa）

本目录随安装包分发到 `<安装目录>/resources/maa/`，是可被用户替换的运行时资源。
ONNX 模型不入 git；`npm run package` 只打包本机已下载的文件。

## 布局

```
resources/maa/
  README.md                  本文件（来源、许可、替换说明）
  licenses/
    MaaFramework-LGPL-3.0.txt
    OCR-MODELS-Apache-2.0.txt
  ocr/
    det.onnx                 PP-OCRv3 检测模型（gitignored）
    rec.onnx                 PP-OCRv3 识别模型（gitignored）
    keys.txt                 识别字典（gitignored）
```

## MaaFramework 二进制在哪里

MaaFramework 的 DLL 与 `MaaNode.node` 由 `@maaxyz/maa-node-win32-x64` 包提供，
安装后位于：

```
<安装目录>/resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/
```

这是**唯一规范加载路径**：`@maaxyz/maa-node` 的 N-API 绑定只从自己的包目录加载
同级 DLL，灵弈没有第二处回退查找，也没有把 DLL 复制进 `resources/maa/`。
`resources/maa/` 只放模型、许可与来源说明，避免同一份二进制出现两个版本。

## 版本与来源

| 组件 | 版本 | 来源 | 许可 |
|---|---|---|---|
| MaaFramework | v5.14.2 | <https://github.com/MaaXYZ/MaaFramework/releases/tag/v5.14.2> | LGPL-3.0 |
| `@maaxyz/maa-node` | 5.14.2 | 同一仓库的 npm 绑定 | LGPL-3.0 |
| PP-OCRv3 模型 | ppocr_v3/zh_cn | <https://github.com/MaaXYZ/MaaCommonAssets> | MIT / Apache-2.0（PaddleOCR） |

模型下载：`node scripts/dev/fetch-ocr-models.mjs`（可用 `LINGYI_OCR_MODELS` 改目录）。

## 替换 DLL（LGPL 要求）

1. 退出灵弈。
2. 备份 `MaaFramework.dll`。
3. 用接口兼容的同版本 DLL 覆盖
   `resources/app.asar.unpacked/dist/node_modules/@maaxyz/maa-node-win32-x64/MaaFramework.dll`。
4. 运行 `灵弈.exe --smoke`，退出码 0 即表示可加载。

灵弈不对随包 DLL 做哈希或签名校验，替换不会被应用自身阻断。
完整验证记录见安装根目录 `LGPL-COMPLIANCE.json` 的 `replacementVerification`。
