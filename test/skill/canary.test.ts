import assert from 'node:assert/strict';
import test from 'node:test';
import { type CanaryResult, canaryResultSchema } from '../../src/contracts/candidate.js';
import type { Assertion, TemplateAssertion } from '../../src/contracts/workflow.js';
import {
  assertionIdentity,
  buildCanaryResult,
  CANARY_SAMPLE_SIZE,
  type CanaryPoolTrace,
  canaryBadge,
  canaryReviewLabel,
  entryAssertionsCompatible,
} from '../../src/core/skill/canary.js';

/**
 * F-37（TRD §8.3）：Canary 证据隔离。
 *
 * 证据 Trace 与候选池重叠 → 重叠的整条排除；隔离后不足 3 条 → 不下胜负结论；
 * 仅靠重叠凑满 3 条 → `canary_insufficient_with_overlap`，两者都带专属徽标，
 * 不得显示为普通“证据不足”。有效 Canary 的重叠 Trace 数恒为 0。
 */

function region() {
  return { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
}

function entryAssertion(templateId = 'tpl.entry'): Assertion {
  return { kind: 'template', templateId, region: region(), threshold: 0.9 };
}

function trace(traceId: string, recordedAt: string, observation?: CanaryPoolTrace['observation']) {
  const base: CanaryPoolTrace = { traceId, recordedAt, entryAssertions: [entryAssertion()] };
  return observation === undefined ? base : { ...base, observation };
}

const OBSERVED = {
  oldExplorationSteps: 12,
  newExplorationSteps: 8,
  oldReplayPassed: false,
  newReplayPassed: true,
  userCorrected: false,
};

function parse(canary: CanaryResult): CanaryResult {
  const parsed = canaryResultSchema.safeParse(canary);
  assert.equal(
    parsed.success,
    true,
    parsed.success ? '' : parsed.error.issues.map((issue) => issue.message).join('; '),
  );
  return parsed.data;
}

function assertNoVerdict(canary: CanaryResult): void {
  assert.equal(canary.verdict, undefined, 'insufficient evidence must not carry a verdict');
  assert.equal(canary.metrics, undefined, 'insufficient evidence must not carry metrics');
  assert.deepEqual(canary.canaryTraceIds, [], 'no trace may be counted as a canary sample');
}

test('F-37 Canary：证据 Trace 与候选池重叠；隔离后不足 3 条', () => {
  const evidence = ['trace-2', 'trace-5'];
  const pool = [
    trace('trace-1', '2026-12-08T10:00:00.000Z'),
    trace('trace-2', '2026-12-08T11:00:00.000Z'),
    trace('trace-3', '2026-12-08T12:00:00.000Z'),
    trace('trace-5', '2026-12-08T13:00:00.000Z'),
  ];

  const built = buildCanaryResult({
    evidenceTraceIds: evidence,
    candidatePool: pool,
    oldEntryAssertions: [entryAssertion()],
    newEntryAssertions: [entryAssertion()],
  });

  assert.equal(built.kind, 'comparable');
  const canary = parse(built.canary);

  // 重叠的 Trace 整条排除，且不进入样本。
  assert.deepEqual(canary.overlapTraceIds, ['trace-2', 'trace-5']);
  assert.deepEqual(built.excludedTraceIds, ['trace-2', 'trace-5']);
  for (const id of evidence) {
    assert.equal(canary.canaryTraceIds.includes(id), false, `${id} must not enter the sample`);
  }
  assert.equal(canary.evidenceTraceIds.includes('trace-2'), true);

  // 隔离后只剩 2 条 → 不足；但把重叠算进来正好 3 条（trace-2/3/5）。
  assert.equal(canary.status, 'insufficient_evidence_with_overlap');
  assertNoVerdict(canary);
  assert.equal(canaryBadge(canary), 'canary_insufficient_with_overlap');
  assert.notEqual(
    canaryReviewLabel(canary),
    canaryReviewLabel({
      ...canary,
      status: 'insufficient_evidence',
      overlapTraceIds: [],
    }),
  );

  // 有效 Canary 的重叠 Trace 数恒为 0：样本与证据 Trace 交集为空。
  const overlapInSample = canary.canaryTraceIds.filter((id) => evidence.includes(id));
  assert.equal(overlapInSample.length, 0);
});

test('F-37 不排除也凑不满 3 条 → 普通证据不足，overlapTraceIds 为空', () => {
  const built = buildCanaryResult({
    evidenceTraceIds: ['trace-9'],
    candidatePool: [
      trace('trace-1', '2026-12-08T10:00:00.000Z'),
      trace('trace-9', '2026-12-08T11:00:00.000Z'),
    ],
    oldEntryAssertions: [entryAssertion()],
    newEntryAssertions: [entryAssertion()],
  });

  const canary = parse(built.canary);
  assert.equal(canary.status, 'insufficient_evidence');
  assert.deepEqual(
    canary.overlapTraceIds,
    [],
    'plain insufficient evidence carries no overlap ids',
  );
  assertNoVerdict(canary);
  assert.equal(canaryBadge(canary), 'canary_insufficient');
});

test('F-37 两种证据不足状态的徽标与文案互不相同，都不显示为普通“证据不足”', () => {
  const plain = buildCanaryResult({
    evidenceTraceIds: [],
    candidatePool: [trace('trace-1', '2026-12-08T10:00:00.000Z')],
    oldEntryAssertions: [entryAssertion()],
    newEntryAssertions: [entryAssertion()],
  });
  const withOverlap = buildCanaryResult({
    evidenceTraceIds: ['trace-2'],
    candidatePool: [
      trace('trace-1', '2026-12-08T10:00:00.000Z'),
      trace('trace-2', '2026-12-08T11:00:00.000Z'),
      trace('trace-3', '2026-12-08T12:00:00.000Z'),
    ],
    oldEntryAssertions: [entryAssertion()],
    newEntryAssertions: [entryAssertion()],
  });

  const plainCanary = parse(plain.canary);
  const overlapCanary = parse(withOverlap.canary);
  assert.equal(plainCanary.status, 'insufficient_evidence');
  assert.equal(overlapCanary.status, 'insufficient_evidence_with_overlap');
  assert.notEqual(canaryBadge(plainCanary), canaryBadge(overlapCanary));
  assert.notEqual(canaryReviewLabel(plainCanary), canaryReviewLabel(overlapCanary));
  assert.match(canaryReviewLabel(overlapCanary), /重叠/);
  assert.equal(canaryBadge(overlapCanary), 'canary_insufficient_with_overlap');
});

test('F-37 有 3 条隔离后 Trace 时样本与证据 Trace 交集为空（有效 Canary 重叠数 0）', () => {
  const evidence = ['trace-2'];
  const built = buildCanaryResult({
    evidenceTraceIds: evidence,
    candidatePool: [
      trace('trace-1', '2026-12-08T10:00:00.000Z', OBSERVED),
      trace('trace-2', '2026-12-08T11:00:00.000Z', OBSERVED),
      trace('trace-3', '2026-12-08T12:00:00.000Z', OBSERVED),
      trace('trace-4', '2026-12-08T13:00:00.000Z', OBSERVED),
    ],
    oldEntryAssertions: [entryAssertion()],
    newEntryAssertions: [entryAssertion()],
  });

  const canary = parse(built.canary);
  assert.equal(canary.status, 'completed');
  assert.equal(canary.canaryTraceIds.length, CANARY_SAMPLE_SIZE);
  assert.deepEqual(canary.canaryTraceIds, ['trace-4', 'trace-3', 'trace-1']);
  assert.equal(
    canary.canaryTraceIds.filter((id) => evidence.includes(id)).length,
    0,
    'effective canary overlap must be 0',
  );
  assert.deepEqual(canary.overlapTraceIds, ['trace-2']);
  assert.equal(canary.verdict, 'new_better');
});

test('最近 3 条：录制时间降序，同一时刻按 Trace ID 字典序升序', () => {
  const sameInstant = '2026-12-08T10:00:00.000Z';
  const built = buildCanaryResult({
    evidenceTraceIds: [],
    candidatePool: [
      trace('trace-c', sameInstant, OBSERVED),
      trace('trace-a', sameInstant, OBSERVED),
      trace('trace-b', sameInstant, OBSERVED),
      trace('trace-0', '2026-12-08T09:00:00.000Z', OBSERVED),
    ],
    oldEntryAssertions: [entryAssertion()],
    newEntryAssertions: [entryAssertion()],
  });

  const canary = parse(built.canary);
  assert.deepEqual(canary.canaryTraceIds, ['trace-a', 'trace-b', 'trace-c']);
  assert.equal(canary.canaryTraceIds.includes('trace-0'), false, 'older trace is dropped');
});

test('最近 3 条：证据排除发生在取样之前，旧 Trace 不会顶替被排除的近期 Trace', () => {
  const built = buildCanaryResult({
    evidenceTraceIds: ['trace-4'],
    candidatePool: [
      trace('trace-1', '2026-12-08T08:00:00.000Z', OBSERVED),
      trace('trace-2', '2026-12-08T09:00:00.000Z', OBSERVED),
      trace('trace-3', '2026-12-08T10:00:00.000Z', OBSERVED),
      trace('trace-4', '2026-12-08T11:00:00.000Z', OBSERVED),
    ],
    oldEntryAssertions: [entryAssertion()],
    newEntryAssertions: [entryAssertion()],
  });

  const canary = parse(built.canary);
  assert.equal(canary.status, 'completed');
  assert.deepEqual(canary.canaryTraceIds, ['trace-3', 'trace-2', 'trace-1']);
});

test('样本选定但未跑对比 → not_run，不冒充证据不足也不给结论', () => {
  const built = buildCanaryResult({
    evidenceTraceIds: [],
    candidatePool: [
      trace('trace-1', '2026-12-08T10:00:00.000Z'),
      trace('trace-2', '2026-12-08T11:00:00.000Z'),
      trace('trace-3', '2026-12-08T12:00:00.000Z'),
    ],
    oldEntryAssertions: [entryAssertion()],
    newEntryAssertions: [entryAssertion()],
  });

  const canary = parse(built.canary);
  assert.equal(canary.status, 'not_run');
  assert.deepEqual(canary.canaryTraceIds, ['trace-3', 'trace-2', 'trace-1']);
  assert.equal(canary.verdict, undefined);
  assert.equal(canaryBadge(canary), undefined);
});

test('entryAssertions 兼容谓词：忽略等待上限/失败截图/账本字段，其余差异即不可比', () => {
  const base: TemplateAssertion = {
    kind: 'template',
    templateId: 'tpl.entry',
    region: region(),
    threshold: 0.9,
  };
  const withVolatile: Assertion = { ...base, timeoutMs: 3000, ledgerField: 'menuOpen' };
  assert.equal(entryAssertionsCompatible([base], [withVolatile]).compatible, true);

  const otherRegion: TemplateAssertion = {
    ...base,
    region: { x: 0, y: 0, width: 0.5, height: 0.5 },
  };
  const conflict = entryAssertionsCompatible([base], [otherRegion]);
  assert.equal(conflict.compatible, false);
  if (!conflict.compatible) {
    assert.equal(conflict.reason, 'conflicting_assertions');
    assert.deepEqual(
      conflict.conflicting,
      [assertionIdentity(base), assertionIdentity(otherRegion)].sort(),
    );
  }

  // 一侧是另一侧的多重子集：允许新增检查。
  const extra = entryAssertion('tpl.extra');
  assert.equal(entryAssertionsCompatible([base], [base, extra]).compatible, true);
  assert.equal(entryAssertionsCompatible([], []).compatible, true);
  assert.deepEqual(entryAssertionsCompatible([], [base]), {
    compatible: false,
    reason: 'one_side_empty',
    conflicting: [],
  });
});

test('入口断言不兼容时不静默对比：状态 not_run 并给出冲突原因', () => {
  const built = buildCanaryResult({
    evidenceTraceIds: [],
    candidatePool: [
      trace('trace-1', '2026-12-08T10:00:00.000Z', OBSERVED),
      trace('trace-2', '2026-12-08T11:00:00.000Z', OBSERVED),
      trace('trace-3', '2026-12-08T12:00:00.000Z', OBSERVED),
    ],
    oldEntryAssertions: [entryAssertion()],
    newEntryAssertions: [entryAssertion('tpl.changed')],
  });

  assert.equal(built.kind, 'incomparable');
  const canary = parse(built.canary);
  assert.equal(canary.status, 'not_run');
  assert.deepEqual(canary.canaryTraceIds, []);
  assert.equal(canary.verdict, undefined);
  if (built.kind === 'incomparable') {
    assert.equal(built.entryAssertions.reason, 'conflicting_assertions');
  }
});
