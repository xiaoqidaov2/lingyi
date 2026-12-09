import assert from 'node:assert/strict';
import test from 'node:test';
import { AssertionLedgerWriter } from '../../src/app/ledger-update.js';
import { AppObserver } from '../../src/app/observer.js';
import type { Frame } from '../../src/contracts/device.js';
import type {
  RecognitionImage,
  RecognitionRequest,
  RecognitionResult,
  Recognizer,
} from '../../src/contracts/recognition.js';
import type { StateLedger } from '../../src/contracts/run.js';
import { assertionResult, FakeClock, makeFrame } from '../loop/fixtures.js';

/**
 * 真实观察层（TRD §4.3、§5.2）。
 *
 * 正面：整帧 OCR → OCR 命中与 OCR 锚点，账本差异以“上次观察”为基线；
 * 反面：识别失败只产出空观察并上报，被取消时照常抛出。
 */

const HASH = 'd'.repeat(64);

class ScriptedRecognizer implements Recognizer {
  readonly requests: RecognitionRequest[] = [];
  readonly images: RecognitionImage[] = [];
  private readonly answer: (request: RecognitionRequest) => Promise<RecognitionResult>;

  constructor(answer: (request: RecognitionRequest) => Promise<RecognitionResult>) {
    this.answer = answer;
  }

  async recognize(
    request: RecognitionRequest,
    image: RecognitionImage,
  ): Promise<RecognitionResult> {
    this.requests.push(request);
    this.images.push(image);
    return this.answer(request);
  }
}

function frame(): Frame {
  return { ...makeFrame(3), width: 800, height: 600, contentHash: HASH };
}

function emptyLedger(): StateLedger {
  return { schemaVersion: 1, entries: {}, pendingSideEffects: [] };
}

function observerWith(recognizer: Recognizer): {
  observer: AppObserver;
  ledger: AssertionLedgerWriter;
  failures: string[];
} {
  const ledger = new AssertionLedgerWriter(new FakeClock());
  const failures: string[] = [];
  const observer = new AppObserver({
    recognizer,
    ledger,
    onFailure: (failure) => failures.push(failure.message),
  });
  return { observer, ledger, failures };
}

test('one full-frame OCR pass yields OCR hits and anchors at the box centers', async () => {
  const recognizer = new ScriptedRecognizer(async () => ({
    kind: 'ocr',
    hit: true,
    candidates: [
      { text: 'Settings', score: 0.93, box: { x: 0.2, y: 0.1, width: 0.1, height: 0.05 } },
      { text: 'Play', score: 0.8, box: { x: 0.5, y: 0.5, width: 0.2, height: 0.1 } },
    ],
  }));
  const { observer } = observerWith(recognizer);
  const read = await observer.read({
    frame: frame(),
    ledger: emptyLedger(),
    signal: new AbortController().signal,
  });

  assert.equal(recognizer.requests.length, 1);
  assert.equal(recognizer.requests[0]?.kind, 'ocr');
  assert.deepEqual(recognizer.requests[0]?.region, { x: 0, y: 0, width: 1, height: 1 });
  assert.equal(recognizer.images[0]?.width, 800);
  assert.equal(recognizer.images[0]?.height, 600);

  assert.deepEqual(
    read.ocr.map((hit) => hit.text),
    ['Settings', 'Play'],
  );
  assert.equal(read.ocr[0]?.confidence, 0.93);
  assert.deepEqual(read.anchors, [
    {
      strategy: 'ocr',
      label: 'Settings',
      point: { x: 0.25, y: 0.125 },
      confidence: 0.93,
    },
    { strategy: 'ocr', label: 'Play', point: { x: 0.6, y: 0.55 }, confidence: 0.8 },
  ]);
});

test('a hit without a box is listed but never becomes an anchor', async () => {
  const recognizer = new ScriptedRecognizer(async () => ({
    kind: 'ocr',
    hit: true,
    candidates: [{ text: 'Loading', score: 0.4 }],
  }));
  const { observer } = observerWith(recognizer);
  const read = await observer.read({
    frame: frame(),
    ledger: emptyLedger(),
    signal: new AbortController().signal,
  });

  assert.deepEqual(read.ocr, [
    { text: 'Loading', region: { x: 0, y: 0, width: 1, height: 1 }, confidence: 0.4 },
  ]);
  assert.deepEqual(read.anchors, [], 'a point invented from the search region would be a guess');
});

