import assert from 'node:assert/strict';
import test from 'node:test';
import { reportFromProgress, snapshotFromProgress } from '../../src/app/run-progress.js';
import type { ErrorCode } from '../../src/contracts/errors.js';
import type { RunProgress } from '../../src/contracts/run.js';
import { runProgressSchema, runReportSchema } from '../../src/contracts/run.js';

const TRACE_REF = { traceId: 'run-1', path: 'traces/run-1/trace.jsonl' };

function progress(overrides: Partial<RunProgress> = {}): RunProgress {
  return runProgressSchema.parse({
    schemaVersion: 1,
    runId: 'run-1',
    sessionId: 'session-1',
    mode: 'explore',
    gameProfileRef: { id: 'game', version: '1.0.0', contentHash: 'a'.repeat(64) },
    startedAt: '2026-12-09T10:00:00.000Z',
    state: 'Acting',
    stepId: 'step-003',
    modelCalls: 3,
    steps: { total: 3, succeeded: 1, failed: 1, interrupted: 1, skipped: 0 },
    budget: {
      stepsUsed: 3,
      durationMs: 1_200,
      tokensUsed: 900,
      costUsed: null,
    },
    envFingerprint: {
      schemaVersion: 1,
      gameProfileRef: { id: 'game', version: '1.0.0', contentHash: 'a'.repeat(64) },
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
    },
    pendingSideEffects: [
      {
        stepId: 'step-002',
        actionDigest: 'b'.repeat(64),
        sideEffect: 'dangerous',
        status: 'possibly_executed',
        confirmation: 'pending',
        recordedAt: '2026-12-09T10:00:01.000Z',
      },
    ],
    ...overrides,
  });
}

test('a live report carries the current state and never fabricates a terminal', () => {
  const report = reportFromProgress(progress(), { traceRef: TRACE_REF });
  assert.equal(report.terminal, undefined);
  assert.equal(report.state, 'Acting');
  assert.equal(report.endedAt, undefined);
  assert.equal(runReportSchema.safeParse(report).success, true);
  assert.equal(report.pendingSideEffects.length, 1);
  assert.equal(report.steps.interrupted, 1);
});

test('an ended report fills terminal, reason, endedAt and errorCode', () => {
  const report = reportFromProgress(progress({ state: 'Aborted' }), {
    traceRef: TRACE_REF,
    terminal: 'Aborted',
    terminalReason: 'side effect interrupted; confirmation required',
    endedAt: '2026-12-09T10:00:03.000Z',
    errorCode: 'DEVICE_TIMEOUT' as ErrorCode,
  });
  assert.equal(report.terminal, 'Aborted');
  assert.equal(report.state, undefined);
  assert.equal(report.terminalReason, 'side effect interrupted; confirmation required');
  assert.equal(report.endedAt, '2026-12-09T10:00:03.000Z');
});

test('snapshotFromProgress assembles report + lastSeq + recent + pendingSideEffects', () => {
  const snapshot = snapshotFromProgress({
    progress: progress(),
    traceRef: TRACE_REF,
    lastSeq: 7,
    recent: [],
  });
  assert.equal(snapshot.report.runId, 'run-1');
  assert.equal(snapshot.report.terminal, undefined);
  assert.equal(snapshot.lastSeq, 7);
  assert.deepEqual(snapshot.recent, []);
  assert.deepEqual(snapshot.pendingSideEffects, snapshot.report.pendingSideEffects);
});
