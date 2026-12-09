import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DeviceCapabilities, WindowSummary } from '../../src/contracts/device.js';
import { envFingerprintSchema } from '../../src/contracts/device.js';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type { RunEventBatch } from '../../src/contracts/ipc.js';
import type { RunEvent } from '../../src/contracts/run.js';
import { createGuiService } from '../../src/main/services/create-service.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import {
  type GuiRunExecutor,
  type GuiRunExecutorResult,
  type GuiRuntimeConfig,
  loadGuiRuntimeConfig,
  RealGuiService,
} from '../../src/main/services/real-service.js';
import { RunEventBroker } from '../../src/main/services/run-broker.js';

/**
 * 真实 GUI 服务（Issue #27）：服务选择、事件合批/重放、会话持久化、停止边界、
 * 未接线显式报错。运行执行器用替身，避免测试依赖真实设备与模型；真实
 * `runComposition` 路径由 `test/cli/composition.test.ts` 覆盖。
 */

const GAME_PROFILE = path.resolve('docs/g0-evidence/game-profile.json');
const BUDGET = { maxSteps: 3, maxDurationMs: 60_000, maxTokens: 50_000 };

type Captured = { batches: RunEventBatch[]; capability: unknown[] };

function sinkOf(captured: Captured): EventSink {
  return {
    runEvent(batch) {
      captured.batches.push(batch);
    },
    capabilityEvent(event) {
      captured.capability.push(event);
    },
  };
}

function runStateEvent(
  runId: string,
  from: 'Observing' | 'Deciding',
  to: 'Deciding' | 'Guarding',
): RunEvent {
  return {
    runId,
    stepId: '',
    state: to,
    timestamp: new Date(1_700_000_000_000).toISOString(),
    type: 'run.state',
    from,
    to,
    reason: 'test transition',
  };
}

async function envFingerprint() {
  const raw = await readFile('test/fixtures/golden/v1/env.json', 'utf8');
  return envFingerprintSchema.parse(JSON.parse(raw));
}

async function tempDataRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'lingyi-gui-'));
}

function runtimeFile(dataRoot: string): Promise<void> {
  return writeFile(
    path.join(dataRoot, 'gui-runtime.json'),
    JSON.stringify(
      {
        executable: 'C:/mock/mock-game.exe',
        gameProfilePath: GAME_PROFILE,
        goalAssertions: [
          {
            kind: 'pixel',
            mode: 'point',
            color: '#ffffff',
            region: { x: 0, y: 0, width: 1, height: 1 },
            point: { x: 0.5, y: 0.5 },
          },
        ],
        budget: BUDGET,
      },
      null,
      2,
    ),
    'utf8',
  );
}

async function loadedConfig(dataRoot: string): Promise<GuiRuntimeConfig> {
  await runtimeFile(dataRoot);
  return loadGuiRuntimeConfig(dataRoot);
}

test('broker: 编号连续、合批推送，并按 fromSeq 重放', () => {
  const captured: Captured = { batches: [], capability: [] };
  const broker = new RunEventBroker({
    sink: sinkOf(captured),
    now: () => 1_700_000_000_000,
    maxBatch: 2,
    batchMs: 1_000,
  });
  broker.createRun('run-1');

  assert.equal(broker.emit(runStateEvent('run-1', 'Observing', 'Deciding')), true);
  assert.equal(broker.emit(runStateEvent('run-1', 'Deciding', 'Guarding')), true);
  assert.equal(broker.emit(runStateEvent('run-1', 'Observing', 'Deciding')), true);
  assert.equal(broker.lastSeq('run-1'), 3);

  // 未订阅时不推送；订阅后从 0 重放三批（maxBatch=2）。
  assert.equal(captured.batches.length, 0);
  broker.subscribe('run-1', 0);
  assert.equal(captured.batches.length, 2);
  assert.deepEqual(
    captured.batches.flatMap((batch) => batch.events.map((entry) => entry.seq)),
    [1, 2, 3],
  );

  // 已消费到 3：再次订阅不重放。
  const before = captured.batches.length;
  broker.subscribe('run-1', 3);
  assert.equal(captured.batches.length, before);
  broker.dispose();
});

