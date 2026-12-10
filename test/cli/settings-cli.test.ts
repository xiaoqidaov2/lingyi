import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { type CliIO, runCli } from '../../src/cli/index.js';
import { SETTINGS_AUDIT_FILE, SETTINGS_FILE } from '../../src/core/store/settings-store.js';

/**
 * `lingyi settings get|set`（TRD §3.12、§9.4）：与 GUI 共用同一 settings store。
 */

type Captured = { io: CliIO; out: string[]; err: string[] };

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line) => out.push(line), err: (line) => err.push(line) } };
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'lingyi-settings-cli-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function lastJson<T>(output: string[]): T {
  return JSON.parse(output.join('\n')) as T;
}

type SettingsJson = {
  modelProfileName?: string;
  defaultBudget: { maxSteps: number; maxDurationMs: number; maxTokens: number };
  language: string;
};

test('settings get 在缺省时输出默认预算与语言', async (t) => {
  const root = await tempRoot(t);
  const captured = capture();
  const code = await runCli(['--root', root, 'settings', 'get'], { io: captured.io });
  assert.equal(code, 0, captured.err.join('\n'));
  const view = lastJson<SettingsJson>(captured.out);
  assert.equal(view.language, 'zh-CN');
  assert.deepEqual(view.defaultBudget, {
    maxSteps: 12,
    maxDurationMs: 600_000,
    maxTokens: 200_000,
  });
});

test('settings set 全字段写入，settings get 读回同一值，审计 who=cli', async (t) => {
  const root = await tempRoot(t);
  const set = capture();
  const code = await runCli(
    [
      '--root',
      root,
      'settings',
      'set',
      '--model-profile',
      '本地模型',
      '--max-steps',
      '24',
      '--max-duration-ms',
      '120000',
      '--max-tokens',
      '9000',
      '--language',
      'zh-CN',
    ],
    { io: set.io },
  );
  assert.equal(code, 0, set.err.join('\n'));
  const written = lastJson<SettingsJson>(set.out);
  assert.equal(written.modelProfileName, '本地模型');
  assert.equal(written.defaultBudget.maxSteps, 24);

  const got = capture();
  assert.equal(await runCli(['--root', root, 'settings', 'get'], { io: got.io }), 0);
  assert.deepEqual(lastJson<SettingsJson>(got.out), written);

  const stored = JSON.parse(
    await readFile(path.join(root, SETTINGS_FILE), 'utf8'),
  ) as SettingsJson & {
    schemaVersion?: number;
    updatedAt?: string;
  };
  assert.equal(stored.schemaVersion, 1);
  assert.equal(typeof stored.updatedAt, 'string');
  assert.equal(stored.modelProfileName, written.modelProfileName);
  assert.deepEqual(stored.defaultBudget, written.defaultBudget);
  assert.equal(stored.language, written.language);
  const audit = await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8');
  assert.match(audit, /"who":"cli"/);
});

test('settings set 只给 --max-steps 时其余预算保持既有值', async (t) => {
  const root = await tempRoot(t);
  const first = capture();
  assert.equal(
    await runCli(
      [
        '--root',
        root,
        'settings',
        'set',
        '--max-steps',
        '20',
        '--max-duration-ms',
        '900000',
        '--max-tokens',
        '100000',
      ],
      { io: first.io },
    ),
    0,
  );
  const second = capture();
  assert.equal(
    await runCli(['--root', root, 'settings', 'set', '--max-steps', '7'], { io: second.io }),
    0,
  );
  assert.deepEqual(lastJson<SettingsJson>(second.out).defaultBudget, {
    maxSteps: 7,
    maxDurationMs: 900_000,
    maxTokens: 100_000,
  });
});

test('settings set 非法整数与空更新退出 1 且不落盘', async (t) => {
  const root = await tempRoot(t);
  for (const argv of [['--max-steps', 'abc'], ['--max-steps', '0'], ['--language', 'en-US'], []]) {
    const captured = capture();
    const code = await runCli(['--root', root, 'settings', 'set', ...argv], { io: captured.io });
    assert.equal(code, 1, `expected failure for ${argv.join(' ') || '<empty>'}`);
  }
  await assert.rejects(() => readFile(path.join(root, SETTINGS_FILE), 'utf8'), { code: 'ENOENT' });
});

test('settings 未知子命令退出 1', async () => {
  const captured = capture();
  assert.equal(await runCli(['settings', 'explode'], { io: captured.io }), 1);
  assert.match(captured.err.join('\n'), /settings/);
});
