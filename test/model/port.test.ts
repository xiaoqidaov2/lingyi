import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AssistantMessage, Context, Model } from '@earendil-works/pi-ai';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import { type DecisionInput, EMPTY_HISTORY_LAYER } from '../../src/contracts/model.js';
import { PiModelPort } from '../../src/model/port.js';
import type { ModelChoice, ModelRuntime } from '../../src/model/runtime.js';

const ACTION_TEXT = JSON.stringify({
  kind: 'done',
  expectedPost: [],
  sideEffect: 'readOnly',
  reason: 'finished',
});

const AT = new Date(0).toISOString();

function decisionInput(): DecisionInput {
  const budget = { maxSteps: 10, maxDurationMs: 60_000, maxTokens: 10_000 };
  const remaining = { stepsLeft: 10, durationLeftMs: 60_000, tokensLeft: 10_000, costLeft: null };
  return {
    mode: 'work',
    package: {
      constraints: {
        systemPolicy: 'Stay inside the workspace.',
        dangerousElements: [],
        tools: ['done'],
        budget,
        budgetRemaining: remaining,
      },
      goal: {
        goalText: 'finish the task',
        taskGoalType: 'work',
        goalAssertions: [],
        authorizations: [],
      },
      skill: { sections: [] },
      ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
      observation: {
        frame: null,
        anchors: [],
        ocr: [],
        assertions: [],
        capturedAt: AT,
      },
      trajectory: { steps: [], summaries: [] },
      history: EMPTY_HISTORY_LAYER,
    },
    tools: ['done'],
    budgetRemaining: remaining,
  };
}

function assistant(
  text: string,
  usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
): AssistantMessage {
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'local',
    model: 'chat-1',
    usage: {
      input: usage.input,
      output: usage.output,
      cacheRead,
      cacheWrite,
      totalTokens: usage.input + usage.output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 0,
  };
}

function httpError(status: number, headers: Record<string, string> = {}): Error {
  return Object.assign(new Error(`endpoint returned HTTP ${status}`), {
    status,
    headers: new Headers(headers),
  });
}

type CompleteCall = { context: Context; options: Record<string, unknown> | undefined };

type Compat = {
  cacheControlFormat?: 'anthropic';
  promptCacheKeyMode?: 'auto' | 'enabled' | 'disabled';
};

function makePort(
  handler: (call: number) => AssistantMessage,
  options: {
    compat?: Compat;
    baseUrl?: string;
    maxRetryAfterMs?: number;
    sleeps?: number[];
  } = {},
) {
  const calls: CompleteCall[] = [];
  // Minimal wire model; the port only reads api/baseUrl/compat and passes it back.
  const wireModel = {
    id: 'chat-1',
    name: 'chat',
    api: 'openai-completions',
    provider: 'local',
    baseUrl: options.baseUrl ?? 'https://endpoint.example/v1',
    input: ['text'],
    contextWindow: 128_000,
    maxTokens: 4096,
    ...(options.compat === undefined ? {} : { compat: options.compat }),
  } as unknown as Model<'openai-completions'>; // library Model has far more catalog fields than the port reads
  const runtime = {
    config: { endpointId: 'local' },
    modelFor: () => wireModel,
    models: {
      complete: async (_model: unknown, context: Context, wire: Record<string, unknown>) => {
        calls.push({ context, options: wire });
        return handler(calls.length);
      },
    },
  } as unknown as ModelRuntime;
  const choice: ModelChoice = {
    id: 'chat-1',
    name: 'chat',
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    imageInput: false,
    inputPerMTok: 1,
    outputPerMTok: 2,
    cacheReadPerMTok: 0.1,
    cacheWritePerMTok: 0.5,
  };
  const sleeps = options.sleeps ?? [];
  let callSeq = 0;
  const port = new PiModelPort({
    runtime,
    choice,
    frameBytes: async () => undefined,
    nextCallId: () => {
      callSeq += 1;
      return `call-${callSeq}`;
    },
    pricing: {
      inputPerMTok: 1,
      outputPerMTok: 2,
      cacheReadPerMTok: 0.1,
      cacheWritePerMTok: 0.5,
    },
    retry: {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
      ...(options.maxRetryAfterMs === undefined
        ? {}
        : { maxRetryAfterMs: options.maxRetryAfterMs }),
    },
  });
  return { port, calls, sleeps };
}

function callOptions(signal = new AbortController().signal) {
  return { signal, timeoutMs: 5_000, parseRetries: 1 as const, sessionId: 'session-1' };
}

test('a 429 retries after Retry-After and succeeds', async () => {
  const { port, calls, sleeps } = makePort((call) => {
    if (call === 1) throw httpError(429, { 'retry-after': '0.01' });
    return assistant(ACTION_TEXT, { input: 10, output: 2 });
  });

  const result = await port.act(decisionInput(), callOptions());

  assert.equal(result.action.kind, 'done');
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [10]);
});

