import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import { ScheduleStore } from '../../src/main/services/schedule-store.js';

/** 调度存储（TRD §9.7）：原子写、缺省空列表、损坏文件不覆盖。 */

const RECORD = {
  scheduleId: 'sch-1',
  name: '每日委托',
  cron: '0 9 * * *',
  timeZone: 'Asia/Hong_Kong',
  goalText: '完成每日委托',
  createdAt: '2026-12-09T00:00:00.000Z',
};

test('ScheduleStore：缺省为空，保存后可重建', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lingyi-schedules-'));
  try {
    const file = path.join(root, 'schedules.json');
    const store = new ScheduleStore(file);
    assert.deepEqual(await store.load(), []);

    await store.save([RECORD], '2026-12-09T00:00:01.000Z');
    const reopened = new ScheduleStore(file);
    assert.deepEqual(await reopened.load(), [RECORD]);

    const raw = JSON.parse(await readFile(file, 'utf8')) as { schemaVersion: number };
    assert.equal(raw.schemaVersion, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ScheduleStore：坏 JSON / 不合规记录直接拒绝，不覆盖原文件', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lingyi-schedules-'));
  try {
    const file = path.join(root, 'schedules.json');
    await writeFile(file, '{ not json', 'utf8');
    const store = new ScheduleStore(file);
    await assert.rejects(
      () => store.load(),
      (error: unknown) =>
        error instanceof LingyiError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
    );
    assert.equal(await readFile(file, 'utf8'), '{ not json');

    await writeFile(
      file,
      JSON.stringify({ schemaVersion: 1, updatedAt: '2026-12-09T00:00:00.000Z', schedules: [{}] }),
      'utf8',
    );
    await assert.rejects(
      () => new ScheduleStore(file).load(),
      (error: unknown) =>
        error instanceof LingyiError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
