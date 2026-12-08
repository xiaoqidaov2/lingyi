## 6. 设备层

设备层把"游戏窗口"变成可观察、可操作的受控对象：发现并绑定窗口、截图、发送输入、探测输入方式是否被游戏接受、取消时立即停手。它是 PRD §8 的唯一实现落点；应用层之外不存在第二条设备通路。

依据：PRD v2.8 §5.1（探测缓存与探测副作用）、§8（Windows 能力探测、输入策略、MaaFramework 边界）、§10.1、§11 的 LY-01/02/15、§12.1–12.2（G0）、§13 的 NFR-02/03、§14（依赖治理与 LGPL 技术字段）；契约锚点见 00-CONTRACT §4（`DevicePort`）、§5（并发）、§7（错误码）。

**三条硬边界**

1. 设备能力的唯一实现来源是 MaaFramework 的 Win32 控制器（`maa-node` 或 `maactl`，PRD §8.3）；灵弈不自研 Win32 消息注入、截图 API 或合成触控，也不平行引入第二套设备库（PRD §14）。
2. 设备层只回答"窗口在哪、画面是什么、输入发没发出去"；"输入是否被游戏接受、界面是否改变"由断言引擎判定。设备接口返回成功永远不算成功（PRD §8.1、§5.1-5）。
3. `DevicePort` 不实现重试、不做业务判断、不感知 Workflow 与模型；重试与副作用分级由运行时负责（04 §4.5、§4.3）。

**依赖方向**：`device/` → `contracts`；`device/` 不依赖 `core/*`。探测所需的断言求值通过注入的 `ProbeVerifier` 完成（6.1），实现由运行时提供。MaaFramework 的类型、枚举与句柄不得越过 `device/` 边界（PRD §5 "Workflow 不直接依赖 MaaFramework 的内部结构"、契约 §4）。

**首版不含**：滑动/滚轮/拖拽（PRD §6 步骤表与 §9.2 白名单均未列入，与 04 §4.12-5 一致）；Android ADB（PRD §3.2 后置）；多窗口并行（同一窗口同时只允许一个 Loop，契约 §5）。

### 6.1 DevicePort 接口

以下类型均由 `contracts` 模块以 Zod schema 定义并在所有写入点校验（PRD §5、契约 §6）。`RelPoint`、`Region`、`Assertion`、`AssertionResult`、`FrameRef` 沿用 05 章 §5.2、§5.5 的定义。

```ts
type RelPoint = { x: number; y: number };          // 0–1，相对客户区左上角（6.5）
type ClientArea = { width: number; height: number }; // 物理像素

type CaptureMode = 'frame_pool' | 'print_window' | 'dxgi_desktop_dup_window' | 'screen_dc';
type InputMode = 'post_message' | 'send_message_with_window_pos' | 'anchored_touch' | 'foreground';

type MaaFrameworkVersion = {
  major: number; minor: number; patch: number;
  prerelease?: string;                             // 预发布标识计入版本键（PRD §5.1）
};

type DeviceCapabilities = {
  platform: 'windows';
  captureModes: CaptureMode[];                     // 绑定层可暴露的截图方式
  inputModes: InputMode[];                         // 绑定层可暴露的输入方式；是否被游戏接受由探测决定
  anchoredTouchAvailability: 'available' | 'unavailable';
  anchoredTouchUnavailableReason?: 'not_exposed' | 'api_incompatible' | 'windows_too_old';
  maaFrameworkVersion: MaaFrameworkVersion;
  binding: { package: string; version: string };   // 绑定层包名与版本
  windowsBuild: string;                            // 如 "10.0.26100"
};

type WindowFilter = {
  gameProfileId: string;
  processName?: string;                            // 可执行文件名，不含路径
  className?: string;
  includeMinimized?: boolean;                      // 默认 false
};

type WindowSummary = {
  hwndHex: string;
  pid: number;
  title: string;                                   // 仅展示与绑定校验，不进缓存键（PRD §5.1）
  className: string;
  processName: string;
  clientArea: ClientArea;
  dpi: number;
  minimized: boolean;
};

type WindowTarget = {
  gameProfileId: string;
  hwndHex: string;
  expected?: { processName?: string; className?: string };
};

type WindowBinding = {
  bindingId: string;
  hwndHex: string;
  pid: number;
  processStartedAt?: string;                       // 识别句柄复用
  title: string;
  className: string;
  processName: string;
  exeIdentity?: { pathStem: string; version?: string }; // 可取得时（PRD §5.1）
  clientArea: ClientArea;
  dpi: number;
  windowMode: 'windowed' | 'borderless';
  minimized: boolean;
  monitor?: { bounds: { x: number; y: number; width: number; height: number }; primary: boolean };
  boundAt: string;
};

type ScreenshotOptions = {
  mode?: CaptureMode;                              // 缺省按缓存/默认链（6.3）
  region?: Region;                                 // 0–1 ROI，按截图空间裁剪后返回
  timeoutMs?: number;
  signal?: AbortSignal;
};

type Frame = {
  data: Uint8Array;                                // PNG 编码，绑定层原样透传
  mime: 'image/png';
  width: number; height: number;                   // 截图空间像素（6.3、6.5）
  space: 'screenshot';
  mode: CaptureMode;
  capturedAt: string;
  captureMs: number;
  contentHash: string;                             // sha256，用于 FrameRef（05 §5.5）
};

type InputOptions = {
  mode: InputMode;
  timeoutMs?: number;
  signal?: AbortSignal;
  foregroundConsent?: { grantedAt: string; scope: string }; // 前台方式必填（PRD §8.2）
};

type InputDispatchResult = {
  mode: InputMode;
  dispatched: boolean;                             // 是否已调用底层发送接口
  outcome: 'sent' | 'not_sent' | 'unknown';        // unknown：已发或发送结果未知（04 §4.3）
  point?: { x: number; y: number };                // 实际发送坐标（截图空间像素）
  at: string;
  dispatchMs: number;
  errorCode?: string;
};

type WindowState = {                               // PRD §5.1 要求的探测前后对比项
  windowExists: boolean;
  minimized: boolean;
  foregroundHwndHex: string;
  topmost: boolean;
  zOrderKey: string;                               // 目标相对相邻窗口 Z 序的稳定可比表示
  layered: boolean;                                // WS_EX_LAYERED
  opacity: number | null;                          // 非分层窗口为 null
  cursor: { x: number; y: number };                // 物理光标，屏幕坐标；仅用于对比
  clientArea: ClientArea;
  dpi: number;
  sampledAt: string;
};

type ProbeCacheKey = {                             // PRD §5.1 固定键；PID/标题不进入
  schemaVersion: 1;
  gameProfileId: string;
  exeIdentity?: { pathStem: string; version?: string };
  windowClass: string;
  windowMode: 'windowed' | 'borderless';
  clientArea: ClientArea;
  dpi: number;
  maaFramework: MaaFrameworkVersion;
};

type ProbeTarget = {
  description: string;
  point: RelPoint;
  expectChange: Assertion[];                       // 状态变化断言，不得是静态元素存在性
  dangerousElementCheck: Assertion[];              // 确认目标不属于危险/不可逆元素
  recover: { strategy: 'auto' | 'restore_click'; restorePoint?: RelPoint; timeoutMs?: number };
};

type ProbePlan = {
  binding: WindowBinding;
  cacheKey: ProbeCacheKey;
  target?: ProbeTarget;                            // 游戏档案声明或用户选定；缺省即视为无安全目标
  allowForeground: boolean;                        // 用户已同意前台时的运行选项
  modes?: InputMode[];                             // 缺省按 6.4 固定顺序
};

type ProbeAttempt = {
  mode: InputMode;
  accepted: boolean;
  stateChanged: boolean;
  foregroundChanged: boolean;
  cursorMoved: boolean;
  unexpectedWindowChanges: string[];
  errorCode?: string;
};

type InputProbeResult = {
  status: 'verified' | 'unverified' | 'no_accepted_mode' | 'failed';
  inputMode: InputMode | 'unverified';             // 指针通道
  keyMode: InputMode | 'unverified';               // 键盘通道，规则见 6.4
  captureMode: CaptureMode;
  cacheHit: boolean;
  cacheKeyHash: string;                            // sha256(canonical JSON of ProbeCacheKey)
  anchoredTouch: 'verified' | 'unavailable' | 'disabled';
  attempts: ProbeAttempt[];
  before?: { frame: FrameRef; window: WindowState };
  after?: { frame: FrameRef; window: WindowState };
  anchoredTouchSideEffect?: { flashObserved: boolean; recovered: boolean; note?: string };
  decidedAt: string;
};

type CancelReason = 'user_stop' | 'run_timeout' | 'budget_exhausted' | 'shutdown' | 'window_lost';

type DeviceError = { code: string; detail?: string; message: string; retryable: boolean };
```

