import assert from 'node:assert/strict';
import test from 'node:test';
import { workflowCandidateSchema } from '../../src/contracts/candidate.js';
import type { Trace, TraceStep } from '../../src/contracts/trace.js';
import { traceSchema } from '../../src/contracts/trace.js';
import { buildWorkflowCandidate } from '../../src/core/compiler/candidate.js';
import { type CompileOptions, compile } from '../../src/core/compiler/compile.js';
import { DIAGNOSTIC_DETAILS, rejection } from '../../src/core/compiler/reject.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);
const SHA_E = 'e'.repeat(64);

const CREATED_AT = '2026-12-08T08:00:00.000Z';

function frame(sha: string, capturedAt = '2026-12-08T07:00:00.000Z') {
  return {
    sha256: sha,
    relPath: `blobs/sha256/${sha.slice(0, 2)}/${sha}.png`,
    width: 960,
    height: 540,
    space: 'screenshot' as const,
    kind: 'full' as const,
    capturedAt,
  };
}

function step(overrides: Partial<TraceStep> & Pick<TraceStep, 'seq'>): TraceStep {
  const base: TraceStep = {
    seq: overrides.seq,
    startedAt: '2026-12-08T07:00:00.000Z',
    durationMs: 320,
    beforeFrame: frame(SHA_A),
    action: {
      kind: 'tap',
      target: { strategy: 'normalized', x: 0.5, y: 0.5 },
      sideEffect: 'reversible',
    },
    assertionResults: [{ index: 0, kind: 'element', passed: true, elapsedMs: 40 }],
    status: 'success',
  };
  return { ...base, ...overrides };
}

type FixtureOverrides = {
  tapX?: number;
  goalThreshold?: number;
  /** `null` 表示 trace 完全没有 goal（用于 TRACE_INSUFFICIENT 用例）。 */
  goalAssertions?: Trace['goal'] | null;
};

/** 合成 Trace：点一次「开始」按钮，目标断言带 ledgerField（progressFields 来源）。 */
function syntheticTrace(overrides: FixtureOverrides = {}): Trace {
  const tapX = overrides.tapX ?? 0.5;
  const goalThreshold = overrides.goalThreshold ?? 0.876;
  const goalField: { goal?: Trace['goal'] } =
    overrides.goalAssertions === null
      ? {}
      : {
          goal: overrides.goalAssertions ?? {
            text: 'start the quest',
            taskGoalType: 'start_quest',
            goalAssertions: [
              {
                kind: 'ocr',
                mode: 'contains',
                text: 'Quest Started',
                region: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
                threshold: goalThreshold,
                ledgerField: 'quest.stage',
              },
            ],
          },
        };
  const raw: Trace = {
    schemaVersion: 1,
    traceId: 'trace-syn-001',
    source: 'exploration',
    gameProfileRef: { id: 'game.demo', version: '1.0.0', contentHash: SHA_E },
    ...goalField,
    env: {
      schemaVersion: 1,
      gameProfileRef: { id: 'game.demo', version: '1.0.0', contentHash: SHA_E },
      windowClass: 'DemoGameWindow',
      windowMode: 'windowed',
      clientArea: { width: 1920, height: 1080 },
      dpi: 96,
      screenshotSpace: { width: 960, height: 540 },
      captureMode: 'frame_pool',
      displayHandleResolution: 'matched',
      monitorTopologySignature: 'mono-1920x1080',
      contentProtected: false,
      inputMode: 'post_message',
      maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
      piVersion: '1.8.0',
      binding: { package: '@maaxyz/maa-node', version: '5.14.2' },
      hostIntegrity: 'medium',
      gameIntegrity: 'medium',
      windowsBuild: '10.0.26100',
      recordedAt: '2026-12-08T06:59:00.000Z',
    },
    startedAt: '2026-12-08T07:00:00.000Z',
    endedAt: '2026-12-08T07:00:05.000Z',
    result: 'success',
    steps: [
      step({
        seq: 1,
        beforeFrame: frame(SHA_A),
        afterFrame: frame(SHA_B),
        action: {
          kind: 'tap',
          target: {
            strategy: 'normalized',
            x: tapX,
            y: 0.5,
            region: { x: 0.4, y: 0.45, width: 0.2, height: 0.1 },
          },
          sideEffect: 'reversible',
        },
        ledgerDiff: { 'quest.stage': { from: 'idle', to: 'starting' } },
      }),
      step({
        seq: 2,
        beforeFrame: frame(SHA_B),
        afterFrame: frame(SHA_C),
        action: {
          kind: 'wait',
          sideEffect: 'readOnly',
          until: [
            {
              kind: 'ocr',
              mode: 'contains',
              text: 'Quest Started',
              region: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
              threshold: 0.8,
            },
          ],
        },
        ledgerDiff: { 'quest.stage': { from: 'starting', to: 'started' } },
      }),
      step({
        seq: 3,
        beforeFrame: frame(SHA_C),
        afterFrame: frame(SHA_D),
        action: {
          kind: 'key',
          keys: ['Escape'],
          sideEffect: 'readOnly',
          until: [
            {
              kind: 'element',
              state: 'disappears',
              target: { strategy: 'normalized', x: 0.5, y: 0.5 },
              region: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
            },
          ],
        },
        ledgerDiff: { screen: { from: 'dialog', to: 'hud' } },
      }),
    ],
    modelCalls: [
      {
        callId: 'call-1',
        purpose: 'act',
        usage: { inputTokens: 1200, outputTokens: 90 },
        at: '2026-12-08T07:00:01.000Z',
      },
    ],
    userMarks: [{ seq: 1, mark: 'success' }],
    retention: { pinned: false, referencePins: [] },
  };
  return traceSchema.parse(raw);
}

