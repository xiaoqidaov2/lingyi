import assert from 'node:assert/strict';
import test from 'node:test';
import { AssertionLedgerWriter, withLedgerWrites } from '../../src/app/ledger-update.js';
import type { Frame } from '../../src/contracts/device.js';
import type { Assertion } from '../../src/contracts/workflow.js';
import type { AssertionEvaluator } from '../../src/core/loop/ports.js';
import { assertion, assertionResult, FakeClock, makeFrame } from '../loop/fixtures.js';

/**
 * 断言结果 → 状态账本（TRD §4.5、§4.9、§5.4）。
 *
 * 正面：带 `ledgerField` 的结果被写入，来源/置信度/证据齐全，`progressFields`
 * 的变化因此可见；反面：没有字段的结果不写账本，失败的断言不会冒充“确认”。
 */

const HASH = 'c'.repeat(64);

function frameWithHash(hash: string): Frame {
  return { ...makeFrame(1), contentHash: hash };
}

test('a passed assertion writes a confirmed ledger entry with the frame hash as evidence', () => {
  const writer = new AssertionLedgerWriter(new FakeClock());
  const written = writer.apply({
    results: [{ ...assertionResult(0, true), ledgerField: 'screen.settings_open' }],
    frameSha256: HASH,
  });

  assert.deepEqual(written, [{ field: 'screen.settings_open', value: true }]);
  const entry = writer.snapshot().entries['screen.settings_open'];
  assert.ok(entry);
  assert.equal(entry.value, true);
  assert.equal(entry.source, 'assertion');
  assert.equal(entry.confidence, 'confirmed');
  assert.equal(entry.stale, false);
  assert.deepEqual(entry.evidence, { frameSha256: HASH });
});

test('a failed assertion is recorded as unknown confidence, not as a refutation', () => {
  const writer = new AssertionLedgerWriter(new FakeClock());
  writer.apply({
    results: [
      {
        index: 0,
        kind: 'ocr',
        passed: false,
        elapsedMs: 2,
        ledgerField: 'screen.settings_open',
        failure: { reason: 'text not found' },
      },
    ],
    frameSha256: HASH,
  });

  const entry = writer.snapshot().entries['screen.settings_open'];
  assert.ok(entry);
  assert.equal(entry.value, false);
  assert.equal(entry.confidence, 'unknown');
});

test('results without a ledgerField leave the ledger untouched', () => {
  const writer = new AssertionLedgerWriter(new FakeClock());
  const written = writer.apply({
    results: [assertionResult(0, true), assertionResult(1, false)],
    frameSha256: HASH,
  });

  assert.deepEqual(written, []);
  assert.deepEqual(writer.snapshot().entries, {});
});

test('the same field written twice keeps the last verdict', () => {
  const writer = new AssertionLedgerWriter(new FakeClock());
  writer.apply({
    results: [
      { ...assertionResult(0, true), ledgerField: 'screen.page' },
      { ...assertionResult(1, false), ledgerField: 'screen.page' },
    ],
    frameSha256: HASH,
  });

  const entry = writer.snapshot().entries['screen.page'];
  assert.ok(entry);
  assert.equal(entry.value, false);
  assert.equal(entry.confidence, 'unknown');
});

test('snapshot carries the loop-owned pending side effects', () => {
  const writer = new AssertionLedgerWriter(new FakeClock());
  writer.apply({
    results: [{ ...assertionResult(0, true), ledgerField: 'screen.page' }],
    frameSha256: HASH,
  });
  const snapshot = writer.snapshot([
    {
      stepId: 'step-001',
      actionDigest: 'a'.repeat(64),
      sideEffect: 'irreversible',
      status: 'unknown',
      confirmation: 'pending',
      recordedAt: new Date(0).toISOString(),
    },
  ]);
  assert.equal(snapshot.pendingSideEffects.length, 1);
  assert.equal(snapshot.entries['screen.page']?.value, true);
});

test('withLedgerWrites records every evaluated assertion set and returns it unchanged', async () => {
  const writer = new AssertionLedgerWriter(new FakeClock());
  const assertions: Assertion[] = [assertion('goal')];
  const evaluation = {
    passed: true,
    results: [
      { ...assertionResult(0, true), ledgerField: 'screen.tutorial_done' },
      assertionResult(1, true),
    ],
  };
  const inner: AssertionEvaluator = {
    evaluate: async () => evaluation,
  };
  const wrapped = withLedgerWrites({ inner, ledger: writer });

  const result = await wrapped.evaluate({
    assertions,
    frame: frameWithHash(HASH),
    timeoutMs: 100,
    signal: new AbortController().signal,
  });

  assert.equal(result, evaluation, 'the wrapper must not reshape the evaluation');
  assert.deepEqual(writer.fields(), ['screen.tutorial_done']);
  assert.deepEqual(writer.snapshot().entries['screen.tutorial_done']?.evidence, {
    frameSha256: HASH,
  });
});

test('a throwing evaluator writes nothing', async () => {
  const writer = new AssertionLedgerWriter(new FakeClock());
  const inner: AssertionEvaluator = {
    evaluate: async () => {
      throw new Error('recognizer unavailable');
    },
  };
  const wrapped = withLedgerWrites({ inner, ledger: writer });

  await assert.rejects(
    wrapped.evaluate({
      assertions: [assertion('goal')],
      frame: frameWithHash(HASH),
      timeoutMs: 100,
      signal: new AbortController().signal,
    }),
    /recognizer unavailable/,
  );
  assert.deepEqual(writer.fields(), []);
});
