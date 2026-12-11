import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import {
  RuntimeConfigDialog,
  type RuntimeConfigDialogProps,
} from '../../src/renderer/components/RuntimeConfigDialog.js';
import { formatDateTime } from '../../src/renderer/format.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import {
  runtimeConfigDraft,
  validateRuntimeConfigDraft,
} from '../../src/renderer/state/runtime-config.js';
import { renderMarkup } from './dom.js';

/** 首启运行配置：预填、逐字段校验、保存结果与缺文件引导（NFR-09 全部文案走字典）。 */

const CONFIG: Record<string, unknown> = {
  executable: 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe',
  executableArgs: ['--windowed', '--skip-intro'],
  gameProfilePath: 'C:/LingYi/game-profile.json',
  allowRoots: ['C:/Games/SlayTheSpire2'],
  hostIntegrity: 'high',
  recognizer: 'none',
  taskGoalType: 'custom',
  goalAssertions: [
    {
      kind: 'pixel',
      mode: 'point',
      color: '#7b1b15',
      region: { x: 0, y: 0, width: 1, height: 1 },
      point: { x: 0.05, y: 0.2 },
    },
  ],
  model: {
    baseUrl: 'https://api.deepseek.com',
    endpointId: 'local-endpoint',
    modelId: 'auto',
    apiKeyFile: 'C:/LingYi/model-key.txt',
  },
  budget: { maxSteps: 9, maxDurationMs: 120_000, maxTokens: 9_000 },
  settleMs: 0,
  foreground: false,
};

function dialogProps(overrides: Partial<RuntimeConfigDialogProps> = {}): RuntimeConfigDialogProps {
  return {
    load: {
      path: 'C:/LingYi/data/gui-runtime.json',
      exists: true,
      config: CONFIG,
      error: null,
    },
    loadError: undefined,
    busy: false,
    saveError: undefined,
    saved: undefined,
    onReload: () => undefined,
    onClose: () => undefined,
    onSave: () => undefined,
    ...overrides,
  };
}

function render(overrides: Partial<RuntimeConfigDialogProps> = {}): Promise<string> {
  return renderMarkup(createElement(RuntimeConfigDialog, dialogProps(overrides)));
}

