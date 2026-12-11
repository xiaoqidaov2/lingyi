import { T } from '../i18n/zh-CN.js';

/**
 * 运行配置表单的纯状态逻辑：配置文档 ⇄ 草稿字符串，以及保存前的逐字段校验。
 *
 * 表单把数字与数组都当文本编辑（逐行、JSON 文本域），提交时统一转换；这里不访问
 * IPC 也不读文件，服务端 `parseGuiRuntimeConfig` 仍是唯一权威校验。
 */

export const HOST_INTEGRITY_LEVELS = ['untrusted', 'low', 'medium', 'high', 'system'] as const;
export type HostIntegrityLevel = (typeof HOST_INTEGRITY_LEVELS)[number];

export const RECOGNIZER_CHOICES = ['maa', 'none'] as const;
export type RecognizerChoice = (typeof RECOGNIZER_CHOICES)[number];

export type RuntimeConfigDraft = {
  executable: string;
  executableArgs: string;
  gameProfilePath: string;
  allowRoots: string;
  hostIntegrity: HostIntegrityLevel;
  recognizer: RecognizerChoice;
  taskGoalType: string;
  goalAssertions: string;
  modelBaseUrl: string;
  modelEndpointId: string;
  modelId: string;
  apiKeyFile: string;
  modelTimeoutMs: string;
  maxSteps: string;
  maxDurationMs: string;
  maxTokens: string;
  settleMs: string;
  foreground: boolean;
};

export type RuntimeConfigErrors = Partial<Record<keyof RuntimeConfigDraft, string>>;

const DEFAULT_BUDGET = { maxSteps: 12, maxDurationMs: 600_000, maxTokens: 200_000 } as const;
/** 与服务端 `DEFAULT_GUI_MODEL_TIMEOUT_MS` 同值：带图调用 25–45s，30s 太短（#91）。 */
const DEFAULT_MODEL_TIMEOUT_MS = 120_000;
const MIN_MODEL_TIMEOUT_MS = 1_000;

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function lineTextOf(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.filter((entry): entry is string => typeof entry === 'string').join('\n');
}

function numberTextOf(value: unknown, fallback: number): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : String(fallback);
}

/** 配置文档（或缺失）→ 可编辑草稿；缺失时只给预算/识别默认值，不伪造路径。 */
export function runtimeConfigDraft(config: Record<string, unknown> | null): RuntimeConfigDraft {
  const source = config ?? {};
  const budget = recordOf(source.budget);
  const model = recordOf(source.model);
  const integrity =
    HOST_INTEGRITY_LEVELS.find((level) => level === source.hostIntegrity) ?? 'medium';
  const recognizer: RecognizerChoice = source.recognizer === 'none' ? 'none' : 'maa';
  return {
    executable: textOf(source.executable),
    executableArgs: lineTextOf(source.executableArgs),
    gameProfilePath: textOf(source.gameProfilePath),
    allowRoots: lineTextOf(source.allowRoots),
    hostIntegrity: integrity,
    recognizer,
    taskGoalType: textOf(source.taskGoalType) || 'custom',
    goalAssertions: Array.isArray(source.goalAssertions)
      ? JSON.stringify(source.goalAssertions, null, 2)
      : '',
    modelBaseUrl: textOf(model.baseUrl),
    modelEndpointId: textOf(model.endpointId),
    modelId: textOf(model.modelId),
    apiKeyFile: textOf(model.apiKeyFile),
    modelTimeoutMs: numberTextOf(source.modelTimeoutMs, DEFAULT_MODEL_TIMEOUT_MS),
    maxSteps: numberTextOf(budget.maxSteps, DEFAULT_BUDGET.maxSteps),
    maxDurationMs: numberTextOf(budget.maxDurationMs, DEFAULT_BUDGET.maxDurationMs),
    maxTokens: numberTextOf(budget.maxTokens, DEFAULT_BUDGET.maxTokens),
    settleMs: typeof source.settleMs === 'number' ? String(source.settleMs) : '',
    foreground: source.foreground === true,
  };
}

