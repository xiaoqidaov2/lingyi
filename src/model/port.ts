import { createHash } from 'node:crypto';
import type {
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  Model,
  TextContent,
} from '@earendil-works/pi-ai';
import { hasApi } from '@earendil-works/pi-ai';
import type { FrameRef } from '../contracts/common.js';
import { ERROR, LingyiError } from '../contracts/errors.js';
import type {
  ActOutput,
  AgentAction,
  CacheObservation,
  CallOptions,
  DecisionInput,
  ModelPort,
  ModelProfile,
  SummaryInput,
  SummaryOutput,
  TokenEstimate,
  Usage,
} from '../contracts/model.js';
import { estimateImageTokens } from '../contracts/tokens.js';
import {
  buildHistoryMessages,
  buildSummaryText,
  buildSystemPrompt,
  buildUserText,
} from './prompt.js';
import {
  classifyProviderFailure,
  DEFAULT_RETRY_POLICY,
  type RetryPolicy,
  retryDelayMs,
} from './retry.js';
import type { ModelChoice, ModelRuntime } from './runtime.js';
import { estimateContextTokens, TokenCalibration } from './tokens.js';

/**
 * `ModelPort` 的真实实现（TRD §5.7）：走标准 OpenAI 兼容协议。
 *
 * 端点形状：`POST {base}/chat/completions`，`messages` 里 user 的 content 是
 * 「文本 + 一张 `data:<mime>;base64,...` 图片」的 parts。解析失败只重试一次
 * （TRD §4.8），第二次仍失败就报 `MODEL_PARSE_FAILED`，不静默降级。
 *
 * Issue #47 补三层成本与可靠性能力：
 *   1. prompt cache：静态 system 在前，按 pi-ai 的端点能力传 `cache_control`
 *      或 `prompt_cache_key`；命中只认 provider 的 `cacheRead`，不伪造。
 *   2. token 校准：每次请求前记下确定性估算，收到 usage 后按模型修正系数。
 *   3. 网络重试：429/5xx/网络错误指数退避 + 抖动，尊重 Retry-After；
 *      401/403 立即失败，abort 立即中断。
 *
 * 密钥只在这个类里被读取；`profile` 里只有引用名，没有值。
 */

export type PiModelPortOptions = {
  runtime: ModelRuntime;
  choice: ModelChoice;
  /** 取最新一帧的字节；由组合根注入，避免适配层依赖帧存储。 */
  frameBytes: (ref: FrameRef) => Promise<Uint8Array | undefined>;
  /** 生成稳定的调用 id；注入以便测试确定。 */
  nextCallId: () => string;
  /** 估算成本用；缺省不报成本（`costUsd: null`，不伪造 0）。 */
  pricing?: {
    inputPerMTok: number;
    outputPerMTok: number;
    cacheReadPerMTok?: number;
    cacheWritePerMTok?: number;
  };
  /** Test seam: override retry policy (delays, attempts, jitter). */
  retry?: Partial<RetryPolicy>;
  /** Test seam: share a calibration across ports of the same model. */
  calibration?: TokenCalibration;
};

type CacheMode = CacheObservation['mode'];

/** What this endpoint/model can actually use; `none` means nothing was configured. */
function cacheModeOf(model: Model<'openai-completions'>): CacheMode {
  const compat = model.compat;
  // pi-ai's compat flags are the endpoint's own declaration; the port does not
  // guess a provider capability from its host or model id.
  if (compat?.cacheControlFormat !== undefined) return 'cache_control';
  if (compat?.promptCacheKeyMode === 'enabled') return 'prompt_cache_key';
  return 'none';
}

/** Cache evidence is provider-reported. Nothing is inferred from configuration. */
function cacheObservationOf(mode: CacheMode, usage: AssistantMessage['usage']): CacheObservation {
  if (usage.cacheRead > 0) return { mode, status: 'hit' };
  return { mode, status: mode === 'none' ? 'unsupported' : 'miss' };
}

function toUsage(message: AssistantMessage, pricing?: PiModelPortOptions['pricing']): Usage {
  const usage = message.usage;
  let costUsd: number | null = null;
  if (pricing !== undefined) {
    const readRate = pricing.cacheReadPerMTok;
    const writeRate = pricing.cacheWritePerMTok;
    // A cache token without its price would make the cost a fabricated number.
    if (
      (usage.cacheRead === 0 || readRate !== undefined) &&
      (usage.cacheWrite === 0 || writeRate !== undefined)
    ) {
      costUsd =
        (usage.input / 1_000_000) * pricing.inputPerMTok +
        (usage.output / 1_000_000) * pricing.outputPerMTok +
        (usage.cacheRead / 1_000_000) * (readRate ?? 0) +
        (usage.cacheWrite / 1_000_000) * (writeRate ?? 0);
    }
  }
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    imageCount: null,
    costUsd,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
  };
}

