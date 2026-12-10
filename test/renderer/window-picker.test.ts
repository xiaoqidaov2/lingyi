import './dom-setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import type { WindowSummary } from '../../src/contracts/device.js';
import type { CapabilitySnapshot } from '../../src/contracts/ipc.js';
import {
  WindowPicker,
  type WindowPickerProps,
} from '../../src/renderer/components/WindowPicker.js';
import { fill, T } from '../../src/renderer/i18n/zh-CN.js';
import {
  bindTargetFor,
  isCurrentBinding,
  WINDOW_FILTER_PROFILE_REF,
  windowFilter,
} from '../../src/renderer/state/window-picker.js';
import { renderMarkup } from './dom.js';

/**
 * 窗口选择器（标题栏「选择窗口」）：列表 / 空态 / 绑定失败 / 已绑定四种界面状态，
 * 以及发给主进程的请求载荷。载荷必须过 `windowFilterSchema` / `windowTargetSchema`，
 * 否则整个选择器在真实服务上会被入口校验拒绝。
 */

const GAME_WINDOW: WindowSummary = {
  hwndHex: '0x1a2b3c',
  pid: 4242,
  title: '杀戮尖塔 2',
  className: 'UnityWndClass',
  processName: 'SlayTheSpire2.exe',
  clientArea: { width: 1920, height: 1080 },
  dpi: 100,
  minimized: false,
  matchesProfile: true,
};

const OTHER_WINDOW: WindowSummary = {
  hwndHex: '0x4d5e6f',
  pid: 777,
  title: '无标题 - 记事本',
  className: 'Notepad',
  processName: 'notepad.exe',
  clientArea: { width: 800, height: 600 },
  dpi: 100,
  minimized: false,
};

const BINDING: NonNullable<CapabilitySnapshot['binding']> = {
  windowTitle: '杀戮尖塔 2',
  windowClass: 'UnityWndClass',
  clientArea: { width: 1920, height: 1080 },
  dpi: 100,
  windowMode: 'windowed',
};

function props(overrides: Partial<WindowPickerProps> = {}): WindowPickerProps {
  return {
    windows: [GAME_WINDOW, OTHER_WINDOW],
    status: 'ready',
    error: undefined,
    binding: undefined,
    bound: undefined,
    probe: undefined,
    lastError: undefined,
    probing: false,
    busyHwnd: undefined,
    onRefresh: () => undefined,
    onBind: () => undefined,
    onReprobe: () => undefined,
    onMarkAnomaly: () => undefined,
    onClose: () => undefined,
    ...overrides,
  };
}

function render(overrides: Partial<WindowPickerProps> = {}): Promise<string> {
  return renderMarkup(createElement(WindowPicker, props(overrides)));
}

test('列表：标题、进程、句柄、客户区、档案匹配与当前绑定徽标', async () => {
  const html = await render({ binding: BINDING });
  assert.match(html, /杀戮尖塔 2/);
  assert.match(html, /SlayTheSpire2\.exe/);
  assert.match(html, /0x1a2b3c/);
  assert.match(html, /1920×1080/);
  assert.match(html, new RegExp(T.windowPicker.matchesProfile));
  assert.match(html, new RegExp(T.windowPicker.currentBinding));
  assert.match(html, new RegExp(fill(T.windowPicker.count, { n: 2 })));
  assert.match(html, new RegExp(T.windowPicker.refresh));
  assert.match(html, new RegExp(fill(T.windowPicker.bindRowLabel, { title: '无标题 - 记事本' })));
});

test('空态：没有可见窗口时给出明确引导，刷新仍可用', async () => {
  const html = await render({ windows: [], status: 'ready' });
  assert.match(html, new RegExp(T.windowPicker.empty));
  assert.match(html, new RegExp(T.windowPicker.refresh));
  assert.doesNotMatch(html, /<ul/);
});

