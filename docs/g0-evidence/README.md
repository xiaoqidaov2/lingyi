# G0 证据索引

参考游戏：**杀戮尖塔2 / Slay the Spire 2 v0.107.1**（Godot 4，单机回合制卡牌）
窗口：`Engine` 类，客户区 1922×1080，截图空间 1281×720，DPI 96

启动方式：`launch_vulkan.bat`（`--rendering-driver vulkan`）。
**D3D12 在本机 R9 200（2 GB 显存）上必崩**：`DXGI_ERROR_DEVICE_HUNG`，设备移除原因 `0x887a0006`。

| 项 | 状态 | 结论 |
|---|---|---|
| G0-0 参考任务 | ✅ | 单机回合制，满足 PRD §2.2 七条 |
| G0-1 截图有效 | ✅ | `frame_pool`，1281×720，PNG 有效，245 ms |
| G0-2 点击 + 后置断言 | ✅ | 主菜单 → 设置 → 返回，两次变化均被断言证明 |
| G0-3 ≥2 种后台输入 | ✅ | `post_message`、`send_message_with_window_pos`、`anchored_touch` 全部被接受 |
| G0-4 版本锚定 | ✅ | Maa v5.14.2 / 绑定 5.14.2 |
| G0-5 anchored_touch | ✅ | 可用，但会改 z_order/layered/opacity，不作首选 |
| G0-6 Electron 打包 | ⛔ | 未打包，G4 前补 |
| G0-7 崩溃捕获 | ⛔ | 设备宿主未实现 |
| G0-8 LGPL 草案 | ⛔ | 未落盘 |
| G0-9 探测副作用 | ✅ | 前两种方式零副作用；anchored_touch 的变化已单列 |

**首选输入方式**：`post_message`（零副作用、光标不动）。
**次选**：`send_message_with_window_pos`（同样零副作用）。

原始截图不入库（含游戏画面），仅保留哈希与结论；本地帧在 `sts2/` 临时目录，已清理。
