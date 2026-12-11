import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DecisionInput } from '../../src/contracts/model.js';
import { extractJsonObject, PiModelPort } from '../../src/model/port.js';
import { createModelRuntime } from '../../src/model/runtime.js';

/**
 * 模型层测试（Issue #24 后续，`docs/HARNESS.md` 第 1 项）。
 *
 * 不联网：起一个本机 HTTP 服务假装 OpenAI 兼容端点，验证
 *   1. `GET /models` 真的被调用，列表真的被解析；
 *   2. `auto` 按偏好选中 `deepseek-flash`，显式 id 精确匹配，未知 id 报错；
 *   3. `POST /chat/completions` 的请求形状（system + user，user 带 image part）；
 *   4. 模型返回的 JSON 被解成 `AgentAction`；
 *   5. 非 JSON 回复重试一次后报 `MODEL_PARSE_FAILED`。
 *
 * 真实端点用同一套代码路径，只是 baseUrl 不同。
 */

type Captured = {
  modelListPath: string;
  chatBodies: Record<string, unknown>[];
  authHeaders: (string | undefined)[];
};

/** 关掉一个已 listen 的服务；没有 Promise 执行器形态。 */
function closeServer(server: Server): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  return promise;
}

function startStub(
  args: { models?: string[]; replies?: string[] } = {},
): Promise<{ server: Server; baseUrl: string; captured: Captured; close: () => Promise<void> }> {
  const captured: Captured = { modelListPath: '', chatBodies: [], authHeaders: [] };
  const models = args.models ?? ['deepseek-flash', 'deepseek-v4-pro'];
  const replies = args.replies ?? [
    '{"kind":"done","expectedPost":[],"sideEffect":"readOnly","reason":"goal met"}',
  ];
  let callIndex = 0;

  const server = createServer((req, res) => {
    const url = req.url ?? '';
    captured.authHeaders.push(req.headers.authorization);
    if (req.method === 'GET' && url.endsWith('/models')) {
      captured.modelListPath = url;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ object: 'list', data: models.map((id) => ({ id, object: 'model' })) }),
      );
      return;
    }
    if (req.method === 'POST' && url.endsWith('/chat/completions')) {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          captured.chatBodies.push(JSON.parse(body) as Record<string, unknown>);
        } catch {
          captured.chatBodies.push({ raw: body });
        }
        const reply = replies[Math.min(callIndex, replies.length - 1)] ?? '';
        callIndex += 1;
        // 真实端点收到 `stream: true` 时回 SSE；pi-ai 走的是流式解析路径。
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: 'deepseek-flash',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        res.write(chunk({ role: 'assistant', content: '' }, null));
        res.write(chunk({ content: reply }, null));
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: 'deepseek-flash',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });

  const { promise, resolve } = Promise.withResolvers<{
    server: Server;
    baseUrl: string;
    captured: Captured;
    close: () => Promise<void>;
  }>();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    resolve({
      server,
      baseUrl: `http://127.0.0.1:${port}`,
      captured,
      close: () => closeServer(server),
    });
  });
  return promise;
}

function decisionInput(): DecisionInput {
  return {
    mode: 'explore',
    package: {
      constraints: {
        systemPolicy: 'stay in the bound window',
        dangerousElements: [],
        tools: ['tap', 'key', 'done'],
        budget: { maxSteps: 10, maxDurationMs: 60_000, maxTokens: 1000 },
        budgetRemaining: {
          stepsLeft: 9,
          durationLeftMs: 59_900,
          tokensLeft: 990,
          costLeft: null,
        },
      },
      goal: {
        goalText: 'open the settings screen',
        taskGoalType: 'settings',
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
        capturedAt: '2026-12-09T00:00:00.000Z',
      },
      trajectory: { steps: [], summaries: [] },
      history: { turns: [], tokens: 0, compressed: false, droppedTurns: 0 },
    },
    tools: ['tap', 'key', 'done'],
    budgetRemaining: {
      stepsLeft: 9,
      durationLeftMs: 59_900,
      tokensLeft: 990,
      costLeft: null,
    },
  };
}

/** 判定一个未知错误是否带指定 code；不信任形状，先收窄。 */
function isErrorWithCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

/**
 * 取 content 里的图片部分。
 *
 * pi-ai 把 `ImageContent` 翻成 OpenAI 的 `{type:'image_url', image_url:{url}}`，
 * 不是内部形状——所以断言要看线上真实形状，不能看成我们构造的那个。
 */
function imageUrlsOf(content: unknown): { mimeType: string; base64: string }[] {
  if (!Array.isArray(content)) return [];
  const urls: { mimeType: string; base64: string }[] = [];
  for (const part of content) {
    if (typeof part !== 'object' || part === null) continue;
    if (!('type' in part) || part.type !== 'image_url') continue;
    if (!('image_url' in part)) continue;
    const imageUrl = part.image_url;
    if (typeof imageUrl !== 'object' || imageUrl === null) continue;
    if (!('url' in imageUrl) || typeof imageUrl.url !== 'string') continue;
    const match = /^data:([^;]+);base64,(.*)$/s.exec(imageUrl.url);
    if (match !== null && match[1] !== undefined && match[2] !== undefined) {
      urls.push({ mimeType: match[1], base64: match[2] });
    }
  }
  return urls;
}

