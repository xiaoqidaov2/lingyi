import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type { Workflow } from '../../src/contracts/workflow.js';
import { WorkflowReplaySource } from '../../src/core/workflow/replay.js';
import { makeFrame, makeRequest } from '../loop/fixtures.js';
import {
  clickStep,
  labelAssertion,
  makeAssertions,
  makeStep,
  makeWorkflow,
  WORKFLOW_REF,
} from './support.js';

/**
 * Step-budget honesty (TRD §4.7, §5.1): a plan that needs more actions than the
 * request allows is refused with `BUDGET_EXCEEDED`, never silently truncated —
 * a truncated plan would look like a completed one and produce false `Done`.
 *
 * The count that matters is actions handed to the loop, not steps walked: a
 * `repeat` of 50 iterations is 50 rounds even though it is one declared step.
 */

const FRAME = makeFrame(1);

function sourceFor(workflow: Workflow, maxSteps: number) {
  const { evaluator } = makeAssertions(() => true);
  return new WorkflowReplaySource({
    workflow,
    request: makeRequest({ mode: 'rerun', workflowRef: WORKFLOW_REF }),
    assertions: evaluator,
    frame: () => FRAME,
    signal: new AbortController().signal,
    maxSteps,
  });
}

test('a plan that needs more actions than maxSteps is refused, not truncated', async () => {
  const workflow = makeWorkflow({
    steps: [clickStep('one'), clickStep('two'), clickStep('three')],
  });
  const source = sourceFor(workflow, 2);

  assert.equal((await source.next())?.action.kind, 'tap');
  assert.equal((await source.next())?.action.kind, 'tap');
  await assert.rejects(
    async () => source.next(),
    (error: unknown) => {
      assert.ok(error instanceof LingyiError);
      assert.equal(error.code, ERROR.BUDGET_EXCEEDED);
      assert.equal(error.detail, 'step_budget_exceeded');
      assert.match(error.message, /more than 2 actions/);
      return true;
    },
  );
  // The refused action is never counted, so the report cannot claim it ran.
  assert.equal(source.report.actions, 2);
  assert.deepEqual(source.report.executedStepIds, ['one', 'two']);
});

test('the action count covers expanded repeat iterations, not declared steps', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'loop',
        action: { kind: 'repeat', maxIterations: 4, body: [clickStep('hit')] },
      }),
    ],
  });
  const source = sourceFor(workflow, 3);

  await source.next();
  await source.next();
  await source.next();
  await assert.rejects(async () => source.next(), /more than 3 actions/);
  assert.deepEqual(source.report.executedStepIds, ['hit', 'hit', 'hit']);
});

test('a plan that fits the budget exactly is not refused', async () => {
  const workflow = makeWorkflow({ steps: [clickStep('one'), clickStep('two')] });
  const source = sourceFor(workflow, 2);

  assert.equal((await source.next())?.action.kind, 'tap');
  assert.equal((await source.next())?.action.kind, 'tap');
  await assert.rejects(async () => source.next(), /without reaching the goal/);
  assert.equal(source.report.actions, 2);
});

test('the default budget comes from the request when no override is given', async () => {
  const workflow = makeWorkflow({
    steps: [clickStep('one'), clickStep('two'), clickStep('three')],
  });
  const { evaluator } = makeAssertions(() => true);
  const source = new WorkflowReplaySource({
    workflow,
    request: makeRequest({
      mode: 'rerun',
      workflowRef: WORKFLOW_REF,
      budget: { maxSteps: 1, maxDurationMs: 600_000, maxTokens: 1_000 },
    }),
    assertions: evaluator,
    frame: () => FRAME,
    signal: new AbortController().signal,
  });

  await source.next();
  await assert.rejects(async () => source.next(), /more than 1 actions/);
});

test('a backoff wait for a retry also counts against the action budget', async () => {
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'flaky',
        action: { kind: 'click', target: { strategy: 'normalized', x: 0.4, y: 0.4 } },
        preconditions: [labelAssertion('pre')],
        postconditions: [labelAssertion('post')],
        onFailure: 'retry',
        maxRetries: 3,
      }),
    ],
  });
  // Every postcondition fails, so the plan alternates action and backoff.
  const { evaluator } = makeAssertions((labels) => labels.includes('pre'));
  const source = new WorkflowReplaySource({
    workflow,
    request: makeRequest({ mode: 'rerun', workflowRef: WORKFLOW_REF }),
    assertions: evaluator,
    frame: () => FRAME,
    signal: new AbortController().signal,
    maxSteps: 3,
  });

  assert.equal((await source.next())?.action.kind, 'tap');
  assert.equal((await source.next())?.action.kind, 'wait');
  assert.equal((await source.next())?.action.kind, 'tap');
  await assert.rejects(async () => source.next(), /more than 3 actions/);
  assert.equal(source.report.actions, 3);
});
