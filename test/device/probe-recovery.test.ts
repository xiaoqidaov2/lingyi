import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProbeCacheKey, ProbePlan } from '../../src/contracts/device.js';
import type { GameProfileRef, ProbeTarget } from '../../src/contracts/game.js';
import { MockDevice } from '../../src/device/mock/mock-device.js';

/**
 * Issue #101：探测判定 `verified` 后执行 recover（TRD §6.4 探测流程第 5 步）。
 *
 * 用 MockDevice 的确定性帧序列模拟「主菜单 A → 设置页 B → 返回主菜单 A」：
 * 恢复成功判据是恢复输入后画面与探测后帧不同；失败不改写 probe 的 `verified`。
 */

const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};

const HWND = '0x00000000000A1B2C';
const START = Date.UTC(2026, 11, 11, 8, 0, 0);

const MAIN_MENU: readonly [number, number, number] = [10, 0, 0];
const SETTINGS: readonly [number, number, number] = [20, 0, 0];

const RESTORE_POINT = { x: 0.046, y: 0.727 };

function fakeTimers(): { clock: () => number; sleep: (ms: number) => Promise<void> } {
  let now = START;
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function makeCacheKey(): ProbeCacheKey {
  return {
    schemaVersion: 1,
    gameProfileRef: GAME_REF,
    exeIdentity: { pathStem: 'mock-game.exe' },
    windowClass: 'MockGameWindow',
    windowMode: 'windowed',
    clientArea: { width: 400, height: 300 },
    dpi: 96,
    monitorTopologySignature: 'mono-1920x1080',
    maaFramework: { major: 5, minor: 14, patch: 2 },
    piVersion: '5.14.2',
    binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
    hostIntegrity: 'medium',
    gameIntegrity: 'high',
  };
}

async function probeWith(
  options: ConstructorParameters<typeof MockDevice>[0],
  target: ProbeTarget,
  modes: ProbePlan['modes'],
) {
  const timers = fakeTimers();
  const device = new MockDevice({ clock: timers.clock, sleep: timers.sleep, ...options });
  const binding = await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  const plan: ProbePlan = {
    binding,
    cacheKey: makeCacheKey(),
    allowForeground: false,
    target,
    ...(modes === undefined ? {} : { modes }),
  };
  const result = await device.probeInput(plan);
  return { device, result };
}

function clicks(device: MockDevice): { point: { x: number; y: number }; opts: { mode: string } }[] {
  return device.callsLog.flatMap((call) => {
    if (call.method !== 'click') return [];
    const args = call.args;
    assert.ok(typeof args === 'object' && args !== null && 'point' in args && 'opts' in args);
    const { point, opts } = args;
    assert.ok(typeof point === 'object' && point !== null && 'x' in point && 'y' in point);
    assert.ok(typeof opts === 'object' && opts !== null && 'mode' in opts);
    if (
      typeof point.x !== 'number' ||
      typeof point.y !== 'number' ||
      typeof opts.mode !== 'string'
    ) {
      throw new Error('mock click args lost their shape');
    }
    return [{ point: { x: point.x, y: point.y }, opts: { mode: opts.mode } }];
  });
}

function keys(device: MockDevice): string[][] {
  return device.callsLog.flatMap((call) => {
    if (call.method !== 'key') return [];
    const args = call.args;
    assert.ok(typeof args === 'object' && args !== null && 'keys' in args);
    const value = args.keys;
    if (!Array.isArray(value) || value.some((key) => typeof key !== 'string')) {
      throw new Error('mock key args lost their shape');
    }
    return [value as string[]];
  });
}

test('restore_click clicks the restore point with the accepted mode and reports recovery', async () => {
  const { device, result } = await probeWith(
    {
      acceptedModes: ['post_message'],
      frameSequence: [MAIN_MENU, MAIN_MENU, SETTINGS, SETTINGS, MAIN_MENU, MAIN_MENU],
    },
    {
      description: 'open settings',
      point: { x: 0.4, y: 0.6 },
      expectChange: [],
      dangerousElementCheck: [],
      recover: { strategy: 'restore_click', restorePoint: RESTORE_POINT, timeoutMs: 5000 },
    },
    ['post_message'],
  );

  assert.equal(result.status, 'verified');
  assert.deepEqual(result.recovery, {
    attempted: true,
    recovered: true,
    strategy: 'restore_click',
  });
  const dispatches = clicks(device);
  assert.equal(dispatches.length, 2);
  assert.deepEqual(dispatches[1]?.point, RESTORE_POINT);
  assert.equal(dispatches[1]?.opts.mode, 'post_message');
});

test('auto presses escape first and does not click the restore point when it works', async () => {
  const { device, result } = await probeWith(
    {
      acceptedModes: ['post_message'],
      frameSequence: [MAIN_MENU, MAIN_MENU, SETTINGS, SETTINGS, MAIN_MENU, MAIN_MENU],
    },
    {
      description: 'open settings',
      point: { x: 0.4, y: 0.6 },
      expectChange: [],
      dangerousElementCheck: [],
      recover: { strategy: 'auto', restorePoint: RESTORE_POINT, timeoutMs: 5000 },
    },
    ['post_message'],
  );

  assert.equal(result.status, 'verified');
  assert.equal(result.recovery?.recovered, true);
  assert.equal(result.recovery?.strategy, 'auto');
  const escapeKeys = keys(device);
  assert.equal(escapeKeys.length, 1);
  assert.deepEqual(escapeKeys[0], ['escape']);
  assert.equal(clicks(device).length, 1, 'only the probe click; escape already restored');
});

test('auto falls back to the restore point when escape produces no change', async () => {
  const frames = [
    MAIN_MENU,
    MAIN_MENU,
    SETTINGS,
    SETTINGS,
    ...Array.from({ length: 21 }, () => SETTINGS),
    MAIN_MENU,
    MAIN_MENU,
  ] as const;
  const { device, result } = await probeWith(
    { acceptedModes: ['post_message'], frameSequence: frames },
    {
      description: 'open settings',
      point: { x: 0.4, y: 0.6 },
      expectChange: [],
      dangerousElementCheck: [],
      recover: { strategy: 'auto', restorePoint: RESTORE_POINT, timeoutMs: 5000 },
    },
    ['post_message'],
  );

  assert.equal(result.status, 'verified');
  assert.equal(result.recovery?.recovered, true);
  assert.equal(keys(device).length, 1);
  const dispatches = clicks(device);
  assert.equal(dispatches.length, 2);
  assert.deepEqual(dispatches[1]?.point, RESTORE_POINT);
  assert.match(result.recovery?.note ?? '', /escape produced no visible change/);
});

test('a recovery click with no visible change stays verified and records the failure', async () => {
  const { device, result } = await probeWith(
    { acceptedModes: ['post_message'], frameSequence: [MAIN_MENU, MAIN_MENU, SETTINGS, SETTINGS] },
    {
      description: 'open settings',
      point: { x: 0.4, y: 0.6 },
      expectChange: [],
      dangerousElementCheck: [],
      recover: { strategy: 'restore_click', restorePoint: RESTORE_POINT, timeoutMs: 500 },
    },
    ['post_message'],
  );

  assert.equal(result.status, 'verified');
  assert.equal(result.inputMode, 'post_message');
  assert.deepEqual(result.recovery, {
    attempted: true,
    recovered: false,
    strategy: 'restore_click',
    note: result.recovery?.note,
  });
  assert.match(result.recovery?.note ?? '', /no visible change/);
  assert.equal(clicks(device).length, 2);
});

test('restore_click without a restore point sends nothing and says why', async () => {
  const { device, result } = await probeWith(
    { acceptedModes: ['post_message'], frameSequence: [MAIN_MENU, MAIN_MENU, SETTINGS, SETTINGS] },
    {
      description: 'open settings',
      point: { x: 0.4, y: 0.6 },
      expectChange: [],
      dangerousElementCheck: [],
      recover: { strategy: 'restore_click', timeoutMs: 5000 },
    },
    ['post_message'],
  );

  assert.equal(result.status, 'verified');
  assert.deepEqual(result.recovery, {
    attempted: false,
    recovered: false,
    strategy: 'restore_click',
    note: 'restore_click needs a restorePoint; no recovery click was sent',
  });
  assert.equal(clicks(device).length, 1, 'only the probe click');
  assert.equal(keys(device).length, 0);
});

test('auto does not stack a restore click on an unconfirmed escape', async () => {
  const { device, result } = await probeWith(
    {
      acceptedModes: ['post_message'],
      frameSequence: [MAIN_MENU, MAIN_MENU, SETTINGS, SETTINGS, MAIN_MENU, MAIN_MENU],
      faults: [{ method: 'key', type: 'timeout_after_send' }],
    },
    {
      description: 'open settings',
      point: { x: 0.4, y: 0.6 },
      expectChange: [],
      dangerousElementCheck: [],
      recover: { strategy: 'auto', restorePoint: RESTORE_POINT, timeoutMs: 5000 },
    },
    ['post_message'],
  );

  assert.equal(result.status, 'verified');
  assert.equal(result.recovery?.attempted, true);
  assert.equal(result.recovery?.recovered, false);
  assert.match(result.recovery?.note ?? '', /escape outcome unknown/);
  assert.equal(keys(device).length, 1);
  assert.equal(clicks(device).length, 1, 'no restore click after an unconfirmed escape');
});

test('auto with no keyboard channel skips escape and still uses the restore point', async () => {
  const { device, result } = await probeWith(
    {
      acceptedModes: ['anchored_touch'],
      frameSequence: [MAIN_MENU, MAIN_MENU, SETTINGS, SETTINGS, MAIN_MENU, MAIN_MENU],
    },
    {
      description: 'open settings',
      point: { x: 0.4, y: 0.6 },
      expectChange: [],
      dangerousElementCheck: [],
      recover: { strategy: 'auto', restorePoint: RESTORE_POINT, timeoutMs: 5000 },
    },
    ['anchored_touch'],
  );

  assert.equal(result.status, 'verified');
  assert.equal(result.inputMode, 'anchored_touch');
  assert.equal(result.keyMode, 'unverified');
  assert.equal(result.recovery?.recovered, true);
  assert.equal(keys(device).length, 0, 'anchored_touch cannot carry the keyboard channel');
  const dispatches = clicks(device);
  assert.equal(dispatches.length, 2);
  assert.equal(dispatches[1]?.opts.mode, 'anchored_touch');
  assert.match(result.recovery?.note ?? '', /keyboard channel is unverified/);
});
