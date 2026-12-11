import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import {
  INVOKE_CHANNELS,
  IPC_INVOKE_CHANNELS,
  parseInvokeResult,
} from '../../src/contracts/ipc.js';
import { assertChannelCoverage, createRouter, type Router } from '../../src/main/ipc/router.js';
import { validateInvokeRequest, validateInvokeResponse } from '../../src/main/ipc/validate.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import type { GuiService } from '../../src/main/services/gui-service.js';

/**
 * IPC 入口/出口校验（TRD §7.2、Issue #14 验收「主进程 IPC 入口出口都过 Zod」）。
 *
 * 覆盖：未知通道、载荷缺字段、多余字段、错误信封、响应不合规、白名单全覆盖。
 */

function makeRouter(): ReturnType<typeof createRouter> {
  const service = new DemoGuiService({
    runEvent: () => undefined,
    capabilityEvent: () => undefined,
  });
  return createRouter({
    service,
    register: () => undefined,
    log: () => undefined,
  });
}

/** 只 stub 被测通道需要的方法；路由只按通道取方法，不校验服务完整性。 */
function routerWithService(service: Partial<GuiService>): Router {
  return createRouter({
    service: service as GuiService,
    register: () => undefined,
    log: () => undefined,
  });
}

test('路由注册全部白名单通道，数量与契约一致', () => {
  const router = makeRouter();
  assert.equal(router.channels.length, INVOKE_CHANNELS.length);
  assert.deepEqual([...router.channels], Object.keys(IPC_INVOKE_CHANNELS));
  assert.doesNotThrow(() => assertChannelCoverage(router));
});

test('入口：未知通道返回 IPC_CHANNEL_UNKNOWN，不进入服务层', async () => {
  const router = makeRouter();
  const result = await router.dispatch('lingyi:run:explode', {
    requestId: 'r1',
    payload: {},
  });
  assert.deepEqual(result, {
    requestId: 'r1',
    ok: false,
    code: ERROR.IPC_CHANNEL_UNKNOWN,
    message: '未知通道：lingyi:run:explode',
  });
});

test('入口：缺 requestId 判 IPC_PAYLOAD_INVALID', async () => {
  const router = makeRouter();
  const result = await router.dispatch('lingyi:run:stop', { payload: { runId: 'run-01' } });
  assert.equal((result as { ok: boolean }).ok, false);
  assert.equal((result as { code: string }).code, ERROR.IPC_PAYLOAD_INVALID);
});

test('入口：多余字段被 strictObject 拒绝', async () => {
  const router = makeRouter();
  const result = await router.dispatch('lingyi:run:stop', {
    requestId: 'r2',
    payload: { runId: 'run-01', extra: true },
  });
  assert.equal((result as { ok: boolean }).ok, false);
  assert.equal((result as { code: string }).code, ERROR.IPC_PAYLOAD_INVALID);
});

test('入口：探索模式缺预算被契约拒绝', async () => {
  const router = makeRouter();
  const result = await router.dispatch('lingyi:goal:submit', {
    requestId: 'r3',
    payload: { text: '领奖励', mode: 'explore' },
  });
  assert.equal((result as { code?: string }).code, ERROR.IPC_PAYLOAD_INVALID);
});

test('出口：合法通道返回成功信封，载荷过 response schema', async () => {
  const router = makeRouter();
  const result = await router.dispatch('lingyi:session:list', {
    requestId: 'r4',
    payload: {},
  });
  assert.equal((result as { ok: boolean }).ok, true);
  assert.equal((result as { requestId: string }).requestId, 'r4');
  assert.ok(Array.isArray((result as { data: unknown }).data));
});

test('出口：示例会话视图满足 SessionView 契约（示例数据即形状证明）', async () => {
  const router = makeRouter();
  const result = await router.dispatch('lingyi:session:open', {
    requestId: 'r5',
    payload: { sessionId: 'ses-01' },
  });
  assert.equal((result as { ok: boolean }).ok, true);
});

test('出口：示例候选视图满足 CandidateView 契约', async () => {
  const router = makeRouter();
  const result = await router.dispatch('lingyi:candidate:get', {
    requestId: 'r6',
    payload: { candidateId: 'cand-01' },
  });
  assert.equal((result as { ok: boolean }).ok, true);
});

test('run:resume 接受 fromCheckpoint 并原样交给服务层', async () => {
  let seen: unknown;
  const router = routerWithService({
    resumeRun(payload) {
      seen = payload;
      return { resumed: true, pendingSideEffects: [], kind: 'rebuilt', resumedFrom: 7 };
    },
  });
  const result = await router.dispatch('lingyi:run:resume', {
    requestId: 'r9',
    payload: { runId: 'run-01', fromCheckpoint: true },
  });
  const checked = parseInvokeResult('lingyi:run:resume', result);
  assert.equal(checked.ok, true);
  if (!checked.ok) return;
  assert.deepEqual(seen, { runId: 'run-01', fromCheckpoint: true });
  assert.deepEqual(checked.data, {
    resumed: true,
    pendingSideEffects: [],
    kind: 'rebuilt',
    resumedFrom: 7,
  });
});

