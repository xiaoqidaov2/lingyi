import assert from 'node:assert/strict';
import test from 'node:test';
import type { StrengthEvent } from '../../src/contracts/skill.js';
import { strengthEventSchema } from '../../src/contracts/skill.js';
import {
  applyTransition,
  DECAY_HALF_LIFE_MS,
  decayFactor,
  FAILURE_FACTOR,
  INITIAL_STRENGTH,
  PASS_GAIN,
  replayStrength,
  StrengthStore,
  strengthAt,
} from '../../src/core/skill/strength.js';

/**
 * Skill strength 存储与复算（Issue #21；TRD §5.10、§5.10A；PRD §9.4）。
 *
 * 首版 strength 只记录不决策；这里验证存储语义：幂等键、版本归属、上下限、衰减与
 * pinned 豁免。时间全部来自注入的时钟或事件时间，业务代码不读系统时间。
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 1, 0, 0, 0);
const SKILL_ID = 'skill-a';
const VERSION = '1.0.0';

function mutableClock(start: number): { now: () => number; set: (value: number) => void } {
  let current = start;
  return {
    now: () => current,
    set: (value: number) => {
      current = value;
    },
  };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function event(
  overrides: Partial<StrengthEvent> & Pick<StrengthEvent, 'eventId' | 'kind'>,
): StrengthEvent {
  return strengthEventSchema.parse({
    skillId: SKILL_ID,
    skillVersion: VERSION,
    strengthBefore: INITIAL_STRENGTH,
    strengthAfter: INITIAL_STRENGTH,
    pinnedAfter: false,
    at: iso(START),
    ...overrides,
  });
}

test('initial value is used before any event and is reported as-is', () => {
  const store = new StrengthStore(mutableClock(START));
  const record = store.read(SKILL_ID, VERSION);

  assert.equal(record.value, INITIAL_STRENGTH);
  assert.equal(record.pinned, false);
  assert.deepEqual(record.appliedEventIds, []);
  assert.equal(store.snapshotNow(SKILL_ID, VERSION), INITIAL_STRENGTH);
  assert.equal(store.hasEvent('nope'), false);
});

test('transitions: +0.15 pass, +0.15 accept, ×0.7 failure, pin does not change value', () => {
  assert.ok(Math.abs(applyTransition('replay_assertion_passed', 0.5) - (0.5 + PASS_GAIN)) < 1e-12);
  assert.ok(Math.abs(applyTransition('user_accepted', 0.5) - (0.5 + PASS_GAIN)) < 1e-12);
  assert.ok(Math.abs(applyTransition('replay_failed', 0.5) - 0.5 * FAILURE_FACTOR) < 1e-12);
  assert.equal(applyTransition('pinned', 0.5), 0.5);
  assert.equal(applyTransition('unpinned', 0.5), 0.5);
  assert.equal(applyTransition('decay', 0.5), 0.5);
});

test('clamping: gains stop at 1 and failures stop at 0', () => {
  assert.equal(applyTransition('replay_assertion_passed', 0.95), 1);
  assert.equal(applyTransition('replay_assertion_passed', 1), 1);
  assert.equal(applyTransition('replay_failed', 0), 0);
  assert.equal(strengthAt({ value: 2, pinned: true, lastEventAt: iso(START) }, START), 1);
  assert.equal(strengthAt({ value: -1, pinned: true, lastEventAt: iso(START) }, START), 0);
});

test('apply: a pass event moves strength and records the event id', () => {
  const store = new StrengthStore(mutableClock(START));
  const applied = store.apply(
    event({
      eventId: 'ev-1',
      kind: 'replay_assertion_passed',
      strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
    }),
  );

  assert.equal(applied.applied, true);
  assert.ok(Math.abs(applied.record.value - (INITIAL_STRENGTH + PASS_GAIN)) < 1e-12);
  assert.deepEqual(applied.record.appliedEventIds, ['ev-1']);
  assert.equal(store.hasEvent('ev-1'), true);
  assert.equal(applied.event?.eventId, 'ev-1');
});

test('apply: the same event id twice is idempotent and does not compound', () => {
  const store = new StrengthStore(mutableClock(START));
  const pass = event({
    eventId: 'ev-1',
    kind: 'replay_assertion_passed',
    strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
  });

  const first = store.apply(pass);
  const second = store.apply(pass);

  assert.equal(second.applied, false);
  assert.equal(second.event, null);
  assert.equal(second.record.value, first.record.value);
  assert.deepEqual(second.record.appliedEventIds, ['ev-1']);
  assert.ok(
    Math.abs(store.valueAt(SKILL_ID, VERSION, START) - (INITIAL_STRENGTH + PASS_GAIN)) < 1e-12,
  );
});

test('apply: the same event id on a different skill version is refused', () => {
  const store = new StrengthStore(mutableClock(START));
  store.apply(
    event({ eventId: 'ev-1', kind: 'user_accepted', strengthAfter: INITIAL_STRENGTH + PASS_GAIN }),
  );

  assert.throws(
    () =>
      store.apply(
        event({
          eventId: 'ev-1',
          kind: 'user_accepted',
          skillVersion: '2.0.0',
          strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
        }),
      ),
    /already applied to a different skill version/,
  );
});

test('apply: a forged strengthBefore or strengthAfter is refused and writes nothing', () => {
  const store = new StrengthStore(mutableClock(START));

  assert.throws(
    () =>
      store.apply(
        event({
          eventId: 'ev-before',
          kind: 'replay_assertion_passed',
          strengthBefore: 0.9,
          strengthAfter: 0.95,
        }),
      ),
    /strengthBefore mismatch/,
  );
  assert.throws(
    () =>
      store.apply(
        event({
          eventId: 'ev-after',
          kind: 'replay_assertion_passed',
          strengthAfter: 0.99,
        }),
      ),
    /strengthAfter mismatch/,
  );

  assert.equal(store.hasEvent('ev-before'), false);
  assert.equal(store.hasEvent('ev-after'), false);
  assert.equal(store.read(SKILL_ID, VERSION).value, INITIAL_STRENGTH);
});

test('apply: event time drives the value, not the injected clock', () => {
  const clock = mutableClock(START);
  const store = new StrengthStore(clock);
  store.apply(
    event({
      eventId: 'ev-1',
      kind: 'replay_assertion_passed',
      at: iso(START),
      strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
    }),
  );

  // 时钟推进 30 天后落一个事件：before 必须按事件时刻复算（衰减后），而不是按“现在”。
  clock.set(START + 30 * DAY_MS);
  const before = (INITIAL_STRENGTH + PASS_GAIN) * decayFactor(30 * DAY_MS);
  const applied = store.apply(
    event({
      eventId: 'ev-old',
      kind: 'user_accepted',
      at: iso(START + 30 * DAY_MS),
      strengthBefore: before,
      strengthAfter: before + PASS_GAIN,
    }),
  );

  assert.equal(applied.applied, true);
  assert.ok(Math.abs(applied.record.value - (before + PASS_GAIN)) < 1e-12);
  // 同一时刻读取等于存储值；再往后才继续衰减。
  assert.ok(Math.abs(store.valueAt(SKILL_ID, VERSION, clock.now()) - applied.record.value) < 1e-12);
  assert.ok(store.valueAt(SKILL_ID, VERSION, clock.now() + DAY_MS) < applied.record.value);
});

test('apply: the first event always starts from the initial value regardless of the clock', () => {
  const clock = mutableClock(START + 90 * DAY_MS);
  const store = new StrengthStore(clock);
  const applied = store.apply(
    event({
      eventId: 'ev-backdated',
      kind: 'user_accepted',
      at: iso(START),
      strengthBefore: INITIAL_STRENGTH,
      strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
    }),
  );

  assert.equal(applied.applied, true);
  assert.equal(applied.record.value, INITIAL_STRENGTH + PASS_GAIN);
});

test('decay: value halves after one half-life and keeps falling', () => {
  const clock = mutableClock(START);
  const store = new StrengthStore(clock);
  store.apply(
    event({
      eventId: 'ev-1',
      kind: 'replay_assertion_passed',
      strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
    }),
  );
  const stored = INITIAL_STRENGTH + PASS_GAIN;

  const atHalf = store.valueAt(SKILL_ID, VERSION, START + DECAY_HALF_LIFE_MS);
  const atTwo = store.valueAt(SKILL_ID, VERSION, START + 2 * DECAY_HALF_LIFE_MS);

  assert.ok(Math.abs(atHalf - stored / 2) < 1e-12, `half-life value ${atHalf}`);
  assert.ok(Math.abs(atTwo - stored / 4) < 1e-12, `two half-lives value ${atTwo}`);
  assert.ok(atTwo < atHalf);
  assert.equal(decayFactor(0), 1);
  assert.equal(decayFactor(-DAY_MS), 1);
});

test('decay: pinned records never decay, and pinning stops further decay', () => {
  const clock = mutableClock(START);
  const store = new StrengthStore(clock);
  store.apply(
    event({
      eventId: 'ev-1',
      kind: 'replay_assertion_passed',
      strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
    }),
  );
  const pinnedValue = store.valueAt(SKILL_ID, VERSION, START + 10 * DAY_MS);

  store.apply(
    event({
      eventId: 'ev-pin',
      kind: 'pinned',
      at: iso(START + 10 * DAY_MS),
      strengthBefore: pinnedValue,
      strengthAfter: pinnedValue,
      pinnedAfter: true,
    }),
  );

  assert.equal(store.read(SKILL_ID, VERSION).pinned, true);
  assert.equal(store.valueAt(SKILL_ID, VERSION, START + 400 * DAY_MS), pinnedValue);
  assert.equal(store.snapshotNow(SKILL_ID, VERSION), pinnedValue);
});

test('decay: recordDecay is a no-op for a pinned skill', () => {
  const clock = mutableClock(START);
  const store = new StrengthStore(clock);
  store.apply(
    event({
      eventId: 'ev-pin',
      kind: 'pinned',
      strengthBefore: INITIAL_STRENGTH,
      strengthAfter: INITIAL_STRENGTH,
      pinnedAfter: true,
    }),
  );

  const result = store.recordDecay({
    skillId: SKILL_ID,
    skillVersion: VERSION,
    at: iso(START + 90 * DAY_MS),
    eventId: 'ev-decay',
  });

  assert.equal(result.applied, false);
  assert.equal(result.record.pinned, true);
  assert.equal(result.record.value, INITIAL_STRENGTH);
  assert.equal(store.hasEvent('ev-decay'), false);
});

test('decay: recordDecay is a no-op before any event, since there is no anchor', () => {
  const store = new StrengthStore(mutableClock(START));
  const result = store.recordDecay({
    skillId: SKILL_ID,
    skillVersion: VERSION,
    at: iso(START + DECAY_HALF_LIFE_MS),
    eventId: 'ev-decay',
  });

  assert.equal(result.applied, false);
  assert.equal(result.record.value, INITIAL_STRENGTH);
  assert.equal(store.hasEvent('ev-decay'), false);
});

test('decay: recordDecay persists the decayed value as an auditable event', () => {
  const clock = mutableClock(START);
  const store = new StrengthStore(clock);
  store.apply(
    event({
      eventId: 'ev-1',
      kind: 'replay_assertion_passed',
      at: iso(START),
      strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
    }),
  );
  const at = START + DECAY_HALF_LIFE_MS;
  const expected = (INITIAL_STRENGTH + PASS_GAIN) / 2;

  const result = store.recordDecay({
    skillId: SKILL_ID,
    skillVersion: VERSION,
    at: iso(at),
    eventId: 'ev-decay',
  });

  assert.equal(result.applied, true);
  assert.ok(Math.abs(result.record.value - expected) < 1e-12);
  assert.equal(result.record.lastEventAt, iso(at));
  assert.deepEqual(result.record.appliedEventIds, ['ev-1', 'ev-decay']);
});

test('versions are isolated: a new version starts from the initial value', () => {
  const clock = mutableClock(START);
  const store = new StrengthStore(clock);
  store.apply(
    event({
      eventId: 'ev-1',
      kind: 'replay_assertion_passed',
      strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
    }),
  );

  assert.equal(store.read(SKILL_ID, '2.0.0').value, INITIAL_STRENGTH);
  assert.ok(store.read(SKILL_ID, VERSION).value > INITIAL_STRENGTH);
});

test('replay: the stored value equals a from-scratch replay of the event chain', () => {
  const clock = mutableClock(START);
  const store = new StrengthStore(clock);
  const day1 = START;
  const day5 = START + 5 * DAY_MS;
  const day9 = START + 9 * DAY_MS;

  const first = store.apply(
    event({
      eventId: 'ev-1',
      kind: 'replay_assertion_passed',
      at: iso(day1),
      strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
    }),
  );
  const beforeSecond = strengthAt(first.record, day5);
  const second = store.apply(
    event({
      eventId: 'ev-2',
      kind: 'replay_failed',
      at: iso(day5),
      strengthBefore: beforeSecond,
      strengthAfter: beforeSecond * FAILURE_FACTOR,
    }),
  );
  const beforeThird = strengthAt(second.record, day9);
  const third = store.apply(
    event({
      eventId: 'ev-3',
      kind: 'user_accepted',
      at: iso(day9),
      strengthBefore: beforeThird,
      strengthAfter: beforeThird + PASS_GAIN,
    }),
  );

  const chain: StrengthEvent[] = [
    event({
      eventId: 'ev-1',
      kind: 'replay_assertion_passed',
      at: iso(day1),
      strengthAfter: INITIAL_STRENGTH + PASS_GAIN,
    }),
    event({
      eventId: 'ev-2',
      kind: 'replay_failed',
      at: iso(day5),
      strengthBefore: beforeSecond,
      strengthAfter: beforeSecond * FAILURE_FACTOR,
    }),
    event({
      eventId: 'ev-3',
      kind: 'user_accepted',
      at: iso(day9),
      strengthBefore: beforeThird,
      strengthAfter: beforeThird + PASS_GAIN,
    }),
  ];
  const steps = replayStrength(chain);

  assert.deepEqual(
    steps.map((step) => step.eventId),
    ['ev-1', 'ev-2', 'ev-3'],
  );
  for (const [index, step] of steps.entries()) {
    const source = chain[index];
    assert.ok(source !== undefined);
    assert.ok(Math.abs(step.before - source.strengthBefore) < 1e-12, `before of ${step.eventId}`);
    assert.ok(Math.abs(step.after - source.strengthAfter) < 1e-12, `after of ${step.eventId}`);
  }
  const last = steps[2];
  assert.ok(last !== undefined);
  assert.ok(Math.abs(third.record.value - last.after) < 1e-12);
  // 中间两次事件之间发生了衰减，所以最终值低于“不衰减直接相加”的 0.5 + 0.15 - ... 链。
  assert.ok(third.record.value < INITIAL_STRENGTH + 2 * PASS_GAIN);
});

test('replay: an empty chain keeps the initial value', () => {
  assert.deepEqual(replayStrength([]), []);
});

test('schema: pinned and unpinned events must match pinnedAfter', () => {
  assert.throws(() =>
    strengthEventSchema.parse({
      eventId: 'ev-x',
      skillId: SKILL_ID,
      skillVersion: VERSION,
      kind: 'pinned',
      strengthBefore: 0.5,
      strengthAfter: 0.5,
      pinnedAfter: false,
      at: iso(START),
    }),
  );
  assert.throws(() =>
    strengthEventSchema.parse({
      eventId: 'ev-y',
      skillId: SKILL_ID,
      skillVersion: VERSION,
      kind: 'unpinned',
      strengthBefore: 0.5,
      strengthAfter: 0.5,
      pinnedAfter: true,
      at: iso(START),
    }),
  );
});
