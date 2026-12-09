import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR } from '../../src/contracts/errors.js';
import type {
  FileReadResult,
  HostPort,
  LaunchResult,
  ListDirResult,
  ShellResult,
} from '../../src/contracts/host.js';
import type { AgentAction } from '../../src/contracts/model.js';
import { type LoopDependencies, type LoopRunOptions, runLoop } from '../../src/core/loop/loop.js';
import {
  eventsOfType,
  FakeClock,
  FakeDevice,
  FakeModel,
  type Harness,
  type HarnessOptions,
  makeHarness,
  makeRequest,
} from './fixtures.js';

/**
 * 通用执行层的 Loop 接线测试（TRD §4.4、§5.13）：护栏预检、host 动作 dispatch、
 * 以及「游戏窗口还不存在时也能启动程序」。执行器本身由 host-actions.test.ts 覆盖。
 */

class FakeHost implements HostPort {
  readonly launchCalls: { executable: string; args?: readonly string[] }[] = [];
  readonly shellCalls: { command: string }[] = [];
  readonly readCalls: { path: string }[] = [];

  async launch(args: {
    executable: string;
    args?: readonly string[];
    cwd?: string;
  }): Promise<LaunchResult> {
    this.launchCalls.push({
      executable: args.executable,
      ...(args.args === undefined ? {} : { args: args.args }),
    });
    return { pid: 4321, executable: args.executable };
  }

  async runShell(args: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
  }): Promise<ShellResult> {
    this.shellCalls.push({ command: args.command });
    return {
      exitCode: 0,
      stdout: 'lingyi\\user',
      stderr: '',
      truncated: false,
      durationMs: 3,
      timedOut: false,
    };
  }

  async readFile(args: { path: string; maxBytes?: number }): Promise<FileReadResult> {
    this.readCalls.push({ path: args.path });
    return { content: 'config-body', bytes: 11, truncated: false };
  }

  async writeFile(): Promise<void> {}

  async listDir(): Promise<ListDirResult> {
    return { entries: [], truncated: false };
  }

  async osClick(): Promise<void> {}

  async osKey(): Promise<void> {}

  async clipboardRead(): Promise<string> {
    return '';
  }

  async clipboardWrite(): Promise<void> {}
}

const passGoal: HarnessOptions['assertionsPass'] = (assertions) =>
  assertions.every((item) => 'templateId' in item && item.templateId === 'goal');

function deps(
  harness: Harness,
  model: FakeModel,
  host: HostPort | undefined,
  allowedRoots: readonly string[] | undefined,
): LoopDependencies {
  return {
    ports: harness.ports,
    model,
    device: harness.device,
    observer: {
      read: async () => ({
        anchors: [],
        ocr: [],
        ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
        ledgerDiff: [],
      }),
    },
    ...(host === undefined ? {} : { host }),
    ...(allowedRoots === undefined ? {} : { hostPolicy: { allowedRoots } }),
  };
}

async function run(harness: Harness, model: FakeModel, host: HostPort, roots: readonly string[]) {
  const controller = new AbortController();
  const options: LoopRunOptions = { signal: controller.signal };
  return runLoop(deps(harness, model, host, roots), makeRequest(), options);
}

function actionStep(action: AgentAction) {
  return { kind: 'action' as const, action };
}

test('launchApp dispatches while no game window exists', async () => {
  const device = new FakeDevice(new FakeClock(), { window: { windowExists: false } });
  const harness = makeHarness({ device, assertionsPass: passGoal });
  const host = new FakeHost();
  const launch: AgentAction = {
    kind: 'launchApp',
    executable: 'C:\\Games\\Lingyi\\game.exe',
    args: ['-launch'],
    sideEffect: 'reversible',
    reason: 'open the game',
  };
  const model = new FakeModel([actionStep(launch)]);
  const result = await run(harness, model, host, []);

  assert.equal(result.terminal, 'Done');
  assert.deepEqual(host.launchCalls, [
    { executable: 'C:\\Games\\Lingyi\\game.exe', args: ['-launch'] },
  ]);
  const dispatched = eventsOfType(harness.recorded.events, 'action.dispatched');
  assert.equal(dispatched.length, 1);
  // 启动程序默认需要逐次授权（TRD §5.13）。
  assert.equal(harness.recorded.authRequests.length, 1);
  assert.equal(harness.recorded.authRequests[0]?.sideEffect, 'reversible');
});