```ts
interface ProbeVerifier {
  // 由运行时注入（device 不依赖 core/*）：对探测前后帧求值状态变化断言
  verifyStateChanged(args: {
    assertions: Assertion[];
    before: Frame;
    after: Frame;
  }): Promise<{ passed: boolean; results: AssertionResult[] }>;
}

interface DevicePort {
  capabilities(): DeviceCapabilities;                          // 同步，读取启动时探测的静态能力
  listWindows(filter: WindowFilter): Promise<WindowSummary[]>;
  bind(target: WindowTarget): Promise<WindowBinding>;
  screenshot(opts?: ScreenshotOptions): Promise<Frame>;
  click(point: RelPoint, opts: InputOptions): Promise<InputDispatchResult>;
  key(keys: string[], opts: InputOptions): Promise<InputDispatchResult>;
  wait(ms: number, signal?: AbortSignal): Promise<void>;       // 不发送输入
  queryWindowState(): Promise<WindowState>;
  probeInput(plan: ProbePlan, signal?: AbortSignal): Promise<InputProbeResult>;
  cancel(reason: CancelReason): void;                          // 同步，可随时调用
}
```

**方法、超时与错误码**

| 方法 | 请求 | 响应 | 默认超时 | 主要错误码 |
|---|---|---|---|---|
| `capabilities()` | — | `DeviceCapabilities` | 同步 | `DEVICE_MAA_LOAD_FAILED` |
| `listWindows(filter)` | `WindowFilter` | `WindowSummary[]` | 1000ms（估算） | `DEVICE_WINDOW_NOT_FOUND`、`DEVICE_MAA_LOAD_FAILED` |
| `bind(target)` | `WindowTarget` | `WindowBinding` | 3000ms（估算） | `DEVICE_WINDOW_NOT_FOUND`、`DEVICE_BINDING_MISMATCH` |
| `screenshot(opts?)` | `ScreenshotOptions` | `Frame` | 2000ms（估算，待实测） | `DEVICE_CAPTURE_FAILED`、`DEVICE_WINDOW_LOST`、`DEVICE_GEOMETRY_UNSUPPORTED` |
| `click(point, opts)` | `RelPoint`、`InputOptions` | `InputDispatchResult` | 1000ms（估算） | `DEVICE_INPUT_UNAVAILABLE`、`DEVICE_FOREGROUND_NOT_ALLOWED`、`DEVICE_COORDINATE_OUT_OF_BOUNDS`、`DEVICE_WINDOW_LOST` |
| `key(keys, opts)` | `string[]`、`InputOptions` | `InputDispatchResult` | 1000ms（估算） | 同 `click` |
| `wait(ms, signal?)` | 毫秒、`AbortSignal` | `void` | 由调用方给定 | `DEVICE_CANCELLED` |
| `queryWindowState()` | — | `WindowState` | 500ms（估算） | `DEVICE_WINDOW_LOST`、`DEVICE_TIMEOUT` |
| `probeInput(plan)` | `ProbePlan` | `InputProbeResult` | 单方式 ≤10s、总计 ≤60s（估算，待实测） | `DEVICE_PROBE_FAILED`、`DEVICE_CANCELLED` |
| `cancel(reason)` | `CancelReason` | `void` | 同步 | — |

**公共规则**

- 所有异步方法都接收 `AbortSignal`，并各自受方法级超时约束；方法级超时之外还有运行时步骤超时（04 §4.5），以先到者为准（6.7）。
- 失败以 `DeviceError` 抛出，模块间只传错误码，不用字符串字面量（契约 §7）。
- `click` / `key` 是仅有的两条输入方法；其余方法不产生输入。`probeInput` 在 `Probing` 阶段发送探测点击，目标必须是安全可逆元素（6.4、PRD §5.1）。
- 输入结果三态语义：`sent` 已调用发送；`not_sent` 确定未发送；`unknown` 已调用发送但结果不可确认。运行时只能对 `not_sent` 做安全重试；`unknown` 按 04 §4.3 的待确认副作用处理（LY-15）。
- 探测结果如何映射到运行终止：`failed` → `Failed`（`DEVICE_PROBE_FAILED`）；`no_accepted_mode` → `ENVIRONMENT_UNSUPPORTED` / `input_not_accepted`（PRD §7.3）；`unverified` → 要求用户手动确认或同意前台（6.4）。
- 设备层不并发仲裁窗口：同一窗口只允许一个 Loop 由运行锁保证（契约 §5）；`bind` 只记录 `bindingId`。

