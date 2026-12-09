import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evidenceRefSchema,
  frameRefSchema,
  jsonPatchOpSchema,
  regionSchema,
  relPointSchema,
  runModeSchema,
  sideEffectLevelSchema,
  terminalStateSchema,
} from '../../src/contracts/common.js';

const sha = 'a'.repeat(64);

test('rel point accepts only normalized coordinates', () => {
  assert.deepEqual(relPointSchema.parse({ x: 0, y: 1 }), { x: 0, y: 1 });
  assert.equal(relPointSchema.safeParse({ x: -0.01, y: 0.5 }).success, false);
  assert.equal(relPointSchema.safeParse({ x: 0.5, y: 1.01 }).success, false);
  assert.equal(relPointSchema.safeParse({ x: 0.5, y: 0.5, z: 0 }).success, false);
});

test('region uses width/height names and normalized bounds', () => {
  assert.equal(regionSchema.safeParse({ x: 0, y: 0, width: 0.5, height: 0.5 }).success, true);
  assert.equal(regionSchema.safeParse({ x: 0, y: 0, w: 0.5, h: 0.5 }).success, false);
  assert.equal(regionSchema.safeParse({ x: 0, y: 0, width: 1.5, height: 0.5 }).success, false);
});

test('frame ref rejects absolute paths, traversal and malformed hashes', () => {
  const frame = {
    sha256: sha,
    relPath: `blobs/sha256/aa/${sha}.png`,
    width: 960,
    height: 720,
    space: 'screenshot' as const,
    kind: 'full' as const,
    capturedAt: '2026-12-08T12:00:00Z',
  };

  assert.deepEqual(frameRefSchema.parse(frame), frame);
  assert.equal(frameRefSchema.safeParse({ ...frame, relPath: '../escape.png' }).success, false);
  assert.equal(frameRefSchema.safeParse({ ...frame, relPath: '/absolute.png' }).success, false);
  assert.equal(frameRefSchema.safeParse({ ...frame, sha256: 'A'.repeat(64) }).success, false);
  assert.equal(frameRefSchema.safeParse({ ...frame, width: 0 }).success, false);
  assert.equal(
    frameRefSchema.safeParse({ ...frame, region: { x: 0, y: 0, width: 0.5, height: 0.5 } }).success,
    true,
  );
});

test('evidence ref needs at least one locator', () => {
  assert.equal(evidenceRefSchema.safeParse({}).success, false);
  assert.equal(evidenceRefSchema.safeParse({ seq: 1 }).success, true);
  assert.equal(evidenceRefSchema.safeParse({ traceId: 'trace-1', frameSha256: sha }).success, true);
});

test('enums reject near-miss values', () => {
  assert.equal(sideEffectLevelSchema.safeParse('readOnly').success, true);
  assert.equal(sideEffectLevelSchema.safeParse('readonly').success, false);
  assert.equal(terminalStateSchema.safeParse('Done').success, true);
  assert.equal(terminalStateSchema.safeParse('done').success, false);
  assert.equal(runModeSchema.safeParse('rerun').success, true);
  assert.equal(runModeSchema.safeParse('replay').success, true);
  assert.equal(runModeSchema.safeParse('replayback').success, false);
});

test('json patch ops are limited to add, remove and replace', () => {
  assert.equal(
    jsonPatchOpSchema.safeParse({ op: 'replace', path: '/steps/0', value: 1 }).success,
    true,
  );
  assert.equal(jsonPatchOpSchema.safeParse({ op: 'move', path: '/steps/0' }).success, false);
  assert.equal(jsonPatchOpSchema.safeParse({ op: 'remove', path: '' }).success, false);
});
