import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ReactElement, useState } from 'react';
import {
  InterruptDialog,
  PublishDialog,
  type PublishDialogProps,
} from '../../src/renderer/components/Dialogs.js';
import { clickElement, focusElement, pressKey, renderUi, settle } from './dom.js';

function PublishHarness(): ReactElement {
  const [open, setOpen] = useState(false);
  return createElement(
    'div',
    null,
    createElement(
      'button',
      { id: 'publish-trigger', type: 'button', onClick: () => setOpen(true) },
      '打开发布',
    ),
    open
      ? createElement(PublishDialog, {
          ...publishProps(),
          onCancel: () => setOpen(false),
        })
      : null,
  );
}

/**
 * Radix Dialog 的 Portaled DOM 行为（Issue #43 阶段 B）：
 * 内容进 document.body、焦点进入弹窗并循环、Esc 关闭、关闭后焦点回到触发器。
 */

function publishProps(overrides: Partial<PublishDialogProps> = {}): PublishDialogProps {
  return {
    candidateId: 'candidate-1',
    badges: ['dangerous_steps'],
    versionFrom: '1.0.0',
    versionTo: '1.1.0',
    dangerSteps: 2,
    uncertainty: 1,
    blockers: [],
    validationRequired: false,
    confirmDisabled: false,
    busy: false,
    onCancel: () => undefined,
    onConfirm: () => undefined,
    ...overrides,
  };
}

function publishHarness(): ReactElement {
  return createElement(PublishHarness);
}

test('Dialog 内容挂在 body 的 Portal 上，焦点进入主操作且标题可被 aria-labelledby 解析', async () => {
  const mounted = await renderUi(createElement(PublishDialog, publishProps()));
  const content = document.querySelector<HTMLElement>('[data-dialog="publish"]');
  assert.ok(content !== null, '弹窗应渲染到 DOM');
  assert.equal(
    mounted.container.querySelector('[data-dialog="publish"]'),
    null,
    '弹窗不在渲染容器内',
  );
  assert.equal(content.parentElement, document.body, 'Portal 直接挂在 body');
  assert.equal(content.getAttribute('aria-modal'), 'true');
  assert.equal(document.activeElement?.id, 'publish-confirm', '焦点落在确认发布');
  const labelledBy = content.getAttribute('aria-labelledby');
  assert.ok(labelledBy !== null);
  assert.match(document.getElementById(labelledBy)?.textContent ?? '', /发布/);
  await mounted.unmount();
});

test('Dialog 焦点陷阱：Tab 与 Shift+Tab 在弹窗内循环', async () => {
  const mounted = await renderUi(createElement(PublishDialog, publishProps()));
  const content = document.querySelector<HTMLElement>('[data-dialog="publish"]');
  assert.ok(content !== null);
  const confirm = document.querySelector<HTMLElement>('#publish-confirm');
  assert.ok(confirm !== null);

  for (let index = 0; index < 6; index += 1) {
    await pressKey(document.activeElement ?? document.body, 'Tab');
    assert.ok(content.contains(document.activeElement), `第 ${index + 1} 次 Tab 后焦点仍在弹窗内`);
  }
  await focusElement(confirm);
  for (let index = 0; index < 6; index += 1) {
    await pressKey(document.activeElement ?? document.body, 'Tab', { shiftKey: true });
    assert.ok(
      content.contains(document.activeElement),
      `第 ${index + 1} 次 Shift+Tab 后焦点仍在弹窗内`,
    );
  }
  await mounted.unmount();
});

test('Esc 关闭弹窗并把焦点还给触发器', async () => {
  const mounted = await renderUi(publishHarness());
  const trigger = document.querySelector<HTMLElement>('#publish-trigger');
  assert.ok(trigger !== null);
  await focusElement(trigger);
  await clickElement(trigger);
  assert.ok(document.querySelector('[data-dialog="publish"]') !== null);

  await pressKey(document, 'Escape');
  await settle(20);
  assert.equal(document.querySelector('[data-dialog="publish"]'), null, 'Esc 关闭');
  assert.equal(document.activeElement, trigger, '焦点回到触发器');
  await mounted.unmount();
});

test('危险确认不因点击遮罩而关闭', async () => {
  const mounted = await renderUi(createElement(PublishDialog, publishProps()));
  const overlay = document.querySelector<HTMLElement>('.modal-backdrop');
  assert.ok(overlay !== null);
  const event = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
  overlay.dispatchEvent(event);
  await settle(20);
  assert.ok(document.querySelector('[data-dialog="publish"]') !== null, '遮罩点击不关闭');
  await mounted.unmount();
});

test('验证并发布：只有验证阻塞时可确认，验证中禁用并显示取消验证', async () => {
  const mounted = await renderUi(
    createElement(
      PublishDialog,
      publishProps({
        validationRequired: true,
        blockers: ['candidate has no replay validation'],
      }),
    ),
  );
  const confirm = document.querySelector<HTMLElement>('#publish-confirm');
  assert.ok(confirm !== null);
  assert.equal(confirm.getAttribute('disabled'), null, '验证类阻塞不阻止点击');
  assert.match(confirm.textContent ?? '', /验证并发布/);
  assert.match(document.body.textContent ?? '', /自动复跑 3 次/);
  await mounted.unmount();

  const busy = await renderUi(
    createElement(PublishDialog, publishProps({ validationRequired: true, busy: true })),
  );
  const busyConfirm = document.querySelector<HTMLElement>('#publish-confirm');
  assert.ok(busyConfirm !== null);
  assert.notEqual(busyConfirm.getAttribute('disabled'), null);
  assert.match(busyConfirm.textContent ?? '', /正在复跑验证/);
  assert.match(document.body.textContent ?? '', /取消验证/);
  await busy.unmount();
});

test('中断确认保留 alertdialog 语义', async () => {
  const mounted = await renderUi(
    createElement(InterruptDialog, {
      stepId: 'step-3',
      attempt: 2,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    }),
  );
  const content = document.querySelector('[data-dialog="interrupt"]');
  assert.ok(content !== null);
  assert.equal(content.getAttribute('role'), 'alertdialog');
  assert.equal(content.getAttribute('aria-modal'), 'true');
  await mounted.unmount();
});
