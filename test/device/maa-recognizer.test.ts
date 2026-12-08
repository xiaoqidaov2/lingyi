import assert from 'node:assert/strict';
import test from 'node:test';
import type { RecognitionImage } from '../../src/contracts/recognition.js';
import type {
  MaaRecognitionContext,
  MaaRecognitionDetail,
  MaaRecognitionType,
} from '../../src/device/windows/maa-recognizer.js';
import { MaaRecognizer } from '../../src/device/windows/maa-recognizer.js';

type Call = { type: MaaRecognitionType; param: Record<string, unknown>; image: ArrayBuffer };

class FakeContext implements MaaRecognitionContext {
  readonly calls: Call[] = [];

  constructor(private readonly detail: MaaRecognitionDetail | null) {}

  async run_recognition_direct(
    type: MaaRecognitionType,
    param: Record<string, unknown>,
    image: ArrayBuffer,
  ): Promise<MaaRecognitionDetail | null> {
    this.calls.push({ type, param, image });
    return this.detail;
  }
}

const IMAGE: RecognitionImage = { data: new Uint8Array([1, 2, 3, 4]), width: 100, height: 50 };

test('maps a template request to TemplateMatch and normalizes the box', async () => {
  const context = new FakeContext({
    hit: true,
    box: [10, 10, 50, 20],
    detail: {
      all: [{ box: [10, 10, 50, 20], score: 0.93 }],
      filtered: [{ box: [10, 10, 50, 20], score: 0.93 }],
      best: { box: [10, 10, 50, 20], score: 0.93 },
    },
  });
  const recognizer = new MaaRecognizer(context);

  const result = await recognizer.recognize(
    {
      kind: 'template',
      templateId: 'tpl-hp',
      region: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
      threshold: 0.9,
    },
    IMAGE,
  );

  const call = context.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.type, 'TemplateMatch');
  assert.deepEqual(call.param.roi, [10, 10, 50, 20]);
  assert.deepEqual(call.param.template, ['tpl-hp']);
  assert.deepEqual(call.param.threshold, [0.9]);
  assert.deepEqual(new Uint8Array(call.image), new Uint8Array([1, 2, 3, 4]));
  assert.deepEqual(result, {
    kind: 'template',
    hit: true,
    score: 0.93,
    box: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
  });
});

test('maps OCR results to text candidates with normalized boxes', async () => {
  const context = new FakeContext({
    hit: true,
    detail: {
      all: [
        { text: '背包', score: 0.8, box: [0, 0, 10, 5] },
        { text: '12/20', score: 0.95, box: [10, 0, 20, 5] },
      ],
      best: { text: '12/20', score: 0.95, box: [10, 0, 20, 5] },
    },
  });
  const recognizer = new MaaRecognizer(context);

  const result = await recognizer.recognize(
    {
      kind: 'ocr',
      text: '12/20',
      mode: 'contains',
      region: { x: 0, y: 0, width: 0.5, height: 0.5 },
    },
    IMAGE,
  );

  assert.equal(context.calls[0]?.type, 'OCR');
  assert.deepEqual(context.calls[0]?.param, { roi: [0, 0, 50, 25] });
  assert.deepEqual(result, {
    kind: 'ocr',
    hit: true,
    text: '12/20',
    score: 0.95,
    box: { x: 0.1, y: 0, width: 0.2, height: 0.1 },
    candidates: [
      { text: '背包', score: 0.8, box: { x: 0, y: 0, width: 0.1, height: 0.1 } },
      { text: '12/20', score: 0.95, box: { x: 0.1, y: 0, width: 0.2, height: 0.1 } },
    ],
  });
});

test('maps a color request to ColorMatch bounds and scores the matched ratio', async () => {
  const context = new FakeContext({
    hit: true,
    detail: { all: [{ count: 500 }], best: { count: 500 } },
  });
  const recognizer = new MaaRecognizer(context);

  const result = await recognizer.recognize(
    {
      kind: 'color',
      color: '#102030',
      tolerance: 16,
      region: { x: 0, y: 0, width: 0.5, height: 0.4 },
    },
    IMAGE,
  );

  const call = context.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.type, 'ColorMatch');
  assert.deepEqual(call.param.roi, [0, 0, 50, 20]);
  assert.deepEqual(call.param.lower, [[0, 16, 32]]);
  assert.deepEqual(call.param.upper, [[32, 48, 64]]);
  assert.deepEqual(result, { kind: 'color', hit: true, score: 0.5 });
});

test('maps a feature request to FeatureMatch with the requested count', async () => {
  const context = new FakeContext({
    hit: true,
    detail: { all: [{}, {}, {}], best: { count: 3, box: [0, 0, 10, 10] } },
  });
  const recognizer = new MaaRecognizer(context);

  const result = await recognizer.recognize(
    {
      kind: 'feature',
      templateId: 'icon',
      count: 2,
      region: { x: 0, y: 0, width: 0.2, height: 0.2 },
    },
    IMAGE,
  );

  const call = context.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.type, 'FeatureMatch');
  assert.deepEqual(call.param.template, ['icon']);
  assert.equal(call.param.count, 2);
  assert.deepEqual(result, {
    kind: 'feature',
    hit: true,
    count: 3,
    box: { x: 0, y: 0, width: 0.1, height: 0.2 },
  });
});

test('a null detail becomes a miss instead of throwing', async () => {
  const recognizer = new MaaRecognizer(new FakeContext(null));
  const result = await recognizer.recognize(
    {
      kind: 'template',
      templateId: 'tpl',
      region: { x: 0, y: 0, width: 1, height: 1 },
      threshold: 0.9,
    },
    IMAGE,
  );
  assert.deepEqual(result, { kind: 'template', hit: false, score: 0 });
});

test('an aborted signal rejects before calling the binding', async () => {
  const context = new FakeContext(null);
  const recognizer = new MaaRecognizer(context);
  const controller = new AbortController();
  controller.abort(new Error('stop now'));

  await assert.rejects(
    recognizer.recognize(
      { kind: 'ocr', text: 'x', mode: 'contains', region: { x: 0, y: 0, width: 1, height: 1 } },
      IMAGE,
      controller.signal,
    ),
    /stop now/,
  );
  assert.equal(context.calls.length, 0);
});

test('an invalid color fails before reaching the binding', async () => {
  const context = new FakeContext(null);
  const recognizer = new MaaRecognizer(context);

  await assert.rejects(
    recognizer.recognize(
      { kind: 'color', color: 'red', region: { x: 0, y: 0, width: 1, height: 1 } },
      IMAGE,
    ),
    /invalid color/,
  );
  assert.equal(context.calls.length, 0);
});
