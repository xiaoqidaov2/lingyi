import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionSummary } from '../../src/contracts/ipc.js';
import { LeftRail, type LeftRailProps } from '../../src/renderer/components/LeftRail.js';
import { filterSessions, filterWorkflows } from '../../src/renderer/state/rail-filter.js';
import type { WorkflowChoice } from '../../src/renderer/state/rerun-workflows.js';

/**
 * 左栏联合搜索与次级入口（Issue #42、PRD §11.1）。
 *
 * 只渲染纯组件：会话与已发布 Workflow 同时被搜索过滤；四个入口始终可键盘到达；
 * 读取失败显示错误与重试，不把错误画成空列表。
 */

const SESSIONS: readonly SessionSummary[] = [
  {
    sessionId: 'ses-1',
    title: '领取每日奖励并完成一次日常',
    mode: 'explore',
    lastRun: { runId: 'run-1', at: '2026-12-10T10:00:00.000Z' },
    updatedAt: '2026-12-10T10:00:00.000Z',
  },
  {
    sessionId: 'ses-2',
    title: 'Weekly Boss 失败修复',
    mode: 'rerun',
    lastRun: {
      runId: 'run-2',
      terminal: 'Failed',
      at: '2026-12-09T09:10:00.000Z',
    },
    updatedAt: '2026-12-09T09:10:00.000Z',
  },
];

const WORKFLOWS: readonly WorkflowChoice[] = [
  {
    assetId: 'workflow.daily',
    version: '2.0.0',
    contentHash: 'a'.repeat(64),
    updatedAt: '2026-12-10T10:00:00.000Z',
  },
  {
    assetId: 'workflow.boss',
    version: '1.0.0',
    contentHash: 'b'.repeat(64),
    updatedAt: '2026-12-09T10:00:00.000Z',
  },
];

function render<P extends object>(component: FunctionComponent<P>, value: P): string {
  return renderToStaticMarkup(createElement(component, value));
}

function props(overrides: Partial<LeftRailProps> = {}): LeftRailProps {
  return {
    sessions: SESSIONS,
    currentSessionId: 'ses-1',
    workflows: { status: 'ready', choices: WORKFLOWS, unknown: [], error: undefined },
    selectedWorkflow: WORKFLOWS[0],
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

test('空查询同时列出会话与已发布 Workflow，底部四个入口齐全', () => {
  const html = render(LeftRail, props());
  assert.match(html, /领取每日奖励并完成一次日常/);
  assert.match(html, /Weekly Boss 失败修复/);
  assert.match(html, /workflow\.daily/);
  assert.match(html, /v2\.0\.0/);
  assert.match(html, /workflow\.boss/);
  assert.match(html, /aria-current="true"/);
  for (const label of ['打开资产', '打开版本', '打开日志', '打开设置']) {
    assert.match(html, new RegExp(`aria-label="${label}"`));
  }
});

test('同一个查询同时过滤会话与 Workflow，大小写无关', () => {
  const html = render(LeftRail, props({ query: 'boss' }));
  assert.doesNotMatch(html, /领取每日奖励并完成一次日常/);
  assert.match(html, /Weekly Boss 失败修复/);
  assert.doesNotMatch(html, /workflow\.daily/);
  assert.match(html, /workflow\.boss/);
});

test('没有匹配时分别给出会话与 Workflow 的空结果，不伪造条目', () => {
  const html = render(LeftRail, props({ query: 'zzz' }));
  assert.match(html, /没有匹配的会话/);
  assert.match(html, /没有匹配的 Workflow/);
  assert.match(html, /没有匹配的会话或 Workflow/);
  assert.doesNotMatch(html, /workflow\.daily/);
  assert.doesNotMatch(html, /领取每日奖励/);
});

test('Workflow 读取失败显示错误与重试，不显示空列表文案', () => {
  const html = render(
    LeftRail,
    props({
      workflows: {
        status: 'error',
        choices: [],
        unknown: [],
        error: { code: 'IPC_INTERNAL_ERROR', message: 'boom' },
      },
      selectedWorkflow: undefined,
    }),
  );
  assert.match(html, /IPC_INTERNAL_ERROR/);
  assert.match(html, /重试/);
  assert.doesNotMatch(html, /还没有已发布的 Workflow/);
});

test('Workflow 列表加载中与真实空列表状态可区分', () => {
  const loading = render(
    LeftRail,
    props({
      workflows: { status: 'loading', choices: [], unknown: [], error: undefined },
      selectedWorkflow: undefined,
    }),
  );
  assert.match(loading, /正在读取 Workflow/);
  assert.doesNotMatch(loading, /还没有已发布的 Workflow/);

  const empty = render(
    LeftRail,
    props({
      workflows: { status: 'ready', choices: [], unknown: [], error: undefined },
      selectedWorkflow: undefined,
    }),
  );
  assert.match(empty, /还没有已发布的 Workflow/);
});

test('单条版本状态未知：保留条目与重试，不显示旧版本或发布徽标', () => {
  const html = render(
    LeftRail,
    props({
      workflows: {
        status: 'ready',
        choices: WORKFLOWS,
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
      retryingWorkflows: [],
    }),
  );
  assert.match(html, /workflow\.stale/);
  assert.match(html, /版本状态未知/);
  assert.match(html, /重试 workflow\.stale 的版本状态/);
  assert.doesNotMatch(html, /v9\.9\.9/);
  assert.doesNotMatch(html, /还没有已发布的 Workflow/);
});

test('重试中的未知条目禁用按钮并显示进行中文案', () => {
  const html = render(
    LeftRail,
    props({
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
      retryingWorkflows: ['workflow.stale'],
    }),
  );
  assert.match(html, /重试中…/);
  assert.match(html, /disabled=""/);
  assert.doesNotMatch(html, /还没有已发布的 Workflow/);
});

test('联合搜索纯函数返回原数组顺序与子集', () => {
  assert.deepEqual(
    filterSessions(SESSIONS, '  BOSS ').map((session) => session.sessionId),
    ['ses-2'],
  );
  assert.deepEqual(
    filterSessions(SESSIONS, '').map((session) => session.sessionId),
    ['ses-1', 'ses-2'],
  );
  assert.deepEqual(
    filterWorkflows(WORKFLOWS, 'v2').map((workflow) => workflow.assetId),
    ['workflow.daily'],
  );
  assert.deepEqual(
    filterWorkflows(WORKFLOWS, '1.0.0').map((workflow) => workflow.assetId),
    ['workflow.boss'],
  );
});
