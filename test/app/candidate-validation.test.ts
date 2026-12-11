import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type CandidateValidationRunInput,
  validateCandidate,
} from '../../src/app/candidate-validation.js';
import type { CandidateRecord } from '../../src/contracts/candidate-record.js';
import { candidateRecordSchema } from '../../src/contracts/candidate-record.js';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type { Workflow } from '../../src/contracts/workflow.js';
import { publishBlockersFor } from '../../src/core/store/publish-gate.js';
import { clickStep, labelAssertion, makeWorkflow } from '../workflow/support.js';

/**
 * 发布前验证执行器（Issue #107）：3 次全过、1 次失败、取消、超时、无 Workflow。
 * 执行体是注入替身；真实复跑在 test/main/real-service.test.ts 覆盖。
 */

const NOW = Date.parse('2026-12-11T08:00:00.000Z');

function candidateOf(
  workflow: Workflow = makeWorkflow({
    steps: [clickStep('open-panel')],
    goalAssertions: [labelAssertion('goal')],
  }),
): CandidateRecord {
  return candidateRecordSchema.parse({
    schemaVersion: 1,
    candidateType: 'workflow',
    candidateId: 'cand-validation',
    origin: 'compile',
    proposed: workflow,
    diff: [],
    evidence: [],
    uncertainty: [],
    badges: [],
    status: 'ready_for_review',
    createdAt: '2026-12-11T07:00:00.000Z',
    publishBlockers: [],
  });
}

function memoryCandidates(record: CandidateRecord): {
  get(candidateId: string): Promise<CandidateRecord>;
  recordValidation(
    candidateId: string,
    validation: NonNullable<CandidateRecord['validation']>,
    input: { readonly actor: string; readonly at?: string },
  ): Promise<CandidateRecord>;
  current(): CandidateRecord;
} {
  let current = record;
  return {
    async get(candidateId: string): Promise<CandidateRecord> {
      if (candidateId !== current.candidateId) {
        throw new LingyiError(ERROR.STORE_VERSION_NOT_FOUND, `candidate not found: ${candidateId}`);
      }
      return current;
    },
    async recordValidation(
      candidateId: string,
      validation: NonNullable<CandidateRecord['validation']>,
    ): Promise<CandidateRecord> {
      assert.equal(candidateId, current.candidateId);
      current = candidateRecordSchema.parse({
        ...current,
        validation,
        publishBlockers: publishBlockersFor({ ...current, validation }),
      });
      return current;
    },
    current: () => current,
  };
}

const doneRun = (input: CandidateValidationRunInput) => ({
  terminal: 'Done' as const,
  modelCalls: 0,
  steps: 2,
  tracePath: `traces/${input.runId}/trace.jsonl`,
});

test('3 次复跑全部 Done：passRate=1，逐次证据落库，发布门打开', async () => {
  const candidates = memoryCandidates(candidateOf());
  const seen: CandidateValidationRunInput[] = [];
  const report = await validateCandidate('cand-validation', {
    candidates,
    clock: { now: () => NOW },
    runAttempt: async (input) => {
      seen.push(input);
      return doneRun(input);
    },
  });

  assert.equal(report.status, 'passed');
  assert.equal(report.runs, 3);
  assert.equal(report.passRate, 1);
  assert.equal(report.attempts.length, 3);
  assert.deepEqual(
    report.attempts.map((attempt) => attempt.outcome),
    ['passed', 'passed', 'passed'],
  );
  assert.ok(report.attempts.every((attempt) => attempt.modelCalls === 0));
  assert.ok(report.attempts.every((attempt) => attempt.tracePath !== undefined));
  assert.equal(seen.length, 3);
  assert.equal(seen[0]?.workflowRef.id, 'workflow-test');
  assert.equal(seen[0]?.workflowRef.contentHash.length, 64);

  const record = candidates.current();
  assert.equal(record.validation?.status, 'passed');
  assert.equal(record.validation?.runs, 3);
  assert.equal(record.validation?.attempts?.length, 3);
  assert.deepEqual(publishBlockersFor(record), []);
});

