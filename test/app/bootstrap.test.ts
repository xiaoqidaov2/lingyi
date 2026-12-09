import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureBoundWindow, processNameOf } from '../../src/app/bootstrap.js';
import type {
  DeviceCapabilities,
  DevicePort,
  DragOptions,
  Frame,
  InputDispatchResult,
  InputOptions,
  InputProbeResult,
  ProbePlan,
  ScreenshotOptions,
  StableFrame,
  StableScreenshotOptions,
  WindowBinding,
  WindowFilter,
  WindowState,
  WindowSummary,
} from '../../src/contracts/device.js';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type { HostPort, LaunchResult } from '../../src/contracts/host.js';
import { FakeClock } from '../loop/fixtures.js';

/**
 * 启动引导（`docs/HARNESS.md` §5 第 3 项）。
 *
 * 正面：已有窗口时不重启、绑上就用；没有窗口时先启动再轮询到出现。
 * 反面：「还没出现」不能当成致命错误（否则从游戏没开开始永远起不来），
 * 但真正的设备错误必须原样冒出来，超时要给明确的错误码。
 */

const GAME_REF = { id: 'mock-game', version: '1.0.0', contentHash: 'f'.repeat(64) };

function summary(overrides: Partial<WindowSummary> = {}): WindowSummary {
  return {
    hwndHex: '0x00000000000A1B2C',
    pid: 4242,
    title: 'Mock Game',
    className: 'MockGameWindow',
    processName: 'mock-game.exe',
    clientArea: { width: 400, height: 300 },
    dpi: 96,
    minimized: false,
    ...overrides,
  };
}

function bindingOf(window: WindowSummary, bindingId: string): WindowBinding {
  return {
    bindingId,
    hwndHex: window.hwndHex,
    pid: window.pid,
    title: window.title,
    className: window.className,
    processName: window.processName,
    clientArea: { ...window.clientArea },
    dpi: window.dpi,
    windowMode: 'windowed',
    minimized: window.minimized,
    boundAt: new Date(0).toISOString(),
  };
}

type DeviceBehaviour = {
  /** 每次 `listWindows` 调用的返回；抛出 LingyiError 表示“没找到”。 */
  windows: () => WindowSummary[];
};

class GateDevice implements DevicePort {
  readonly calls: string[] = [];
  readonly behaviour: DeviceBehaviour;

  constructor(behaviour: DeviceBehaviour) {
    this.behaviour = behaviour;
  }

  capabilities(): DeviceCapabilities {
    throw new Error('not used');
  }

  async listWindows(_filter: WindowFilter): Promise<WindowSummary[]> {
    this.calls.push('listWindows');
    return this.behaviour.windows();
  }

  async bind(target: { hwndHex: string }): Promise<WindowBinding> {
    this.calls.push(`bind:${target.hwndHex}`);
    const window = this.behaviour.windows().find((entry) => entry.hwndHex === target.hwndHex);
    if (window === undefined) throw new LingyiError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'gone');
    return bindingOf(window, 'binding-1');
  }

  async screenshot(_opts?: ScreenshotOptions): Promise<Frame> {
    throw new Error('not used');
  }

  async screenshotStable(_opts?: StableScreenshotOptions): Promise<StableFrame> {
    throw new Error('not used');
  }

  async click(_point: { x: number; y: number }, _opts: InputOptions): Promise<InputDispatchResult> {
    throw new Error('not used');
  }

  async drag(
    _from: { x: number; y: number },
    _to: { x: number; y: number },
    _opts: DragOptions,
  ): Promise<InputDispatchResult> {
    throw new Error('not used');
  }

  async key(_keys: string[], _opts: InputOptions): Promise<InputDispatchResult> {
    throw new Error('not used');
  }

  async wait(_ms: number, _signal?: AbortSignal): Promise<void> {
    throw new Error('not used');
  }

  async queryWindowState(): Promise<WindowState> {
    throw new Error('not used');
  }

  async probeInput(_plan: ProbePlan, _signal?: AbortSignal): Promise<InputProbeResult> {
    throw new Error('not used');
  }

  cancel(_reason: string): void {}
}

class FakeHost implements HostPort {
  launches: string[] = [];
  launchResult: LaunchResult = { pid: 4242, executable: 'mock-game.exe' };
  onLaunch: (() => void) | undefined;

  async launch(args: { executable: string }): Promise<LaunchResult> {
    this.launches.push(args.executable);
    this.onLaunch?.();
    return this.launchResult;
  }

  async runShell(): Promise<never> {
    throw new Error('not used');
  }

  async readFile(): Promise<never> {
    throw new Error('not used');
  }

