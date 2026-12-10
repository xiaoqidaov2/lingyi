import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from '../../src/cli/run.js';

const ASSERTION = JSON.stringify({
  kind: 'template',
  templateId: 'goal',
  region: { x: 0, y: 0, width: 1, height: 1 },
  threshold: 0.9,
});

test('run --resume 解析出 runId，且不要求 --mode 的 trace-in', () => {
  const options = parseArgs([
    'run',
    '--resume',
    'run-40',
    '--executable',
    'C:/game/game.exe',
    '--game-profile',
    'profile.json',
    '--goal',
    'continue the run',
    '--goal-assertion',
    ASSERTION,
    '--data-root',
    'C:/data',
    '--host-integrity',
    'medium',
  ]);
  assert.equal(options.resumeRunId, 'run-40');
  assert.equal(options.mode, 'explore');
  assert.equal(options.dataRoot, 'C:/data');
});

test('run --resume 缺值时给出用法错误', () => {
  assert.throws(
    () =>
      parseArgs([
        'run',
        '--resume',
        '--executable',
        'C:/game/game.exe',
        '--game-profile',
        'profile.json',
        '--goal',
        'continue the run',
        '--goal-assertion',
        ASSERTION,
        '--data-root',
        'C:/data',
      ]),
    /--resume needs a value/,
  );
});