test('3 次中 1 次失败：passRate<1，发布门给出 validation_failed', async () => {
  const candidates = memoryCandidates(candidateOf());
  let index = 0;
  const report = await validateCandidate('cand-validation', {
    candidates,
    clock: { now: () => NOW },
    runAttempt: async (input) => {
      index += 1;
      return index === 2
        ? {
            terminal: 'Failed',
            modelCalls: 0,
            steps: 1,
            tracePath: `traces/${input.runId}/trace.jsonl`,
            errorCode: ERROR.CONTRACT_VALIDATION_FAILED,
            reason: 'postcondition failed',
          }
        : doneRun(input);
    },
  });

  assert.equal(report.status, 'failed');
  assert.equal(report.runs, 3);
  assert.equal(report.passRate, 2 / 3);
  assert.deepEqual(
    report.attempts.map((attempt) => attempt.outcome),
    ['passed', 'failed', 'passed'],
  );
  const blockers = publishBlockersFor(candidates.current());
  assert.ok(blockers.some((blocker) => blocker.detail === 'validation_failed'));
});

test('取消：第二次复跑开始前中止，验证记为 cancelled 且不发布', async () => {
  const candidates = memoryCandidates(candidateOf());
  const controller = new AbortController();
  let calls = 0;
  const report = await validateCandidate('cand-validation', {
    candidates,
    clock: { now: () => NOW },
    signal: controller.signal,
    runAttempt: async (input) => {
      calls += 1;
      if (calls === 2) controller.abort('cancelled');
      return doneRun(input);
    },
  });

  assert.equal(report.status, 'cancelled');
  assert.equal(calls, 2);
  assert.equal(report.runs, 2);
  assert.equal(report.attempts[1]?.outcome, 'cancelled');
  assert.equal(candidates.current().validation?.status, 'cancelled');
  assert.ok(
    publishBlockersFor(candidates.current()).some(
      (blocker) => blocker.detail === 'validation_cancelled',
    ),
  );
});

test('超时：单次复跑不返回时由执行器中止，验证记为 timeout', async () => {
  const candidates = memoryCandidates(candidateOf());
  const report = await validateCandidate('cand-validation', {
    candidates,
    clock: { now: () => NOW },
    attemptTimeoutMs: 10,
    deadlineMs: 60_000,
    runAttempt: async () => new Promise(() => undefined),
  });

  assert.equal(report.status, 'timeout');
  assert.equal(report.runs, 1);
  assert.equal(report.attempts[0]?.outcome, 'timeout');
  assert.equal(candidates.current().validation?.status, 'timeout');
  assert.ok(
    publishBlockersFor(candidates.current()).some(
      (blocker) => blocker.detail === 'validation_timeout',
    ),
  );
});

test('没有 Workflow：拒绝验证，不伪造通过记录', async () => {
  await assert.rejects(
    validateCandidate('missing', {
      candidates: {
        get: async () => {
          throw new LingyiError(ERROR.STORE_VERSION_NOT_FOUND, 'candidate not found');
        },
        recordValidation: async () => {
          throw new Error('should not write validation');
        },
      },
      clock: { now: () => NOW },
      runAttempt: async () => {
        throw new Error('should not run');
      },
    }),
    (error) =>
      error instanceof LingyiError &&
      error.code === ERROR.CANDIDATE_INVALID &&
      error.detail === 'validation_no_workflow',
  );

  const broken = candidateOf();
  await assert.rejects(
    validateCandidate('cand-validation', {
      candidates: memoryCandidates({
        ...broken,
        proposed: {} as Workflow,
      } as CandidateRecord),
      clock: { now: () => NOW },
      runAttempt: async () => {
        throw new Error('should not run');
      },
    }),
    (error) =>
      error instanceof LingyiError &&
      error.code === ERROR.CANDIDATE_INVALID &&
      error.detail === 'validation_no_workflow',
  );
});
