import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import {
  DEFAULT_SETTINGS,
  SETTINGS_AUDIT_FILE,
  SETTINGS_FILE,
  SettingsStore,
} from '../../src/core/store/settings-store.js';

/**
 * settings.json 与 settings-audit.jsonl（TRD §3.12「设置写入口」、§9.4）。
 *
 * 覆盖：缺省不落盘、原子写、字段合并、非法字段与坏文件不覆盖、审计追加且不含密钥。
 */

const NOW = 1_767_000_000_000; // 2025-12-27T…Z；只要求固定。
const clock = { now: () => NOW };

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'lingyi-settings-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
}

test('缺省：不创建文件，返回默认预算与语言', async (t) => {
  const root = await tempRoot(t);
  const store = new SettingsStore(root, { clock, actor: 'cli' });
  const view = await store.get();
  assert.deepEqual(view, {
    defaultBudget: { maxSteps: 12, maxDurationMs: 600_000, maxTokens: 200_000 },
    language: 'zh-CN',
  });
  assert.deepEqual(view, DEFAULT_SETTINGS);
  await assert.rejects(() => readFile(path.join(root, SETTINGS_FILE), 'utf8'), { code: 'ENOENT' });
  await assert.rejects(() => readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8'), {
    code: 'ENOENT',
  });
});

test('写：原子落盘 settings.json，并追加一条含 who/at/changed 的审计', async (t) => {
  const root = await tempRoot(t);
  const store = new SettingsStore(root, { clock, actor: 'gui' });
  const view = await store.set({ modelProfileName: '本地模型', language: 'zh-CN' });
  assert.equal(view.modelProfileName, '本地模型');

  const stored = await readJson(path.join(root, SETTINGS_FILE));
  assert.equal(stored.schemaVersion, 1);
  assert.equal(stored.modelProfileName, '本地模型');
  assert.equal(stored.language, 'zh-CN');
  assert.deepEqual(stored.defaultBudget, DEFAULT_SETTINGS.defaultBudget);
  assert.equal(stored.updatedAt, new Date(NOW).toISOString());

  const lines = (await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  const audit = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
  assert.equal(audit.who, 'gui');
  assert.equal(audit.at, new Date(NOW).toISOString());
  assert.deepEqual(audit.changed, ['modelProfileName']);

  const entries = await readdir(root);
  assert.equal(
    entries.some((entry) => entry.includes('.tmp-')),
    false,
    `atomic write must leave no temp files: ${entries.join(', ')}`,
  );
});

test('预算局部更新与现有值合并，审计 before/after 只含被改字段', async (t) => {
  const root = await tempRoot(t);
  const store = new SettingsStore(root, { clock, actor: 'cli' });
  await store.set({ defaultBudget: { maxSteps: 20, maxDurationMs: 900_000, maxTokens: 100_000 } });
  const view = await store.set({
    defaultBudget: { maxSteps: 8, maxDurationMs: 900_000, maxTokens: 100_000 },
  });
  assert.equal(view.defaultBudget.maxSteps, 8);
  assert.equal(view.defaultBudget.maxDurationMs, 900_000);

  const lines = (await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 2);
  const audit = JSON.parse(lines[1] ?? '{}') as Record<string, unknown>;
  assert.deepEqual(audit.changed, ['defaultBudget']);
  assert.deepEqual(audit.before, {
    defaultBudget: { maxSteps: 20, maxDurationMs: 900_000, maxTokens: 100_000 },
  });
  assert.deepEqual(audit.after, {
    defaultBudget: { maxSteps: 8, maxDurationMs: 900_000, maxTokens: 100_000 },
  });
});

test('非法字段拒绝且不改文件：密钥永远不进入 settings 与审计', async (t) => {
  const root = await tempRoot(t);
  const store = new SettingsStore(root, { clock, actor: 'gui' });
  await store.set({ modelProfileName: '本地模型' });
  const before = await readFile(path.join(root, SETTINGS_FILE), 'utf8');
  const auditBefore = await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8');

  const secret = 'sk-SECRET-VALUE-MUST-NOT-LEAK';
  await assert.rejects(
    () => store.set({ apiKey: secret } as unknown as Parameters<typeof store.set>[0]),
    (error: unknown) => {
      assert.ok(error instanceof LingyiError);
      assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
      return true;
    },
  );

  assert.equal(await readFile(path.join(root, SETTINGS_FILE), 'utf8'), before);
  assert.equal(await readFile(path.join(root, SETTINGS_AUDIT_FILE), 'utf8'), auditBefore);
  const all = `${await readFile(path.join(root, SETTINGS_FILE), 'utf8')}${await readFile(
    path.join(root, SETTINGS_AUDIT_FILE),
    'utf8',
  )}`;
  assert.equal(all.includes(secret), false);
});

test('坏 settings.json 读取与写入都拒绝，且不覆盖原文件', async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, SETTINGS_FILE);
  const broken = '{"schemaVersion":1}\n';
  await writeFile(file, broken, 'utf8');
  const store = new SettingsStore(root, { clock, actor: 'gui' });

  for (const call of [() => store.get(), () => store.set({ language: 'zh-CN' })]) {
    await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof LingyiError);
      assert.equal(error.code, ERROR.CONTRACT_PARAM_INVALID);
      return true;
    });
  }
  assert.equal(await readFile(file, 'utf8'), broken);
});

test('空更新是 no-op：不写文件、不追加审计', async (t) => {
  const root = await tempRoot(t);
  const store = new SettingsStore(root, { clock, actor: 'cli' });
  await store.get();
  await assert.rejects(
    () => store.set({}),
    (error: unknown) => error instanceof LingyiError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
  await assert.rejects(() => readFile(path.join(root, SETTINGS_FILE), 'utf8'), { code: 'ENOENT' });
});
