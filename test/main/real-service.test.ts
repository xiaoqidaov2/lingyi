import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PolicyAuthorizationGate } from '../../src/app/authorization.js';
import type { CliPorts, CompositionResult, RecognitionSummary } from '../../src/cli/composition.js';
import type {
  DeviceCapabilities,
  WindowFilter,
  WindowSummary,
} from '../../src/contracts/device.js';
import { envFingerprintSchema } from '../../src/contracts/device.js';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type { HostPort } from '../../src/contracts/host.js';
import type { RunEventBatch } from '../../src/contracts/ipc.js';
import type { ModelPort } from '../../src/contracts/model.js';
import type { RecognitionRequest, RecognitionResult } from '../../src/contracts/recognition.js';
import type {
  PendingSideEffect,
  RunEvent,
  RunProgress,
  RunState,
} from '../../src/contracts/run.js';
import type { Workflow, WorkflowRef } from '../../src/contracts/workflow.js';
import type { Clock, EventSink as LoopEventSink, ProbeOutcome } from '../../src/core/loop/ports.js';
import { MemoryProbeCacheStore } from '../../src/core/probe/cache.js';
import { AssetStore } from '../../src/core/store/asset-store.js';
import { CandidateStore } from '../../src/core/store/candidate-store.js';
import { MockDevice } from '../../src/device/mock/mock-device.js';
import { createRouter } from '../../src/main/ipc/router.js';
import { createGuiService } from '../../src/main/services/create-service.js';
import { demoCandidateView } from '../../src/main/services/demo-fixtures.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import type { EventSink } from '../../src/main/services/gui-service.js';
import {
  createGuiRunExecutor,
  type GuiRunExecutor,
  type GuiRunExecutorArgs,
  type GuiRunExecutorResult,
  type GuiRuntimeConfig,
  loadGuiRuntimeConfig,
  RealGuiService,
} from '../../src/main/services/real-service.js';
import { RunEventBroker } from '../../src/main/services/run-broker.js';
import { clickStep, labelAssertion, makeWorkflow } from '../workflow/support.js';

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

/** 让出一轮事件循环（不等待墙钟时间）：给测试线程机会设置暂停/纠正请求。 */
async function nextTurn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  await promise;
}

async function envFingerprint() {
  const raw = await readFile('test/fixtures/golden/v1/env.json', 'utf8');
  return envFingerprintSchema.parse(JSON.parse(raw));
}

/** 测试替身的最小进度投影：与服务层消费的 `RunProgress` 契约一致。 */
function liveProgress(
  args: GuiRunExecutorArgs,
  state: RunState,
  fingerprint: RunProgress['envFingerprint'],
  pendingSideEffects: PendingSideEffect[] = [],
): RunProgress {
  return {
    schemaVersion: 1,
    runId: args.runId,
    sessionId: args.sessionId,
    mode: 'explore',
    gameProfileRef: args.config.gameProfileRef,
    startedAt: new Date(args.clock.now()).toISOString(),
    state,
    stepId: 'S07',
    modelCalls: 0,
    steps: { total: 0, succeeded: 0, failed: 0, interrupted: 0, skipped: 0 },
    budget: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
    envFingerprint: fingerprint,
    pendingSideEffects,
  };
}

async function tempDataRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'lingyi-gui-'));
}

function runtimeFile(dataRoot: string, extra: Record<string, unknown> = {}): Promise<void> {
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
        ...extra,
      },
      null,
      2,
    ),
    'utf8',
  );
}

async function loadedConfig(
  dataRoot: string,
  extra: Record<string, unknown> = {},
): Promise<GuiRuntimeConfig> {
  await runtimeFile(dataRoot, extra);
  return loadGuiRuntimeConfig(dataRoot);
}

const READY_MAA: RecognitionSummary = {
  choice: 'maa',
  templatesDir: 'C:/tpl',
  templateIds: [],
  ocrModelDir: 'C:/models/ocr',
  ocrReady: true,
};