**错误码登记**：PRD 原文码 `ENVIRONMENT_UNSUPPORTED`（`detail`：`capture_unavailable`、`input_not_accepted`、`window_mode_mismatch`）与 04 章已登记的 `DEVICE_WINDOW_LOST` 保持原文。本章新增以下码，合稿时需在契约 §7 登记：`DEVICE_MAA_LOAD_FAILED`、`DEVICE_WINDOW_NOT_FOUND`、`DEVICE_BINDING_MISMATCH`、`DEVICE_CAPTURE_FAILED`（`detail`：`black_frame`、`decode_failed`、`minimized`）、`DEVICE_GEOMETRY_UNSUPPORTED`（`detail`：`aspect_mismatch`、`dpi_virtualized`、`frame_size_changed`）、`DEVICE_INPUT_UNAVAILABLE`、`DEVICE_FOREGROUND_NOT_ALLOWED`、`DEVICE_COORDINATE_OUT_OF_BOUNDS`、`DEVICE_TIMEOUT`、`DEVICE_CANCELLED`、`DEVICE_PROBE_FAILED`、`DEVICE_VERSION_UNANCHORED`。`detail` 一律 snake_case，不新增顶层码。

### 6.2 Windows 窗口发现与绑定

**枚举与筛选**

窗口枚举只使用绑定层暴露的窗口列表能力，不自研 Win32 枚举（PRD §8.3、§14）。筛选规则：

| 条件 | 规则 | 依据 |
|---|---|---|
| 顶层窗口 | 仅顶层窗口；排除子控件窗口 | 输入按客户区组织 |
| 可见性 | 排除不可见窗口；最小化窗口可列出但标记 `minimized` | PRD §8.1 |
| 进程 | 排除灵弈自身进程；`processName` 与游戏档案一致 | PRD §8.1 |
| 类名 | 游戏档案声明了 `className` 时必须一致 | PRD §8.1 |
| 客户区 | 宽高均大于 0；记录物理像素尺寸 | PRD §8.1 |
| 工具窗口 | 排除 `WS_EX_TOOLWINDOW` 类窗口 | 避免误绑 |
| UWP/商店应用 | 识别为不支持并排除（后置范围） | PRD §3.2 |
| 排序 | 档案匹配者优先，其次客户区面积降序 | 用户选择界面 |

候选列表由 GUI 展示、用户点选；CLI 直接接受 `hwndHex`。绑定是用户选择与档案校验共同的结果，不自动"猜"窗口。

**绑定与持续校验**

- `WindowBinding` 记录 `hwndHex`、`pid`、`processStartedAt`、`className`、`processName`、客户区、DPI、窗口模式、显示器位置。
- 每次操作前做绑定校验：窗口仍存在、`pid` 与进程启动时间一致（识别句柄复用）、类名一致。失败分别返回 `DEVICE_WINDOW_LOST`（窗口消失）或 `DEVICE_BINDING_MISMATCH`（句柄被复用或进程变化）。
- 进程 PID 与窗口标题只用于"校验当前绑定"和界面展示，**不进入探测缓存键**（PRD §5.1）：游戏重启会换 PID，切换角色/服务器可能换标题，若进缓存键会使跨会话缓存必然失效。
- 游戏重启导致绑定失效时，重新 `bind` 即可；只要 `ProbeCacheKey` 的字段组合不变，探测缓存继续有效。

**客户区与 DPI**

- 客户区是坐标原点：所有 0–1 坐标以客户区左上角为基准（PRD §6.1、6.5）。
- 客户区尺寸取物理像素；DPI 通过按窗口查询获得并写入绑定与指纹。宿主进程必须声明 Per-Monitor V2 DPI 感知，否则 DWM 缩放会让截图空间与消息坐标不一致；不一致时返回 `DEVICE_GEOMETRY_UNSUPPORTED` / `dpi_virtualized`（G0 验证 Maa 原生层在进程内的实际行为）。
- 多显示器位置（含负坐标）记录在 `monitor.bounds`，只用于诊断与截图方式判断，不参与输入坐标换算。

**窗口模式**

- `windowed`（有标题栏/边框）与 `borderless`（无边框但非独占）由窗口样式启发式判定，并与游戏档案声明交叉校验；不一致时以档案为准并提示用户。
- 疑似独占全屏（无窗口样式、覆盖整块显示器且处于前台）按 PRD §3.2/§8.2 判为不支持：在产生副作用前停止，`ENVIRONMENT_UNSUPPORTED` / `window_mode_mismatch`。
- 最小化窗口：可绑定与截图（伪最小化 + `FramePool`），但不得盲目发送输入（PRD §8.2）；`AnchoredTouch` 在最小化时直接不可用。

### 6.3 截图管线

**截图方式与顺序**

| 模式 | 场景 | 前提 | 说明 |
|---|---|---|---|
| `frame_pool` | 后台首选 | Windows 10 1903+（PRD §0 已限定） | 支持伪最小化后台截图（PRD §8.3） |
| `print_window` | 后台回退 | 窗口非最小化时可画 | `FramePool` 失败或黑帧时回退（PRD §8.3） |
| `dxgi_desktop_dup_window` | 前台模式 | 窗口可见、未被遮挡 | 前台模式下才允许，避免截到遮挡窗口 |
| `screen_dc` | 前台回退 | 桌面可访问 | 最后回退 |

后台运行优先 `FramePool`，失败回退 `PrintWindow`（PRD §8.3）；前台截图方式仅在用户同意前台模式后启用。截图方式的选择结果写入探测结果与环境指纹；升级 MaaFramework 后按 6.6 重新验证。

**帧契约**

- 帧以 PNG 原样返回，设备层不重编码；`contentHash` 由返回字节计算，运行时写入资产库并把 `FrameRef` 放进 Trace（05 §5.5）。
- ROI：`region` 按 0–1 相对客户区给出，在截图空间内换算为像素框并裁剪后返回；裁剪不改变坐标基准语义（6.5）。
- **截图空间不是客户区，也不假定固定缩放**。`Frame.width/height` 是绑定层实际返回的帧尺寸；G0 预研（maa-node 5.14.2、400×300 测试窗口）实测帧为 960×720，窗口原生尺寸与截图尺寸不同。运行时一律以实际帧宽高为基准，不假设与客户区等比、不写死 720。首次截图后确定 `screenshotSpace` 并写入环境指纹；帧尺寸在运行中变化（窗口缩放、DPI 变化）时，在下一步产生副作用前停止，`DEVICE_GEOMETRY_UNSUPPORTED` / `frame_size_changed`。
- 与 05 章 `compatibility.screenshotSpace` 的比对：实际帧宽高与声明值不一致（容差 ±1px，估算）时，运行前预检直接失败，不进入执行。

