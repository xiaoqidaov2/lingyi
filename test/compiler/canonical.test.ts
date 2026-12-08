import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COORDINATE_DECIMALS,
  canonicalize,
  canonicalJson,
  DURATION_QUANTUM_MS,
  executableHash,
  quantizeDurationMs,
  roundTo,
  sha256Hex,
  THRESHOLD_DECIMALS,
} from '../../src/core/compiler/canonical.js';

const EXPECTED_PAYLOAD_HASH = '43a265a8e52b034c0c623ff5f2ee462bf41046764667ef19f53a8aee82fa9889';

type SampleOverrides = {
  timeoutMs?: number;
  targetX?: number;
  threshold?: number;
  templateId?: string;
};

function sample(overrides: SampleOverrides = {}) {
  const {
    timeoutMs = 1250,
    targetX = 0.123456,
    threshold = 0.876,
    templateId = 'tpl-1',
  } = overrides;
  return {
    schemaVersion: 1,
    id: 'demo.daily',
    version: '1.0.0',
    steps: [
      {
        stepId: 's1',
        action: { kind: 'click', target: { strategy: 'normalized', x: targetX, y: 0.5 } },
        timeoutMs,
        maxRetries: 2,
      },
    ],
    goalAssertions: [
      {
        kind: 'template',
        templateId,
        region: { x: 0.25, y: 0.5, width: 0.125, height: 0.0625 },
        threshold,
      },
    ],
  };
}

test('documented precision constants', () => {
  assert.equal(COORDINATE_DECIMALS, 4);
  assert.equal(DURATION_QUANTUM_MS, 100);
  assert.equal(THRESHOLD_DECIMALS, 2);
});

test('sorts object keys at every depth and keeps array order', () => {
  const ordered = canonicalJson({ b: 1, a: { d: [3, 1, 2], c: true } });
  assert.equal(ordered, '{"a":{"c":true,"d":[3,1,2]},"b":1}');
  assert.equal(ordered, canonicalJson({ a: { c: true, d: [3, 1, 2] }, b: 1 }));
  assert.ok(!ordered.includes('\n'), 'canonical JSON must be a single line');
});

test('drops undefined properties, keeps null, rejects undefined array items', () => {
  assert.equal(canonicalJson({ a: undefined, b: null, c: 0 }), '{"b":null,"c":0}');
  assert.throws(() => canonicalize([1, undefined]), /undefined array item/);
});

test('coordinates keep 4 decimals', () => {
  const text = canonicalJson({ x: 0.123456789, y: 1 / 3, region: { x: 0.000049, width: 0.5 } });
  assert.deepEqual(JSON.parse(text), {
    region: { width: 0.5, x: 0 },
    x: 0.1235,
    y: 0.3333,
  });
  assert.equal(Object.is(roundTo(-0.00004, COORDINATE_DECIMALS), 0), true, '-0 must be 0');
});

test('durations quantize to 100ms and positive values never collapse to 0', () => {
  const parsed = JSON.parse(
    canonicalJson({
      timeoutMs: 1250,
      baseMs: 500,
      maxMs: 8000,
      pollIntervalMs: 249,
      maxRetries: 249,
      durationMs: 0,
    }),
  );
  assert.deepEqual(parsed, {
    baseMs: 500,
    durationMs: 0,
    maxMs: 8000,
    maxRetries: 249,
    pollIntervalMs: 200,
    timeoutMs: 1300,
  });
  assert.equal(quantizeDurationMs(30), 100);
  assert.equal(quantizeDurationMs(-30), 0);
});

test('thresholds keep 2 decimals and other numbers are untouched', () => {
  assert.equal(
    canonicalJson({ threshold: 0.876, ratio: 0.3333 }),
    '{"ratio":0.33,"threshold":0.88}',
  );
  assert.equal(canonicalJson({ strength: 0.123456789 }), '{"strength":0.123456789}');
});

test('rejects non-finite numbers, non-plain objects, bigints and circular references', () => {
  assert.throws(() => canonicalize({ x: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalize({ x: Number.POSITIVE_INFINITY }), /non-finite/);
  assert.throws(() => canonicalize(new Map()), /plain objects/);
  assert.throws(() => canonicalize(new Date()), /plain objects/);
  assert.throws(() => canonicalize(1n), /unsupported/);
  assert.throws(() => canonicalize(() => 1), /unsupported/);

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalize(cyclic), /circular/);
});

test('shared sub-objects are copied, not treated as cycles', () => {
  const shared = { x: 0.5 };
  assert.equal(canonicalJson({ a: shared, b: shared }), '{"a":{"x":0.5},"b":{"x":0.5}}');
});

test('sha256Hex matches the standard empty-input vector', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(
    executableHash({}),
    '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  );
});

test('executableHash is stable across key order and re-canonicalization', () => {
  assert.equal(executableHash(sample()), EXPECTED_PAYLOAD_HASH);
  assert.equal(executableHash(JSON.parse(canonicalJson(sample()))), EXPECTED_PAYLOAD_HASH);

  const reordered = {
    goalAssertions: sample().goalAssertions,
    version: '1.0.0',
    steps: sample().steps,
    id: 'demo.daily',
    schemaVersion: 1,
  };
  assert.equal(executableHash(reordered), EXPECTED_PAYLOAD_HASH);
});

test('executableHash ignores changes below the documented precision', () => {
  // 1251ms 量化后仍是 1300ms；阈值 0.881 保留 2 位后仍是 0.88。
  assert.equal(
    executableHash(sample({ timeoutMs: 1251, threshold: 0.881 })),
    EXPECTED_PAYLOAD_HASH,
  );
});

test('executableHash changes with executable content', () => {
  assert.notEqual(executableHash(sample({ timeoutMs: 1400 })), EXPECTED_PAYLOAD_HASH);
  assert.notEqual(executableHash(sample({ targetX: 0.124456 })), EXPECTED_PAYLOAD_HASH);
  assert.notEqual(executableHash(sample({ templateId: 'tpl-2' })), EXPECTED_PAYLOAD_HASH);
  assert.notEqual(executableHash(sample({ threshold: 0.885 })), EXPECTED_PAYLOAD_HASH);
});
