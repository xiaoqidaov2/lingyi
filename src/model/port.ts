import type {
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  TextContent,
} from '@earendil-works/pi-ai';
import { hasApi } from '@earendil-works/pi-ai';
import type { FrameRef } from '../contracts/common.js';
import { ERROR, LingyiError } from '../contracts/errors.js';
import type {
  ActOutput,
  AgentAction,
  CallOptions,
  DecisionInput,
  ModelPort,
  ModelProfile,
  SummaryInput,
  SummaryOutput,
  Usage,
} from '../contracts/model.js';
import {
  buildHistoryMessages,
  buildSummaryText,
  buildSystemPrompt,
  buildUserText,
} from './prompt.js';
import type { ModelChoice, ModelRuntime } from './runtime.js';

/**
 * `ModelPort` 的真实实现（TRD §5.7）：走标准 OpenAI 兼容协议。
 *
 * 端点形状：`POST {base}/chat/completions`，`messages` 里 user 的 content 是
 * 「文本 + 一张 `data:<mime>;base64,...` 图片」的 parts。解析失败只重试一次
 * （TRD §4.8），第二次仍失败就报 `MODEL_PARSE_FAILED`，不静默降级。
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
  pricing?: { inputPerMTok: number; outputPerMTok: number };
};

function toUsage(message: AssistantMessage, pricing?: PiModelPortOptions['pricing']): Usage {
  const usage = message.usage;
  const costUsd =
    pricing === undefined
      ? null
      : (usage.input / 1_000_000) * pricing.inputPerMTok +
        (usage.output / 1_000_000) * pricing.outputPerMTok;
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    imageCount: null,
    costUsd,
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

export class PiModelPort implements ModelPort {
  readonly profile: ModelProfile;
  private readonly runtime: ModelRuntime;
  private readonly choice: ModelChoice;
  private readonly frameBytes: PiModelPortOptions['frameBytes'];
  private readonly nextCallId: () => string;
  private readonly pricing: PiModelPortOptions['pricing'];

  constructor(options: PiModelPortOptions) {
    this.runtime = options.runtime;
    this.choice = options.choice;
    this.frameBytes = options.frameBytes;
    this.nextCallId = options.nextCallId;
    this.pricing = options.pricing;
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
      const message = await this.complete(context, opts);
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
    const message = await this.complete(context, opts);
    const text = textOf(message);
    return {
      text,
      usage: toUsage(message, this.pricing),
      callId: this.nextCallId(),
      // 空摘要等于没压缩：调用方应退化为确定性裁剪（§4.9）。
      degraded: text.length === 0,
    };
  }

  private async complete(context: Context, opts: CallOptions): Promise<AssistantMessage> {
    const { promise: timeout, reject: rejectTimeout } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      rejectTimeout(
        new LingyiError(ERROR.MODEL_TIMEOUT, `model call exceeded ${opts.timeoutMs}ms`),
      );
    }, opts.timeoutMs);
    opts.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        rejectTimeout(new LingyiError(ERROR.MODEL_REQUEST_FAILED, 'model call aborted'));
      },
      { once: true },
    );

    const call = (async (): Promise<AssistantMessage> => {
      const model = this.runtime.modelFor(this.choice);
      // AnyModel 里还可能是图像/分类模型；会话模型必须走 chat API。
      if (!hasApi(model, 'openai-completions')) {
        throw new LingyiError(
          ERROR.MODEL_CAPABILITY_UNSUPPORTED,
          `model ${this.choice.id} is not an OpenAI-completions chat model`,
        );
      }
      try {
        return await this.runtime.models.complete(model, context, { signal: opts.signal });
      } catch (error) {
        if (error instanceof LingyiError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        // 401/403 归为鉴权失败，其余归为请求失败；两者都不重试。
        if (/401|403|unauthori[sz]ed|invalid.*key/i.test(message)) {
          throw new LingyiError(ERROR.MODEL_AUTH_FAILED, message);
        }
        throw new LingyiError(ERROR.MODEL_REQUEST_FAILED, message);
      }
    })();

    // 成功或失败都必须清掉定时器：一个已 settle 的调用不该把进程挂到 timeoutMs。
    // 之前漏了这一步，CLI 每次成功调用后都要空等到超时才退出。
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