**黑帧与帧健康检查**

- 对帧做降采样网格检查（估算 32×32 采样）：单一颜色占比 ≥99% 或整帧近黑，记为 `blackFrame`。
- `blackFrame` 时自动切换下一种后台截图方式重试一次（估算）；仍失败返回 `DEVICE_CAPTURE_FAILED` / `black_frame`。真正的暗色画面可能误报，阈值与误报率待 G0 实测校准。
- 解码失败返回 `DEVICE_CAPTURE_FAILED` / `decode_failed`。"截图随界面变化"只在探测中用前后两帧加断言验证（PRD §8.1），不对每帧做变化检测。
- 最小化时截图失败返回 `DEVICE_CAPTURE_FAILED` / `minimized`，由上层决定伪最小化路径或停止。

**延迟**

PRD v2.8 未给出截图/输入延迟指标（旧稿的延迟数字不进入本 TRD）。设备层只保证逐次记录 `captureMs` 与 `dispatchMs` 并随事件上报（04 §4.2 的 `observe.completed`、`action.dispatched`）；延迟预算标记**待实测**，由 G0 采集基线、08 章在 M1 后写成可验收指标。

### 6.4 输入策略探测链

**候选顺序与门控**（PRD §8.3，灵弈自研部分）

| 顺序 | 方式 | 进入条件 | 键盘通道 | 备注 |
|---|---|---|---|---|
| 1 | `post_message` | 绑定层暴露 | 可承载 | 默认首选；后台、不动光标/前台 |
| 2 | `send_message_with_window_pos` | 绑定层暴露；**不移动光标** | 可承载 | 需同步消息处理的窗口使用；若锁定版本只有会移动光标的 WithCursorPos 变体，则该变体不进入后台候选 |
| 3 | `anchored_touch` | ① 锁定版本与绑定层暴露 ② API 签名兼容 ③ Windows ≥ 10 1809（PRD §8.3） | 不支持（键盘另选消息方式） | 不支持滚轮；有遮挡时约 70ms 置顶闪烁（PRD §8.2） |
| 4 | `foreground` | 用户明确同意（PRD §8.2） | 可承载 | 占用鼠标/键盘焦点，运行前提示 |

- 第 3 项任一条件不满足时标记"当前版本不可用"，候选序列退化为 1 → 2 → 4；这不是探测失败，不单独阻塞 G0（PRD §8.3、v2.8）。
- PRD 的 `SendMessageWithWindowPos` 是产品层命名；绑定层实际枚举名在 G0 版本锚定表中登记（6.6），本章沿用 PRD 名称。
- `anchored_touch` 只服务指针通道；键盘由首个被接受的消息方式承载。`keyMode` 缺省取 `inputMode`（若其为消息方式），否则取按同一链探测中被接受的消息方式；参考任务若依赖按键，G0 需单独验证键盘送达（6.9、6.11 待决 7）。

**探测前提：可观察 + 低副作用**（PRD §5.1）

1. 探测目标来自游戏档案声明的可逆状态变化点（`probeTargets`），或用户明确选定的测试目标；不允许"看起来没交互元素"的空白区域。
2. 探测前截图，并用 `dangerousElementCheck` 断言确认目标不属于危险或不可逆元素（充值、删除、交易等，PRD §10.1）。
3. 找不到安全可观察目标时不执行探测：有缓存则用缓存并标记来源；无缓存则把输入方式记为 `unverified`。
4. 探测前后同时对比游戏状态账本与窗口状态（`WindowState`）；窗口状态至少含 Z-order/置顶、图层样式、不透明度、前台窗口与光标位置。游戏状态账本的对比由 Loop 在 `Probing` 中完成（04 §4.2），设备层提供前后帧与窗口状态证据。
5. 静态元素匹配不算输入被接受；只有状态变化断言通过才算（PRD §8.1、§5.1）。

**探测流程**

1. 计算 `cacheKeyHash`，查探测缓存。命中且状态为 `verified`：直接使用缓存的 `inputMode`/`captureMode`，不执行探测点击（PRD §5.1）。
2. 未命中或缓存失效：选择安全目标，截图并记录 `WindowState` 基线。
3. 按候选顺序逐个尝试：以该方式发送探测点击（`click`）→ 等待状态变化（估算 ≤3000ms）→ 用 `ProbeVerifier` 求值 `expectChange` 断言 → 截图并再次记录 `WindowState` → 对比。
4. 判定接受：断言通过且出现目标的可逆变化；同时记录光标是否移动、前台窗口是否变化、Z-order/不透明度/图层样式是否变化。
5. 按 `recover` 恢复目标状态并记录；无法恢复时写入探测日志并告知用户（PRD §5.1），不是探测失败。
6. 第一个被接受的指针方式写入缓存；截图方式取最近一次成功的模式；键盘通道按上表规则确定。
7. 全部方式被拒且用户未同意前台 → `no_accepted_mode`，本次运行停止（`ENVIRONMENT_UNSUPPORTED` / `input_not_accepted`，PRD §8.2-3）。
8. 写探测日志：每个方式的 `ProbeAttempt`、前后帧引用、窗口状态快照、恢复结果、版本与时间；结果经 `AssetStore` 以 `cacheKeyHash` 为键持久化（存储键格式见 09 章）。

**副作用判定**

| 观测变化 | 后台候选（1、2） | `anchored_touch` | 处置 |
|---|---|---|---|
| 前台窗口改变 | 不允许 | 不允许 | 该方式本次探测失败，写入日志 |
| 光标移动 | 不允许 | 不允许 | 该方式降级为仅前台候选，不得标记后台可用 |
| Z-order/置顶改变 | 不允许 | 仅允许遮挡时短暂置顶，且必须恢复 | 未恢复或目标未被遮挡仍置顶 → 停用该方式 |
| 图层样式改变 | 不允许 | 仅允许探测前已有的保留，须记录原因 | 未记录原因或新出现 → 停用该方式 |
| 不透明度改变 | 不允许 | 仅允许遮挡时的短暂变化，且必须恢复 | 未恢复 → 停用该方式 |
| 目标可逆变化 | 允许（预期变化） | 允许（预期变化） | 按 `recover` 恢复；无法恢复则记录并告知 |
| 其他非预期变化 | 不允许 | 不允许 | 该档案停用对应方式；非预期变化数必须为 0（PRD §5.1、§12.1） |