test('a single-text result is used when the recognizer returns no candidates', async () => {
  const recognizer = new ScriptedRecognizer(async () => ({
    kind: 'ocr',
    hit: true,
    text: 'Continue',
    score: 0.7,
    box: { x: 0.4, y: 0.8, width: 0.2, height: 0.1 },
  }));
  const { observer } = observerWith(recognizer);
  const read = await observer.read({
    frame: frame(),
    ledger: emptyLedger(),
    signal: new AbortController().signal,
  });

  assert.equal(read.ocr[0]?.text, 'Continue');
  const anchor = read.anchors[0];
  assert.ok(anchor);
  assert.equal(anchor.point.x, 0.5);
  assert.ok(Math.abs(anchor.point.y - 0.85) < 1e-9, `expected ~0.85, got ${anchor.point.y}`);
});

test('an OCR miss produces an empty observation, not a failure', async () => {
  const recognizer = new ScriptedRecognizer(async () => ({ kind: 'ocr', hit: false }));
  const { observer, failures } = observerWith(recognizer);
  const read = await observer.read({
    frame: frame(),
    ledger: emptyLedger(),
    signal: new AbortController().signal,
  });

  assert.deepEqual(read.ocr, []);
  assert.deepEqual(read.anchors, []);
  assert.deepEqual(failures, []);
});

test('a throwing recognizer reports and continues with an empty observation', async () => {
  const recognizer = new ScriptedRecognizer(async () => {
    throw new Error('OCR engine crashed');
  });
  const { observer, failures } = observerWith(recognizer);
  const read = await observer.read({
    frame: frame(),
    ledger: emptyLedger(),
    signal: new AbortController().signal,
  });

  assert.deepEqual(read.ocr, []);
  assert.deepEqual(read.anchors, []);
  assert.deepEqual(failures, ['OCR engine crashed']);
});

test('a recognizer answering the wrong kind is reported, not trusted', async () => {
  const recognizer = new ScriptedRecognizer(async () => ({
    kind: 'template',
    hit: true,
    score: 1,
  }));
  const { observer, failures } = observerWith(recognizer);
  const read = await observer.read({
    frame: frame(),
    ledger: emptyLedger(),
    signal: new AbortController().signal,
  });

  assert.deepEqual(read.ocr, []);
  assert.equal(failures.length, 1);
  assert.match(failures[0] ?? '', /kind=template/);
});

test('cancellation is rethrown instead of being turned into an empty observation', async () => {
  const controller = new AbortController();
  const recognizer = new ScriptedRecognizer(async () => {
    controller.abort(new Error('stopped'));
    throw new Error('aborted');
  });
  const { observer, failures } = observerWith(recognizer);

  await assert.rejects(
    observer.read({
      frame: frame(),
      ledger: emptyLedger(),
      signal: controller.signal,
    }),
    /aborted|stopped/,
  );
  assert.deepEqual(failures, []);
});

test('the ledger diff is measured against the previous observation, so assertion writes show', async () => {
  const recognizer = new ScriptedRecognizer(async () => ({ kind: 'ocr', hit: false }));
  const { observer, ledger } = observerWith(recognizer);

  const first = await observer.read({
    frame: frame(),
    ledger: emptyLedger(),
    signal: new AbortController().signal,
  });
  assert.deepEqual(first.ledgerDiff, []);

  // 验证阶段写入账本（下一轮观察才看得到）。
  ledger.apply({
    results: [{ ...assertionResult(0, true), ledgerField: 'screen.settings_open' }],
    frameSha256: HASH,
  });

  const second = await observer.read({
    frame: frame(),
    ledger: first.ledger,
    signal: new AbortController().signal,
  });
  assert.deepEqual(second.ledgerDiff, [
    { field: 'screen.settings_open', before: null, after: true },
  ]);
  assert.equal(second.ledger.entries['screen.settings_open']?.value, true);
});