test('绑定失败：显示错误码与中文说明，窗口消失单独提示', async () => {
  const html = await render({
    error: { kind: 'bind', code: 'DEVICE_WINDOW_NOT_FOUND' },
  });
  assert.match(html, new RegExp(T.windowPicker.bindFailed));
  assert.match(html, /DEVICE_WINDOW_NOT_FOUND/);
  assert.match(html, /目标窗口不存在或已关闭/);
  assert.match(html, new RegExp(T.windowPicker.windowLostHint));
});

test('列表读取失败：不回退演示数据，只显示错误', async () => {
  const html = await render({
    windows: [],
    status: 'error',
    error: { kind: 'list', code: 'DEVICE_MAA_LOAD_FAILED' },
  });
  assert.match(html, new RegExp(T.windowPicker.listFailed));
  assert.match(html, /DEVICE_MAA_LOAD_FAILED/);
  assert.match(html, new RegExp(T.windowPicker.empty));
});

test('已绑定：标题、PID、探测结果与重新探测入口', async () => {
  const probe: NonNullable<CapabilitySnapshot['probe']> = {
    status: 'verified',
    inputMode: 'anchored_touch',
    keyMode: 'send_message_with_window_pos',
    captureMode: 'frame_pool',
    cacheHit: false,
    cacheKeyHash: 'a'.repeat(64),
    anchoredTouch: 'verified',
    attempts: [],
    decidedAt: '2026-12-10T00:00:00.000Z',
  };
  const html = await render({
    binding: BINDING,
    bound: { pid: 4242, hwndHex: '0x1a2b3c' },
    probe,
  });
  assert.match(html, new RegExp(T.windowPicker.boundTitle));
  assert.match(html, new RegExp(T.windowPicker.pidLabel));
  assert.match(html, /4242/);
  assert.match(html, new RegExp(T.windowPicker.probeStatus.verified));
  assert.match(html, new RegExp(T.windowPicker.reprobe));
  assert.match(html, new RegExp(T.windowPicker.markAnomaly));
});

test('探测失败：最近错误带错误码与中文说明，不显示假结果', async () => {
  const html = await render({
    binding: BINDING,
    bound: { pid: 4242, hwndHex: '0x1a2b3c' },
    lastError: { code: 'DEVICE_PROBE_FAILED', message: 'no accepted input mode' },
  });
  assert.match(html, new RegExp(T.windowPicker.lastErrorTitle));
  assert.match(html, /DEVICE_PROBE_FAILED/);
  assert.match(html, new RegExp(T.windowPicker.probeStatus.unverified));
  assert.match(html, /no accepted input mode/);
});

test('绑定请求带占位档案引用与目标窗口期望，供主进程按运行配置覆盖', () => {
  const filter = windowFilter();
  assert.equal(filter.gameProfileRef, WINDOW_FILTER_PROFILE_REF);
  assert.match(filter.gameProfileRef.contentHash, /^[0-9a-f]{64}$/);

  const target = bindTargetFor(GAME_WINDOW);
  assert.equal(target.hwndHex, '0x1a2b3c');
  assert.equal(target.gameProfileRef, WINDOW_FILTER_PROFILE_REF);
  assert.deepEqual(target.expected, {
    processName: 'SlayTheSpire2.exe',
    className: 'UnityWndClass',
  });
});

test('当前绑定判定：类名、标题、客户区与 DPI 全部一致才算同一窗口', () => {
  assert.equal(isCurrentBinding(GAME_WINDOW, BINDING), true);
  assert.equal(isCurrentBinding({ ...GAME_WINDOW, title: '另一个窗口' }, BINDING), false);
  assert.equal(
    isCurrentBinding({ ...GAME_WINDOW, clientArea: { width: 1280, height: 720 } }, BINDING),
    false,
  );
  assert.equal(isCurrentBinding(GAME_WINDOW, undefined), false);
  // 知道句柄时按句柄判定：同名同类的另一个窗口不是当前绑定。
  assert.equal(isCurrentBinding(OTHER_WINDOW, BINDING, GAME_WINDOW.hwndHex), false);
  assert.equal(isCurrentBinding(GAME_WINDOW, BINDING, GAME_WINDOW.hwndHex), true);
});