function linesOf(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * 提交前校验并生成服务端配置。任何字段错误都阻止发送；返回 `config: null` 时调用方
 * 只展示 `errors`，不触碰服务端。
 */
export function validateRuntimeConfigDraft(draft: RuntimeConfigDraft): {
  errors: RuntimeConfigErrors;
  config: Record<string, unknown> | null;
} {
  const errors: RuntimeConfigErrors = {};

  const executable = draft.executable.trim();
  if (executable.length === 0) errors.executable = T.runtimeConfig.errors.executable;
  const gameProfilePath = draft.gameProfilePath.trim();
  if (gameProfilePath.length === 0) {
    errors.gameProfilePath = T.runtimeConfig.errors.gameProfilePath;
  }

  let goalAssertions: unknown[] | undefined;
  const assertionsText = draft.goalAssertions.trim();
  if (assertionsText.length === 0) {
    errors.goalAssertions = T.runtimeConfig.errors.goalAssertionsEmpty;
  } else {
    try {
      const parsed: unknown = JSON.parse(assertionsText);
      if (Array.isArray(parsed) && parsed.length > 0) goalAssertions = parsed;
      else errors.goalAssertions = T.runtimeConfig.errors.goalAssertionsEmpty;
    } catch {
      errors.goalAssertions = T.runtimeConfig.errors.goalAssertionsJson;
    }
  }

  const positive = (key: 'maxSteps' | 'maxDurationMs' | 'maxTokens'): number | undefined => {
    const raw = draft[key].trim();
    if (!/^[1-9]\d*$/.test(raw)) {
      errors[key] = T.runtimeConfig.errors.positiveInteger;
      return undefined;
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) {
      errors[key] = T.runtimeConfig.errors.positiveInteger;
      return undefined;
    }
    return value;
  };
  const maxSteps = positive('maxSteps');
  const maxDurationMs = positive('maxDurationMs');
  const maxTokens = positive('maxTokens');

  let modelTimeoutMs: number | undefined;
  const timeoutText = draft.modelTimeoutMs.trim();
  const timeoutValue = /^[1-9]\d*$/.test(timeoutText) ? Number(timeoutText) : Number.NaN;
  if (!Number.isSafeInteger(timeoutValue) || timeoutValue < MIN_MODEL_TIMEOUT_MS) {
    errors.modelTimeoutMs = T.runtimeConfig.errors.modelTimeoutMs;
  } else {
    modelTimeoutMs = timeoutValue;
  }

  let settleMs: number | undefined;
  const settleText = draft.settleMs.trim();
  if (settleText.length > 0) {
    const value = /^(0|[1-9]\d*)$/.test(settleText) ? Number(settleText) : Number.NaN;
    if (!Number.isSafeInteger(value)) errors.settleMs = T.runtimeConfig.errors.settleMs;
    else settleMs = value;
  }

  const modelBaseUrl = draft.modelBaseUrl.trim();
  if (modelBaseUrl.length > 0 && !/^https?:\/\//i.test(modelBaseUrl)) {
    errors.modelBaseUrl = T.runtimeConfig.errors.modelUrl;
  }
  const modelEndpointId = draft.modelEndpointId.trim();
  const modelId = draft.modelId.trim();
  const apiKeyFile = draft.apiKeyFile.trim();

  if (
    Object.keys(errors).length > 0 ||
    goalAssertions === undefined ||
    maxSteps === undefined ||
    maxDurationMs === undefined ||
    maxTokens === undefined ||
    modelTimeoutMs === undefined
  ) {
    return { errors, config: null };
  }

  const config: Record<string, unknown> = {
    executable,
    executableArgs: linesOf(draft.executableArgs),
    gameProfilePath,
    hostIntegrity: draft.hostIntegrity,
    recognizer: draft.recognizer,
    taskGoalType: draft.taskGoalType.trim() || 'custom',
    goalAssertions,
    budget: { maxSteps, maxDurationMs, maxTokens },
    modelTimeoutMs,
    foreground: draft.foreground,
  };
  const allowRoots = linesOf(draft.allowRoots);
  if (allowRoots.length > 0) config.allowRoots = allowRoots;
  if (settleMs !== undefined) config.settleMs = settleMs;

  const model: Record<string, unknown> = {};
  if (modelBaseUrl.length > 0) model.baseUrl = modelBaseUrl;
  if (modelEndpointId.length > 0) model.endpointId = modelEndpointId;
  if (modelId.length > 0) model.modelId = modelId;
  if (apiKeyFile.length > 0) model.apiKeyFile = apiKeyFile;
  if (Object.keys(model).length > 0) config.model = model;

  return { errors, config };
}