function options(overrides: Partial<CompileOptions> = {}): CompileOptions {
  return {
    workflowId: 'wf.start_quest',
    workflowName: 'Start quest',
    createdAt: CREATED_AT,
    confirmedProgressFields: ['quest.stage'],
    ...overrides,
  };
}

test('synthetic trace compiles into a schema-valid candidate', () => {
  const result = compile(syntheticTrace(), options());
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.candidate.candidateType, 'workflow');
  assert.equal(result.candidate.status, 'draft');
  assert.equal(workflowCandidateSchema.safeParse(result.candidate).success, true);
  assert.equal(result.report.stepCount, 3);
  assert.equal(result.report.assertionCount > 0, true);
  assert.equal(result.report.executableHash?.length, 64);
  assert.deepEqual(result.candidate.badges, ['not_golden_validated']);
});

test('two compilations of the same trace agree on executableHash and candidateId', () => {
  const first = compile(syntheticTrace(), options());
  const second = compile(syntheticTrace(), options());
  assert.equal(first.ok && second.ok, true);
  if (!first.ok || !second.ok) return;

  assert.equal(first.report.executableHash, second.report.executableHash);
  assert.equal(first.candidate.candidateId, second.candidate.candidateId);
  assert.deepEqual(first.candidate, second.candidate);
});

test('assist=annotations_only does not change the executable hash', () => {
  const off = compile(syntheticTrace(), options({ assist: 'off' }));
  const annotated = compile(syntheticTrace(), options({ assist: 'annotations_only' }));
  assert.equal(off.ok && annotated.ok, true);
  if (!off.ok || !annotated.ok) return;

  assert.equal(off.report.executableHash, annotated.report.executableHash);
  assert.equal(annotated.report.assist, 'annotations_only');
  assert.equal(
    annotated.report.warnings.some((warning) => warning.includes('excluded from executableHash')),
    true,
  );
});