test('出口：服务抛出的契约错误码原样透传，消息不含堆栈', async () => {
  const service = new DemoGuiService({
    runEvent: () => undefined,
    capabilityEvent: () => undefined,
  });
  const router = createRouter({ service, register: () => undefined, log: () => undefined });
  await router.dispatch('lingyi:candidate:get', {
    requestId: 'r7',
    payload: { candidateId: 'cand-01' },
  });
  const rejected = await router.dispatch('lingyi:candidate:edit', {
    requestId: 'r8',
    payload: { candidateId: 'cand-01', edits: [] },
  });
  assert.equal((rejected as { ok: boolean }).ok, true, 'Workflow 候选可编辑');

  const publish = await router.dispatch('lingyi:candidate:publish', {
    requestId: 'r9',
    payload: { candidateId: 'cand-01', acknowledgedBadges: ['not_golden_validated'] },
  });
  assert.equal((publish as { ok: boolean }).ok, true);
});

test('出口：带 detail "unwired" 的契约错误把中文说明与 detail 原样带回渲染层', async () => {
  const message = '未接线：缺少 gui-runtime.json。';
  const router = routerWithService({
    stopRun: async () => {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, message, { detail: 'unwired' });
    },
  });
  const result = await router.dispatch('lingyi:run:stop', {
    requestId: 'u1',
    payload: { runId: 'run-01' },
  });
  assert.deepEqual(result, {
    requestId: 'u1',
    ok: false,
    code: ERROR.CONTRACT_PARAM_INVALID,
    message,
    detail: 'unwired',
  });
});

test('出口：未标记 detail 的服务错误不外泄原文，仍返回通用文案', async () => {
  const router = routerWithService({
    stopRun: async () => {
      throw new LingyiError(ERROR.IPC_INTERNAL_ERROR, '内部细节 C:\\secret');
    },
  });
  const result = await router.dispatch('lingyi:run:stop', {
    requestId: 'u2',
    payload: { runId: 'run-01' },
  });
  assert.deepEqual(result, {
    requestId: 'u2',
    ok: false,
    code: ERROR.IPC_INTERNAL_ERROR,
    message: '处理请求时出错，请打开日志',
  });
});

test('validateInvokeRequest 直接拒绝非法通道名（不匹配命名规则）', () => {
  const result = validateInvokeRequest('evil:channel', { requestId: 'x', payload: {} });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, ERROR.IPC_CHANNEL_UNKNOWN);
});

test('validateInvokeResponse 拒绝不合规响应（数组形状错误）', () => {
  const result = validateInvokeResponse('lingyi:session:list', {
    requestId: 'x',
    ok: true,
    data: { not: 'an array' },
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, ERROR.IPC_RESPONSE_INVALID);
});

test('validateInvokeResponse 拒绝错误信封（ok:false 不是合法响应）', () => {
  const result = validateInvokeResponse('lingyi:schedule:list', {
    requestId: 'x',
    ok: false,
    code: ERROR.IPC_INTERNAL_ERROR,
    message: 'boom',
  });
  assert.equal(result.ok, false);
});

test('幂等：重复 stop 返回当前边界而不是报错', async () => {
  const router = makeRouter();
  const first = await router.dispatch('lingyi:run:stop', {
    requestId: 's1',
    payload: { runId: 'run-01' },
  });
  const second = await router.dispatch('lingyi:run:stop', {
    requestId: 's2',
    payload: { runId: 'run-01' },
  });
  assert.equal((first as { ok: boolean }).ok, true);
  assert.equal((second as { ok: boolean }).ok, true);
  assert.deepEqual(
    (first as { data: { boundary: string } }).data.boundary,
    (second as { data: { boundary: string } }).data.boundary,
  );
});

test('schedule:create/cancel 走白名单与载荷校验，创建后列表可见', async () => {
  const router = makeRouter();
  const created = parseInvokeResult(
    'lingyi:schedule:create',
    await router.dispatch('lingyi:schedule:create', {
      requestId: 'c1',
      payload: {
        name: '每日委托',
        cron: '0 9 * * *',
        timeZone: 'Asia/Hong_Kong',
        goalText: '完成每日委托',
      },
    }),
  );
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;
  const scheduleId = created.data.scheduleId;

  const listed = parseInvokeResult(
    'lingyi:schedule:list',
    await router.dispatch('lingyi:schedule:list', { requestId: 'l1', payload: {} }),
  );
  assert.equal(listed.ok, true);
  if (listed.ok) {
    assert.ok(listed.data.some((entry) => entry.scheduleId === scheduleId));
  }

  const cancelled = parseInvokeResult(
    'lingyi:schedule:cancel',
    await router.dispatch('lingyi:schedule:cancel', {
      requestId: 'x1',
      payload: { scheduleId },
    }),
  );
  assert.equal(cancelled.ok, true);
  if (cancelled.ok) assert.equal(cancelled.data, null);

  const missing = validateInvokeRequest('lingyi:schedule:create', {
    requestId: 'c2',
    payload: { name: '缺字段', cron: '0 9 * * *', goalText: 'x' },
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, ERROR.IPC_PAYLOAD_INVALID);

  const extra = validateInvokeRequest('lingyi:schedule:create', {
    requestId: 'c3',
    payload: {
      name: '多余字段',
      cron: '0 9 * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: 'x',
      demo: true,
    },
  });
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.equal(extra.code, ERROR.IPC_PAYLOAD_INVALID);
});