  async writeFile(): Promise<void> {
    throw new Error('not used');
  }

  async listDir(): Promise<never> {
    throw new Error('not used');
  }

  async osClick(): Promise<void> {
    throw new Error('not used');
  }

  async osKey(): Promise<void> {
    throw new Error('not used');
  }

  async clipboardRead(): Promise<string> {
    throw new Error('not used');
  }

  async clipboardWrite(): Promise<void> {
    throw new Error('not used');
  }
}

function options(executable = 'C:/Games/mock-game.exe'): {
  executable: string;
  pollIntervalMs: number;
  timeoutMs: number;
} {
  return { executable, pollIntervalMs: 1, timeoutMs: 50 };
}

test('an already running window is bound without launching a second instance', async () => {
  const window = summary();
  const device = new GateDevice({ windows: () => [window] });
  const host = new FakeHost();

  const result = await ensureBoundWindow({
    device,
    host,
    gameProfileRef: GAME_REF,
    options: options(),
    clock: new FakeClock(5),
    sleep: async () => undefined,
  });

  assert.equal(result.launched, false);
  assert.equal(result.binding.hwndHex, window.hwndHex);
  assert.deepEqual(host.launches, []);
  assert.deepEqual(device.calls, ['listWindows', `bind:${window.hwndHex}`]);
});

test('a missing window is not fatal: launch, poll, then bind', async () => {
  let visible = false;
  const window = summary();
  const device = new GateDevice({
    windows: () => {
      if (!visible) throw new LingyiError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
      return [window];
    },
  });
  const host = new FakeHost();
  host.onLaunch = () => {
    visible = true;
  };

  const result = await ensureBoundWindow({
    device,
    host,
    gameProfileRef: GAME_REF,
    options: options(),
    clock: new FakeClock(5),
    sleep: async () => undefined,
  });

  assert.equal(result.launched, true);
  assert.equal(result.binding.pid, 4242);
  assert.deepEqual(host.launches, ['C:/Games/mock-game.exe']);
  assert.deepEqual(device.calls, ['listWindows', 'listWindows', `bind:${window.hwndHex}`]);
});

test('the freshly launched pid wins when the same process name is still around', async () => {
  const stale = summary({ hwndHex: '0xDEAD', pid: 1111 });
  const fresh = summary({ hwndHex: '0xBEEF', pid: 4242 });
  let visible = false;
  const device = new GateDevice({
    windows: () => {
      if (!visible) throw new LingyiError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
      return [stale, fresh];
    },
  });
  const host = new FakeHost();
  host.launchResult = { pid: 4242, executable: 'mock-game.exe' };
  host.onLaunch = () => {
    visible = true;
  };

  const result = await ensureBoundWindow({
    device,
    host,
    gameProfileRef: GAME_REF,
    options: options(),
    clock: new FakeClock(5),
    sleep: async () => undefined,
  });

  assert.equal(result.binding.hwndHex, fresh.hwndHex);
});

test('the window timeout carries DEVICE_WINDOW_NOT_FOUND after the declared budget', async () => {
  const device = new GateDevice({
    windows: () => {
      throw new LingyiError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'no window matches');
    },
  });
  const host = new FakeHost();
  const clock = new FakeClock(10);

  await assert.rejects(
    ensureBoundWindow({
      device,
      host,
      gameProfileRef: GAME_REF,
      options: { ...options(), timeoutMs: 30 },
      clock,
      sleep: async () => undefined,
    }),
    (error: unknown) =>
      error instanceof LingyiError && error.code === ERROR.DEVICE_WINDOW_NOT_FOUND,
  );
  assert.equal(host.launches.length, 1);
});

test('a real device error is not mistaken for “no window yet”', async () => {
  const device = new GateDevice({
    windows: () => {
      throw new LingyiError(ERROR.DEVICE_CAPTURE_FAILED, 'screen capture is broken');
    },
  });
  const host = new FakeHost();

  await assert.rejects(
    ensureBoundWindow({
      device,
      host,
      gameProfileRef: GAME_REF,
      options: options(),
      clock: new FakeClock(5),
      sleep: async () => undefined,
    }),
    (error: unknown) => error instanceof LingyiError && error.code === ERROR.DEVICE_CAPTURE_FAILED,
  );
  assert.deepEqual(host.launches, [], 'a broken device must not trigger a launch');
});

test('processNameOf takes the file name from either separator', () => {
  assert.equal(processNameOf('C:\\Games\\Slay\\SlayTheSpire2.exe'), 'SlayTheSpire2.exe');
  assert.equal(processNameOf('/opt/games/slay.exe'), 'slay.exe');
  assert.equal(processNameOf('slay.exe'), 'slay.exe');
});
