import assert from 'node:assert/strict';
import test from 'node:test';
import type { Frame } from '../../src/contracts/device.js';
import type {
  RecognitionRequest,
  RecognitionResult,
  Recognizer,
} from '../../src/contracts/recognition.js';
import type { Assertion, AssertionResult } from '../../src/contracts/workflow.js';
import { assertionResultSchema } from '../../src/contracts/workflow.js';
import { AssertionEngine } from '../../src/core/verify/assertions.js';
import { encodePng, solidRgba } from './png-fixture.js';

const FULL_REGION = { x: 0, y: 0, width: 1, height: 1 };
const HASH = 'a'.repeat(64);
const FIXED_CLOCK = { now: () => Date.UTC(2026, 11, 9, 0, 0, 0) };
const SIGNAL = new AbortController().signal;

type Responder = (request: RecognitionRequest) => RecognitionResult | Promise<RecognitionResult>;

class FakeRecognizer implements Recognizer {
  readonly calls: RecognitionRequest[] = [];

  constructor(private readonly responder: Responder) {}

  async recognize(request: RecognitionRequest): Promise<RecognitionResult> {
    this.calls.push(request);
    return this.responder(request);
  }
}

function makeFrame(width: number, height: number, rgba: Uint8Array): Frame {
  return {
    data: new Uint8Array(encodePng({ width, height, rgba })),
    mime: 'image/png',
    width,
    height,
    space: 'screenshot',
    mode: 'frame_pool',
    capturedAt: '2026-12-09T00:00:00.000Z',
    captureMs: 1,
    contentHash: HASH,
  };
}

const TINY_FRAME = makeFrame(1, 1, solidRgba(1, 1, { r: 0, g: 0, b: 0 }));

async function evaluate(
  assertions: Assertion[],
  responder: Responder,
  frame: Frame = TINY_FRAME,
  timeoutMs = 1000,
): Promise<{ passed: boolean; results: AssertionResult[]; calls: RecognitionRequest[] }> {
  const recognizer = new FakeRecognizer(responder);
  const engine = new AssertionEngine({ recognizer, clock: FIXED_CLOCK });
  const evaluation = await engine.evaluate({ assertions, frame, timeoutMs, signal: SIGNAL });
  for (const result of evaluation.results) assertionResultSchema.parse(result);
  return { passed: evaluation.passed, results: evaluation.results, calls: recognizer.calls };
}

function ocrAssertion(text: string, extra: { threshold?: number } = {}): Assertion {
  return { kind: 'ocr', mode: 'contains', text, region: FULL_REGION, ...extra };
}

test('template assertion passes above threshold and fails below it', async () => {
  const assertion: Assertion = {
    kind: 'template',
    templateId: 'tpl-hp',
    region: FULL_REGION,
    threshold: 0.9,
    ledgerField: 'hp',
  };

  const pass = await evaluate([assertion], () => ({ kind: 'template', hit: true, score: 0.95 }));
  assert.equal(pass.passed, true);
  assert.equal(pass.results.length, 1);
  assert.equal(pass.results[0]?.kind, 'template');
  assert.equal(pass.results[0]?.confidence, 0.95);
  assert.equal(pass.results[0]?.failure, undefined);
  assert.equal(pass.results[0]?.ledgerField, 'hp');

  const fail = await evaluate([assertion], () => ({ kind: 'template', hit: false, score: 0.4 }));
  assert.equal(fail.passed, false);
  assert.match(fail.results[0]?.failure?.reason ?? '', /not found/);
});

test('ocr assertion honours contains, equals, regex and confidence threshold', async () => {
  const responder: Responder = () => ({
    kind: 'ocr',
    hit: true,
    text: '背包 12/20',
    candidates: [{ text: '背包 12/20', score: 0.92 }],
  });

  const contains = await evaluate([ocrAssertion('12/20')], responder);
  assert.equal(contains.passed, true);
  assert.equal(contains.results[0]?.confidence, 0.92);

  const equals: Assertion = {
    kind: 'ocr',
    mode: 'equals',
    text: '背包 12/20',
    region: FULL_REGION,
  };
  assert.equal((await evaluate([equals], responder)).passed, true);

  const wrongEquals: Assertion = { ...equals, text: '背包 1/20' };
  const failed = await evaluate([wrongEquals], responder);
  assert.equal(failed.passed, false);
  assert.equal(failed.results[0]?.failure?.observedText, '背包 12/20');

  const regex: Assertion = {
    kind: 'ocr',
    mode: 'regex',
    text: '^背包 \\d+/\\d+$',
    region: FULL_REGION,
  };
  assert.equal((await evaluate([regex], responder)).passed, true);

  const strict: Assertion = { ...equals, threshold: 0.99 };
  const belowThreshold = await evaluate([strict], responder);
  assert.equal(belowThreshold.passed, false);
  assert.match(belowThreshold.results[0]?.failure?.reason ?? '', /below threshold/);

  const invalidRegex: Assertion = { ...regex, text: '(unclosed' };
  const broken = await evaluate([invalidRegex], responder);
  assert.equal(broken.passed, false);
  assert.match(broken.results[0]?.failure?.reason ?? '', /invalid regex/);
});