/** 从捕获的请求体里取 messages 数组；形状不对返回空数组。 */
function messagesOf(
  body: Record<string, unknown> | undefined,
): { role: string; content: unknown }[] {
  if (body === undefined) return [];
  const messages = body.messages;
  if (!Array.isArray(messages)) return [];
  return messages.filter(
    (message): message is { role: string; content: unknown } =>
      typeof message === 'object' &&
      message !== null &&
      'role' in message &&
      typeof message.role === 'string' &&
      'content' in message,
  );
}

const signal = new AbortController().signal;

/* ------------------------------------------------------------ 模型发现与选择 */

test('the runtime really fetches GET /models and parses the list', async () => {
  const stub = await startStub({ models: ['alpha-1', 'beta-2'] });
  try {
    const runtime = createModelRuntime({
      baseUrl: stub.baseUrl,
      apiKey: 'stub-key',
      endpointId: 'stub',
      modelId: 'auto',
    });
    const list = await runtime.list();
    assert.deepEqual(list.map((choice) => choice.id).sort(), ['alpha-1', 'beta-2']);
    assert.equal(stub.captured.modelListPath, '/models');
    assert.equal(stub.captured.authHeaders[0], 'Bearer stub-key');
  } finally {
    await stub.close();
  }
});

test('auto prefers deepseek-flash when the endpoint offers it', async () => {
  const stub = await startStub({ models: ['deepseek-v4-pro', 'deepseek-flash'] });
  try {
    const runtime = createModelRuntime({
      baseUrl: stub.baseUrl,
      apiKey: 'stub-key',
      endpointId: 'stub',
      modelId: 'auto',
    });
    const choice = runtime.select('auto', await runtime.list());
    assert.equal(choice.id, 'deepseek-flash');
  } finally {
    await stub.close();
  }
});

test('an explicit model id must be offered by the endpoint', async () => {
  const stub = await startStub({ models: ['deepseek-flash'] });
  try {
    const runtime = createModelRuntime({
      baseUrl: stub.baseUrl,
      apiKey: 'stub-key',
      endpointId: 'stub',
      modelId: 'auto',
    });
    const list = await runtime.list();
    assert.equal(runtime.select('deepseek-flash', list).id, 'deepseek-flash');
    assert.throws(() => runtime.select('missing-model', list), /not offered by the endpoint/);
  } finally {
    await stub.close();
  }
});

/* ------------------------------------------------------------ 决策调用 */

test('act sends a standard chat-completions request and parses the JSON action', async () => {
  const stub = await startStub();
  try {
    const runtime = createModelRuntime({
      baseUrl: stub.baseUrl,
      apiKey: 'stub-key',
      endpointId: 'stub',
      modelId: 'auto',
    });
    const choice = runtime.select('auto', await runtime.list());
    const port = new PiModelPort({
      runtime,
      choice,
      frameBytes: async () => undefined,
      nextCallId: () => 'call-1',
    });

    const output = await port.act(decisionInput(), { signal, timeoutMs: 5000, parseRetries: 1 });
    assert.equal(output.action.kind, 'done');
    assert.equal(output.callId, 'call-1');
    assert.equal(output.usage.inputTokens, 11);
    assert.equal(output.usage.outputTokens, 7);
    // 没有价目时不伪造成本。
    assert.equal(output.usage.costUsd, null);

    const body = stub.captured.chatBodies[0];
    assert.ok(body !== undefined);
    assert.equal(body.model, 'deepseek-flash');
    const messages = messagesOf(body);
    assert.equal(messages[0]?.role, 'system');
    assert.equal(messages[1]?.role, 'user');
    // 无帧时 user 只有文本部分。
    assert.equal(typeof messages[1]?.content, 'string');
  } finally {
    await stub.close();
  }
});

test('act puts the latest frame in as an image part when one is available', async () => {
  const stub = await startStub();
  try {
    const runtime = createModelRuntime({
      baseUrl: stub.baseUrl,
      apiKey: 'stub-key',
      endpointId: 'stub',
      modelId: 'auto',
    });
    const choice = runtime.select('auto', await runtime.list());
    const port = new PiModelPort({
      runtime,
      choice,
      frameBytes: async () => new Uint8Array([137, 80, 78, 71]),
      nextCallId: () => 'call-2',
    });

    const input = decisionInput();
    input.package.observation.frame = {
      sha256: 'a'.repeat(64),
      relPath: 'blobs/sha256/aa/a.png',
      width: 1281,
      height: 720,
      space: 'screenshot',
      kind: 'full',
      capturedAt: '2026-12-09T00:00:00.000Z',
    };
    await port.act(input, { signal, timeoutMs: 5000, parseRetries: 1 });

    const messages = messagesOf(stub.captured.chatBodies[0]);
    const images = imageUrlsOf(messages[1]?.content);
    assert.equal(images.length, 1, 'expected exactly one image part');
    assert.equal(images[0]?.mimeType, 'image/png');
    assert.equal(images[0]?.base64, Buffer.from([137, 80, 78, 71]).toString('base64'));
  } finally {
    await stub.close();
  }
});