test('预填：配置文档映射到表单，数组逐行、断言 JSON、预算转字符串', () => {
  const draft = runtimeConfigDraft(CONFIG);
  assert.equal(draft.executable, 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe');
  assert.equal(draft.executableArgs, '--windowed\n--skip-intro');
  assert.equal(draft.gameProfilePath, 'C:/LingYi/game-profile.json');
  assert.equal(draft.allowRoots, 'C:/Games/SlayTheSpire2');
  assert.equal(draft.hostIntegrity, 'high');
  assert.equal(draft.recognizer, 'none');
  assert.equal(draft.goalAssertions, JSON.stringify(CONFIG.goalAssertions, null, 2));
  assert.equal(draft.modelBaseUrl, 'https://api.deepseek.com');
  assert.equal(draft.modelEndpointId, 'local-endpoint');
  assert.equal(draft.modelId, 'auto');
  assert.equal(draft.apiKeyFile, 'C:/LingYi/model-key.txt');
  assert.equal(draft.modelTimeoutMs, '120000');
  assert.equal(draft.maxSteps, '9');
  assert.equal(draft.maxDurationMs, '120000');
  assert.equal(draft.maxTokens, '9000');
  assert.equal(draft.settleMs, '0');
  assert.equal(draft.foreground, false);
});

test('预填：缺配置给安全默认值（不伪造路径）', () => {
  const draft = runtimeConfigDraft(null);
  assert.equal(draft.executable, '');
  assert.equal(draft.gameProfilePath, '');
  assert.equal(draft.goalAssertions, '');
  assert.equal(draft.hostIntegrity, 'medium');
  assert.equal(draft.recognizer, 'maa');
  assert.equal(draft.taskGoalType, 'custom');
  assert.equal(draft.modelTimeoutMs, '120000');
  assert.equal(draft.maxSteps, '12');
  assert.equal(draft.maxDurationMs, '600000');
  assert.equal(draft.maxTokens, '200000');
  assert.equal(draft.settleMs, '');
  assert.equal(draft.foreground, false);
});

test('提交：合法草稿生成配置对象，空模型/空根目录键略去、断言解析回 JSON', () => {
  const draft = runtimeConfigDraft(CONFIG);
  const result = validateRuntimeConfigDraft({
    ...draft,
    allowRoots: '',
    modelBaseUrl: '',
    modelEndpointId: '',
    modelId: '',
    apiKeyFile: ' ',
    settleMs: '',
  });
  assert.deepEqual(result.errors, {});
  assert.ok(result.config !== null);
  assert.deepEqual(result.config.goalAssertions, CONFIG.goalAssertions);
  assert.equal('model' in result.config, false);
  assert.equal('allowRoots' in result.config, false);
  assert.equal('settleMs' in result.config, false);
  assert.deepEqual(result.config.budget, { maxSteps: 9, maxDurationMs: 120_000, maxTokens: 9_000 });
  assert.equal(result.config.modelTimeoutMs, 120_000);
  assert.equal(result.config.foreground, false);
});

test('校验：必填、断言 JSON、正整数与等待时间逐字段报错', () => {
  const draft = runtimeConfigDraft(null);
  const result = validateRuntimeConfigDraft({
    ...draft,
    executable: '  ',
    gameProfilePath: '',
    goalAssertions: '[',
    maxSteps: '0',
    maxDurationMs: '1.5',
    maxTokens: '',
    modelTimeoutMs: '999',
    settleMs: '-1',
    modelBaseUrl: 'ftp://example.com',
  });
  assert.equal(result.config, null);
  assert.equal(result.errors.executable, T.runtimeConfig.errors.executable);
  assert.equal(result.errors.gameProfilePath, T.runtimeConfig.errors.gameProfilePath);
  assert.equal(result.errors.goalAssertions, T.runtimeConfig.errors.goalAssertionsJson);
  assert.equal(result.errors.maxSteps, T.runtimeConfig.errors.positiveInteger);
  assert.equal(result.errors.maxDurationMs, T.runtimeConfig.errors.positiveInteger);
  assert.equal(result.errors.maxTokens, T.runtimeConfig.errors.positiveInteger);
  assert.equal(result.errors.modelTimeoutMs, T.runtimeConfig.errors.modelTimeoutMs);
  assert.equal(result.errors.settleMs, T.runtimeConfig.errors.settleMs);
  assert.equal(result.errors.modelBaseUrl, T.runtimeConfig.errors.modelUrl);
});

test('缺文件：显示首启引导与保存入口，路径可见', async () => {
  const html = await render({
    load: {
      path: 'C:/LingYi/data/gui-runtime.json',
      exists: false,
      config: null,
      error: null,
    },
  });
  assert.match(html, new RegExp(T.runtimeConfig.missingTitle));
  assert.match(html, new RegExp(T.runtimeConfig.missingBody));
  assert.match(html, /C:\/LingYi\/data\/gui-runtime\.json/);
  assert.match(html, new RegExp(T.runtimeConfig.save));
});

test('文件不可用：展示服务返回的结构化原因与错误码', async () => {
  const html = await render({
    load: {
      path: 'C:/LingYi/data/gui-runtime.json',
      exists: true,
      config: null,
      error: {
        code: 'CONTRACT_PARAM_INVALID',
        message: 'gui-runtime.json: goalAssertions must be a non-empty array',
      },
    },
  });
  assert.match(html, /goalAssertions must be a non-empty array/);
  assert.match(html, /CONTRACT_PARAM_INVALID/);
});

test('保存成功：显示落盘路径与时间；服务拒绝显示整体错误', async () => {
  const saved = { path: 'C:/LingYi/data/gui-runtime.json', savedAt: '2026-12-10T09:30:00.000Z' };
  const html = await render({ saved });
  assert.match(html, /C:\/LingYi\/data\/gui-runtime\.json/);
  assert.match(html, new RegExp(formatDateTime(saved.savedAt)));

  const failed = await render({ saveError: '保存被拒绝：字段 goalAssertions 未通过服务端校验' });
  assert.match(failed, /goalAssertions/);
});

test('读取失败：通道错误以整体提示展示，表单仍可填写', async () => {
  const html = await render({
    load: undefined,
    loadError: '运行配置读取失败：主进程不可用',
  });
  assert.match(html, /主进程不可用/);
  assert.match(html, new RegExp(T.runtimeConfig.save));
});
