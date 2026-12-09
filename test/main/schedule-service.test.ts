import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { envFingerprintSchema } from '../../src/contracts/device.js';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type { Workflow } from '../../src/contracts/workflow.js';
import { workflowSchema } from '../../src/contracts/workflow.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import type {
  GuiRunExecutor,
  GuiRunExecutorResult,
  GuiRuntimeConfig,
} from '../../src/main/services/real-service.js';
import { loadGuiRuntimeConfig, RealGuiService } from '../../src/main/services/real-service.js';

/**
 * GUI 调度接线（LY-13）：真实列表、持久化、到点触发、dangerous 拒绝与运行锁冲突。
 * 执行器是替身；调度核心与存储都是真实实现。
 */

const GAME_PROFILE = path.resolve('docs/g0-evidence/game-profile.json');
const BUDGET = { maxSteps: 3, maxDurationMs: 60_000, maxTokens: 50_000 };
const PIXEL = {
  kind: 'pixel' as const,
  mode: 'point' as const,
  color: '#ffffff',
  region: { x: 0, y: 0, width: 1, height: 1 },
  point: { x: 0.5, y: 0.5 },
};

type MutableClock = { now(): number; advance(ms: number): void };

function mutableClock(start: number): MutableClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

const SINK: EventSink = { runEvent: () => undefined, capabilityEvent: () => undefined };

async function tempDataRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'lingyi-schedule-'));
}

async function configOf(dataRoot: string): Promise<GuiRuntimeConfig> {
  await writeFile(
    path.join(dataRoot, 'gui-runtime.json'),
    JSON.stringify(
      {
        executable: 'C:/mock/mock-game.exe',
        gameProfilePath: GAME_PROFILE,
        goalAssertions: [PIXEL],
        budget: BUDGET,
      },
      null,
      2,
    ),
    'utf8',
  );
  return loadGuiRuntimeConfig(dataRoot);
}

async function fingerprint() {
  const raw = await readFile('test/fixtures/golden/v1/env.json', 'utf8');
  return envFingerprintSchema.parse(JSON.parse(raw));
}

const doneExecutor: GuiRunExecutor = async (args) => {
  args.events.emit({
    runId: args.runId,
    stepId: '',
    state: 'Idle',
    timestamp: new Date(1_700_000_000_000).toISOString(),
    type: 'run.started',
    mode: 'explore',
    budgetPolicy: args.budget,
    envFingerprint: await fingerprint(),
  });
  args.events.emit({
    runId: args.runId,
    stepId: '',
    state: 'Done',
    timestamp: new Date(1_700_000_001_000).toISOString(),
    type: 'run.ended',
    terminal: 'Done',
  });
  return {
    result: {
      runId: args.runId,
      terminal: 'Done',
      modelCalls: 1,
      steps: 1,
      budget: { stepsUsed: 1, durationMs: 1000, tokensUsed: 10, costUsed: null },
      ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
      pendingSideEffects: [],
    },
    tracePath: `traces/${args.runId}/trace.jsonl`,
  };
};

function dangerousWorkflow(): Workflow {
  return workflowSchema.parse({
    schemaVersion: 1,
    id: 'wf-danger',
    version: '1.0.0',
    name: '危险流程',
    compatibility: {
      platform: 'windows',
      gameProfileRef: { id: 'mock-game', version: '1.0.0', contentHash: 'b'.repeat(64) },
      windowMode: ['windowed'],
      referenceClientArea: { width: 1280, height: 720 },
      aspectRatio: '16:9',
      dpi: 96,
      locale: 'zh-CN',
      screenshotSpace: { width: 1280, height: 720 },
    },
    params: [],
    steps: [
      {
        stepId: 's1',
        name: '删除存档',
        action: { kind: 'checkpoint', label: 'before-danger' },
        preconditions: [],
        postconditions: [],
        ledgerWrites: [],
        timeoutMs: 1000,
        maxRetries: 0,
        backoff: { baseMs: 500, factor: 2, maxMs: 8000 },
        sideEffect: 'dangerous',
        unattendedAllowed: false,
        onFailure: 'stop',
      },
    ],
    entryAssertions: [PIXEL],
    goalAssertions: [PIXEL],
    progressFields: ['screen.settings_open'],
    noProgressWindowSteps: 5,
  });
}

const REF = { id: 'wf-danger', version: '1.0.0', contentHash: 'c'.repeat(64) };