test('a readFile outside every allowed root is rejected before dispatch', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const read: AgentAction = {
    kind: 'readFile',
    path: 'C:\\Windows\\win.ini',
    sideEffect: 'readOnly',
    reason: 'read a config',
  };
  const model = new FakeModel([actionStep(read)]);
  const result = await run(harness, model, host, ['C:\\AllowedRoot']);

  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.check, 'path_fence');
  assert.equal(rejected[0]?.code, ERROR.DEVICE_PATH_ESCAPE);
  assert.equal(rejected[0]?.detail, 'out_of_root');
  assert.equal(host.readCalls.length, 0, 'rejected file action must never reach the host');
  assert.equal(result.terminal, 'Done');
});

test('a readFile inside an allowed root reaches the host port', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const read: AgentAction = {
    kind: 'readFile',
    path: 'C:\\AllowedRoot\\config.ini',
    sideEffect: 'readOnly',
    reason: 'read a config',
  };
  const model = new FakeModel([actionStep(read)]);
  await run(harness, model, host, ['C:\\AllowedRoot']);

  assert.deepEqual(host.readCalls, [{ path: 'C:\\AllowedRoot\\config.ini' }]);
  assert.equal(harness.recorded.authRequests.length, 0, 'readFile is readOnly');
});

test('a shell command matching a destructive pattern is refused before dispatch', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const shutdown: AgentAction = {
    kind: 'shell',
    command: 'shutdown /s /t 0',
    sideEffect: 'dangerous',
    reason: 'power off',
  };
  const model = new FakeModel([actionStep(shutdown)]);
  await run(harness, model, host, []);

  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected[0]?.check, 'command_policy');
  assert.equal(rejected[0]?.code, ERROR.DEVICE_COMMAND_REFUSED);
  assert.equal(rejected[0]?.detail, 'destructive_pattern');
  assert.equal(host.shellCalls.length, 0);
});

test('shell dispatches through the host port after authorization and records its output', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const whoami: AgentAction = {
    kind: 'shell',
    command: 'whoami',
    sideEffect: 'dangerous',
    reason: 'check the user',
  };
  const model = new FakeModel([actionStep(whoami)]);
  await run(harness, model, host, []);

  assert.deepEqual(host.shellCalls, [{ command: 'whoami' }]);
  assert.equal(harness.recorded.authRequests.length, 1);
  assert.equal(harness.recorded.traceSteps.length, 1);
  assert.equal(harness.recorded.traceSteps[0]?.status, 'success');
});

test('a host action is rejected when the run has no host port wired', async () => {
  const harness = makeHarness({ assertionsPass: passGoal });
  const host = new FakeHost();
  const read: AgentAction = {
    kind: 'readFile',
    path: 'C:\\AllowedRoot\\config.ini',
    sideEffect: 'readOnly',
    reason: 'read a config',
  };
  const model = new FakeModel([actionStep(read)]);
  const controller = new AbortController();
  const options: LoopRunOptions = { signal: controller.signal };
  const result = await runLoop(
    deps(harness, model, undefined, ['C:\\AllowedRoot']),
    makeRequest(),
    options,
  );

  const rejected = eventsOfType(harness.recorded.events, 'guard.rejected');
  assert.equal(rejected[0]?.check, 'tool_whitelist');
  assert.equal(rejected[0]?.code, ERROR.MODEL_TOOL_NOT_ALLOWED);
  assert.equal(host.readCalls.length, 0);
  assert.equal(result.terminal, 'Done');
});