/** 取出助手回复里的纯文本；思考块与工具调用不算正文。 */
function textOf(message: AssistantMessage): string {
  return message.content
    .filter((part): part is TextContent => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/**
 * 从模型输出里抽出 JSON 对象。
 *
 * 模型常把 JSON 包在 markdown 代码块里，或前后带一句说明。这里只做「找第一个
 * 平衡的花括号对象」，不做宽容解析：抽不出来就是解析失败，由上层重试一次。
 */
export function extractJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced === null ? text : (fenced[1] ?? text);
  const start = body.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < body.length; index += 1) {
    const char = body[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(body.slice(start, index + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** 把 `AgentAction` 校验交回契约；这里只确认「拿到的是对象」。 */
function asActionObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * A history turn rendered as an assistant message. It is not a real prior model
 * reply: the fields are placeholders so the endpoint sees the standard shape,
 * and the text says it was organized from that round's Trace.
 */
function historyAssistantMessage(text: string, timestamp: number): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'history',
    model: 'history',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp,
  };
}

/** Session ids are provider-scoped routing hints, not secrets; clamp to 64 chars. */
function cacheKeyOf(sessionId: string): string {
  return `lingyi-${createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}`;
}

export class PiModelPort implements ModelPort {
  readonly profile: ModelProfile;
  private readonly runtime: ModelRuntime;
  private readonly choice: ModelChoice;
  private readonly frameBytes: PiModelPortOptions['frameBytes'];
  private readonly nextCallId: () => string;
  private readonly pricing: PiModelPortOptions['pricing'];
  private readonly retry: RetryPolicy;
  private readonly calibration: TokenCalibration;

  constructor(options: PiModelPortOptions) {
    this.runtime = options.runtime;
    this.choice = options.choice;
    this.frameBytes = options.frameBytes;
    this.nextCallId = options.nextCallId;
    this.pricing = options.pricing;
    this.retry = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.calibration = options.calibration ?? new TokenCalibration();
    this.profile = {
      id: `${options.runtime.config.endpointId}:${options.choice.id}`,
      endpointId: options.runtime.config.endpointId,
      modelId: options.choice.id,
      credentialRef: options.runtime.config.credentialRef,
      capabilities: {
        imageInput: options.choice.imageInput,
        structuredOutput: 'text_only',
        portableSchema: false,
        contextWindowTokens: options.choice.contextWindow,
        maxOutputTokens: options.choice.maxOutputTokens,
        streaming: false,
      },
      ...(options.pricing === undefined
        ? {}
        : {
            pricing: {
              inputPerMTok: options.pricing.inputPerMTok,
              outputPerMTok: options.pricing.outputPerMTok,
              ...(options.pricing.cacheReadPerMTok === undefined
                ? {}
                : { cacheReadPerMTok: options.pricing.cacheReadPerMTok }),
              ...(options.pricing.cacheWritePerMTok === undefined
                ? {}
                : { cacheWritePerMTok: options.pricing.cacheWritePerMTok }),
              currency: 'USD' as const,
            },
          }),
    };
  }

  async act(input: DecisionInput, opts: CallOptions): Promise<ActOutput> {
    const callId = this.nextCallId();
    const text = buildUserText(input);
    // 没有图时用纯字符串 content：那是 OpenAI 兼容端点最普遍的形态，少一层
    // parts 解析的歧义。有图才升级成 parts 数组。
    let userContent: string | (TextContent | ImageContent)[] = text;
    let imageTokens = 0;

    const frame = input.package.observation.frame;
    if (frame !== null && this.choice.imageInput) {
      const bytes = await this.frameBytes(frame);
      if (bytes !== undefined) {
        userContent = [
          { type: 'text', text },
          {
            type: 'image',
            data: Buffer.from(bytes).toString('base64'),
            mimeType: 'image/png',
          },
        ];
        imageTokens = estimateImageTokens(frame.width, frame.height);
      }
    }

    const now = Date.now();
    const historyMessages: Message[] = [];
    buildHistoryMessages(input.package.history).forEach((message, index) => {
      historyMessages.push(
        message.role === 'user'
          ? { role: 'user', content: message.text, timestamp: now + index }
          : historyAssistantMessage(message.text, now + index),
      );
    });
    const messages: Message[] = [
      ...historyMessages,
      { role: 'user', content: userContent, timestamp: now + historyMessages.length },
    ];
    const currentUserIndex = messages.length - 1;
    const context: Context = {
      systemPrompt: buildSystemPrompt(input.tools, {
        mode: input.mode,
        systemPolicy: input.package.constraints.systemPolicy,
      }),
      messages,
    };

    const attempts = 1 + opts.parseRetries;
    let lastText = '';
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const estimate = this.estimateOf(context, imageTokens);
      const { message, cache } = await this.callOnce(context, opts, imageTokens);
      lastText = textOf(message);

      if (message.errorMessage !== undefined) {
        throw new LingyiError(ERROR.MODEL_REQUEST_FAILED, message.errorMessage);
      }

      const parsed = asActionObject(extractJsonObject(lastText));
      if (parsed !== undefined) {
        return {
          action: parsed as AgentAction,
          rawText: lastText,
          usage: toUsage(message, this.pricing),
          callId,
          cache,
          estimate,
        };
      }
      if (attempt + 1 === attempts) {
        throw new LingyiError(
          ERROR.MODEL_PARSE_FAILED,
          `model did not return a JSON action after ${attempts} attempt(s)`,
          { detail: 'structured_output_unsupported' },
        );
      }
      // 重试时明确要求只输出 JSON（只改当前 user，历史消息保持原样）。
      const retryText = `${text}\n\nYour previous reply was not valid JSON. Reply with the JSON object only.`;
      context.messages[currentUserIndex] = {
        role: 'user',
        content:
          typeof userContent === 'string'
            ? retryText
            : [{ type: 'text', text: retryText }, ...userContent.slice(1)],
        timestamp: Date.now(),
      };
    }

    throw new LingyiError(ERROR.MODEL_PARSE_FAILED, 'model did not return a JSON action');
  }

  async summarize(input: SummaryInput, opts: CallOptions): Promise<SummaryOutput> {
    const context: Context = {
      messages: [{ role: 'user', content: buildSummaryText(input), timestamp: Date.now() }],
    };
    const estimate = this.estimateOf(context, 0);
    const { message, cache } = await this.callOnce(context, opts, 0);
    const text = textOf(message);
    return {
      text,
      usage: toUsage(message, this.pricing),
      callId: this.nextCallId(),
      // 空摘要等于没压缩：调用方应退化为确定性裁剪（§4.9）。
      degraded: text.length === 0,
      cache,
      estimate,
    };
  }

  private estimateOf(context: Context, imageTokens: number): TokenEstimate {
    const raw = estimateContextTokens(context, imageTokens);
    return {
      rawInputTokens: raw,
      inputTokens: this.calibration.estimate(raw),
      factor: this.calibration.current,
    };
  }

  /**
   * One logical model call, with provider-side cache options and the network
   * retry loop. Retries are only for 429/5xx/network failures; auth errors and
   * aborts fail immediately.
   */
  private async callOnce(
    context: Context,
    opts: CallOptions,
    imageTokens: number,
  ): Promise<{ message: AssistantMessage; cache: CacheObservation }> {
    const model = this.runtime.modelFor(this.choice);
    // AnyModel 里还可能是图像/分类模型；会话模型必须走 chat API。
    if (!hasApi(model, 'openai-completions')) {
      throw new LingyiError(
        ERROR.MODEL_CAPABILITY_UNSUPPORTED,
        `model ${this.choice.id} is not an OpenAI-completions chat model`,
      );
    }
    const cacheMode = cacheModeOf(model);
    const wireOptions = {
      signal: opts.signal,
      ...(cacheMode === 'none'
        ? {}
        : {
            cacheRetention: 'short' as const,
            ...(opts.sessionId === undefined ? {} : { sessionId: cacheKeyOf(opts.sessionId) }),
          }),
    };

    for (let attempt = 0; ; attempt += 1) {
      let message: AssistantMessage;
      try {
        message = await this.attemptComplete(model, context, wireOptions, opts);
      } catch (error) {
        if (opts.signal.aborted) {
          throw new LingyiError(ERROR.MODEL_REQUEST_FAILED, 'model call aborted', { cause: error });
        }
        const failure = classifyProviderFailure(error);
        if (!failure.retryable || attempt >= this.retry.maxRetries) {
          throw new LingyiError(failure.code, failure.message, {
            cause: error,
            retryable: failure.retryable,
          });
        }
        const delay = retryDelayMs(failure, attempt, this.retry);
        if (delay === undefined) {
          throw new LingyiError(
            failure.code,
            `${failure.message}; server-requested retry delay exceeds ${this.retry.maxRetryAfterMs}ms`,
            { cause: error },
          );
        }
        try {
          await this.retry.sleep(delay, opts.signal);
        } catch (sleepError) {
          throw new LingyiError(ERROR.MODEL_REQUEST_FAILED, 'model call aborted', {
            cause: sleepError,
          });
        }
        continue;
      }

      const usage = message.usage;
      this.calibration.observe(
        estimateContextTokens(context, imageTokens),
        usage.input + usage.cacheRead + usage.cacheWrite,
      );
      return { message, cache: cacheObservationOf(cacheMode, usage) };
    }
  }

  private async attemptComplete(
    model: Model<'openai-completions'>,
    context: Context,
    wireOptions: Record<string, unknown>,
    opts: CallOptions,
  ): Promise<AssistantMessage> {
    const { promise: timeout, reject: rejectTimeout } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      rejectTimeout(
        new LingyiError(ERROR.MODEL_TIMEOUT, `model call exceeded ${opts.timeoutMs}ms`),
      );
    }, opts.timeoutMs);
    const onAbort = (): void => {
      rejectTimeout(new LingyiError(ERROR.MODEL_REQUEST_FAILED, 'model call aborted'));
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });

    const call = this.runtime.models.complete(model, context, wireOptions);

    // 成功或失败都必须清掉定时器：一个已 settle 的调用不该把进程挂到 timeoutMs。
    // 之前漏了这一步，CLI 每次成功调用后都要空等到超时才退出。
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
    }
  }
}
