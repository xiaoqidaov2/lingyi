import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { RightRail, type RightRailProps } from '../../src/renderer/components/RightRail.js';

/**
 * 右栏在工作模式（PRD §11.1 / Issue #44）：连接段显示工作区路径，而不是
 * 「未绑定窗口」与「选择窗口」；窗口探测字段不出现。
 */

function props(overrides: Partial<RightRailProps> = {}): RightRailProps {
  return {
    collapsed: false,
    mode: 'work',
    workspacePath: 'C:/projects/lingyi',
    capability: undefined,
    run: undefined,
    budget: undefined,
    schedules: [],
    activity: undefined,
    probing: false,
    pendingAuthCount: 0,
    pendingSideEffectCount: 0,
    onChooseWindow: () => undefined,
    onReprobe: () => undefined,
    onMarkAnomaly: () => undefined,
    onJumpToCard: () => undefined,
    onManageSchedules: () => undefined,
    runtimeConfigMissing: false,
    onOpenRuntimeConfig: () => undefined,
    ...overrides,
  };
}

test('work 模式显示工作区，不显示选择窗口', () => {
  const html = renderToStaticMarkup(RightRail(props()));
  assert.match(html, /工作区任务/);
  assert.match(html, /C:\/projects\/lingyi/);
  assert.match(html, /工作模式不绑定游戏窗口/);
  assert.doesNotMatch(html, /选择窗口/);
  assert.doesNotMatch(html, /未绑定窗口/);
});

test('窗口模式仍显示选择窗口入口', () => {
  const html = renderToStaticMarkup(
    RightRail(props({ mode: 'explore', workspacePath: undefined })),
  );
  assert.match(html, /选择窗口/);
  assert.doesNotMatch(html, /工作区任务/);
});