test('tampering with a coordinate or a threshold changes the hash', () => {
  const baseline = compile(syntheticTrace(), options());
  const movedTarget = compile(syntheticTrace({ tapX: 0.62 }), options());
  const looserGoal = compile(syntheticTrace({ goalThreshold: 0.62 }), options());
  assert.equal(baseline.ok && movedTarget.ok && looserGoal.ok, true);
  if (!baseline.ok || !movedTarget.ok || !looserGoal.ok) return;

  const hash = baseline.report.executableHash;
  assert.notEqual(movedTarget.report.executableHash, hash);
  assert.notEqual(looserGoal.report.executableHash, hash);
  assert.notEqual(movedTarget.candidate.candidateId, baseline.candidate.candidateId);
});

test('missing goal assertions reject with TRACE_INSUFFICIENT/goal_not_verified', () => {
  const trace = syntheticTrace({ goalAssertions: null });
  const result = compile(trace, options());
  assert.equal(result.ok, false);
  if (result.ok) return;

  assert.equal(result.code, 'TRACE_INSUFFICIENT');
  assert.equal(result.detail, 'goal_not_verified');
  assert.equal(result.report.rejection?.code, 'TRACE_INSUFFICIENT');
  assert.equal(result.report.rejection?.detail, 'goal_not_verified');
  assert.equal(result.report.executableHash, undefined);
});

test('a failed step rejects with TRACE_INSUFFICIENT/no_success_segment', () => {
  const trace = syntheticTrace();
  const broken: Trace = {
    ...trace,
    steps: trace.steps.map((entry) =>
      entry.seq === 2 ? { ...entry, status: 'failed' as const } : entry,
    ),
  };
  const result = compile(broken, options());
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'TRACE_INSUFFICIENT');
  assert.equal(result.detail, 'no_success_segment');
});

test('unusable progressFields reject with CANDIDATE_INVALID and a subReason', () => {
  const cases: Array<{ fields: string[]; subReason: string }> = [
    { fields: [], subReason: 'empty' },
    { fields: ['not.a.field'], subReason: 'unknown_field' },
    { fields: ['screen', 'health'], subReason: 'unrelated' },
  ];
  for (const item of cases) {
    const result = compile(syntheticTrace(), options({ confirmedProgressFields: item.fields }));
    assert.equal(result.ok, false, `fields ${item.fields.join('|')} must be rejected`);
    if (result.ok) continue;
    assert.equal(result.code, 'CANDIDATE_INVALID');
    assert.equal(result.detail, 'progress_fields_missing');
    assert.equal(result.report.rejection?.subReason, item.subReason);
  }
});

test('progressFields suggestions are ranked by evidence strength', () => {
  const result = compile(syntheticTrace(), options());
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const suggested = result.report.suggestedProgressFields;
  // `quest.stage` 来自目标断言与两次副作用写入；`screen` 只在第 3 步（readOnly）出现一次，
  // 达不到 trace_variance 的「跨至少 2 步」门槛，因此不得进入建议（TRD §5.4）。
  assert.deepEqual(
    suggested.map((entry) => entry.field),
    ['quest.stage'],
  );
  assert.equal(suggested[0]?.source, 'goal_assertion');
  // 证据计数累加：目标断言 1 + 第 1 步 ledgerWrites 1 + 跨 2 步变化 2 = 4。
  assert.equal(suggested[0]?.evidenceCount, 4);
});

test('a field that changes across two or more steps ranks as trace_variance', () => {
  const base = syntheticTrace();
  const withVariance: Trace = {
    ...base,
    steps: base.steps.map((entry) =>
      entry.seq === 2
        ? {
            ...entry,
            ledgerDiff: {
              'quest.stage': { from: 'starting', to: 'started' },
              screen: { from: 'hud', to: 'dialog' },
            },
          }
        : entry,
    ),
  };
  const result = compile(withVariance, options());
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const suggested = result.report.suggestedProgressFields;
  const screen = suggested.find((entry) => entry.field === 'screen');
  assert.equal(screen?.source, 'trace_variance');
  assert.equal(screen?.evidenceCount, 2);
});

