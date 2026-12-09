import type { DevicePort, Frame, WindowBinding, WindowSummary } from '../contracts/device.js';
import { ERROR, LingyiError } from '../contracts/errors.js';
import type { HostPort } from '../contracts/host.js';

/**
 * 启动引导（`docs/HARNESS.md` §5 第 3 项）。
 *
 * 解决的问题：`DevicePort.probe` 要求窗口已经绑定，而一个从「游戏还没开」开始的
 * 运行拿不到窗口句柄，于是在第一次决策前就卡住。这里补上缺失的那一段：
 * 用通用执行层的 `launchApp` 把程序拉起来，再轮询窗口列表直到出现，然后绑定。
 *
 * 两条约束：
 *   1. 已经有一个匹配的窗口时不重新启动——避免把用户正在玩的游戏再开一份。
 *   2. 轮询有上限，超时给明确错误码，不无限等。
 */

export type BootstrapOptions = {
  /** 可执行文件；启动时用它。 */
  readonly executable: string;
  /** 启动参数。 */
  readonly args?: readonly string[];
  /** 工作目录。 */
  readonly cwd?: string;
  /** 等待窗口出现的最长毫秒数，默认 60 000。 */
  readonly timeoutMs?: number;
  /** 轮询间隔毫秒，默认 500。 */
  readonly pollIntervalMs?: number;
  /** 进程名，用于从窗口列表里挑出目标；缺省按可执行文件名推断。 */
  readonly processName?: string;
  /** 窗口类名，用于进一步收窄。 */
  readonly className?: string;
};

export type BootstrapResult = {
  readonly binding: WindowBinding;
  /** 这次是否由我们启动的进程。 */
  readonly launched: boolean;
  readonly waitedMs: number;
};

/** 从可执行文件路径推出进程名（`C:\a\b\Slay.exe` → `Slay.exe`）。 */
export function processNameOf(executable: string): string {
  const normalized = executable.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base.length > 0 ? base : executable;
}

function matches(
  summary: WindowSummary,
  args: { processName: string; className?: string },
): boolean {
  if (summary.processName.toLowerCase() !== args.processName.toLowerCase()) return false;
  if (args.className !== undefined && summary.className !== args.className) return false;
  // 最小化的窗口也能绑定；但隐藏的应用窗口（无客户区）不能。
  return summary.clientArea.width > 0 && summary.clientArea.height > 0;
}

/**
 * 确保有一个已绑定的窗口。
 *
 * 顺序：先找现成的，找不到才启动，启动后轮询。任何一步失败都给具体错误码。
 */
export async function ensureBoundWindow(args: {
  device: DevicePort;
  host: HostPort;
  gameProfileRef: { id: string; version: string; contentHash: string };
  options: BootstrapOptions;
  /** 时钟注入，便于测试；默认 `Date.now`。 */
  clock?: { now(): number };
  /** 等待注入，便于测试；默认真 sleep。 */
  sleep?: (ms: number) => Promise<void>;
}): Promise<BootstrapResult> {
  const clock = args.clock ?? { now: () => Date.now() };
  const sleep =
    args.sleep ??
    ((ms: number): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  const processName = args.options.processName ?? processNameOf(args.options.executable);
  const timeoutMs = args.options.timeoutMs ?? 60_000;
  const pollIntervalMs = args.options.pollIntervalMs ?? 500;
  const started = clock.now();

  const findWindow = async (): Promise<WindowSummary | undefined> => {
    const windows = await args.device.listWindows({
      gameProfileRef: args.gameProfileRef,
      processName,
      ...(args.options.className === undefined ? {} : { className: args.options.className }),
      includeMinimized: true,
    });
    return windows.find((summary) =>
      matches(summary, {
        processName,
        ...(args.options.className === undefined ? {} : { className: args.options.className }),
      }),
    );
  };

  let launched = false;
  let window = await findWindow();

  if (window === undefined) {
    await args.host.launch({
      executable: args.options.executable,
      ...(args.options.args === undefined ? {} : { args: args.options.args }),
      ...(args.options.cwd === undefined ? {} : { cwd: args.options.cwd }),
    });
    launched = true;

    while (window === undefined) {
      if (clock.now() - started >= timeoutMs) {
        throw new LingyiError(
          ERROR.DEVICE_WINDOW_NOT_FOUND,
          `no window for ${processName} after ${timeoutMs}ms`,
          { detail: 'window_lost' },
        );
      }
      await sleep(pollIntervalMs);
      window = await findWindow();
    }
  }

  const binding = await args.device.bind({
    gameProfileRef: args.gameProfileRef,
    hwndHex: window.hwndHex,
    expected: {
      processName,
      ...(args.options.className === undefined ? {} : { className: args.options.className }),
    },
  });

  return { binding, launched, waitedMs: clock.now() - started };
}

/** 从一个已绑定的窗口里取最新一帧；失败时带帧尺寸与详情，便于诊断。 */
export async function captureFrame(device: DevicePort, signal?: AbortSignal): Promise<Frame> {
  return device.screenshot(signal === undefined ? {} : { signal });
}
