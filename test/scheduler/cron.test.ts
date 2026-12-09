import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CronParseError,
  matchesCronMinute,
  nextCronOccurrence,
  parseCron,
} from '../../src/core/scheduler/cron.js';

/**
 * LY-13：五段式 cron 的解析正反例、IANA 时区与跨分/时/日/月边界。
 * 全部用显式时间戳，不读系统时钟，也不依赖运行环境的时区。
 */

const HKT = 'Asia/Hong_Kong';
const UTC = 'UTC';

test('parses wildcards, lists, ranges and steps', () => {
  const spec = parseCron('*/15 0-6/2 1,15 * 1-5');

  assert.deepEqual([...spec.minutes], [0, 15, 30, 45]);
  assert.deepEqual([...spec.hours], [0, 2, 4, 6]);
  assert.deepEqual([...spec.daysOfMonth], [1, 15]);
  assert.deepEqual([...spec.months], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual([...spec.daysOfWeek], [1, 2, 3, 4, 5]);
  assert.equal(spec.dayOfMonthRestricted, true);
  assert.equal(spec.dayOfWeekRestricted, true);
});

test('normalizes Sunday written as 7 to 0', () => {
  const spec = parseCron('0 0 * * 7');
  assert.deepEqual([...spec.daysOfWeek], [0]);
});

test('supports start/step as start-through-field-max', () => {
  const spec = parseCron('5/20 * * * *');
  assert.deepEqual([...spec.minutes], [5, 25, 45]);
});

test('rejects four fields, six fields and the @daily extension', () => {
  assert.throws(
    () => parseCron('* * * *'),
    (error: unknown) =>
      error instanceof CronParseError && /expected 5 fields.*got 4/.test(error.message),
  );
  assert.throws(
    () => parseCron('0 0 0 * * *'),
    (error: unknown) =>
      error instanceof CronParseError && /expected 5 fields.*got 6/.test(error.message),
  );
  assert.throws(
    () => parseCron('@daily'),
    (error: unknown) =>
      error instanceof CronParseError && /expected 5 fields.*got 1/.test(error.message),
  );
});

test('rejects out-of-range values, zero steps, bad ranges and names', () => {
  assert.throws(
    () => parseCron('60 * * * *'),
    (error: unknown) =>
      error instanceof CronParseError &&
      error.field === 'minute' &&
      /out of range 0-59/.test(error.message),
  );
  assert.throws(
    () => parseCron('*/0 * * * *'),
    (error: unknown) =>
      error instanceof CronParseError && /step must be at least 1/.test(error.message),
  );
  assert.throws(
    () => parseCron('5-1 * * * *'),
    (error: unknown) =>
      error instanceof CronParseError && /greater than its end/.test(error.message),
  );
  assert.throws(
    () => parseCron('0 0 * * 8'),
    (error: unknown) =>
      error instanceof CronParseError &&
      error.field === 'dayOfWeek' &&
      /out of range 0-7/.test(error.message),
  );
  assert.throws(
    () => parseCron('abc * * * *'),
    (error: unknown) =>
      error instanceof CronParseError && /must be a non-negative integer/.test(error.message),
  );
  assert.throws(
    () => parseCron('0 0 * * MON'),
    (error: unknown) =>
      error instanceof CronParseError && /must be a non-negative integer/.test(error.message),
  );
});

test('Asia/Hong_Kong: 09:00 local is 01:00 UTC and the next day at the same wall clock', () => {
  const spec = parseCron('0 9 * * *');
  const before = Date.UTC(2026, 11, 9, 0, 59, 0);

  assert.equal(nextCronOccurrence(spec, HKT, before), Date.UTC(2026, 11, 9, 1, 0, 0));
  assert.equal(
    nextCronOccurrence(spec, HKT, Date.UTC(2026, 11, 9, 1, 0, 0)),
    Date.UTC(2026, 11, 10, 1, 0, 0),
  );
});

test('UTC: 23:30 local rolls to the next day', () => {
  const spec = parseCron('30 23 * * *');

  assert.equal(
    nextCronOccurrence(spec, UTC, Date.UTC(2026, 11, 9, 23, 29, 0)),
    Date.UTC(2026, 11, 9, 23, 30, 0),
  );
  assert.equal(
    nextCronOccurrence(spec, UTC, Date.UTC(2026, 11, 9, 23, 30, 0)),
    Date.UTC(2026, 11, 10, 23, 30, 0),
  );
});

test('crosses minute, hour, day and month boundaries', () => {
  assert.equal(
    nextCronOccurrence(parseCron('*/10 * * * *'), UTC, Date.UTC(2026, 11, 9, 10, 1, 0)),
    Date.UTC(2026, 11, 9, 10, 10, 0),
  );
  assert.equal(
    nextCronOccurrence(parseCron('0 * * * *'), UTC, Date.UTC(2026, 11, 9, 10, 59, 0)),
    Date.UTC(2026, 11, 9, 11, 0, 0),
  );
  assert.equal(
    nextCronOccurrence(parseCron('0 0 * * *'), UTC, Date.UTC(2026, 11, 9, 23, 59, 0)),
    Date.UTC(2026, 11, 10, 0, 0, 0),
  );
  assert.equal(
    nextCronOccurrence(parseCron('0 0 1 * *'), UTC, Date.UTC(2026, 11, 31, 23, 59, 0)),
    Date.UTC(2027, 0, 1, 0, 0, 0),
  );
});

test('finds Sunday when the weekday field says 7', () => {
  assert.equal(
    nextCronOccurrence(parseCron('0 0 * * 7'), UTC, Date.UTC(2026, 11, 9, 12, 0, 0)),
    Date.UTC(2026, 11, 13, 0, 0, 0),
  );
});

test('reaches 29 February across non-leap years', () => {
  assert.equal(
    nextCronOccurrence(parseCron('0 0 29 2 *'), UTC, Date.UTC(2026, 0, 1, 0, 0, 0)),
    Date.UTC(2028, 1, 29, 0, 0, 0),
  );
});

test('day-of-month and day-of-week both restricted use POSIX OR', () => {
  const spec = parseCron('0 0 1 * 1');
  assert.equal(
    matchesCronMinute(spec, { minute: 0, hour: 0, date: 14, month: 12, weekday: 1 }),
    true,
    'a Monday matches even though it is not the first',
  );
  assert.equal(
    matchesCronMinute(spec, { minute: 0, hour: 0, date: 1, month: 12, weekday: 2 }),
    true,
    'the first matches even though it is not a Monday',
  );
  assert.equal(
    matchesCronMinute(spec, { minute: 0, hour: 0, date: 2, month: 12, weekday: 3 }),
    false,
  );
});

test('DST spring-forward skips a local time that does not exist', () => {
  const spec = parseCron('30 2 * * *');
  assert.equal(
    nextCronOccurrence(spec, 'America/New_York', Date.UTC(2026, 2, 7, 12, 0, 0)),
    Date.UTC(2026, 2, 9, 6, 30, 0),
    '08 March 2026 02:30 is inside the gap, so the next match is 09 March 02:30 EDT',
  );
});

test('DST fall-back returns both duplicated local times in order', () => {
  const spec = parseCron('30 1 * * *');
  assert.equal(
    nextCronOccurrence(spec, 'America/New_York', Date.UTC(2026, 10, 1, 4, 0, 0)),
    Date.UTC(2026, 10, 1, 5, 30, 0),
  );
  assert.equal(
    nextCronOccurrence(spec, 'America/New_York', Date.UTC(2026, 10, 1, 5, 30, 0)),
    Date.UTC(2026, 10, 1, 6, 30, 0),
  );
});

test('rejects an unknown IANA time zone instead of falling back to local time', () => {
  const spec = parseCron('0 0 * * *');
  assert.throws(
    () => nextCronOccurrence(spec, 'Mars/Olympus', Date.UTC(2026, 11, 9)),
    (error: unknown) =>
      error instanceof CronParseError && error.field === 'timeZone' && /IANA/.test(error.message),
  );
});

test('rejects an expression that can never match', () => {
  assert.throws(
    () => nextCronOccurrence(parseCron('0 0 30 2 *'), UTC, Date.UTC(2026, 0, 1)),
    (error: unknown) => error instanceof CronParseError && /never matches/.test(error.message),
  );
});
