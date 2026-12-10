import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Composer, type ComposerProps } from '../../src/renderer/components/Composer.js';

/**
 * 输入区模式切换（设计规范 §3.2）：首版组合根只装配 explore；
 * record / rerun 必须显式不可用、标注「未接线」，避免用户选中后必然失败；
 * 运行中 locked 时三种模式全部禁用。
 */

function props(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    mode: 'explore',
    onModeChange: () => undefined,
    locked: false,
    running: false,
    unbound: false,
    draft: '打一局杀戮尖塔 2',
    onDraft: () => undefined,
    onSubmit: () => undefined,
    onStop: () => undefined,
    budget: undefined,
    ...overrides,
  };
}

function modeButton(html: string, label: string): string {
  const match = html.match(new RegExp(`<button[^>]*>${label}</button>`));
  assert.ok(match, `找不到模式按钮 ${label}`);
  return match[0];
}

test('首版仅探索可用：录制与复跑禁用且标注未接线', () => {
  const html = renderToStaticMarkup(Composer(props()));

  const explore = modeButton(html, '探索');
  assert.doesNotMatch(explore, /disabled/);
  assert.match(explore, /模型决策，产出 Trace 与 Candidate/);

  for (const label of ['录制', '复跑']) {
    const button = modeButton(html, label);
    assert.match(button, /disabled/);
    assert.match(button, /title="未接线：首版仅探索模式"/);
    assert.match(button, /data-unwired="true"/);
  }
});

test('运行中锁定时三种模式全部禁用', () => {
  const html = renderToStaticMarkup(Composer(props({ locked: true, running: true })));

  for (const label of ['探索', '录制', '复跑']) {
    assert.match(modeButton(html, label), /disabled/);
  }
});