**`anchored_touch` 的闪烁、恢复与停用**（PRD §8.2、§8.3、v2.7/v2.8）

- 目标点被遮挡时，MaaFramework 可能把目标窗口短暂置顶并降至最低图层不透明度，接触点全部抬起后恢复原 Z-order 与不透明度，部分可见窗口闪烁约 **70ms**。选择该方式前必须向用户明示，不能描述为"完全无感后台输入"（PRD §8.2）。
- 探测前记录 Z-order/置顶、图层样式、不透明度；接触点抬起且控制器进入 idle 或执行 `inactive` 清理后再记录并对比。三者恢复到探测前状态才算无残留副作用。
- 未恢复、无法确认恢复，或目标点未被遮挡却发生置顶/不透明度/图层样式变化 → 记为探测副作用，该游戏档案**停用 `anchored_touch`**，且本次探测不得标记 `verified`（PRD §8.3）。
- 已知兼容限制（绑定层文档，G0 复核）：需要 `WS_EX_LAYERED`；`UpdateLayeredWindow` 窗口不支持；最小化窗口直接报错；不认 `WM_POINTER` 的程序无效。命中限制时按"方式不可用"处理，不重试。

**探测缓存**

```ts
type ProbeCacheRecord = {
  schemaVersion: 1;
  keyHash: string;
  key: ProbeCacheKey;
  result: Pick<InputProbeResult, 'inputMode' | 'keyMode' | 'captureMode' | 'anchoredTouch' | 'decidedAt'>;
  probeLog: ProbeAttempt[];
  evidenceRefs: string[];                          // 前后帧、窗口状态快照
  status: 'verified' | 'suspect';
  suspicion?: { reason: 'repeated_replay_failure'; runIds: string[]; markedAt: string };
};
```

**失效条件**（PRD §5.1，逐条）：以下任一变化使缓存失效并触发重新探测——

1. 游戏或可执行文件版本变化；
2. 窗口类名变化；
3. 窗口模式变化（windowed/borderless）；
4. 客户区尺寸变化；
5. DPI 变化；
6. MaaFramework 版本任一段（主/次/修订/预发布）变化——输入能力可能在次版本甚至修订版变化，不能只以主版本作键；
7. 用户手动标记"输入异常"或要求重新探测；
8. 连续 2 次复跑在首个输入步骤出现"接口返回成功但后置断言不成立"：先把缓存标记为 `suspect` 并安全停止当前复跑，下一次运行前重新探测，不在任务中途临时插入探测点击（PRD §5.1）。

`ProbeCacheKey` 不含 PID、窗口标题、`screenshotSpace`（后者由客户区与版本派生）与 `bindingId`；`screenshotSpace` 变化由 6.3 的几何检查单独拦截。

**未验证路径**

无缓存且无安全探测目标时：`inputMode = 'unverified'`，记录原因。未验证方式只允许手动启动的运行，且每次启动前要求用户确认；或由用户同意前台模式（PRD §5.1、§8.2）。调度器不得启动输入方式未验证的 Workflow（由 PRD §11.2 的无人值守安全基调与 §5.1 的"要求用户手动确认"推出，列入 6.11 待决 8）。

**环境指纹**（05 §5.5 的 `Trace.env` 字段由本节确定）

```ts
type EnvFingerprint = {
  schemaVersion: 1;
  gameProfileId: string;
  exeIdentity?: { pathStem: string; version?: string };
  windowClass: string;
  windowMode: 'windowed' | 'borderless';
  clientArea: ClientArea;
  dpi: number;
  screenshotSpace: { width: number; height: number };
  captureMode: CaptureMode;
  inputMode: InputMode | 'unverified';
  maaFrameworkVersion: MaaFrameworkVersion;
  binding: { package: string; version: string };
  windowsBuild: string;
  recordedAt: string;
};
```

环境指纹写入 Trace、诊断包与运行报告；恢复运行时不一致即触发重新探测（04 §4.6）。

### 6.5 坐标映射

- **唯一输入坐标系**：所有动作与断言几何量使用 0–1 归一化、相对客户区左上角的 `RelPoint` / `Region`（PRD §6.1、05 §5.2）。绝对屏幕坐标只出现在 `WindowState.cursor` 等诊断字段，不作为定位依据。
- **换算链**：0–1 → 截图空间像素（乘实际帧宽高）→ 适配器交给绑定层。`round(rel * frame.width)`，像素中心对齐；ROI 像素框取 `floor(x·W)`、`ceil((x+w)·W)` 等再饱和到帧边界。区域出界属于契约校验失败，不做静默裁剪。
- **不二次乘 DPI**：0–1 坐标与 DPI 无关；DPI 仅影响客户区物理像素与截图标定，换算只做一次。宿主 DPI 感知不一致时按 `DEVICE_GEOMETRY_UNSUPPORTED` / `dpi_virtualized` 拒绝，不在错误尺度上猜测。
- **等比假设**：截图空间与客户区必须同 aspect（相对差 ≤1%，估算）。不等比说明发生了非均匀缩放或 DPI 虚拟化，返回 `DEVICE_GEOMETRY_UNSUPPORTED` / `aspect_mismatch`，不支持按轴分别缩放。
- **几何时效**：输入换算使用"最近一次观察帧"的宽高。七步循环中 `Observing` 先行，`Acting` 总有当轮帧；若帧尺寸自上次截图后变化，或尚无截图就调用输入，返回 `DEVICE_GEOMETRY_UNSUPPORTED` / `frame_size_changed`，由运行时重新观察。设备层不隐式补截图。
- **边界校验**：`x, y ∈ [0, 1]`（含端点）；越界返回 `DEVICE_COORDINATE_OUT_OF_BOUNDS`。护栏在第 2 项已用 `MODEL_ACTION_INVALID` / `coordinate_out_of_bounds` 先行拒绝（04 §4.4），设备层是最后一道防线，不做 clamp。
- **绑定层坐标语义（版本敏感）**：G0 预研在 maa-node 5.14.2 实测，`post_click` 的入参按截图空间解释（960×720 空间中的 (480,360) 最终在 400×300 客户区 200,150 处产生消息）。该语义随绑定层版本可能变化，升级后必须按 6.9 复验；`DevicePort` 对外只暴露 0–1，语义适配收敛在 `device/` 内部，不影响上层。