test('a non-JSON reply is retried once, then fails with MODEL_PARSE_FAILED', async () => {
  const stub = await startStub({ replies: ['I cannot help with that.', 'still not json'] });
  try {
    const runtime = createModelRuntime({
      baseUrl: stub.baseUrl,
      apiKey: 'stub-key',
      endpointId: 'stub',
      modelId: 'auto',
    });
    const choice = runtime.select('auto', await runtime.list());
    const port = new PiModelPort({
      runtime,
      choice,
      frameBytes: async () => undefined,
      nextCallId: () => 'call-3',
    });

    await assert.rejects(
      port.act(decisionInput(), { signal, timeoutMs: 5000, parseRetries: 1 }),
      (error: unknown) => isErrorWithCode(error, 'MODEL_PARSE_FAILED'),
    );
    assert.equal(stub.captured.chatBodies.length, 2, 'exactly one retry');
  } finally {
    await stub.close();
  }
});

test('a fenced code block around the JSON is accepted', async () => {
  const stub = await startStub({
    replies: [
      '```json\n{"kind":"done","expectedPost":[],"sideEffect":"readOnly","reason":"ok"}\n```',
    ],
  });
  try {
    const runtime = createModelRuntime({
      baseUrl: stub.baseUrl,
      apiKey: 'stub-key',
      endpointId: 'stub',
      modelId: 'auto',
    });
    const choice = runtime.select('auto', await runtime.list());
    const port = new PiModelPort({
      runtime,
      choice,
      frameBytes: async () => undefined,
      nextCallId: () => 'call-4',
    });
    const output = await port.act(decisionInput(), { signal, timeoutMs: 5000, parseRetries: 1 });
    assert.equal(output.action.kind, 'done');
  } finally {
    await stub.close();
  }
});

/* ------------------------------------------------------------ 解析器 */

test('extractJsonObject finds a balanced object and ignores trailing prose', () => {
  assert.deepEqual(extractJsonObject('prefix {"a":{"b":1}} suffix'), { a: { b: 1 } });
  assert.deepEqual(extractJsonObject('```json\n{"kind":"done"}\n```'), { kind: 'done' });
  assert.equal(extractJsonObject('no object here'), undefined);
  assert.equal(extractJsonObject('{"unbalanced": '), undefined);
  // 字符串里的花括号不能被当成嵌套。
  assert.deepEqual(extractJsonObject('{"text":"a } b"}'), { text: 'a } b' });
});

/**
 * 一次成功的调用不能在完成后继续持有超时定时器。
 *
 * 之前 `complete()` 只在 abort 时 clearTimeout，成功路径漏了——CLI 每次调用后
 * 都要空等到 `modelTimeoutMs` 才能退出，测试里也因此被迫用很短的超时值。
 * 用 `process.getActiveResourcesInfo()` 直接看还有没有挂着的 Timeout。
 */
test('a settled call leaves no timeout handle behind', async () => {
  const stub = await startStub();
  try {
    const runtime = createModelRuntime({
      baseUrl: stub.baseUrl,
      apiKey: 'stub-key',
      endpointId: 'stub',
      modelId: 'auto',
    });
    const choice = runtime.select('auto', await runtime.list());
    const port = new PiModelPort({
      runtime,
      choice,
      frameBytes: async () => undefined,
      nextCallId: () => 'call-timer',
    });

    const before = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    await port.act(decisionInput(), { signal, timeoutMs: 30_000, parseRetries: 1 });
    const after = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;

    assert.equal(
      after,
      before,
      `a finished call must not hold a timer (before ${before}, after ${after})`,
    );
  } finally {
    await stub.close();
  }
});

/** 在没有任何密钥来源时断言失败：环境变量清空，私有目录指向一个不存在的路径。 */
test('a missing api key fails loudly instead of pretending to work', async () => {
  const saved = {
    LINGYI_API_KEY: process.env.LINGYI_API_KEY,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    LINGYI_SECRETS_DIR: process.env.LINGYI_SECRETS_DIR,
  };
  delete process.env.LINGYI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  // 真实工作区里可能有 `.secrets/model-key`（本机就是这样）。测试必须指向一个
  // 不存在的目录，否则它会在有凭据的机器上假失败、在无凭据的机器上假通过。
  process.env.LINGYI_SECRETS_DIR = path.join(tmpdir(), `lingyi-no-secrets-${process.pid}`);
  try {
    createModelRuntime({ baseUrl: 'http://127.0.0.1:1', endpointId: 'stub', modelId: 'auto' });
    assert.fail('expected a missing-key error');
  } catch (error) {
    assert.match(String(error), /no model API key/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key as keyof NodeJS.ProcessEnv];
      else process.env[key] = value;
    }
  }
});
