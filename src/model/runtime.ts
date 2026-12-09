import type { AnyModel, MutableModels, Provider } from '@earendil-works/pi-ai';
import { createModels, createProvider, envApiKeyAuth } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import type { ModelConfig } from './config.js';
import { loadModelConfig } from './config.js';

/**
 * 模型运行时（TRD §5.7）：端点注册、模型发现、模型选择。
 *
 * pi-ai 的 `createModels` 管目录与鉴权，`getAvailable` 只返回凭据齐全的模型。
 * 本层只做三件事：注册一个 OpenAI 兼容端点、拉真实模型列表、按 `auto` 或显式
 * id 选一个。业务代码拿到的是 `ModelPort`，看不到这些细节。
 */

/** 一条可供选择的模型（去掉内部字段，只留人能看懂与决策要用的）。 */
export type ModelChoice = {
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly imageInput: boolean;
  readonly inputPerMTok: number | null;
  readonly outputPerMTok: number | null;
};

/** `auto` 的偏好顺序：先找视觉 + 大上下文的，再退到任意可用模型。 */
const AUTO_PREFERENCE: readonly string[] = ['deepseek-flash', 'deepseek-v4-pro'];

export type ModelRuntime = {
  /** 当前端点下所有可用模型。`refresh` 会触发真实网络拉取。 */
  list(options?: { refresh?: boolean }): Promise<ModelChoice[]>;
  /** 选中的模型；`auto` 在列表里按 `AUTO_PREFERENCE` 挑。 */
  select(modelId: string, available: readonly ModelChoice[]): ModelChoice;
  /** 拿到 pi-ai 的模型对象，供 `complete()` 用。 */
  modelFor(choice: ModelChoice): AnyModel;
  readonly models: MutableModels;
  readonly config: ModelConfig;
};

function toChoice(model: AnyModel): ModelChoice {
  const chat = model as {
    id: string;
    name?: string;
    contextWindow: number;
    maxTokens: number;
    input?: readonly string[];
    cost?: { input?: number; output?: number };
  };
  return {
    id: chat.id,
    name: chat.name ?? chat.id,
    contextWindow: chat.contextWindow,
    maxOutputTokens: chat.maxTokens,
    imageInput: (chat.input ?? []).includes('image'),
    inputPerMTok: chat.cost?.input ?? null,
    outputPerMTok: chat.cost?.output ?? null,
  };
}

function buildProvider(config: ModelConfig): Provider {
  return createProvider({
    id: config.endpointId,
    name: `endpoint ${config.endpointId}`,
    baseUrl: config.baseUrl,
    auth: { apiKey: envApiKeyAuth('Model API key', ['LINGYI_API_KEY', 'DEEPSEEK_API_KEY']) },
    // 静态基线留空：模型列表完全来自端点，避免把过期的目录当成真实能力。
    models: [],
    api: openAICompletionsApi(),
    /**
     * 真实模型发现：`GET {base}/models` 是 OpenAI 兼容端点的标准接口。
     * 失败时不编造列表——返回空，让调用方看到「没有可用模型」而不是假的。
     */
    fetchModels: async (context) => {
      const base = (context.baseUrl ?? config.baseUrl).replace(/\/+$/, '');
      const headers: Record<string, string> = { accept: 'application/json' };
      if (config.apiKey.length > 0) headers.authorization = `Bearer ${config.apiKey}`;
      let response: Response;
      try {
        response = await fetch(`${base}/models`, { headers, signal: context.signal });
      } catch (error) {
        if (context.signal.aborted) return [];
        throw error;
      }
      if (!response.ok) {
        throw new Error(`model list failed: HTTP ${response.status} from ${base}/models`);
      }
      const payload = (await response.json()) as { data?: { id?: string }[] };
      const ids = (payload.data ?? [])
        .map((entry) => entry.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      return ids.map((id) => ({
        id,
        name: id,
        api: 'openai-completions' as const,
        baseUrl: base,
        provider: config.endpointId,
        input: config.imageInput ? (['text', 'image'] as const) : (['text'] as const),
        contextWindow: config.contextWindowTokens,
        maxTokens: config.maxOutputTokens,
      })) as never;
    },
  });
}

export function createModelRuntime(overrides: Partial<ModelConfig> = {}): ModelRuntime {
  const config = loadModelConfig(overrides);
  const models = createModels();
  const provider = buildProvider(config);
  models.setProvider(provider);

  const list: ModelRuntime['list'] = async (options = {}) => {
    if (options.refresh !== false) {
      // refresh 把端点返回的模型写进目录；错误不 reject，返回在 errors 里。
      await models.refresh({ force: true });
    }
    const available = await models.getAvailable();
    return available.map(toChoice);
  };

  const select: ModelRuntime['select'] = (modelId, available) => {
    if (modelId !== 'auto') {
      const exact = available.find((choice) => choice.id === modelId);
      if (exact === undefined) {
        throw new Error(
          `model ${modelId} is not offered by the endpoint; available: ${
            available.map((choice) => choice.id).join(', ') || '(none)'
          }`,
        );
      }
      return exact;
    }
    for (const preferred of AUTO_PREFERENCE) {
      const hit = available.find((choice) => choice.id === preferred);
      if (hit !== undefined) return hit;
    }
    const firstVision = available.find((choice) => choice.imageInput);
    if (firstVision !== undefined) return firstVision;
    if (available.length === 0) {
      throw new Error('endpoint returned no models; check baseUrl and api key');
    }
    return available[0] as ModelChoice;
  };

  const modelFor: ModelRuntime['modelFor'] = (choice) => {
    const model = models.getModel(config.endpointId, choice.id);
    if (model === undefined) {
      throw new Error(`model ${choice.id} disappeared from the catalog; refresh and retry`);
    }
    return model;
  };

  return { list, select, modelFor, models, config };
}