test('element assertion maps appears/disappears to recognition hits', async () => {
  const appears: Assertion = {
    kind: 'element',
    state: 'appears',
    target: { strategy: 'template', templateId: 'tpl', region: FULL_REGION, threshold: 0.9 },
  };
  const hit: Responder = () => ({ kind: 'template', hit: true, score: 0.97 });
  const miss: Responder = () => ({ kind: 'template', hit: false, score: 0.1 });

  assert.equal((await evaluate([appears], hit)).passed, true);
  const notFound = await evaluate([appears], miss);
  assert.equal(notFound.passed, false);
  assert.match(notFound.results[0]?.failure?.reason ?? '', /element not found/);

  const disappears: Assertion = { ...appears, state: 'disappears' };
  assert.equal((await evaluate([disappears], miss)).passed, true);
  const stillPresent = await evaluate([disappears], hit);
  assert.equal(stillPresent.passed, false);
  assert.match(stillPresent.results[0]?.failure?.reason ?? '', /still present/);

  const direct: Assertion = {
    kind: 'element',
    state: 'appears',
    target: { strategy: 'normalized', x: 0.5, y: 0.5 },
  };
  assert.equal((await evaluate([direct], miss)).passed, true);
  const directDisappears: Assertion = { ...direct, state: 'disappears' };
  const unsatisfiable = await evaluate([directDisappears], miss);
  assert.equal(unsatisfiable.passed, false);
  assert.match(unsatisfiable.results[0]?.failure?.reason ?? '', /direct hit/);
});

function halfRedHalfBlue(): Frame {
  const width = 4;
  const height = 4;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      pixels[index] = x < 2 ? 255 : 0;
      pixels[index + 1] = 0;
      pixels[index + 2] = x < 2 ? 0 : 255;
      pixels[index + 3] = 255;
    }
  }
  return makeFrame(width, height, pixels);
}

const NO_RECOGNITION: Responder = () => ({ kind: 'template', hit: false, score: 0 });

test('pixel ratio counts matching pixels inside the region', async () => {
  const frame = halfRedHalfBlue();
  const leftHalf: Assertion = {
    kind: 'pixel',
    mode: 'ratio',
    color: '#FF0000',
    region: { x: 0, y: 0, width: 0.5, height: 1 },
    ratio: 1,
  };
  const pass = await evaluate([leftHalf], NO_RECOGNITION, frame);
  assert.equal(pass.passed, true);
  assert.equal(pass.results[0]?.confidence, 1);

  const whole: Assertion = { ...leftHalf, region: FULL_REGION, ratio: 0.6 };
  const fail = await evaluate([whole], NO_RECOGNITION, frame);
  assert.equal(fail.passed, false);
  assert.match(fail.results[0]?.failure?.reason ?? '', /matched ratio 0\.5000/);
});