test('调度：创建后列表可见、JSON 落盘，重建服务后仍在', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const first = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    assert.deepEqual(await first.listSchedules(), []);

    const summary = await first.createSchedule({
      name: '每日委托',
      cron: '0 9 * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '完成每日委托',
    });
    assert.equal(summary.name, '每日委托');
    assert.equal(summary.enabled, true);
    assert.ok(summary.nextRunAt);

    const listed = await first.listSchedules();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.scheduleId, summary.scheduleId);

    const raw = JSON.parse(await readFile(path.join(dataRoot, 'schedules.json'), 'utf8')) as {
      schedules: { scheduleId: string; goalText: string }[];
    };
    assert.equal(raw.schedules[0]?.scheduleId, summary.scheduleId);
    assert.equal(raw.schedules[0]?.goalText, '完成每日委托');
    await first.dispose();

    const second = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    const reopened = await second.listSchedules();
    assert.deepEqual(reopened, listed);
    await second.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：并发创建不丢任务（多窗口同时写同一文件）', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const service = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    const [first, second] = await Promise.all([
      service.createSchedule({
        name: '并发 A',
        cron: '0 9 * * *',
        timeZone: 'Asia/Hong_Kong',
        goalText: 'A',
      }),
      service.createSchedule({
        name: '并发 B',
        cron: '0 10 * * *',
        timeZone: 'Asia/Hong_Kong',
        goalText: 'B',
      }),
    ]);
    assert.notEqual(first.scheduleId, second.scheduleId);
    const listed = await service.listSchedules();
    assert.deepEqual(
      listed.map((entry) => entry.scheduleId).sort(),
      [first.scheduleId, second.scheduleId].sort(),
    );
    const raw = JSON.parse(await readFile(path.join(dataRoot, 'schedules.json'), 'utf8')) as {
      schedules: { scheduleId: string }[];
    };
    assert.equal(raw.schedules.length, 2);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：含 dangerous 步骤的 Workflow 拒绝创建，不写文件', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await configOf(dataRoot);
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock: mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0)),
      resolveWorkflow: async () => dangerousWorkflow(),
    });

    await assert.rejects(
      () =>
        service.createSchedule({
          name: '危险任务',
          cron: '0 9 * * *',
          timeZone: 'Asia/Hong_Kong',
          goalText: '删除存档',
          workflowRef: REF,
        }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.AUTHORIZATION_REQUIRED);
        assert.equal(error.detail, 'dangerous_step_unconfirmed');
        return true;
      },
    );
    assert.deepEqual(await service.listSchedules(), []);
    await assert.rejects(() => readFile(path.join(dataRoot, 'schedules.json'), 'utf8'), /ENOENT/);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：到点触发走 goal:submit 同一路径，历史与会话落盘', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      executor: doneExecutor,
    });

    const created = await service.createSchedule({
      name: '每分钟',
      cron: '* * * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '检查每日委托',
    });
    clock.advance(61_000);
    await service.tickSchedules();
    await service.waitForIdle();

    const [listed] = await service.listSchedules();
    assert.equal(listed?.scheduleId, created.scheduleId);
    assert.equal(listed?.lastResult, 'succeeded');
    assert.notEqual(listed?.nextRunAt, created.nextRunAt);

    const history = (await readFile(path.join(dataRoot, 'schedule-history.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { scheduleId: string; outcome: string });
    assert.equal(history.at(-1)?.scheduleId, created.scheduleId);
    assert.equal(history.at(-1)?.outcome, 'succeeded');

    const sessions = await service.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.title, '检查每日委托');
    assert.equal(sessions[0]?.lastRun?.terminal, 'Done');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：手动运行占用锁时触发被拒绝并留 blocked 历史', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const hanging: GuiRunExecutor = (args) => {
      const aborted = Promise.withResolvers<GuiRunExecutorResult>();
      args.signal.addEventListener('abort', () => {
        aborted.resolve({
          result: {
            runId: args.runId,
            terminal: 'Aborted',
            reason: 'user_stop',
            modelCalls: 0,
            steps: 0,
            budget: { stepsUsed: 0, durationMs: 1, tokensUsed: 0, costUsed: null },
            ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
            pendingSideEffects: [],
          },
          tracePath: `traces/${args.runId}/trace.jsonl`,
        });
      });
      return aborted.promise;
    };
    const service = new RealGuiService({
      sink: SINK,
      dataRoot,
      runtimeConfig: config,
      clock,
      executor: hanging,
    });

    const created = await service.createSchedule({
      name: '每分钟',
      cron: '* * * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '检查每日委托',
    });
    clock.advance(61_000);

    const manual = await service.submitGoal({ text: '手动运行', mode: 'explore', budget: BUDGET });
    assert.equal(manual.accepted, true);
    await service.tickSchedules();

    const history = (await readFile(path.join(dataRoot, 'schedule-history.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { scheduleId: string; outcome: string; errorCode?: string },
      );
    const blocked = history.find((entry) => entry.scheduleId === created.scheduleId);
    assert.equal(blocked?.outcome, 'blocked');
    assert.equal(blocked?.errorCode, ERROR.RUN_ALREADY_ACTIVE);

    assert.ok(manual.runId);
    await service.stopRun({ runId: manual.runId });
    await service.waitForIdle();
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('调度：取消后列表为空，重建服务也不会恢复', async () => {
  const dataRoot = await tempDataRoot();
  const clock = mutableClock(Date.UTC(2026, 11, 9, 1, 0, 0));
  try {
    const config = await configOf(dataRoot);
    const service = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    const created = await service.createSchedule({
      name: '待取消',
      cron: '0 9 * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: '取消我',
    });
    assert.equal(await service.cancelSchedule({ scheduleId: created.scheduleId }), null);
    assert.deepEqual(await service.listSchedules(), []);
    await assert.rejects(
      () => service.cancelSchedule({ scheduleId: created.scheduleId }),
      (error: unknown) =>
        error instanceof LingyiError && error.code === ERROR.CONTRACT_PARAM_INVALID,
    );
    await service.dispose();

    const second = new RealGuiService({ sink: SINK, dataRoot, runtimeConfig: config, clock });
    assert.deepEqual(await second.listSchedules(), []);
    await second.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