test('click steps without an observable postcondition reject', () => {
  const trace = syntheticTrace();
  const blind: Trace = {
    ...trace,
    steps: trace.steps.map((entry) =>
      entry.seq === 1
        ? {
            ...entry,
            action: {
              kind: 'tap' as const,
              target: { strategy: 'normalized' as const, x: 0.5, y: 0.5 },
              sideEffect: 'reversible' as const,
            },
          }
        : entry,
    ),
  };
  const result = compile(blind, options());
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'CANDIDATE_INVALID');
  assert.equal(result.detail, 'postcondition_missing');
});

test('migration candidates stay read-only and unpublishable', () => {
  const result = compile(syntheticTrace(), options({ origin: 'migration' }));
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.candidate.origin, 'migration');
  assert.equal(result.candidate.badges.includes('migration_read_only'), true);
  assert.equal(result.candidate.status, 'draft');
  assert.equal(workflowCandidateSchema.safeParse(result.candidate).success, true);

  assert.throws(
    () =>
      buildWorkflowCandidate({
        trace: syntheticTrace(),
        proposed: result.candidate.proposed,
        compileReport: result.report,
        executableHash: result.report.executableHash ?? '',
        origin: 'migration',
        createdAt: CREATED_AT,
        status: 'ready_for_review',
      }),
    /migration candidates are read-only/,
  );
  assert.throws(
    () =>
      buildWorkflowCandidate({
        trace: syntheticTrace(),
        proposed: result.candidate.proposed,
        compileReport: result.report,
        executableHash: result.report.executableHash ?? '',
        origin: 'migration',
        createdAt: CREATED_AT,
        status: 'published',
      }),
    /migration candidates are read-only/,
  );
});

test('golden-validated candidates drop the not_golden_validated badge', () => {
  const result = compile(syntheticTrace(), options({ goldenValidated: true }));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.candidate.badges.includes('not_golden_validated'), false);
});

test('diff paths stay inside the payload whitelist', () => {
  const result = compile(syntheticTrace(), options());
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.candidate.diff.length > 0, true);
  for (const patch of result.candidate.diff) {
    assert.equal(patch.path.startsWith('/'), true);
    const root = patch.path.split('/')[1] ?? '';
    assert.equal(
      [
        'compatibility',
        'params',
        'steps',
        'entryAssertions',
        'goalAssertions',
        'progressFields',
        'noProgressWindowSteps',
      ].includes(root),
      true,
      `unexpected diff root: ${patch.path}`,
    );
  }
  for (const forbidden of ['/version', '/schemaVersion', '/permissions', '/candidateId']) {
    assert.equal(
      result.candidate.diff.some((patch) => patch.path === forbidden),
      false,
    );
  }
});

test('rejection details must be registered or explicitly diagnostic', () => {
  const controlFlow = rejection(
    'CANDIDATE_INVALID',
    'progress_fields_missing',
    'missing fields',
    'empty',
  );
  assert.equal(controlFlow.controlFlow, true);
  assert.equal(controlFlow.subReason, 'empty');

  const diagnostic = rejection('CANDIDATE_INVALID', 'postcondition_missing', 'no postcondition');
  assert.equal(diagnostic.controlFlow, false);

  assert.throws(
    () => rejection('CANDIDATE_INVALID', 'invented_detail', 'made up'),
    /unknown CANDIDATE_INVALID detail/,
  );
  assert.throws(
    () => rejection('TRACE_INSUFFICIENT', 'progress_fields_missing', 'wrong family'),
    /unknown TRACE_INSUFFICIENT detail/,
  );
  assert.throws(
    () => rejection('CANDIDATE_INVALID', 'progress_fields_missing', 'no sub reason'),
    /requires a subReason/,
  );
  assert.equal(Object.keys(DIAGNOSTIC_DETAILS).includes('postcondition_missing'), true);
});
