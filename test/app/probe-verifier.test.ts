import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssertionEvaluator } from '../../src/core/loop/ports.js';
import { StateChangeVerifier } from '../../src/app/probe-verifier.js';
import { assertion, assertionResult, makeFrame } from '../loop/fixtures.js';

/**
 * 探测前后帧判定（TRD §6.4 `ProbeVerifier`）。
 *
 * 正面：前帧不成立、后帧成立才算“这次点击被接受”。
 * 反面：前帧已经成立（变化与点击无关）、后帧不成立、求值抛错，都不算接受。
 */

type Script = (frame: { contentHash: string }) => { passed: boolean; results: unknown[] };

function evaluator(script: Script): { inner: AssertionEvaluator; seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    inner: {
      evaluate: async (args) => {
        seen.push(args.frame.contentHash);
        const outcome = script(args.frame);
        return {
          passed: outcome.passed,
          results: outcome.passed
            ? [assertionResult(0, true)]
            : [assertionResult(0, false)],
        };
      },
    },
  };
}

const before = makeFrame(1);
const after = makeFrame(2);

test('an assertion that only holds after the click verifies the state change', async () => {
  const { inner, seen } = evaluator((frame) => ({ passed: frame.contentHash === after.contentHash, results: [] }));
  const verifier = new StateChangeVerifier({ evaluator: inner });

  const verdict = await verifier.verifyStateChanged({
    assertions: [assertion('settings_open')],
    before,
    after,
  });

  assert.equal(verdict.passed, true);
  assert.deepEqual(seen, [after.contentHash, before.contentHash]);
  assert.equal(verdict.results.length, 1);
});

test('an assertion that already held before the click proves nothing', async () => {
  const { inner } = evaluator(() => ({ passed: true, results: [] }));
  const verifier = new StateChangeVerifier({ evaluator: inner });

  const verdict = await verifier.verifyStateChanged({
    assertions: [assertion('always_true')],
    before,
    after,
  });
  assert.equal(verdict.passed, false);
});

test('a failing after-frame stops the check without evaluating the before frame', async () => {
  const { inner, seen } = evaluator(() => ({ passed: false, results: [] }));
  const verifier = new StateChangeVerifier({ evaluator: inner });

  const verdict = await verifier.verifyStateChanged({
    assertions: [assertion('settings_open')],
    before,
    after,
  });
  assert.equal(verdict.passed, false);
  assert.deepEqual(seen, [after.contentHash]);
  assert.equal(verdict.results.length, 1);
});

test('an evaluator error propagates instead of reporting “accepted”', async () => {
  const inner: AssertionEvaluator = {
    evaluate: async () => {
      throw new Error('recognizer unavailable');
    },
  };
  const verifier = new StateChangeVerifier({ evaluator: inner });

  await assert.rejects(
    verifier.verifyStateChanged({ assertions: [assertion('x')], before, after }),
    /recognizer unavailable/,
  );
});
