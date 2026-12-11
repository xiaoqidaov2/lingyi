import assert from 'node:assert/strict';
import test from 'node:test';
import { MockFocusRecovery } from '../../src/device/mock/mock-focus.js';
import {
  type FocusPowerShellOutput,
  type FocusRecoveryResult,
  Win32Focus,
  type Win32FocusOptions,
} from '../../src/device/windows/win32-focus.js';

/**
 * Issue #100：前台恢复后端的脚本契约与失败分类。
 *
 * 真机脚本（AttachThreadInput → SetForegroundWindow → detach → 250ms 校验）由
 * `docs/g0-evidence/focus-recovery.json` 的真实复跑覆盖；这里用替身执行器验证
 * 参数注入、输出解析、超时/丢失/校验失败/宿主不可用的明确分类，以及非 Windows
 * 平台不启动进程。
 */

const NOW = Date.UTC(2026, 11, 11, 10, 0, 0);
const HWND = '0x12345678';
const DECIMAL = '305419896';

function output(overrides: Partial<FocusPowerShellOutput> = {}): FocusPowerShellOutput {
  return { exitCode: 0, stdout: '', stderr: '', timedOut: false, ...overrides };
}

function makeFocus(
  runner: (script: string) => Promise<FocusPowerShellOutput>,
  overrides: Partial<Win32FocusOptions> = {},
): Win32Focus {
  return new Win32Focus({
    runPowerShell: runner,
    platform: 'win32',
    settleMs: 250,
    clock: () => NOW,
    ...overrides,
  });
}

function expectFailed(
  result: FocusRecoveryResult,
): Extract<FocusRecoveryResult, { recovered: false }> {
  if (result.recovered) assert.fail('expected focus recovery to fail');
  return result;
}

test('recover injects target and reports success after attach/setfg/detach/verify', async () => {
  let script = '';
  const focus = makeFocus(async (value) => {
    script = value;
    return output({
      stdout:
        '{"focused":true,"foreground":"0x12345678","attached":true,"setForegroundWindow":true}\n',
    });
  });

  const result = await focus.recover(HWND);

  assert.deepEqual(result, {
    recovered: true,
    foregroundHwndHex: HWND,
    alreadyFocused: false,
    elapsedMs: 0,
  });
  assert.match(script, /AttachThreadInput/);
  assert.match(script, /SetForegroundWindow/);
  assert.match(script, /BringWindowToTop/);
  assert.match(script, /Thread\.Sleep\(settleMs\)/);
  assert.match(script, new RegExp(`\\[long\\]${DECIMAL}, 250`));
});

test('recover reports already-focused without needing attach', async () => {
  const focus = makeFocus(async () =>
    output({
      stdout: '{"focused":true,"alreadyFocused":true,"foreground":"0x12345678"}',
    }),
  );

  const result = await focus.recover(HWND);

  assert.equal(result.recovered, true);
  if (!result.recovered) assert.fail('expected focus recovery to succeed');
  assert.equal(result.alreadyFocused, true);
});

test('recover classifies a vanished target as window_lost', async () => {
  const focus = makeFocus(async () =>
    output({ stdout: '{"focused":false,"windowLost":true,"foreground":null}' }),
  );

  const result = expectFailed(await focus.recover(HWND));

  assert.deepEqual(result, {
    recovered: false,
    reason: 'window_lost',
    foregroundHwndHex: null,
    elapsedMs: 0,
  });
});

test('recover classifies an unchanged foreground as verification_failed', async () => {
  const focus = makeFocus(async () =>
    output({ stdout: '{"focused":false,"foreground":"0x00000099"}' }),
  );

  const result = expectFailed(await focus.recover(HWND));

  assert.equal(result.reason, 'verification_failed');
  assert.equal(result.foregroundHwndHex, '0x00000099');
});

test('recover classifies a killed host as timeout', async () => {
  const focus = makeFocus(async () => output({ timedOut: true, exitCode: null }));

  const result = expectFailed(await focus.recover(HWND));

  assert.equal(result.reason, 'timeout');
});

test('recover classifies a rejected runner as host_unavailable with detail', async () => {
  const focus = makeFocus(async () => {
    throw new Error('powershell.exe not found');
  });

  const result = expectFailed(await focus.recover(HWND));

  assert.equal(result.reason, 'host_unavailable');
  assert.match(result.detail ?? '', /powershell\.exe not found/);
});

test('recover classifies unparsable output as host_unavailable', async () => {
  const focus = makeFocus(async () =>
    output({ exitCode: 1, stdout: 'CLIXML progress noise', stderr: 'Add-Type failed' }),
  );

  const result = expectFailed(await focus.recover(HWND));

  assert.equal(result.reason, 'host_unavailable');
  assert.match(result.detail ?? '', /Add-Type failed/);
});

test('recover rejects malformed handles without starting a host', async () => {
  let calls = 0;
  const focus = makeFocus(async () => {
    calls += 1;
    return output();
  });

  const result = expectFailed(await focus.recover('not-a-handle'));

  assert.equal(result.reason, 'invalid_target');
  assert.equal(calls, 0);
});

test('recover reports unsupported_platform on non-Windows without starting a host', async () => {
  let calls = 0;
  const focus = makeFocus(
    async () => {
      calls += 1;
      return output();
    },
    { platform: 'linux' },
  );

  const result = expectFailed(await focus.recover(HWND));

  assert.equal(result.reason, 'unsupported_platform');
  assert.equal(calls, 0);
});

test('recover after close reports host_unavailable', async () => {
  const focus = makeFocus(async () => output());
  await focus.close();

  const result = expectFailed(await focus.recover(HWND));

  assert.equal(result.reason, 'host_unavailable');
});

test('MockFocusRecovery records calls and honours configured outcome', async () => {
  const mock = new MockFocusRecovery({ reason: 'timeout', foregroundHwndHex: null });
  const failed = expectFailed(await mock.recover(HWND));

  assert.deepEqual(mock.calls, [HWND]);
  assert.equal(failed.reason, 'timeout');

  mock.recovered = true;
  const succeeded = await mock.recover('0x00000099');

  assert.equal(succeeded.recovered, true);
  if (!succeeded.recovered) assert.fail('expected mock recovery to succeed');
  assert.equal(succeeded.foregroundHwndHex, '0x00000099');
  assert.deepEqual(mock.calls, [HWND, '0x00000099']);

  await mock.close();
  assert.equal(mock.closed, true);
});
