import assert from 'node:assert/strict';
import test from 'node:test';
import type { LedgerValue, PendingSideEffect, StateLedger } from '../../src/contracts/run.js';
import { stateLedgerSchema } from '../../src/contracts/run.js';
import { diffLedger, LedgerBuilder, ledgerValuesEqual } from '../../src/core/verify/ledger.js';

const START = Date.UTC(2026, 11, 9, 1, 2, 3);

function mutableClock(start: number): { now: () => number; set: (value: number) => void } {
  let current = start;
  return {
    now: () => current,
    set: (value: number) => {
      current = value;
    },
  };
}

function ledgerOf(values: Record<string, LedgerValue>): StateLedger {
  const entries: StateLedger['entries'] = {};
  for (const [field, value] of Object.entries(values)) {
    entries[field] = {
      field,
      value,
      source: 'observation',
      confidence: 'confirmed',
      stale: false,
      updatedAt: '2026-12-09T00:00:00.000Z',
    };
  }
  return { schemaVersion: 1, entries, pendingSideEffects: [] };
}

test('writes a validated entry with the injected clock timestamp', () => {
  const clock = mutableClock(START);
  const builder = new LedgerBuilder(clock);
  const entry = builder.write('hp', {
    value: 12,
    source: 'assertion',
    confidence: 'confirmed',
    stepId: 's1',
  });

  assert.equal(entry.field, 'hp');
  assert.equal(entry.value, 12);
  assert.equal(entry.stepId, 's1');
  assert.equal(entry.stale, false);
  assert.equal(entry.updatedAt, '2026-12-09T01:02:03.000Z');

  const snapshot = builder.snapshot();
  stateLedgerSchema.parse(snapshot);
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.entries.hp?.value, 12);
  assert.deepEqual(snapshot.pendingSideEffects, []);
});

test('markStale flips the flag without rewriting updatedAt', () => {
  const clock = mutableClock(START);
  const builder = new LedgerBuilder(clock);
  builder.write('hp', { value: 12, source: 'assertion', confidence: 'confirmed' });

  clock.set(START + 5000);
  assert.deepEqual(builder.markStale(['hp', 'missing']), ['hp']);

  const stale = builder.read('hp');
  assert.equal(stale?.stale, true);
  assert.equal(stale?.updatedAt, '2026-12-09T01:02:03.000Z');

  builder.write('hp', { value: 13, source: 'observation', confidence: 'confirmed' });
  const refreshed = builder.read('hp');
  assert.equal(refreshed?.stale, false);
  assert.equal(refreshed?.updatedAt, '2026-12-09T01:02:08.000Z');
});

test('restores entries and pending side effects from an initial snapshot', () => {
  const pending: PendingSideEffect = {
    stepId: 's9',
    actionDigest: 'digest',
    sideEffect: 'dangerous',
    status: 'unknown',
    confirmation: 'pending',
    recordedAt: '2026-12-09T00:00:00.000Z',
  };
  const initial: StateLedger = {
    ...ledgerOf({ mp: 5 }),
    pendingSideEffects: [pending],
  };

  const builder = new LedgerBuilder(mutableClock(START), initial);
  assert.equal(builder.read('mp')?.value, 5);
  assert.deepEqual(builder.snapshot().pendingSideEffects, [pending]);
});

test('diffLedger reports added, changed and removed fields in sorted order', () => {
  const before = ledgerOf({ a: 1, b: 2 });
  const after = ledgerOf({ b: 3, c: 4 });

  assert.deepEqual(diffLedger(before, after), [
    { field: 'a', before: 1, after: null },
    { field: 'b', before: 2, after: 3 },
    { field: 'c', before: null, after: 4 },
  ]);
  assert.deepEqual(diffLedger(before, before), []);
});

test('diff compares JSON values structurally, ignoring object key order', () => {
  assert.equal(ledgerValuesEqual({ x: 1, y: [1, 2] }, { y: [1, 2], x: 1 }), true);
  assert.equal(ledgerValuesEqual([1, 2], [2, 1]), false);
  assert.equal(ledgerValuesEqual(null, false), false);

  assert.deepEqual(
    diffLedger(ledgerOf({ obj: { a: 1, b: 2 } }), ledgerOf({ obj: { b: 2, a: 1 } })),
    [],
  );
  assert.deepEqual(diffLedger(ledgerOf({ list: [1, 2] }), ledgerOf({ list: [2, 1] })), [
    { field: 'list', before: [1, 2], after: [2, 1] },
  ]);
});

test('a non-finite clock is rejected instead of writing an invalid timestamp', () => {
  const builder = new LedgerBuilder({ now: () => Number.NaN });
  assert.throws(
    () => builder.write('hp', { value: 1, source: 'runtime', confidence: 'unknown' }),
    /non-finite/,
  );
});
