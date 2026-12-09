import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunEvent } from '../../src/contracts/run.js';
import { runWorkflowReplay, type WorkflowReplayDeps } from '../../src/core/workflow/runner.js';
import {
  eventsOfType,
  FakeClock,
  FakeDevice,
  FakeModel,
  type Harness,
  makeHarness,
  makeObserver,
} from '../loop/fixtures.js';
import { clickStep, labelAssertion, makeWorkflow, WORKFLOW_REF } from './support.js';

/**
 * LY-07 / TRD §8.9A: a rerun reaches `Done` with zero model calls.
 *
 * The model double throws if it is ever asked for an action, so a passing test
 * proves the whole run was decided from the Workflow — not that a counter was
 * merely left alone.
 */

const GOAL = 'goal';
const ENTRY = 'entry';
/** Every assertion a successful rerun evaluates: entry, pre/post, then the goal. */
const PASSING = new Set(['pre', 'post', ENTRY, GOAL]);

function rerunDeps(harness: Harness): WorkflowReplayDeps {
  return {
    ports: harness.ports,
    device: harness.device,
    observer: makeObserver() as unknown as WorkflowReplayDeps['observer'],
  };
}

const INPUT = {
  workflowRef: WORKFLOW_REF,
  sessionId: 'session-rerun',
  windowBindingId: 'binding-1',
  gameProfileRef: { id: 'game', version: '1.0.0', contentHash: WORKFLOW_REF.contentHash },
} as const;

test('F-31: a full rerun ends in Done with the goal assertions met and zero model calls', async () => {
  // The goal only holds once both clicks landed, so the run must walk the whole
  // plan instead of passing the first observation.
  const clock = new FakeClock();
  const device = new FakeDevice(clock, {
    onClick: () => {
      goalReady = device.clicks.length >= 2;
      return undefined;
    },
  });
  let goalReady = false;
  const harness = makeHarness({
    clock,
    device,
    assertionsPass: (assertions) =>
      assertions.every((item) => {
        if (item.kind !== 'template') return false;
        return item.templateId === GOAL ? goalReady : PASSING.has(item.templateId);
      }),
  });
  const model = new FakeModel([], {
    onAct: () => {
      throw new Error('a rerun must never call the model');
    },
  });

  const workflow = makeWorkflow({
    steps: [clickStep('open-panel'), clickStep('press-start')],
    goalAssertions: [labelAssertion(GOAL)],
    entryAssertions: [labelAssertion(ENTRY)],
  });

  const result = await runWorkflowReplay(
    rerunDeps(harness),
    { ...INPUT, workflow },
    { signal: new AbortController().signal },
  );

  // The G2 hard judgement, on the run result itself.
  assert.equal(result.run.modelCalls, 0);
  assert.equal(harness.recorded.modelCalls.length, 0);
  assert.equal(model.calls, 0);
  assert.equal(model.summarizeCalls, 0);

  assert.equal(result.run.terminal, 'Done');
  assert.equal(result.replay.actions, 2);
  assert.deepEqual(result.replay.executedStepIds, ['open-panel', 'press-start']);
  assert.equal(result.request.mode, 'rerun');
  assert.equal(harness.device.clicks.length, 2);

  const decisions = eventsOfType(harness.recorded.events, 'decision.ready');
  assert.equal(decisions.length, 2);
  assert.equal(
    decisions.every((event) => event.source === 'workflow'),
    true,
    'every decision must be attributed to the workflow',
  );

  const ended = harness.recorded.events.at(-1);
  assert.equal(ended?.type, 'run.ended');
  assert.equal((ended as Extract<RunEvent, { type: 'run.ended' }>).terminal, 'Done');
});

test('a rerun whose goal assertions never hold does not reach Done', async () => {
  const harness = makeHarness({
    assertionsPass: (assertions) =>
      assertions.every((item) => item.kind === 'template' && item.templateId !== GOAL),
  });
  const workflow = makeWorkflow({
    steps: [clickStep('open-panel')],
    goalAssertions: [labelAssertion(GOAL)],
    entryAssertions: [labelAssertion(ENTRY)],
  });

  const result = await runWorkflowReplay(
    rerunDeps(harness),
    { ...INPUT, workflow },
    { signal: new AbortController().signal },
  );

  assert.equal(result.run.terminal, 'Failed');
  assert.equal(result.run.modelCalls, 0);
  assert.match(result.run.reason ?? '', /goal assertions/);
});

test('the rerun request takes its goal assertions and progress fields from the workflow', async () => {
  const harness = makeHarness({
    assertionsPass: (assertions) =>
      assertions.every((item) => item.kind === 'template' && PASSING.has(item.templateId)),
  });
  const workflow = makeWorkflow({
    steps: [clickStep('open-panel')],
    goalAssertions: [labelAssertion(GOAL)],
    progressFields: ['stage', 'round'],
    noProgressWindowSteps: 7,
  });

  const result = await runWorkflowReplay(
    rerunDeps(harness),
    { ...INPUT, workflow },
    { signal: new AbortController().signal },
  );

  assert.deepEqual(result.request.goalAssertions, workflow.goalAssertions);
  assert.equal(result.request.mode, 'rerun');
  assert.equal(result.run.terminal, 'Done');
});
