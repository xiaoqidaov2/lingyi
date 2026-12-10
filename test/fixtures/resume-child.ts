import process from 'node:process';
import type { RunCheckpoint, RunEvent } from '../../src/contracts/run.js';
import { type LoopDependencies, type LoopResume, runLoop } from '../../src/core/loop/loop.js';
import { FileCheckpointStore } from '../../src/core/trace/checkpoint.js';
import { resumeRun } from '../../src/core/trace/resume.js';
import { FileTraceSink } from '../../src/core/trace/trace-sink.js';
import {
  doneAction,
  FakeModel,
  makeFrame,
  makeHarness,
  makeObserver,
  makeRequest,
  tapAction,
} from '../loop/fixtures.js';
import { FakeAssertions, ManualClock } from '../trace/fixtures.js';

/**
 * 集成测试子进程（Issue #40）：真实 FileTraceSink + FileCheckpointStore，设备与模型是
 * 测试端口。`crash` 在第 2 步的 checkpoint 提交后立刻 `process.exit(23)`，模拟进程
 * 被杀；`resume` 在新进程里读 checkpoint、走恢复门，再续跑同一 runId。
 */

const [, , mode, root] = process.argv;

async function main(): Promise<void> {
  if (mode === undefined || root === undefined) {
    console.error('usage: resume-child <crash|resume> <data-root>');
    process.exit(2);
  }

  const runId = 'run-40';
  const clock = new ManualClock(1_000);
  const model = new FakeModel(
    mode === 'crash'
      ? [
          { kind: 'action', action: tapAction(0.2, 0.2) },
          { kind: 'action', action: tapAction(0.3, 0.3) },
          { kind: 'action', action: tapAction(0.4, 0.4) },
          { kind: 'action', action: doneAction() },
        ]
      : [
          { kind: 'action', action: tapAction(0.4, 0.4) },
          { kind: 'action', action: doneAction() },
        ],
  );
  const harness = makeHarness({
    clock,
    assertionsPass: (assertions) =>
      assertions.every((item) =>
        'templateId' in item && item.templateId === 'goal'
          ? model.calls >= 2
          : item.kind === 'template',
      ),
  });
  const trace = await FileTraceSink.open(`${root}/traces/${runId}/trace.jsonl`);
  const store = new FileCheckpointStore(root);

  const crashingStore =
    mode === 'crash'
      ? {
          async write(checkpoint: RunCheckpoint): Promise<void> {
            await store.write(checkpoint);
            if (checkpoint.traceSeq === 2) {
              console.log(JSON.stringify({ event: 'crash', traceSeq: checkpoint.traceSeq }));
              process.exit(23);
            }
          },
        }
      : store;

  const signal = new AbortController().signal;
  let resume: LoopResume | undefined;
  if (mode === 'resume') {
    const checkpoint = await store.read(runId);
    if (checkpoint === null) throw new Error('checkpoint missing');
    const gate = await resumeRun({
      checkpoint,
      entryAssertions: [],
      clock,
      capture: async () => makeFrame(99),
      assertions: new FakeAssertions(true),
      assertionTimeoutMs: 1_000,
      signal,
    });
    resume = { checkpoint, budgetStartedAt: gate.budgetStartedAt };
  }

  const events: RunEvent[] = [];
  const result = await runLoop(
    {
      ports: {
        ...harness.ports,
        trace,
        checkpoints: crashingStore,
        events: {
          emit: (event) => {
            events.push(event);
            harness.ports.events.emit(event);
          },
        },
      },
      model,
      device: harness.device,
      observer: makeObserver() as unknown as LoopDependencies['observer'],
    },
    makeRequest({ sessionId: 'session-40' }),
    {
      signal,
      runId,
      modelTimeoutMs: 5_000,
      assertionTimeoutMs: 1_000,
      ...(resume === undefined ? {} : { resume }),
    },
  );

  console.log(
    JSON.stringify({
      mode,
      terminal: result.terminal,
      steps: result.steps,
      modelCalls: result.modelCalls,
      resumedFrom: result.resumedFrom,
      dispatched: events
        .filter((event) => event.type === 'action.dispatched')
        .map((event) => event.stepId),
      clicks: harness.device.clicks.length,
      budget: result.budget,
    }),
  );
}

main().catch((error: unknown) => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
  console.log(
    JSON.stringify({
      event: 'error',
      code: code ?? null,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exit(1);
});
