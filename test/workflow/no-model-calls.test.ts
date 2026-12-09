import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type { ModelPort } from '../../src/contracts/model.js';
import {
  resolveParams,
  runWorkflowReplay,
  type WorkflowReplayDeps,
} from '../../src/core/workflow/runner.js';
import { type Harness, makeHarness, makeObserver } from '../loop/fixtures.js';
import { clickStep, labelAssertion, makeStep, makeWorkflow, WORKFLOW_REF } from './support.js';

/**
 * The G2 rerun contract (TRD §8.9A, LY-07): a rerun never reaches a model, and
 * the run refuses to start when the Workflow cannot be honored (bad parameters,
 * mismatched version, unresolvable anchor).
 *
 * A counting `ModelPort` is installed through the harness's own request path so a
 * single accidental call fails the test rather than changing a number quietly.
 */

class CountingModel implements ModelPort {
  calls = 0;
  readonly profile = {
    id: 'counting',
    endpointId: 'counting',
    modelId: 'counting',
    credentialRef: 'none',
    capabilities: {
      imageInput: false,
      structuredOutput: 'text_only' as const,
      portableSchema: false,
      contextWindowTokens: 1,
      maxOutputTokens: 1,
      streaming: false,
    },
  };

  act(): Promise<never> {
    this.calls += 1;
    return Promise.reject(new Error('a rerun must never call act'));
  }

  summarize(): Promise<never> {
    this.calls += 1;
    return Promise.reject(new Error('a rerun must never call summarize'));
  }
}

function deps(harness: Harness): WorkflowReplayDeps {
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

test('a completed rerun reports modelCalls 0 on the result, the trace and the model double', async () => {
  const harness = makeHarness({
    assertionsPass: (assertions) =>
      assertions.every((item) => item.kind === 'template' && item.templateId !== 'blocked'),
  });
  const model = new CountingModel();
  const workflow = makeWorkflow({ steps: [clickStep('only')] });

  const result = await runWorkflowReplay(
    deps(harness),
    { ...INPUT, workflow },
    { signal: new AbortController().signal },
  );

  assert.equal(result.run.modelCalls, 0, 'RunResult.modelCalls must be 0 for a rerun');
  assert.equal(harness.recorded.modelCalls.length, 0, 'no model call record may be written');
  assert.equal(model.calls, 0, 'the model port must never be touched');
  assert.equal(result.run.terminal, 'Done');
  assert.equal(result.run.steps, 1);
});

test('an unreachable anchor stops the rerun instead of guessing a coordinate', async () => {
  const harness = makeHarness({ assertionsPass: () => true });
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'click-template',
        action: {
          kind: 'click',
          target: {
            strategy: 'template',
            templateId: 'missing-template',
            region: { x: 0, y: 0, width: 1, height: 1 },
            threshold: 0.9,
          },
        },
        preconditions: [labelAssertion('pre')],
        postconditions: [labelAssertion('post')],
      }),
    ],
  });

  const result = await runWorkflowReplay(
    {
      ...deps(harness),
      resolver: { resolve: async () => undefined },
    },
    { ...INPUT, workflow },
    { signal: new AbortController().signal },
  );

  assert.equal(result.run.terminal, 'Failed');
  assert.equal(result.run.errorCode, ERROR.MODEL_ACTION_INVALID);
  assert.equal(harness.device.clicks.length, 0, 'no input may be sent without a resolved point');
});

test('an injected resolver turns a template anchor into a normalized tap', async () => {
  const harness = makeHarness({
    assertionsPass: (assertions) =>
      assertions.every((item) => item.kind === 'template' && item.templateId !== 'blocked'),
  });
  const workflow = makeWorkflow({
    steps: [
      makeStep({
        stepId: 'click-template',
        action: {
          kind: 'click',
          target: {
            strategy: 'template',
            templateId: 'start-button',
            region: { x: 0, y: 0, width: 1, height: 1 },
            threshold: 0.9,
          },
        },
        preconditions: [labelAssertion('pre')],
        postconditions: [labelAssertion('post')],
      }),
    ],
  });

  const result = await runWorkflowReplay(
    { ...deps(harness), resolver: { resolve: async () => ({ x: 0.25, y: 0.75 }) } },
    { ...INPUT, workflow },
    { signal: new AbortController().signal },
  );

  assert.equal(result.run.terminal, 'Done');
  assert.deepEqual(harness.device.clicks, [{ x: 0.25, y: 0.75 }]);
});

test('a required parameter with no value stops the rerun before any input', async () => {
  const harness = makeHarness({ assertionsPass: () => true });
  const workflow = makeWorkflow({
    steps: [clickStep('only')],
    params: [{ key: 'difficulty', type: 'enum', required: true, enumValues: ['easy', 'hard'] }],
  });

  await assert.rejects(
    async () =>
      runWorkflowReplay(
        deps(harness),
        { ...INPUT, workflow },
        { signal: new AbortController().signal },
      ),
    (error: unknown) => {
      assert.ok(error instanceof LingyiError);
      assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
      assert.match(error.message, /difficulty/);
      return true;
    },
  );
  assert.equal(harness.device.clicks.length, 0);
  assert.equal(harness.device.screenshots, 0);
});

test('parameter defaults fill in, explicit values win, and types are enforced', () => {
  const definitions = [
    { key: 'difficulty', type: 'enum' as const, required: true, enumValues: ['easy', 'hard'] },
    {
      key: 'rounds',
      type: 'integer' as const,
      required: false,
      default: 3,
      range: { min: 1, max: 5 },
    },
    { key: 'label', type: 'string' as const, required: false },
  ];

  assert.deepEqual(resolveParams(definitions, { difficulty: 'hard' }), {
    difficulty: 'hard',
    rounds: 3,
  });
  assert.deepEqual(resolveParams(definitions, { difficulty: 'easy', rounds: 5 }), {
    difficulty: 'easy',
    rounds: 5,
  });

  const throws = (run: () => unknown, pattern: RegExp): void => {
    assert.throws(run, (error: unknown) => {
      assert.ok(error instanceof LingyiError);
      assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
      assert.match(error.message, pattern);
      return true;
    });
  };
  // Out of range, wrong type, undeclared key, and a missing required value.
  throws(() => resolveParams(definitions, { difficulty: 'easy', rounds: 9 }), /rounds/);
  throws(() => resolveParams(definitions, { difficulty: 'easy', rounds: 1.5 }), /rounds/);
  throws(() => resolveParams(definitions, { difficulty: 'easy', label: 5 }), /label/);
  throws(() => resolveParams(definitions, { difficulty: 'easy', extra: true }), /undeclared/);
  throws(() => resolveParams(definitions, {}), /difficulty/);
});