### 6.6 MaaFramework 集成

**集成形态**（PRD §8.3、§14、§17）

| 形态 | 说明 | 优点 | 代价 |
|---|---|---|---|
| A. Node 绑定（`maa-node`）在主进程内 | 直接调用绑定层创建 Win32 控制器 | 调用链短、延迟低、实现简单 | 原生崩溃会波及主进程；需 G0 崩溃捕获与 M1 soak 兜底 |
| B. 独立进程（`maactl` 或自建宿主）+ stdio/本地回环 | 设备能力经 IPC 暴露，主进程只持 `DevicePort` 客户端 | 崩溃隔离、可单独替换 | 多一层 IPC 与延迟；分发二进制仍属 LGPL 义务 |

PRD §17 的默认是"Node 绑定优先，进程隔离备选"，G0 结束拍板（6.11 待决 1）。两种形态都只动态链接或独立进程调用 MaaFramework DLL，**不静态链接**、不把 MaaFramework 源码复制进本仓库（PRD §14）。独立进程不自动免除分发 MaaFramework 二进制时的声明与源码义务（PRD §14）。

**版本锚定**（PRD §8.3、v2.8）

G0 必须记录并在发布物中固化的锚定表：

| 字段 | 内容 | 说明 |
|---|---|---|
| `maaFrameworkVersion` | 精确到主/次/修订/预发布 | 运行时从绑定层读取；四段都进缓存键 |
| 绑定层版本 | `maa-node` / `maactl` 包名与精确版本 | 与 Maa 版本分别记录 |
| 最低支持版本 | 由 G0 实际通过的版本与能力测试确定 | 不凭上游功能引入版本号推定（v2.8） |
| API 兼容证据 | 锁版本下截图/输入/窗口/枚举符号核对记录 | 引用 G0 证据编号 |
| Windows 下限 | 10 1903+（PRD §0）；`anchored_touch` 另需 ≥10 1809 | — |

运行时读不到完整版本视为打包缺陷：返回 `DEVICE_VERSION_UNANCHORED`，不进入探测、不使用缓存、本次运行停止。升级 MaaFramework 或绑定层时：复验 API 签名、输入方式枚举与窗口状态恢复 → 更新锚定表 → 探测缓存随版本段自动失效（PRD §5.1、§8.3）。

**概念级 API 映射**

| 灵弈能力 | MaaFramework 侧 | 本层适配 | G0 验证点 |
|---|---|---|---|
| 窗口枚举 | Win32 控制器窗口列表 | 过滤、排序（6.2） | 返回结构、hwnd 语义 |
| 控制器创建 | hwnd + 截图方式 + 输入方式 | 每个绑定一个控制器；**探测链按候选方式重建控制器** | 重建不改窗口状态；方式可在运行期切换 |
| 截图 | 截图方式枚举（6.3） | `Frame` 封装、ROI、黑帧检查 | 帧尺寸、缩放语义、伪最小化 |
| 点击 | `post_click` 等指针接口 | 0–1 → 截图空间换算（6.5） | 坐标语义（截图空间 vs 客户区） |
| 按键 | 按键发送接口 | 白名单已在运行时护栏校验（04 §4.4） | 键码映射、消息方式送达 |
| 窗口状态 | 绑定层查询（见下方缺口） | `WindowState` | Z-order/置顶/图层/不透明度/前台/光标可得性 |
| 空闲清理 | 控制器 `inactive` / idle | `anchored_touch` 恢复判定 | 恢复时机与幂等 |

**已知缺口：窗口状态查询**。PRD §5.1 要求探测前后对比 Z-order、置顶、图层样式、不透明度、前台窗口与光标位置，但绑定层未必直接暴露这些只读查询。若绑定层不提供，设备层内置只读查询适配器（Win32 只读 API，非注入、非截图、非输入），实现方式与依赖在 G0 决定，并在 02 章登记为 PRD §14"不引入第二套设备库"的只读查询例外。该缺口影响 6.4 的副作用判据与 G0-5，列入 6.11 待决 3。

**分发与合规技术钩子**（PRD §14、NFR-08）

- **替换验证钩子**：MaaFramework 二进制从固定目录加载；应用启动的完整性/哈希校验必须排除 Maa 二进制，代码签名不阻断替换。用接口兼容、单独构建的 Maa DLL（或独立进程二进制）替换后，灵弈必须能重新加载并通过核心冒烟。替换后版本变化导致缓存失效并重新探测是预期行为，不是启动阻断。仅证明"文件是 DLL"不算验证通过（PRD §14）。
- **DirectML**：不需要 GPU 加速时分发物不得包含 `DirectML.dll`，打包检查验证其不存在；未来若分发，须按 PRD §14 记录来源、版本、未修改声明、再分发依据与删除说明，并验证删除后核心功能可用。
- **LGPL 合规记录技术字段**（记录由 08 章发布门持有，字段由设备层与打包检查提供）：

| 字段 | 取值 | 来源 |
|---|---|---|
| `maaFrameworkVersion` | 精确四段版本 | `DeviceCapabilities` |
| `binding` | 包名、版本、文件哈希 | 构建产物 |
| `distributedFiles` | 实际分发的 Maa 文件清单与 sha256 | 打包检查 |
| `modified` | 是否修改过 Maa 文件 + 修改声明 | 开发流程 |
| `distributionPath` | `bundled_binary` \| `user_installed_runtime` | 安装包扫描 |
| `integrationForm` | `dynamic_link_dll` \| `separate_process` | 集成形态 |
| `lgplSectionPath` | `4d0` \| `4d1` + 理由 | 法务/发布评审 |
| `sourceOffer` | 对应精确版本的源码位置或书面要约 | 发布物 |
| `notices` | GPL/LGPL 全文、Maa 版权声明、界面显示位置 | 发布物 |
| `directml` | 未分发，或来源/版本/依据/删除说明 | 打包检查 |
| `replacementVerification` | 干净环境替换测试的时间、结果、证据引用 | G0 草案、G4 实做 |

`distributionPath` 与 `integrationForm` 是两个独立字段：独立进程若随包分发 Maa 二进制，仍属 `bundled_binary`（PRD §14）。

### 6.7 超时与取消

**超时**

- 每个设备方法有方法级超时（默认值见 6.1，均为估算/待实测）；运行时步骤超时（04 §4.5）是外层上限，两者以先到者为准。
- 超时发生在**发送调用之前** → `InputDispatchResult.outcome = 'not_sent'`，上层可按策略安全重试；超时发生在**发送调用已执行之后** → `outcome = 'unknown'`，上层按 04 §4.3 处理，禁止当作未发送。
- `screenshot` 超时返回 `DEVICE_TIMEOUT`；`click`/`key` 超时返回携带 `outcome` 的结果而非裸错误，保证"是否可能已发"可判定。

