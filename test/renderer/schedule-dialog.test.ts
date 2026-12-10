import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import type { ScheduleSummary } from '../../src/contracts/ipc.js';
import { ScheduleDialog } from '../../src/renderer/components/ScheduleDialog.js';
import { renderMarkup } from './dom.js';

/** 定时任务管理（LY-13）：空态、列表、错误与取消入口。Portal 内容在 DOM 中读取。 */

async function render(schedules: readonly ScheduleSummary[], error?: string): Promise<string> {
  return renderMarkup(
    createElement(ScheduleDialog, {
      schedules,
      busy: false,
      error,
      onCreate: () => undefined,
      onCancel: () => undefined,
      onClose: () => undefined,
    }),
  );
}

test('空列表是真实空态，创建表单字段齐全', async () => {
  const html = await render([]);
  assert.match(html, /data-dialog="schedule"/);
  assert.match(html, /Cron（分 时 日 月 周）/);
  assert.match(html, /Asia\/Hong_Kong/);
  assert.match(html, /目标文本/);
  assert.match(html, /暂无定时任务/);
  assert.match(html, /aria-modal="true"/);
});

test('已有任务显示下次时间与取消按钮', async () => {
  const schedules: ScheduleSummary[] = [
    {
      scheduleId: 'sch-1',
      name: '每日委托',
      enabled: true,
      nextRunAt: '2026-12-10T01:00:00.000Z',
      lastResult: 'succeeded',
    },
  ];
  const html = await render(schedules);
  assert.match(html, /每日委托/);
  assert.match(html, /下次/);
  assert.match(html, /上次：成功/);
  assert.match(html, /取消任务/);
});

test('错误信息带原因显示，不伪造成功', async () => {
  const html = await render([], '创建失败：cron 表达式不合法');
  assert.match(html, /role="alert"/);
  assert.match(html, /cron 表达式不合法/);
});
