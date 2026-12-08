import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProbeCacheKey, ProbePlan } from '../../src/contracts/device.js';
import type { GameProfileRef, ProbeTarget } from '../../src/contracts/game.js';
import { FakeProbeVerifier, MockDevice } from '../../src/device/mock/mock-device.js';

/**
 * F-14：`AnchoredTouch` 置顶/不透明度未恢复，或被遮挡时异常变化。
 *
 * TRD §6.4 副作用判定：探测点击后对比前后 `WindowState`，任一字段残留
 * （topmost / z_order / layered / opacity / client_area / minimized）即写入
 * `ProbeAttempt.unexpectedWindowChanges`，该输入方式不得被标记为已验证。
 */

const GAME_REF: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};

const HWND = '0x00000000000A1B2C';
const START = Date.UTC(2026, 11, 8, 7, 30, 0);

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

const TARGET: ProbeTarget = {
  description: 'reversible mock toggle',
  point: { x: 0.4, y: 0.6 },
  expectChange: [],
  dangerousElementCheck: [],
  recover: { strategy: 'auto' },
};

async function planFor(device: MockDevice): Promise<ProbePlan> {
  const binding = await device.bind({ gameProfileRef: GAME_REF, hwndHex: HWND });
  return { binding, cacheKey: makeCacheKey(), allowForeground: false, target: TARGET };
}

test('F-14: a probe with no window residue reports an empty change list', async () => {
  const device = new MockDevice({
    clock: () => START,
    acceptedModes: ['post_message'],
    verifier: new FakeProbeVerifier({ passed: true }),
  });
  const result = await device.probeInput(await planFor(device));

  assert.equal(result.status, 'verified');
  const attempt = result.attempts[0];
  assert.ok(attempt !== undefined);
  assert.deepEqual(attempt.unexpectedWindowChanges, []);
  assert.equal(attempt.foregroundChanged, false);
  assert.equal(attempt.cursorMoved, false);
});

test('F-14: a leftover topmost flag is recorded as an unexpected change', async () => {
  const device = new MockDevice({
    clock: () => START,
    acceptedModes: ['post_message'],
    verifier: new FakeProbeVerifier({ passed: true }),
    // 探测点击后窗口被置顶且没恢复（§6.4 副作用判定）。
    windowStateAfterFirstSend: { topmost: true, zOrderKey: 'z0:top' },
  });
  const result = await device.probeInput(await planFor(device));

  const attempt = result.attempts[0];
  assert.ok(attempt !== undefined);
  assert.ok(
    attempt.unexpectedWindowChanges.includes('topmost'),
    `expected topmost residue, got ${JSON.stringify(attempt.unexpectedWindowChanges)}`,
  );
  assert.ok(
    attempt.unexpectedWindowChanges.includes('z_order'),
    `expected z_order residue, got ${JSON.stringify(attempt.unexpectedWindowChanges)}`,
  );
});

test('F-14: a leftover opacity or layered style is recorded', async () => {
  const device = new MockDevice({
    clock: () => START,
    acceptedModes: ['post_message'],
    verifier: new FakeProbeVerifier({ passed: true }),
    windowStateAfterFirstSend: { layered: true, opacity: 0.5 },
  });
  const result = await device.probeInput(await planFor(device));

  const attempt = result.attempts[0];
  assert.ok(attempt !== undefined);
  assert.ok(attempt.unexpectedWindowChanges.includes('layered'));
  assert.ok(attempt.unexpectedWindowChanges.includes('opacity'));
});

test('F-14: a client area change during the probe is recorded', async () => {
  const device = new MockDevice({
    clock: () => START,
    acceptedModes: ['post_message'],
    verifier: new FakeProbeVerifier({ passed: true }),
    windowStateAfterFirstSend: { clientArea: { width: 401, height: 300 } },
  });
  const result = await device.probeInput(await planFor(device));

  const attempt = result.attempts[0];
  assert.ok(attempt !== undefined);
  assert.ok(attempt.unexpectedWindowChanges.includes('client_area'));
});