**取消**（NFR-03、04 §4.3）

- `cancel(reason)` 设置取消纪元并中止所有挂起调用；此后任何新的发送调用在发起前被拒绝（`DEVICE_CANCELLED`）。
- **保证**：`cancel()` 返回之后不再开始任何新的输入发送；已在途的发送不受撤回（`unknown`），其方法级超时上限 ≤2s 由运行时保证。NFR-03 的"取消后 2 秒内停止发送新输入"由两层共同满足：设备层在每次发送前检查取消标志（强于 2s），运行时在 2s 窗口内不再发起发送。
- 取消发生在 `wait`/`screenshot` 等只读方法：立即中止，无副作用。
- 探测取消：在当前尝试之间检查取消；在途的探测点击可能为 `unknown`，但探测目标按契约可逆（6.4），只记日志、不进入待确认副作用流程。
- **设备层从不内部重试输入**：重试只发生在运行时（04 §4.5），避免一次 `unknown` 发送被静默重复。
- 绑定层进程崩溃或退出：调用直接失败（`DEVICE_MAA_LOAD_FAILED` 或传输错误），由上层进入 `Failed` 并保留 Trace（G0-7）；运行中不自动重启设备宿主，下一次运行再重建。

### 6.8 MockDevice 与测试钩子

`MockDevice` 实现同一 `DevicePort`，用于 NFR-02 要求的"无真机、无模型可测"：

- 注入确定性时钟与帧提供器；帧可按场景合成（尺寸、内容、变化时间线可编排）。
- 记录每次方法调用的时间戳、参数与结果（调用日志），供 NFR-03 与探测链测试断言。
- 探针验证器可用 `FakeProbeVerifier` 直接返回预设断言结果；断言引擎的真实求值在独立测试中覆盖。
- 故障注入点必须覆盖：

| # | 故障点 | 注入方式 | 期望上层行为 |
|---|---|---|---|
| 1 | 截图黑帧 | 返回全黑/单色帧 | 回退下一种方式；持续失败 → `DEVICE_CAPTURE_FAILED` / `black_frame` |
| 2 | 截图异常 | 抛出绑定层错误 | `DEVICE_CAPTURE_FAILED`；按步骤失败策略处理 |
| 3 | 窗口丢失 | 绑定后标记窗口消失 | `DEVICE_WINDOW_LOST`；不再发送任何输入；运行 `Failed` |
| 4 | 绑定不匹配 | PID/类名/启动时间变化 | `DEVICE_BINDING_MISMATCH`；产生副作用前停止 |
| 5 | 输入方式被拒 | 点击后断言不成立 | 探测：尝试下一方式；复跑：后置断言失败 → 重试策略 |
| 6 | 发送前超时 | 延迟超过方法超时且未调用发送 | `not_sent`；允许安全重试 |
| 7 | 发送后超时/中断 | 已调用发送后返回 `unknown` | `irreversible`/`dangerous` 记待确认副作用（LY-15、04 §4.3） |
| 8 | 取消 | 在 `wait`/发送边界调用 `cancel` | `cancel()` 后零新发送；调用日志时间差满足 NFR-03 |
| 9 | 慢截图 | 注入 1–2s 截图延迟 | 记录 `captureMs`；不改变行为语义；超时按 6.7 处理 |
| 10 | 帧尺寸变化 | 运行中改变帧宽高 | 下一步输入前 `DEVICE_GEOMETRY_UNSUPPORTED` / `frame_size_changed` |
| 11 | 无安全探测目标 | `ProbePlan.target` 缺失 | `unverified`；调用日志中探测点击数为 0 |
| 12 | `anchored_touch` 不可用/不恢复 | 能力标记 unavailable / Z-order 不恢复 | 退化链生效 / 该档案停用并记录 |
| 13 | 候选方式移动光标 | 探测结果标记 `cursorMoved` | 该方式不得标记后台可用 |
| 14 | 前台未授权 | 无 `foregroundConsent` 调用前台 | `DEVICE_FOREGROUND_NOT_ALLOWED` |
| 15 | 最小化窗口 | 绑定最小化窗口后输入 | 按 PRD §8.2 拒绝输入并说明 |
| 16 | 探测内部失败 | 截图/枚举异常 | `DEVICE_PROBE_FAILED`；运行 `Failed`；Trace 保留 |

Mock 场景以 JSON fixture 描述，G1 用 `npm test` 覆盖（PRD 附录 B）。

### 6.9 G0 选型验证实验

G0 的交付是"参考任务、设备探针、依赖验证"（PRD §12.2）。逐条实验：

| # | 条件（来源） | 实验步骤 | 通过判据 | 证据留存 |
|---|---|---|---|---|
| G0-0 | 参考任务选定（PRD §2.2） | 按 §2.2 的七条标准筛选候选游戏与任务；另选一条只读导航任务 | 七条全部满足；任务有可重置的等价流程 | 选型记录：游戏、版本、任务步骤清单、七条核对 |
| G0-1 | 截图成功且可被断言证明（§12.2 G0、§8.1） | 绑定参考窗口 → `FramePool` 截图 → 触发一次已知 UI 变化 → 前后帧求值断言 | 截图非黑、随界面变化、断言可判定；记录 `captureMs` | 前后帧哈希、断言结果 JSON、帧对本地留存 |
| G0-2 | 点击成功且后置断言成立（§12.2 G0、§8.3） | 在安全目标上点击 → 断言验证状态变化 | 后置断言成立；探测前后窗口状态无非预期变化 | 探测日志、帧对、`WindowState` 快照 |
| G0-3 | ≥2 种后台输入方式可用（§8.3） | 按 6.4 链逐方式探测；每方式重复 5 次（估算） | ≥2 种方式被断言证明；若仅前台可用，按 §8.2 处理并记录用户决定 | 每方式 `ProbeAttempt` 表、接受率 |
| G0-4 | 版本锚定（§8.3、v2.8） | 读四段版本；核对截图/输入/窗口/枚举 API 签名；记录绑定层版本；用实测确定最低支持版本 | 四段可读；签名核对有记录；最低版本有实测依据 | 版本锚定表、API 核对清单 |
| G0-5 | `anchored_touch` 验证或退化（§8.3、v2.8） | 可用时：未遮挡与遮挡两种目标各测；记录闪烁与不透明度/Z-order 变化；控制器 idle/`inactive` 后比对恢复。不可用时：记录原因并验证退化候选序列 | 三项状态恢复、闪烁已记录、无非预期残留；或不可用原因 + 退化链验证完成，不阻塞 G0 | 前后窗口状态、探测日志、可选录屏 |
| G0-6 | Electron 打包后原生依赖可加载（§8.3） | electron-builder 打包 → 干净 Win10 1903+/11 x64 安装启动 → `capabilities()` | 原生模块加载成功；返回版本与锚定一致 | 安装包哈希、启动日志 |
| G0-7 | 崩溃/超时/进程退出可捕获（§8.3） | 杀游戏进程；杀设备宿主（独立进程形态）；注入挂起与超时 | 上层进入 `Failed`/`Aborted` 并带错误码；无僵尸进程；Trace 保留 | 运行报告、事件日志 |
| G0-8 | LGPL G0 草案（§8.3、§14） | 按 6.6 字段表填写：分发路径判定、集成形式、源码提供方式、替换/重新链接验证路径 | 字段齐全、结论可复核；替换路径在 G0 可执行（G4 实做） | 合规记录草案 |
| G0-9 | 探测副作用为 0（§12.1） | 汇总 G0-2/G0-3/G0-5 的全部探测：前后对比游戏状态账本与窗口状态 | 非预期变化数为 0；`anchored_touch` 闪烁单列且已恢复 | 对比汇总表 |

