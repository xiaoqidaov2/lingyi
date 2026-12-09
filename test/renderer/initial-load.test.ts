import assert from 'node:assert/strict';
import test from 'node:test';
import type { InvokeChannelName, ScheduleSummary } from '../../src/contracts/ipc.js';
import {
  type InitialBridge,
  type InitialEnvelope,
  loadInitialState,
} from '../../src/renderer/state/initial-load.js';

/**
 * 首屏加载的回归：没有会话时也必须读取右栏快照（定时任务/能力/活动）。
 * 旧实现先 `if (first === undefined) return`，导致空会话启动后右栏一直空。
 */

const SCHEDULE: ScheduleSummary = {
  scheduleId: 'sch-1',
  name: '每日委托',
  enabled: true,
  nextRunAt: '2026-12-10T01:00:00.000Z',
};

function bridgeRecorder(calls: string[], schedules: readonly ScheduleSummary[]): InitialBridge {
  return {
    async invoke<C extends InvokeChannelName>(
      channel: C,
      _payload: unknown,
    ): Promise<InitialEnvelope> {
      calls.push(channel);
      switch (channel) {
        case 'lingyi:session:list':
          return { ok: true, data: [] };
        case 'lingyi:schedule:list':
          return { ok: true, data: [...schedules] };
        case 'lingyi:activity:today':
          return {
            ok: true,
            data: {
              runs: 0,
              succeeded: 0,
              failed: 0,
              stopped: 0,
              modelCalls: 0,
              tokens: 0,
              costUsd: null,
            },
          };
        case 'lingyi:budget:get':
          return {
            ok: true,
            data: {
              policy: { maxSteps: 1, maxDurationMs: 1000, maxTokens: 100 },
              snapshot: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
            },
          };
        case 'lingyi:capability:get':
          return { ok: true, data: {} };
        default:
          return { ok: false, code: 'unexpected', message: channel };
      }
    },
  };
}

test('会话为空时仍加载调度列表与右栏快照', async () => {
  const calls: string[] = [];
  const loaded = await loadInitialState(bridgeRecorder(calls, [SCHEDULE]));
  assert.ok(loaded !== undefined);
  assert.deepEqual(loaded.sessions, []);
  assert.equal(loaded.sessionView, undefined);
  assert.deepEqual(loaded.snapshot.schedules, [SCHEDULE]);
  assert.equal(loaded.scheduleError, undefined);
  assert.ok(calls.includes('lingyi:schedule:list'));
  assert.ok(calls.includes('lingyi:capability:get'));
  assert.ok(calls.includes('lingyi:activity:today'));
});

test('调度列表失败时保留错误消息，不伪造空成功', async () => {
  const calls: string[] = [];
  const base = bridgeRecorder(calls, []);
  const failing: InitialBridge = {
    invoke<C extends InvokeChannelName>(channel: C, payload: unknown): Promise<InitialEnvelope> {
      if (channel === 'lingyi:schedule:list') {
        return Promise.resolve({ ok: false, code: 'STORE_READ_FAILED', message: '坏文件' });
      }
      return base.invoke(channel, payload);
    },
  };
  const loaded = await loadInitialState(failing);
  assert.ok(loaded !== undefined);
  assert.equal(loaded.scheduleError, '坏文件');
  assert.deepEqual(loaded.snapshot.schedules, []);
});