test('pixel point matches with per-channel tolerance', async () => {
  const frame = halfRedHalfBlue();
  const at = (x: number, y: number, color: string): Assertion => ({
    kind: 'pixel',
    mode: 'point',
    color,
    region: FULL_REGION,
    point: { x, y },
  });

  assert.equal((await evaluate([at(0.25, 0.5, '#FF0000')], NO_RECOGNITION, frame)).passed, true);
  assert.equal((await evaluate([at(0.25, 0.5, '#F00000')], NO_RECOGNITION, frame)).passed, true);

  const wrongPoint = await evaluate([at(0.75, 0.5, '#FF0000')], NO_RECOGNITION, frame);
  assert.equal(wrongPoint.passed, false);
  assert.match(wrongPoint.results[0]?.failure?.reason ?? '', /outside #ff0000/);

  const outOfTolerance = await evaluate([at(0.25, 0.5, '#E00000')], NO_RECOGNITION, frame);
  assert.equal(outOfTolerance.passed, false);

  const invalid = await evaluate([at(0.25, 0.5, 'red')], NO_RECOGNITION, frame);
  assert.equal(invalid.passed, false);
  assert.match(invalid.results[0]?.failure?.reason ?? '', /invalid color/);
});

test('pixel rejects a frame whose decoded size disagrees with metadata', async () => {
  const frame = { ...halfRedHalfBlue(), width: 8, height: 8 };
  const assertion: Assertion = {
    kind: 'pixel',
    mode: 'point',
    color: '#FF0000',
    region: FULL_REGION,
    point: { x: 0.25, y: 0.5 },
  };
  const result = await evaluate([assertion], NO_RECOGNITION, frame);
  assert.equal(result.passed, false);
  assert.match(result.results[0]?.failure?.reason ?? '', /does not match frame/);
});

test('all and any short-circuit but still report every evaluated node', async () => {
  const responder: Responder = () => ({
    kind: 'ocr',
    hit: true,
    text: 'alpha',
    candidates: [{ text: 'alpha', score: 0.9 }],
  });

  const all: Assertion = { kind: 'all', of: [ocrAssertion('zzz'), ocrAssertion('alpha')] };
  const failedAll = await evaluate([all], responder);
  assert.equal(failedAll.passed, false);
  assert.equal(failedAll.calls.length, 1);
  assert.deepEqual(
    failedAll.results.map((result) => result.kind),
    ['ocr', 'all'],
  );
  assert.match(
    failedAll.results[1]?.failure?.reason ?? '',
    /1 of 1 evaluated sub-assertions failed/,
  );

  const passingAll: Assertion = { kind: 'all', of: [ocrAssertion('alpha'), ocrAssertion('alp')] };
  const passedAll = await evaluate([passingAll], responder);
  assert.equal(passedAll.passed, true);
  assert.equal(passedAll.calls.length, 2);
  assert.deepEqual(
    passedAll.results.map((result) => result.kind),
    ['ocr', 'ocr', 'all'],
  );
  assert.equal(passedAll.results[2]?.failure, undefined);

  const any: Assertion = { kind: 'any', of: [ocrAssertion('alpha'), ocrAssertion('zzz')] };
  const passedAny = await evaluate([any], responder);
  assert.equal(passedAny.passed, true);
  assert.equal(passedAny.calls.length, 1);
  assert.deepEqual(
    passedAny.results.map((result) => result.kind),
    ['ocr', 'any'],
  );

  const failingAny: Assertion = { kind: 'any', of: [ocrAssertion('zzz'), ocrAssertion('yyy')] };
  const failedAny = await evaluate([failingAny], responder);
  assert.equal(failedAny.passed, false);
  assert.equal(failedAny.calls.length, 2);
  assert.match(
    failedAny.results[2]?.failure?.reason ?? '',
    /all 2 evaluated sub-assertions failed/,
  );
});

test('nested not(all(ocr)) evaluates depth-first and inverts the container', async () => {
  const responder: Responder = () => ({
    kind: 'ocr',
    hit: true,
    text: 'alpha',
    candidates: [{ text: 'alpha', score: 0.9 }],
  });
  const nested: Assertion = {
    kind: 'not',
    of: { kind: 'all', of: [ocrAssertion('alpha'), ocrAssertion('zzz')] },
  };

  const evaluation = await evaluate([nested], responder);
  assert.equal(evaluation.passed, true);
  assert.deepEqual(
    evaluation.results.map((result) => result.kind),
    ['ocr', 'ocr', 'all', 'not'],
  );
  assert.deepEqual(
    evaluation.results.map((result) => result.index),
    [2, 3, 1, 0],
  );
  for (const result of evaluation.results) assertionResultSchema.parse(result);

  const negated: Assertion = { kind: 'not', of: ocrAssertion('alpha') };
  const failedNot = await evaluate([negated], responder);
  assert.equal(failedNot.passed, false);
  assert.deepEqual(
    failedNot.results.map((result) => result.kind),
    ['ocr', 'not'],
  );
  assert.match(failedNot.results[1]?.failure?.reason ?? '', /sub-assertion passed/);
});

test('a hung recognizer fails the assertion on its own timeout', async () => {
  const assertion: Assertion = {
    kind: 'template',
    templateId: 'tpl',
    region: FULL_REGION,
    threshold: 0.9,
    timeoutMs: 20,
  };
  const started = Date.now();
  const evaluation = await evaluate(
    [assertion],
    () => new Promise<RecognitionResult>(() => {}),
    TINY_FRAME,
    1000,
  );
  assert.ok(Date.now() - started < 1000, 'timeout must fire before the default timeout');
  assert.equal(evaluation.passed, false);
  assert.match(evaluation.results[0]?.failure?.reason ?? '', /timeout after 20ms/);
});

test('a container timeout covers the whole subtree', async () => {
  const child: Assertion = {
    kind: 'ocr',
    mode: 'contains',
    text: 'alpha',
    region: FULL_REGION,
    timeoutMs: 60,
  };
  const container: Assertion = { kind: 'all', of: [child], timeoutMs: 20 };
  const evaluation = await evaluate(
    [container],
    () => new Promise<RecognitionResult>(() => {}),
    TINY_FRAME,
    1000,
  );
  assert.equal(evaluation.passed, false);
  assert.match(evaluation.results[0]?.failure?.reason ?? '', /timeout after 20ms/);
});

test('an aborted signal rejects instead of reporting a failed assertion', async () => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled by test'));
  const engine = new AssertionEngine({
    recognizer: new FakeRecognizer(NO_RECOGNITION),
    clock: FIXED_CLOCK,
  });

  await assert.rejects(
    engine.evaluate({
      assertions: [ocrAssertion('alpha')],
      frame: TINY_FRAME,
      timeoutMs: 1000,
      signal: controller.signal,
    }),
    /cancelled by test/,
  );
});