test('broker: 不合规事件被丢弃且不占 seq', () => {
  const captured: Captured = { batches: [], capability: [] };
  const broker = new RunEventBroker({
    sink: sinkOf(captured),
    now: () => 0,
    log: () => undefined,
  });
  broker.createRun('run-1');
  const invalid = { runId: 'run-1', type: 'run.state' } as unknown as RunEvent;
  assert.equal(broker.emit(invalid), false);
  assert.equal(broker.lastSeq('run-1'), 0);
  broker.dispose();
});

test('服务选择：--demo 走 DemoGuiService，默认走 RealGuiService', () => {
  const captured: Captured = { batches: [], capability: [] };
  const sink = sinkOf(captured);
  assert.ok(
    createGuiService({ demo: true, sink, dataRoot: 'C:/tmp/demo' }) instanceof DemoGuiService,
  );
  assert.ok(
    createGuiService({ demo: false, sink, dataRoot: 'C:/tmp/real' }) instanceof RealGuiService,
  );
});

test('真实服务：提交目标 → 运行 → 会话/报告落盘，事件可重放', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const captured: Captured = { batches: [], capability: [] };
    const fingerprint = await envFingerprint();
    const done = Promise.withResolvers<void>();

    const executor: GuiRunExecutor = async (args) => {
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Idle',
        timestamp: new Date(1_700_000_000_000).toISOString(),
        type: 'run.started',
        mode: 'explore',
        budgetPolicy: args.budget,
        envFingerprint: fingerprint,
      });
      args.events.emit(runStateEvent(args.runId, 'Observing', 'Deciding'));
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Done',
        timestamp: new Date(1_700_000_001_000).toISOString(),
        type: 'run.ended',
        terminal: 'Done',
      });
      done.resolve();
      return {
        result: {
          runId: args.runId,
          terminal: 'Done',
          modelCalls: 1,
          steps: 2,
          budget: { stepsUsed: 2, durationMs: 1000, tokensUsed: 42, costUsed: null },
          ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
          pendingSideEffects: [],
        },
        tracePath: `traces/${args.runId}/trace.jsonl`,
      };
    };

    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    assert.deepEqual(await service.listSessions(), []);
    const acceptance = await service.submitGoal({
      text: '打开设置',
      mode: 'explore',
      budget: BUDGET,
    });
    assert.equal(acceptance.accepted, true);
    assert.ok(acceptance.runId);

    await done.promise;
    await service.waitForIdle();

    const sessions = await service.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.title, '打开设置');

    const view = await service.openSession({ sessionId: acceptance.sessionId });
    const kinds = view.items.map((item) => item.kind);
    assert.deepEqual(kinds, ['user_goal', 'card', 'agent_conclusion']);
    assert.equal(view.runs[0]?.terminal, 'Done');
    assert.equal(view.session.lastRun?.terminal, 'Done');

    // 运行期间没有订阅者：订阅时从 0 重放；再次订阅同样从 0 重放。
    const subscription = await service.subscribeRun({ runId: acceptance.runId, fromSeq: 0 });
    assert.equal(subscription.lastSeq, 3);
    assert.deepEqual(
      captured.batches.flatMap((batch) => batch.events.map((entry) => entry.seq)),
      [1, 2, 3],
    );
    await service.subscribeRun({ runId: acceptance.runId, fromSeq: 0 });
    assert.deepEqual(
      captured.batches.flatMap((batch) => batch.events.map((entry) => entry.seq)),
      [1, 2, 3, 1, 2, 3],
    );

    const snapshot = await service.runSnapshot({ runId: acceptance.runId });
    assert.equal(snapshot.report.terminal, 'Done');
    assert.equal(snapshot.report.modelCalls, 1);
    assert.equal(snapshot.report.traceRef.path, `traces/${acceptance.runId}/trace.jsonl`);

    const activity = await service.todayActivity();
    assert.equal(activity.runs, 1);
    assert.equal(activity.succeeded, 1);
    assert.equal(activity.tokens, 42);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('真实服务：停止在未发输入时返回 before_input，重复停止幂等', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const executor: GuiRunExecutor = async (args) => {
      const aborted = Promise.withResolvers<GuiRunExecutorResult>();
      args.signal.addEventListener('abort', () => {
        aborted.resolve({
          result: {
            runId: args.runId,
            terminal: 'Aborted',
            reason: 'user_stop',
            modelCalls: 0,
            steps: 0,
            budget: { stepsUsed: 0, durationMs: 10, tokensUsed: 0, costUsed: null },
            ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
            pendingSideEffects: [],
          },
          tracePath: `traces/${args.runId}/trace.jsonl`,
        });
      });
      return aborted.promise;
    };

    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });
    const acceptance = await service.submitGoal({
      text: '停止我',
      mode: 'explore',
      budget: BUDGET,
    });
    assert.ok(acceptance.runId);
    const first = await service.stopRun({ runId: acceptance.runId });
    // 立即第二次停止：运行可能还没收尾，必须返回同一个时间戳/边界。
    const second = await service.stopRun({ runId: acceptance.runId });
    assert.deepEqual(second, first);
    await service.waitForIdle();
    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Aborted');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('执行器启动前失败：仍发一条真实的 run.ended，会话记录失败', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const captured: Captured = { batches: [], capability: [] };
    const executor: GuiRunExecutor = async () => {
      throw new LingyiError(ERROR.MODEL_AUTH_FAILED, 'model endpoint is not configured');
    };
    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
    });
    const acceptance = await service.submitGoal({
      text: '会失败',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await service.waitForIdle();

    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Failed');
    await service.subscribeRun({ runId, fromSeq: 0 });
    const events = captured.batches.flatMap((batch) => batch.events.map((entry) => entry.event));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, 'run.ended');
    if (events[0]?.type === 'run.ended') {
      assert.equal(events[0].terminal, 'Failed');
      assert.equal(events[0].errorCode, ERROR.MODEL_AUTH_FAILED);
    }
    await assert.rejects(() => service.runSnapshot({ runId }), /Trace/);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('未接线：纠正/暂停/恢复/中断显式失败，不回退演示数据', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
    });
    for (const call of [
      () => service.correctRun(),
      () => service.pauseRun(),
      () => service.resumeRun(),
      () => service.interruptStep(),
    ]) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.IPC_INTERNAL_ERROR);
        assert.equal(error.detail, 'unwired');
        assert.match(error.message, /未接线/);
        return true;
      });
    }
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('缺少 gui-runtime.json：提交目标报「未接线」，不返回假受理', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
    });
    await assert.rejects(
      () => service.submitGoal({ text: '没有配置', mode: 'explore', budget: BUDGET }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.match(error.message, /未接线/);
        return true;
      },
    );
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('capability:get 在原生依赖加载失败时返回 lastError，而不是假能力', async () => {
  class BrokenDevice {
    capabilities(): DeviceCapabilities {
      throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node');
    }
    async listWindows(): Promise<WindowSummary[]> {
      throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node');
    }
    async bind(): Promise<never> {
      throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node');
    }
    async probeInput(): Promise<never> {
      throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node');
    }
    cancel(): void {}
    async dispose(): Promise<void> {}
  }

  const service = new RealGuiService({
    sink: sinkOf({ batches: [], capability: [] }),
    dataRoot: 'C:/tmp/no-device',
    device: new BrokenDevice(),
  });
  const snapshot = await service.getCapability();
  assert.equal(snapshot.lastError?.code, ERROR.DEVICE_MAA_LOAD_FAILED);
  await service.dispose();
});
