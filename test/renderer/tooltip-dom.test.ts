import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { Tooltip } from '../../src/renderer/components/ui/tooltip.js';
import { focusElement, pressKey, renderUi, settle } from './dom.js';

/**
 * Radix Tooltip（Issue #43 阶段 B）：悬停/聚焦打开 Portaled 提示，Esc 关闭；
 * 触发器本身仍是可聚焦按钮（提示不承载唯一信息）。
 */

test('聚焦打开 Tooltip，内容进 body，Esc 关闭且焦点留在触发器', async () => {
  const mounted = await renderUi(
    createElement(
      Tooltip,
      { content: '停止运行（Ctrl+Shift+S）', delayDuration: 0 },
      createElement('button', { id: 'tip-trigger', type: 'button' }, '停止'),
    ),
  );
  const trigger = document.querySelector<HTMLElement>('#tip-trigger');
  assert.ok(trigger !== null);

  await focusElement(trigger);
  await settle(30);
  const tip = document.querySelector<HTMLElement>('[role="tooltip"]');
  assert.ok(tip !== null, 'Tooltip 经 Portal 渲染');
  assert.equal(document.body.contains(tip), true);
  assert.equal(mounted.container.contains(tip), false);
  assert.match(tip.textContent ?? '', /停止运行/);

  await pressKey(document, 'Escape');
  await settle(20);
  assert.equal(document.querySelector('[role="tooltip"]'), null, 'Esc 关闭提示');
  assert.equal(document.activeElement, trigger, '焦点仍在触发器');
  await mounted.unmount();
});