test('5xx retries use exponential backoff', async () => {
  const { port, calls, sleeps } = makePort((call) => {
    if (call <= 2) throw httpError(503);
    return assistant(ACTION_TEXT, { input: 10, output: 2 });
  });

  const result = await port.act(decisionInput(), callOptions());

  assert.equal(result.action.kind, 'done');
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [500, 1000]);
});

test('a network failure retries', async () => {
  const { port, calls } = makePort((call) => {
    if (call === 1) {
      throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
    }
    return assistant(ACTION_TEXT, { input: 10, output: 2 });
  });

  const result = await port.act(decisionInput(), callOptions());

  assert.equal(result.action.kind, 'done');
  assert.equal(calls.length, 2);
});

test('401 fails immediately without a retry', async () => {
  const { port, calls, sleeps } = makePort(() => {
    throw httpError(401);
  });

  await assert.rejects(
    port.act(decisionInput(), callOptions()),
    (error: unknown) => error instanceof LingyiError && error.code === ERROR.MODEL_AUTH_FAILED,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test('a server-requested delay above the cap fails instead of blocking', async () => {
  const { port, calls } = makePort(
    () => {
      throw httpError(429, { 'retry-after': '1' });
    },
    { maxRetryAfterMs: 50 },
  );

  await assert.rejects(
    port.act(decisionInput(), callOptions()),
    (error: unknown) => error instanceof LingyiError && error.code === ERROR.MODEL_REQUEST_FAILED,
  );
  assert.equal(calls.length, 1);
});

test('abort during the call is not retried', async () => {
  const controller = new AbortController();
  const { port, calls } = makePort(() => {
    controller.abort();
    throw httpError(429);
  });

  await assert.rejects(port.act(decisionInput(), callOptions(controller.signal)));
  assert.equal(calls.length, 1);
});

test('provider cache reads and cache prices are recorded honestly', async () => {
  const { port, calls } = makePort(
    () => assistant(ACTION_TEXT, { input: 100, output: 20, cacheRead: 900, cacheWrite: 50 }),
    { compat: { cacheControlFormat: 'anthropic' } },
  );

  const result = await port.act(decisionInput(), callOptions());

  assert.equal(result.usage.inputTokens, 100);
  assert.equal(result.usage.cacheReadTokens, 900);
  assert.equal(result.usage.cacheWriteTokens, 50);
  assert.deepEqual(result.cache, { mode: 'cache_control', status: 'hit' });
  // 100×1 + 20×2 + 900×0.1 + 50×0.5 micro-dollars.
  assert.equal(result.usage.costUsd, (100 * 1 + 20 * 2 + 900 * 0.1 + 50 * 0.5) / 1_000_000);
  // Re-billing the cached 950 tokens at the full input rate would cost more.
  assert.ok((result.usage.costUsd ?? 0) < ((100 + 950) * 1 + 20 * 2) / 1_000_000);
  assert.equal(calls[0]?.options?.cacheRetention, 'short');
  assert.equal(typeof calls[0]?.options?.sessionId, 'string');
});

test('an endpoint declaring prompt-cache-key support gets a session-scoped key', async () => {
  const { port, calls } = makePort(() => assistant(ACTION_TEXT, { input: 100, output: 20 }), {
    compat: { promptCacheKeyMode: 'enabled' },
  });

  const result = await port.act(decisionInput(), callOptions());

  assert.deepEqual(result.cache, { mode: 'prompt_cache_key', status: 'miss' });
  assert.equal(calls[0]?.options?.cacheRetention, 'short');
  assert.match(String(calls[0]?.options?.sessionId), /^lingyi-[0-9a-f]{32}$/);
});

test('an endpoint with no cache capability records unsupported, not a fake miss', async () => {
  const { port, calls } = makePort(() => assistant(ACTION_TEXT, { input: 100, output: 20 }));

  const result = await port.act(decisionInput(), callOptions());

  assert.deepEqual(result.cache, { mode: 'none', status: 'unsupported' });
  assert.equal(calls[0]?.options?.cacheRetention, undefined);
});

test('the request estimate converges on provider usage within 20%', async () => {
  const { port } = makePort(() => assistant(ACTION_TEXT, { input: 1000, output: 20 }));
  const input = decisionInput();

  const first = await port.act(input, callOptions());
  const second = await port.act(input, callOptions());

  assert.ok(first.estimate !== undefined);
  assert.ok(second.estimate !== undefined);
  const actual =
    (second.usage.inputTokens ?? 0) +
    (second.usage.cacheReadTokens ?? 0) +
    (second.usage.cacheWriteTokens ?? 0);
  assert.ok(actual > 0);
  assert.ok(
    Math.abs(second.estimate.inputTokens - actual) / actual < 0.2,
    `estimate ${second.estimate.inputTokens} vs usage ${actual}`,
  );
  assert.ok(second.estimate.rawInputTokens > 0);
  assert.ok(second.estimate.factor > 0);
});