/** 假端口：只满足执行器用到的部分（device 取消、模型档案、识别摘要、close）。 */
function fakeCliPorts(recognition: RecognitionSummary): {
  readonly ports: CliPorts;
  readonly closeCount: () => number;
} {
  let closed = 0;
  const ports = {
    ports: {
      device: { cancel: () => undefined, dispose: async () => undefined },
      model: { profile: { id: 'fake-model' } },
    },
    model: {
      endpointId: '(fake)',
      modelId: '(fake)',
      imageInput: false,
      contextWindowTokens: 1,
      offered: [],
    },
    recognizer: recognition.choice,
    recognition,
    close: async () => {
      closed += 1;
    },
  } as unknown as CliPorts;
  return { ports, closeCount: () => closed };
}

function doneOutcome(runId: string): CompositionResult {
  return {
    result: {
      runId,
      terminal: 'Done',
      modelCalls: 1,
      steps: 1,
      budget: { stepsUsed: 1, durationMs: 20, tokensUsed: 7, costUsed: null },
      ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
      pendingSideEffects: [],
    },
    tracePath: `traces/${runId}/trace.jsonl`,
  } as unknown as CompositionResult;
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

test('控制通道：暂停→快照 paused→恢复→纠正→中断→停止', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const fingerprint = await envFingerprint();
    const captured: Captured = { batches: [], capability: [] };
    const ready = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const correctionSeen = Promise.withResolvers<string | undefined>();
    const interrupted = Promise.withResolvers<void>();
    const at = new Date(1_700_000_000_000).toISOString();

    const abortedResult = (args: GuiRunExecutorArgs): GuiRunExecutorResult => ({
      result: {
        runId: args.runId,
        terminal: 'Aborted',
        reason: 'user_stop',
        modelCalls: 0,
        steps: 1,
        budget: { stepsUsed: 1, durationMs: 1000, tokensUsed: 0, costUsed: null },
        ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
        pendingSideEffects: [],
      },
      tracePath: `traces/${args.runId}/trace.jsonl`,
    });

    const executor: GuiRunExecutor = async (args) => {
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Idle',
        timestamp: at,
        type: 'run.started',
        mode: 'explore',
        budgetPolicy: args.budget,
        envFingerprint: fingerprint,
      });
      args.events.emit(runStateEvent(args.runId, 'Observing', 'Deciding'));
      args.control.bind(
        { inputSent: () => false, waiting: () => true, sideEffect: () => 'readOnly' },
        () => interrupted.resolve(),
      );
      args.control.publish(liveProgress(args, 'Observing', fingerprint));
      ready.resolve();

      while (!args.control.pauseRequested() && !args.signal.aborted) await nextTurn();
      if (args.signal.aborted) return abortedResult(args);
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Paused',
        timestamp: at,
        type: 'run.state',
        from: 'Deciding',
        to: 'Paused',
        reason: 'pause',
      });
      args.control.publish(liveProgress(args, 'Paused', fingerprint));
      paused.resolve();
      try {
        await args.control.whenResumed(args.signal);
      } catch {
        return abortedResult(args);
      }
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Observing',
        timestamp: at,
        type: 'run.state',
        from: 'Paused',
        to: 'Observing',
        reason: 'resume',
      });
      args.control.publish(liveProgress(args, 'Observing', fingerprint));
      resumed.resolve();

      while (args.control.pendingCorrection() === undefined && !args.signal.aborted)
        await nextTurn();
      if (args.signal.aborted) return abortedResult(args);
      correctionSeen.resolve(args.control.consumeCorrection()?.text);
      while (!args.signal.aborted) await nextTurn();
      return abortedResult(args);
    };

    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });
    const acceptance = await service.submitGoal({
      text: '暂停走查',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await ready.promise;

    // 运行中快照：无终态、事件水位与最近事件来自代理，状态取事件流。
    const running = await service.runSnapshot({ runId });
    assert.equal(running.report.terminal, undefined);
    assert.equal('terminal' in running.report, false);
    assert.equal(running.report.state, 'Deciding');
    assert.ok(running.lastSeq >= 2);
    assert.ok(running.recent.length >= 2);
    assert.deepEqual(running.pendingSideEffects, []);

    await service.pauseRun({ runId });
    await paused.promise;
    const pausedSnapshot = await service.runSnapshot({ runId });
    assert.equal(pausedSnapshot.report.state, 'Paused');
    const reopened = await service.openSession({ sessionId: acceptance.sessionId });
    assert.equal(reopened.activeRun?.report.state, 'Paused');

    const resumeReceipt = await service.resumeRun({ runId });
    assert.deepEqual(resumeReceipt, { resumed: true, pendingSideEffects: [] });
    await resumed.promise;

    const correction = await service.correctRun({ runId, text: '先打开设置' });
    assert.deepEqual(correction, {
      accepted: true,
      boundary: 'before_input',
      effectAt: 'next_decision',
    });
    assert.equal(await correctionSeen.promise, '先打开设置');

    const boundary = await service.interruptStep({ runId });
    assert.equal(boundary, 'wait_ended');
    await interrupted.promise;

    const stopReceipt = await service.stopRun({ runId });
    assert.equal(stopReceipt.boundary, 'before_input');
    await service.waitForIdle();
    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Aborted');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('控制通道：待确认副作用阻断恢复（RUN_RESUME_BLOCKED）', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const fingerprint = await envFingerprint();
    const ready = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const cleared = Promise.withResolvers<void>();
    const clearApplied = Promise.withResolvers<void>();
    const at = new Date(1_700_000_000_000).toISOString();
    const pending: PendingSideEffect = {
      stepId: 'S12',
      actionDigest: 'digest-s12',
      sideEffect: 'dangerous',
      status: 'possibly_executed',
      confirmation: 'pending',
      recordedAt: at,
    };

    const executor: GuiRunExecutor = async (args) => {
      args.events.emit({
        runId: args.runId,
        stepId: '',
        state: 'Idle',
        timestamp: at,
        type: 'run.started',
        mode: 'explore',
        budgetPolicy: args.budget,
        envFingerprint: fingerprint,
      });
      args.control.publish(liveProgress(args, 'Observing', fingerprint));
      ready.resolve();
      while (!args.control.pauseRequested() && !args.signal.aborted) await nextTurn();
      args.control.publish(liveProgress(args, 'Paused', fingerprint, [pending]));
      paused.resolve();
      await cleared.promise;
      args.control.publish(liveProgress(args, 'Paused', fingerprint));
      clearApplied.resolve();
      await args.control.whenResumed(args.signal);
      while (!args.signal.aborted) await nextTurn();
      return {
        result: {
          runId: args.runId,
          terminal: 'Aborted',
          reason: 'user_stop',
          modelCalls: 0,
          steps: 0,
          budget: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
          ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
          pendingSideEffects: [],
        },
        tracePath: `traces/${args.runId}/trace.jsonl`,
      };
    };

    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });
    const acceptance = await service.submitGoal({
      text: '副作用阻断',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await ready.promise;
    await service.pauseRun({ runId });
    await paused.promise;

    await assert.rejects(
      () => service.resumeRun({ runId }),
      (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.RUN_RESUME_BLOCKED);
        assert.match(error.detail ?? '', /S12/);
        return true;
      },
    );

    cleared.resolve();
    await clearApplied.promise;
    const receipt = await service.resumeRun({ runId });
    assert.deepEqual(receipt, { resumed: true, pendingSideEffects: [] });
    await service.stopRun({ runId });
    await service.waitForIdle();
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('控制通道：没有活跃运行时报明确错误，不回退演示数据', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const executor: GuiRunExecutor = async (args) => ({
      result: {
        runId: args.runId,
        terminal: 'Done',
        modelCalls: 0,
        steps: 0,
        budget: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
        ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
        pendingSideEffects: [],
      },
      tracePath: `traces/${args.runId}/trace.jsonl`,
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });

    for (const call of [
      () => service.correctRun({ runId: 'run-missing', text: '纠正' }),
      () => service.pauseRun({ runId: 'run-missing' }),
      () => service.resumeRun({ runId: 'run-missing' }),
      () => service.interruptStep({ runId: 'run-missing' }),
    ]) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
        return true;
      });
    }

    const acceptance = await service.submitGoal({
      text: '很快结束',
      mode: 'explore',
      budget: BUDGET,
    });
    const runId = acceptance.runId;
    assert.ok(runId);
    await service.waitForIdle();
    for (const call of [
      () => service.correctRun({ runId, text: '太晚了' }),
      () => service.pauseRun({ runId }),
      () => service.resumeRun({ runId }),
      () => service.interruptStep({ runId }),
    ]) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof LingyiError);
        assert.equal(error.code, ERROR.RUN_TRANSITION_INVALID);
        return true;
      });
    }
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('候选审查：get/edit/reject 走审查库并落盘审计', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const candidate = demoCandidateView.candidate;
    assert.equal(candidate.candidateType, 'workflow');
    if (candidate.candidateType !== 'workflow') return;
    const store = new CandidateStore(dataRoot, { clock: { now: () => 1_700_000_000_000 } });
    await store.save(candidate, {
      actor: 'test:compiler',
      at: new Date(1_700_000_000_000).toISOString(),
    });

    const executor: GuiRunExecutor = async (args) => ({
      result: {
        runId: args.runId,
        terminal: 'Done',
        modelCalls: 0,
        steps: 0,
        budget: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
        ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
        pendingSideEffects: [],
      },
      tracePath: `traces/${args.runId}/trace.jsonl`,
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    const view = await service.getCandidate({ candidateId: candidate.candidateId });
    assert.equal(view.candidate.candidateId, candidate.candidateId);
    assert.ok(view.publishBlockers.length > 0, '验证通过率不足时必须带发布阻塞项');
    assert.ok(
      view.evidence.every((entry) => entry.available === false),
      '不存在的帧不可声称可用',
    );

    const edited = await service.editCandidate({
      candidateId: candidate.candidateId,
      edits: [{ op: 'replace', path: '/steps/0/timeoutMs', value: 12_000 }],
    });
    assert.notEqual(edited.candidateId, candidate.candidateId);
    const child = await store.get(edited.candidateId);
    assert.equal(child.parentCandidateId, candidate.candidateId);
    assert.equal(child.status, 'draft');
    const firstStep = child.proposed.steps[0];
    assert.equal(firstStep?.timeoutMs, 12_000);

    await service.rejectCandidate({ candidateId: candidate.candidateId, reason: '参数不合规' });
    const rejected = await store.get(candidate.candidateId);
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.review?.reason, '参数不合规');
    const audit = await store.audit(candidate.candidateId);
    assert.deepEqual(
      audit.map((entry) => entry.action),
      ['created', 'edited', 'rejected'],
    );

    const acceptance = await service.submitGoal({
      text: '候选会话',
      mode: 'explore',
      budget: BUDGET,
    });
    await service.waitForIdle();
    const session = await service.openSession({ sessionId: acceptance.sessionId });
    assert.ok(
      session.candidates.some((entry) => entry.candidate.candidateId === candidate.candidateId),
      '会话重开时审查库候选必须出现在候选卡数据里',
    );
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
        assert.equal(error.detail, 'unwired');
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

test('listWindows 用运行配置的档案标注并优先排序，忽略渲染层的占位引用', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const seenFilters: WindowFilter[] = [];
    class TwoWindows {
      capabilities(): DeviceCapabilities {
        throw new LingyiError(ERROR.DEVICE_MAA_LOAD_FAILED, 'not needed here');
      }
      async listWindows(filter: WindowFilter): Promise<WindowSummary[]> {
        seenFilters.push(filter);
        return [
          {
            hwndHex: '0x2',
            pid: 22,
            title: 'notepad',
            className: 'Notepad',
            processName: 'notepad.exe',
            clientArea: { width: 800, height: 600 },
            dpi: 96,
            minimized: false,
          },
          {
            hwndHex: '0x1',
            pid: 11,
            title: 'game',
            className: 'Engine',
            processName: 'SlayTheSpire2.exe',
            clientArea: { width: 1922, height: 1080 },
            dpi: 96,
            minimized: false,
          },
        ];
      }
      async bind(): Promise<never> {
        throw new Error('unused');
      }
      async probeInput(): Promise<never> {
        throw new Error('unused');
      }
      cancel(): void {}
      async dispose(): Promise<void> {}
    }

    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      device: new TwoWindows(),
    });
    const listed = await service.listWindows({
      gameProfileRef: { id: 'gui-runtime', version: '0.0.0', contentHash: '0'.repeat(64) },
    });
    assert.deepEqual(
      listed.map((window) => [window.title, window.matchesProfile]),
      [
        ['game', true],
        ['notepad', false],
      ],
    );
    assert.equal(seenFilters[0]?.gameProfileRef.contentHash, config.gameProfileRef.contentHash);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('执行器：gui-runtime.json 缺省 recognizer=maa，运行结束 close 端口', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    // 红检：旧实现把 recognizer 写死为 none，配置里也没有这个字段。
    assert.equal(config.recognizer, 'maa');
    const seen: string[] = [];
    const fake = fakeCliPorts(READY_MAA);
    const executor = createGuiRunExecutor({
      createPorts: async (options) => {
        seen.push(options.recognizer ?? '(unset)');
        return fake.ports;
      },
      run: async (params) => doneOutcome(params.config.runId ?? 'run-fake'),
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    await service.submitGoal({ text: '打开设置', mode: 'explore', budget: BUDGET });
    await service.waitForIdle();

    assert.deepEqual(seen, ['maa']);
    assert.equal(fake.closeCount(), 1);
    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Done');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('执行器：显式 recognizer=none 透传到 createCliPorts', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot, { recognizer: 'none' });
    const seen: string[] = [];
    const fake = fakeCliPorts({
      choice: 'none',
      templatesDir: null,
      templateIds: [],
      ocrModelDir: null,
      ocrReady: false,
    });
    const executor = createGuiRunExecutor({
      createPorts: async (options) => {
        seen.push(options.recognizer ?? '(unset)');
        return fake.ports;
      },
      run: async (params) => doneOutcome(params.config.runId ?? 'run-fake'),
    });
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });

    await service.submitGoal({ text: '像素断言', mode: 'explore', budget: BUDGET });
    await service.waitForIdle();

    assert.deepEqual(seen, ['none']);
    assert.equal(fake.closeCount(), 1);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('gui-runtime.json: 非法 recognizer 报 CONTRACT_PARAM_INVALID 并指明字段', async () => {
  const dataRoot = await tempDataRoot();
  try {
    await runtimeFile(dataRoot, { recognizer: 'auto' });
    await assert.rejects(
      () => loadGuiRuntimeConfig(dataRoot),
      (error: unknown) =>
        error instanceof LingyiError &&
        error.code === ERROR.CONTRACT_PARAM_INVALID &&
        error.message.includes('recognizer'),
    );
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('执行器：OCR 模型缺失 → 运行失败（DEVICE_RECOGNITION_MODEL_MISSING），不降级且 close', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const missing: RecognitionSummary = {
      choice: 'maa',
      templatesDir: 'C:/tpl',
      templateIds: [],
      ocrModelDir: 'C:/models/ocr',
      ocrReady: false,
      ocrUnavailableDetail: 'ocr_model_missing',
      ocrUnavailableMessage:
        'OCR model files missing in C:/models/ocr: det.onnx, rec.onnx, keys.txt',
    };
    let runs = 0;
    const fake = fakeCliPorts(missing);
    const captured: Captured = { batches: [], capability: [] };
    const executor = createGuiRunExecutor({
      createPorts: async () => fake.ports,
      run: async () => {
        runs += 1;
        return doneOutcome('run-should-not-run');
      },
    });
    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock: { now: () => 1_700_000_000_000 },
    });

    const acceptance = await service.submitGoal({
      text: '打开设置',
      mode: 'explore',
      budget: BUDGET,
    });
    assert.ok(acceptance.runId);
    await service.waitForIdle();

    // 没有「识别不可用但运行成功」的路径：循环根本没启动。
    assert.equal(runs, 0);
    assert.equal(fake.closeCount(), 1);
    const sessions = await service.listSessions();
    assert.equal(sessions[0]?.lastRun?.terminal, 'Failed');

    await service.subscribeRun({ runId: acceptance.runId, fromSeq: 0 });
    const events = captured.batches.flatMap((batch) => batch.events.map((entry) => entry.event));
    const ended = events.find((event) => event.type === 'run.ended');
    assert.ok(ended !== undefined && ended.type === 'run.ended');
    assert.equal(ended.errorCode, ERROR.DEVICE_RECOGNITION_MODEL_MISSING);
    assert.match(ended.reason ?? '', /OCR 模型缺失：C:\/models\/ocr/);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------------------- rerun */

/** 复跑用的真实端口替身：Mock 设备 + 只按点击次数放行 goal 的模板识别。 */
function rerunCliPorts(args: {
  clock: Clock;
  events: LoopEventSink;
  mock: MockDevice;
  fingerprint: RunProgress['envFingerprint'];
}): CliPorts {
  const outcome: ProbeOutcome = {
    inputMode: 'post_message',
    captureMode: 'frame_pool',
    cacheHit: false,
    evidenceRefs: [],
    envFingerprint: args.fingerprint,
    clientArea: { width: 400, height: 300 },
  };
  const recognizer = {
    recognize: async (request: RecognitionRequest): Promise<RecognitionResult> => {
      if (request.kind === 'template') {
        const clicks = args.mock.callsLog.filter((call) => call.method === 'click').length;
        const hit = request.templateId !== 'goal' || clicks >= 2;
        return { kind: 'template', hit, score: hit ? 1 : 0 };
      }
      if (request.kind === 'ocr') return { kind: 'ocr', hit: false, candidates: [] };
      if (request.kind === 'feature') return { kind: 'feature', hit: false, count: 0 };
      return { kind: 'color', hit: false, score: 0 };
    },
  };
  return {
    ports: {
      device: args.mock,
      host: {
        launch: async () => {
          throw new Error('a rerun reuses the open window');
        },
      } as unknown as HostPort,
      model: { profile: { id: 'rerun-test-model' } } as unknown as ModelPort,
      recognizer,
      authorization: new PolicyAuthorizationGate({ unattended: true }),
      probeCache: new MemoryProbeCacheStore(),
      clock: args.clock,
      events: args.events,
      createProbe: async () => ({ run: async () => outcome }),
    },
    model: {
      endpointId: '(none)',
      modelId: '(none)',
      imageInput: false,
      contextWindowTokens: 1,
      offered: [],
    },
    recognizer: 'maa',
    recognition: READY_MAA,
    close: async () => undefined,
  };
}

/** 保存并发布一个 Workflow，返回契约要求的引用（含内容哈希）。 */
async function publishedWorkflow(
  dataRoot: string,
): Promise<{ workflow: Workflow; workflowRef: WorkflowRef }> {
  const workflow = makeWorkflow({
    steps: [clickStep('open-panel'), clickStep('press-start')],
    goalAssertions: [labelAssertion('goal')],
  });
  const store = new AssetStore(dataRoot);
  const saved = await store.save({
    id: workflow.id,
    version: workflow.version,
    kind: 'workflow',
    files: [{ path: 'workflow.json', data: `${JSON.stringify(workflow)}\n` }],
  });
  await store.publish(saved.assetId, saved.version);
  return {
    workflow,
    workflowRef: {
      id: saved.assetId,
      version: saved.version,
      contentHash: saved.contentHash,
    },
  };
}

test('rerun：GUI 提交已发布 Workflow 经真实组合根跑到 Done，modelCalls=0，报告 mode=rerun', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const clock = { now: () => 1_700_000_000_000 };
    const fingerprint = await envFingerprint();
    const { workflowRef } = await publishedWorkflow(dataRoot);
    const mock = new MockDevice({ clock: clock.now, acceptedModes: ['post_message'] });
    const captured: Captured = { batches: [], capability: [] };
    const executor = createGuiRunExecutor({
      createPorts: async (options) =>
        rerunCliPorts({ clock: options.clock, events: options.events, mock, fingerprint }),
    });
    const service = new RealGuiService({
      sink: sinkOf(captured),
      dataRoot,
      runtimeConfig: config,
      executor,
      clock,
    });

    // workflowRef 缺失是契约错误：这里先证明合法请求能受理。
    const acceptance = await service.submitGoal({
      text: '复跑已发布流程',
      mode: 'rerun',
      workflowRef,
    });
    assert.equal(acceptance.accepted, true);
    assert.ok(acceptance.runId);
    await service.waitForIdle();

    const view = await service.openSession({ sessionId: acceptance.sessionId });
    assert.equal(view.session.mode, 'rerun');
    assert.equal(view.runs[0]?.terminal, 'Done');

    const snapshot = await service.runSnapshot({ runId: acceptance.runId });
    assert.equal(snapshot.report.mode, 'rerun');
    assert.equal(snapshot.report.terminal, 'Done');
    assert.equal(snapshot.report.modelCalls, 0);
    assert.equal(snapshot.report.steps.total, 2);

    await service.subscribeRun({ runId: acceptance.runId, fromSeq: 0 });
    const events = captured.batches.flatMap((batch) => batch.events.map((entry) => entry.event));
    const decisions = events.filter((event) => event.type === 'decision.ready');
    assert.equal(decisions.length, 2);
    assert.ok(
      decisions.every((event) => event.type === 'decision.ready' && event.source === 'workflow'),
      'a rerun decides from the workflow, never the model',
    );

    const lines = (await readFile(snapshot.report.traceRef.path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; step?: { action?: { kind?: string } } });
    assert.equal(lines.filter((line) => line.type === 'modelCall').length, 0);
    const traceSteps = lines.filter((line) => line.type === 'step');
    assert.equal(traceSteps.length, 2);
    assert.ok(traceSteps.every((line) => line.step?.action?.kind === 'tap'));
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('rerun：workflowRef 缺失由 IPC 契约拒绝', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const executor: GuiRunExecutor = async () => {
      throw new Error('must not run');
    };
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });
    const router = createRouter({ service, register: () => undefined, log: () => undefined });
    const envelope = (await router.dispatch('lingyi:goal:submit', {
      requestId: 'req-1',
      payload: { text: '缺少引用', mode: 'rerun' },
    })) as { ok: boolean; code?: string };
    assert.equal(envelope.ok, false);
    assert.equal(envelope.code, ERROR.IPC_PAYLOAD_INVALID);
    assert.deepEqual(await service.listSessions(), []);
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('rerun：未发布、版本不符与哈希不符都在受理前显式报错', async () => {
  const dataRoot = await tempDataRoot();
  try {
    const config = await loadedConfig(dataRoot);
    const workflow = makeWorkflow({ steps: [clickStep('only')] });
    const store = new AssetStore(dataRoot);
    const saved = await store.save({
      id: workflow.id,
      version: workflow.version,
      kind: 'workflow',
      files: [{ path: 'workflow.json', data: `${JSON.stringify(workflow)}\n` }],
    });
    const executor: GuiRunExecutor = async () => {
      throw new Error('must not run');
    };
    const service = new RealGuiService({
      sink: sinkOf({ batches: [], capability: [] }),
      dataRoot,
      runtimeConfig: config,
      executor,
    });
    const rejectsWith = (code: string) => (error: unknown) => {
      assert.ok(error instanceof LingyiError);
      assert.equal(error.code, code);
      return true;
    };

    // 已保存但未发布：CURRENT 指针不存在。
    await assert.rejects(
      () =>
        service.submitGoal({
          text: '未发布',
          mode: 'rerun',
          workflowRef: {
            id: saved.assetId,
            version: saved.version,
            contentHash: saved.contentHash,
          },
        }),
      rejectsWith(ERROR.STORE_VERSION_NOT_FOUND),
    );

    await store.publish(saved.assetId, saved.version);
    await assert.rejects(
      () =>
        service.submitGoal({
          text: '版本不符',
          mode: 'rerun',
          workflowRef: { id: saved.assetId, version: '9.9.9', contentHash: saved.contentHash },
        }),
      rejectsWith(ERROR.STORE_VERSION_NOT_FOUND),
    );
    await assert.rejects(
      () =>
        service.submitGoal({
          text: '哈希不符',
          mode: 'rerun',
          workflowRef: { id: saved.assetId, version: saved.version, contentHash: 'f'.repeat(64) },
        }),
      rejectsWith(ERROR.STORE_CHECKSUM_MISMATCH),
    );

    assert.deepEqual(await service.listSessions(), [], 'no phantom session may be recorded');
    await service.dispose();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
