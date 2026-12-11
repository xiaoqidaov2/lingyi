import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssetSummary, AssetVersionSummary } from '../../src/contracts/ipc.js';
import {
  collectWorkflowList,
  loadWorkflowVersionResults,
  type WorkflowVersionsResults,
} from '../../src/renderer/state/workflow-list.js';

/**
 * Issue #66：单条 `asset:versions` 失败时保留条目并标「版本状态未知」，
 * 不回退 `asset:list` 摘要的旧 published 状态；重试成功才恢复真实状态。
 */

function version(
  version: string,
  contentHash: string,
  status: AssetVersionSummary['status'],
): AssetVersionSummary {
  return { version, contentHash, status, createdAt: '2026-12-10T00:00:00.000Z' };
}

function asset(overrides: Partial<AssetSummary> = {}): AssetSummary {
  return {
    assetId: 'workflow.daily',
    kind: 'workflow',
    currentVersion: '1.2.0',
    currentStatus: 'published',
    versions: [version('1.2.0', `sha256:${'a'.repeat(64)}`, 'published')],
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;

test('单条版本读取失败：保留为未知，摘要里的旧 published 不生成候选', () => {
  const broken = asset({ assetId: 'workflow.broken' });
  const good = asset({ assetId: 'workflow.good' });
  const results: WorkflowVersionsResults = {
    'workflow.broken': {
      ok: false,
      error: { code: 'IPC_INTERNAL_ERROR', message: 'boom' },
    },
    'workflow.good': { ok: true, versions: [version('1.2.0', HASH_B, 'published')] },
  };

  const list = collectWorkflowList([broken, good], results);

  assert.deepEqual(
    list.choices.map((choice) => choice.assetId),
    ['workflow.good'],
  );
  assert.equal(list.unknown.length, 1);
  assert.deepEqual(list.unknown[0], {
    assetId: 'workflow.broken',
    version: '1.2.0',
    updatedAt: '2026-12-10T00:00:00.000Z',
    error: { code: 'IPC_INTERNAL_ERROR', message: 'boom' },
  });
  assert.equal(
    list.unknown.some((entry) => entry.assetId === 'workflow.broken' && 'contentHash' in entry),
    false,
  );
});

test('重试成功恢复真实状态：失败为未知，成功后回到候选', () => {
  const assets = [asset()];

  const failed = collectWorkflowList(assets, {
    'workflow.daily': { ok: false, error: { code: 'TIMEOUT', message: '慢' } },
  });
  assert.deepEqual(failed.choices, []);
  assert.equal(failed.unknown[0]?.assetId, 'workflow.daily');

  const retried = collectWorkflowList(assets, {
    'workflow.daily': { ok: true, versions: [version('1.2.0', HASH_B, 'published')] },
  });
  assert.deepEqual(retried.choices, [
    {
      assetId: 'workflow.daily',
      version: '1.2.0',
      contentHash: HASH_B,
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
  ]);
  assert.deepEqual(retried.unknown, []);
});

test('重试成功但权威行不是 published：移除未知，不伪造发布', () => {
  const list = collectWorkflowList([asset()], {
    'workflow.daily': { ok: true, versions: [version('1.2.0', HASH_A, 'candidate')] },
  });
  assert.deepEqual(list.choices, []);
  assert.deepEqual(list.unknown, []);
});

test('缺少版本结果按未知处理，不回退摘要', () => {
  const list = collectWorkflowList([asset()], {});
  assert.deepEqual(list.choices, []);
  assert.equal(list.unknown[0]?.error.code, 'VERSION_STATE_UNKNOWN');
});

test('loadWorkflowVersionResults 为每个候选留下结果，异常也记录', async () => {
  const calls: string[] = [];
  const results = await loadWorkflowVersionResults(
    [
      asset({ assetId: 'workflow.good' }),
      asset({ assetId: 'workflow.broken' }),
      asset({ assetId: 'workflow.draft', currentStatus: 'candidate' }),
      asset({ assetId: 'workflow.none', currentVersion: undefined }),
      asset({ assetId: 'skill.a', kind: 'skill' }),
    ],
    async (assetId) => {
      calls.push(assetId);
      if (assetId === 'workflow.broken') throw new Error('boom');
      return { ok: true, versions: [version('1.2.0', HASH_A, 'published')] };
    },
  );

  assert.deepEqual(calls.sort(), ['workflow.broken', 'workflow.draft', 'workflow.good']);
  assert.equal(results['workflow.good']?.ok, true);
  const broken = results['workflow.broken'];
  assert.ok(broken !== undefined && !broken.ok);
  assert.equal(broken.error.code, 'VERSION_READ_FAILED');
  assert.equal(broken.error.message, 'boom');
});
