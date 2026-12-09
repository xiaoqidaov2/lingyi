import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runProgressSchema,
  runReportSchema,
  sideEffectInterruptedEventSchema,
  verifyCompletedEventSchema,
} from '../../src/contracts/run.js';

/**
 * v1.1 契约补充：运行中报告、纠正事件字段与无待确认副作用的 interrupted 事件。
 * 这些字段只增可选，旧的生产者（结束态报告、带 pending 的中断）保持有效。
 */

const GAME_REF = { id: 'game', version: '1.0.0', contentHash: 'a'.repeat(64) };

const ENV = {
  schemaVersion: 1,
  gameProfileRef: GAME_REF,
  windowClass: 'GameWindow',
  windowMode: 'windowed',
  clientArea: { width: 1280, height: 720 },
  dpi: 96,
  screenshotSpace: { width: 1280, height: 720 },
  captureMode: 'frame_pool',
  displayHandleResolution: 'matched',
  monitorTopologySignature: 'mono',
  contentProtected: false,
  inputMode: 'post_message',
  maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
  piVersion: '1.8.0',
  binding: { package: 'binding', version: '1.0.0' },
  hostIntegrity: 'medium',
  gameIntegrity: 'medium',
  windowsBuild: '26100',
  recordedAt: '2026-12-09T10:00:00.000Z',
};

const STEPS = { total: 2, succeeded: 1, failed: 0, interrupted: 1, skipped: 0 };
const BUDGET = { stepsUsed: 2, durationMs: 10, tokensUsed: 20, costUsed: null };
const TRACE_REF = { traceId: 'run-1', path: 'traces/run-1/trace.jsonl' };

test('a running report has no terminal but carries the live state', () => {
  const live = {
    schemaVersion: 1 as const,
    runId: 'run-1',
    sessionId: 'session-1',
    mode: 'explore',
    gameProfileRef: GAME_REF,
    startedAt: '2026-12-09T10:00:00.000Z',
    state: 'Acting',
    modelCalls: 2,
    steps: STEPS,
    budget: BUDGET,
    envFingerprint: ENV,
    traceRef: TRACE_REF,
    pendingSideEffects: [],
  };
  assert.equal(runReportSchema.safeParse(live).success, true);
  assert.equal(runReportSchema.safeParse({ ...live, state: 'Running' }).success, false);
});

test('an ended report keeps terminal required by convention but optional by schema', () => {
  const ended = {
    schemaVersion: 1 as const,
    runId: 'run-1',
    sessionId: 'session-1',
    mode: 'rerun',
    gameProfileRef: GAME_REF,
    startedAt: '2026-12-09T10:00:00.000Z',
    endedAt: '2026-12-09T10:00:02.000Z',
    terminal: 'Done',
    modelCalls: 0,
    steps: STEPS,
    budget: BUDGET,
    envFingerprint: ENV,
    traceRef: TRACE_REF,
    pendingSideEffects: [],
  };
  assert.equal(runReportSchema.safeParse(ended).success, true);
  // The live shape is the same document without the terminal.
  const { terminal: _terminal, ...live } = ended;
  assert.equal(runReportSchema.safeParse(live).success, true);
});

test('run progress carries the report fields a live snapshot needs', () => {
  const parsed = runProgressSchema.safeParse({
    schemaVersion: 1,
    runId: 'run-1',
    sessionId: 'session-1',
    mode: 'record',
    gameProfileRef: GAME_REF,
    startedAt: '2026-12-09T10:00:00.000Z',
    state: 'Observing',
    stepId: 'step-001',
    modelCalls: 0,
    steps: STEPS,
    budget: BUDGET,
    envFingerprint: ENV,
    pendingSideEffects: [],
  });
  assert.equal(parsed.success, true);
  assert.equal(runProgressSchema.safeParse({ ...parsed.data, mode: 'recorded' }).success, false);
});

test('verify.completed may carry the pending correction text', () => {
  const event = {
    runId: 'run-1',
    stepId: 'step-001',
    state: 'Verifying',
    timestamp: '2026-12-09T10:00:00.000Z',
    type: 'verify.completed',
    passed: true,
    assertions: [],
    attempt: 0,
    correction: '先检查背包',
  };
  assert.equal(verifyCompletedEventSchema.safeParse(event).success, true);
  assert.equal(verifyCompletedEventSchema.safeParse({ ...event, correction: '' }).success, false);
});

test('side_effect.interrupted allows boundary A/B without a pending effect', () => {
  const event = {
    runId: 'run-1',
    stepId: 'step-001',
    state: 'Verifying',
    timestamp: '2026-12-09T10:00:00.000Z',
    type: 'side_effect.interrupted',
    boundary: 'A',
  };
  assert.equal(sideEffectInterruptedEventSchema.safeParse(event).success, true);
});
