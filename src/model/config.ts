import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

/**
 * 模型端点配置（TRD §4.10A、§5.7）。
 *
 * 三条硬约束：
 *   1. 配置标识（`endpointId`/`modelId`/`credentialRef`）永远不进事件、Trace 或日志（TRD §3.11）。
 *   2. 密钥只在适配层读取，不进任何返回值。
 *   3. 端点只接 OpenAI 兼容 API；不得在业务代码里出现厂商名。
 */

export type ModelConfig = {
  /** 端点基址，例如 `https://api.deepseek.com`。 */
  readonly baseUrl: string;
  /** 配置标识；用于 profile，不会是密钥。 */
  readonly endpointId: string;
  /** 选中的模型 id；`auto` 表示从列表里按偏好挑。 */
  readonly modelId: string;
  /** 密钥引用（不是密钥本身）；用于 profile。 */
  readonly credentialRef: string;
  /** 实际密钥值。只在适配层内部使用。 */
  readonly apiKey: string;
  /** 能力覆盖：端点没有自带目录时用到。 */
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly imageInput: boolean;
};

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const DEFAULT_MAX_OUTPUT = 64_000;

function firstEnv(names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** 密钥文件候选路径：显式配置优先，其次工作区内的私有文件。 */
function readKeyFile(): string | undefined {
  const explicit = firstEnv(['LINGYI_API_KEY_FILE', 'DEEPSEEK_API_KEY_FILE']);
  const candidates =
    explicit !== undefined
      ? [explicit]
      : [
          path.join(process.cwd(), '.secrets', 'model-key'),
          path.join(process.cwd(), '.secrets', 'deepseek-key'),
        ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const value = readFileSync(candidate, 'utf8').trim();
    if (value.length > 0) return value;
  }
  return undefined;
}

/**
 * 读取配置。缺密钥时抛错，不返回一个「看起来能用」的空配置——
 * 让调用方在第一个请求前就知道配置不全，而不是等到 401。
 */
export function loadModelConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  const apiKey =
    overrides.apiKey ?? firstEnv(['LINGYI_API_KEY', 'DEEPSEEK_API_KEY']) ?? readKeyFile();
  if (apiKey === undefined || apiKey.length === 0) {
    throw new Error(
      'no model API key: set LINGYI_API_KEY / DEEPSEEK_API_KEY, or write .secrets/model-key, or pass --api-key-file',
    );
  }

  return {
    baseUrl:
      overrides.baseUrl ?? firstEnv(['LINGYI_BASE_URL', 'DEEPSEEK_BASE_URL']) ?? DEFAULT_BASE_URL,
    endpointId: overrides.endpointId ?? firstEnv(['LINGYI_ENDPOINT_ID']) ?? 'local-endpoint',
    modelId: overrides.modelId ?? firstEnv(['LINGYI_MODEL']) ?? 'auto',
    credentialRef: overrides.credentialRef ?? 'model-key',
    apiKey,
    contextWindowTokens: overrides.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW,
    maxOutputTokens: overrides.maxOutputTokens ?? DEFAULT_MAX_OUTPUT,
    imageInput: overrides.imageInput ?? true,
  };
}

/** 配置是否齐全（不读密钥，只判断是否存在）。 */
export function hasModelCredentials(): boolean {
  const key = firstEnv(['LINGYI_API_KEY', 'DEEPSEEK_API_KEY']);
  if (key !== undefined && key.length > 0) return true;
  return readKeyFile() !== undefined;
}