**证据留存**：JSON 探测报告、断言结果与版本锚定表提交到 `docs/g0-evidence/`（G0 时新建），每个证据文件带 sha256；原始截图可能含游戏画面与账号信息，默认不入库，仅本地留存并在索引中记录哈希与说明（PRD §10.3）。

### 6.10 验收映射

| 需求 | 契约字段 / 测试钩子 | 验收方式 |
|---|---|---|
| LY-01 窗口发现与能力探测 | `WindowSummary`、`WindowBinding`、`ProbeCacheKey`、`InputProbeResult`、`ProbeCacheRecord` | Mock：不支持环境（独占全屏、最小化、权限不匹配）在副作用前停止；逐字段改写缓存键各触发一次失效；`anchored_touch` 不可用时退化链生效；探测前后窗口状态对比断言非预期变化为 0；`npm test`（G1） |
| LY-02 截图、点击、按键与等待 | `Frame`、`InputDispatchResult`、`InputOptions`、`keyMode` | FakeDevice 下断言各方法语义与三态 `outcome`；参考任务真实窗口的后置断言验收见 G0-1/G0-2（真实游戏单独记录环境，PRD 附录 B） |
| LY-15 危险动作策略（设备侧贡献） | `InputDispatchResult.outcome`、`DevicePort.cancel` | 注入"已发发送后中断"→ `unknown`，断言运行时记待确认副作用、设备层不自动重试；取消后零新发送；`npm test` |
| NFR-02 无真机无模型可测 | `MockDevice`、`FakeProbeVerifier`、JSON fixture | 全部设备测试不依赖真实窗口与模型；`npm test` |
| NFR-03 超时与取消 | 方法级超时、取消纪元、Mock 调用日志时间戳 | 取消后无新输入发送；最后一次发送与取消请求的时间差 ≤2000ms；`npm test` |
| G0 条件 | 6.9 实验矩阵与证据索引 | 真实游戏 + 干净 Windows 环境执行 G0-0 至 G0-9，证据入 `docs/g0-evidence/` |

### 6.11 待决

| # | 问题 | 影响 | 建议默认值 | 需谁拍板 |
|---|---|---|---|---|
| 1 | 集成形态最终选择：Node 绑定 vs 独立进程 | 崩溃隔离、打包体积、IPC 延迟、LGPL 记录字段 | Node 绑定优先（PRD §17 默认），G0 结束按崩溃捕获与 soak 结果拍板 | MausBot（架构），G0 |
| 2 | `SendMessageWithWindowPos` 与锁定绑定层枚举的实际映射（是否存在不动光标的等价项） | 探测链第 2 项与"后台不动光标"承诺 | G0 版本锚定表登记实际符号；无等价项则该项不进后台候选，链退化为 1 → 3 → 4 | 设备工程师 + G0 评审 |
| 3 | 窗口状态查询（Z-order/置顶/图层/不透明度/前台/光标）的实现路径 | 探测副作用判据、`anchored_touch` 恢复验证能否落地 | 绑定层不暴露时，设备层内置只读 Win32 查询适配器（非注入/非截图），在 02/03 章登记为 §14 只读查询例外 | MausBot（02/03 契约） |
| 4 | 截图/输入延迟预算（PRD v2.8 无数字） | NFR 与体验指标、G1 之后的回归基线 | G0 采集基线；M1 前补指标（截图与输入各自 P95，估算值待实测后定） | 产品（MausBot）+ 测试发布工程师 |
| 5 | 前台模式的截图方式与授权粒度 | 安全提示与可用性 | 截图 `dxgi_desktop_dup_window` 回退 `screen_dc`；授权按"游戏档案 + Workflow 版本"记录、首次运行时确认 | 产品 |
| 6 | 游戏档案缺少 `probeTargets` / 危险元素清单契约字段 | 无安全目标时只能走 `unverified`，影响首次体验 | 03 章给 GameProfile 补 `probeTargets`（点、变化断言、危险检查、恢复策略）；缺失则该档案走未验证路径 | MausBot（03 契约） |
| 7 | 键盘通道的独立探测 | LY-02 按键验收、探测副作用风险 | 键盘固定走首个被接受的消息方式，不做独立按键探测；参考任务依赖按键时在 G0 用只读窗口验证送达 | 设备工程师 + G0 |
| 8 | 未验证输入方式是否允许无人值守调度 | 调度安全边界 | 不允许：未验证方式仅限手动启动且每次确认；调度器只运行已验证输入方式的 Workflow | 产品 |
| 9 | 滚轮/滑动支持 | 参考任务若含列表滚动则无法执行 | 首版不做（与 04 §4.12-5 一致）；G0 选任务时避开必须滚动的流程；`anchored_touch` 明确不承诺滚轮 | 产品，G0 前 |

**跨章备注**：6.1 新增的 12 个 `DEVICE_` 错误码需在 03 章合稿时登记进契约 §7；`EnvFingerprint` 与 `ProbeCacheRecord` 需并入 03 章 Zod schema；6.6 的 LGPL 字段表与 08 章发布检查表是同一记录的两端，合稿时对齐字段名。
