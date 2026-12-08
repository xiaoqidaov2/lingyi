import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ERROR,
  ERROR_DETAILS,
  errorCodeSchema,
  isErrorCode,
  isRegisteredDetail,
} from '../../src/contracts/errors.js';

const codes = Object.values(ERROR);

test('ERROR constants are self-named, unique and uppercase snake_case', () => {
  for (const [key, value] of Object.entries(ERROR)) {
    assert.equal(value, key, `ERROR.${key} must map to its own name`);
  }
  assert.equal(new Set(codes).size, codes.length, 'ERROR values must be unique');
  assert.ok(codes.length > 0);
  for (const code of codes) {
    assert.match(code, /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/, `bad error code: ${code}`);
  }
});

test('errorCodeSchema accepts every registered code and rejects unregistered strings', () => {
  for (const code of codes) {
    assert.equal(errorCodeSchema.parse(code), code);
  }
  assert.equal(errorCodeSchema.options.length, codes.length);

  const rejected = [
    '',
    'DEVICE_',
    'device_timeout',
    'NOT_A_REGISTERED_CODE',
    'DEVICE_TIMEOUT ',
    'CONTRACT_VALIDATION_FAILEDX',
  ];
  for (const value of rejected) {
    assert.equal(errorCodeSchema.safeParse(value).success, false, `must reject: ${value}`);
  }
  assert.equal(errorCodeSchema.safeParse(undefined).success, false);
});

test('ERROR_DETAILS only registers details under registered codes', () => {
  for (const code of Object.keys(ERROR_DETAILS)) {
    assert.ok(isErrorCode(code), `ERROR_DETAILS key is not a registered code: ${code}`);
  }
});

test('registered details are unique lowercase snake_case values', () => {
  for (const [code, details] of Object.entries(ERROR_DETAILS)) {
    assert.ok(details.length > 0, `ERROR_DETAILS.${code} must not be empty`);
    assert.equal(
      new Set(details).size,
      details.length,
      `ERROR_DETAILS.${code} contains duplicate details`,
    );
    for (const detail of details) {
      assert.match(detail, /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/, `bad detail: ${code}/${detail}`);
    }
  }
});

test('isErrorCode narrows registered codes only', () => {
  for (const code of codes) {
    assert.equal(isErrorCode(code), true, code);
  }
  const rejected = [
    '',
    'RUN_',
    'run_already_active',
    'RUN_ALREADY_ACTIVES',
    'toString',
    '__proto__',
    'constructor',
  ];
  for (const value of rejected) {
    assert.equal(isErrorCode(value), false, `must reject: ${value}`);
  }
});

test('isRegisteredDetail matches only code/detail pairs from ERROR_DETAILS', () => {
  assert.equal(isRegisteredDetail(ERROR.BUDGET_EXCEEDED, 'step_budget_exceeded'), true);
  assert.equal(isRegisteredDetail(ERROR.CANDIDATE_INVALID, 'progress_fields_missing'), true);
  assert.equal(isRegisteredDetail(ERROR.DEVICE_CAPTURE_FAILED, 'black_frame'), true);

  // Code without registered details.
  assert.equal(isRegisteredDetail(ERROR.CONTRACT_VALIDATION_FAILED, 'black_frame'), false);
  // Detail registered under a different code.
  assert.equal(isRegisteredDetail(ERROR.CANDIDATE_INVALID, 'black_frame'), false);
  // Near misses.
  assert.equal(isRegisteredDetail(ERROR.DEVICE_CAPTURE_FAILED, 'black-frame'), false);
  assert.equal(isRegisteredDetail(ERROR.DEVICE_CAPTURE_FAILED, 'BLACK_FRAME'), false);
  assert.equal(isRegisteredDetail(ERROR.DEVICE_CAPTURE_FAILED, ''), false);

  // Every registered pair resolves.
  for (const [code, details] of Object.entries(ERROR_DETAILS)) {
    if (!isErrorCode(code)) assert.fail(`unregistered code in ERROR_DETAILS: ${code}`);
    for (const detail of details) {
      assert.equal(isRegisteredDetail(code, detail), true, `${code}/${detail}`);
    }
  }
});
