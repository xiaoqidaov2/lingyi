import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import { FileArtifactStore } from '../../src/core/trace/artifact-store.js';

test('FileArtifactStore writes the full result under the data root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lingyi-artifacts-'));
  try {
    const store = new FileArtifactStore(root);
    const content = 'line 1\n'.repeat(2000);
    const ref = await store.put({
      runId: 'run-1',
      stepId: 'step-001',
      name: 'shell.json',
      content,
    });

    assert.equal(ref.relPath, 'tool-results/run-1/step-001/shell.json');
    assert.equal(ref.bytes, Buffer.byteLength(content, 'utf8'));
    assert.match(ref.sha256, /^[0-9a-f]{64}$/);
    assert.equal(await readFile(join(root, ...ref.relPath.split('/')), 'utf8'), content);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('FileArtifactStore refuses a name that could escape the run directory', async () => {
  const store = new FileArtifactStore(tmpdir());
  await assert.rejects(
    store.put({ runId: 'run-1', stepId: 'step-001', name: '../escape.txt', content: 'x' }),
    (error: unknown) => error instanceof LingyiError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});
