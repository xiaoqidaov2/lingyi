import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { LeftRail, type LeftRailProps } from '../../src/renderer/components/LeftRail.js';
import { clickElement, renderUi } from './dom.js';

/** Issue #66：未知条目的重试按钮只重试该条，不触发整表刷新。 */

function props(overrides: Partial<LeftRailProps> = {}): LeftRailProps {
  return {
    sessions: [],
    currentSessionId: undefined,
    workflows: {
      status: 'ready',
      choices: [],
      unknown: [
        {
          assetId: 'workflow.stale',
          version: '9.9.9',
          updatedAt: '2026-12-08T10:00:00.000Z',
          error: { code: 'IPC_INTERNAL_ERROR', message: 'boom' },
        },
      ],
      error: undefined,
    },
    selectedWorkflow: undefined,
    retryingWorkflows: [],
    query: '',
    onQuery: () => undefined,
    onSelectSession: () => undefined,
    onSelectWorkflow: () => undefined,
    onRefreshWorkflows: () => undefined,
    onRetryWorkflow: () => undefined,
    onOpenEntry: () => undefined,
    ...overrides,
  };
}

test('点击未知条目的重试只回调该 assetId', async () => {
  const retried: string[] = [];
  const mounted = await renderUi(
    createElement(LeftRail, props({ onRetryWorkflow: (assetId) => retried.push(assetId) })),
  );

  const button = mounted.container.querySelector<HTMLButtonElement>(
    'button[aria-label="重试 workflow.stale 的版本状态"]',
  );
  assert.ok(button !== null, '未知条目应有重试按钮');
  await clickElement(button);

  assert.deepEqual(retried, ['workflow.stale']);
  await mounted.unmount();
});
