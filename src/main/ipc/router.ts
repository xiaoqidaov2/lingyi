import { ERROR, LingyiError } from '../../contracts/errors.js';
import {
  INVOKE_CHANNELS,
  type InvokeChannelName,
  IPC_INVOKE_CHANNELS,
} from '../../contracts/ipc.js';
import { CHANNEL_METHOD, type GuiService } from '../services/gui-service.js';
import { validateInvokeRequest, validateInvokeResponse } from './validate.js';

/**
 * 主进程路由（TRD §7.2）：白名单通道逐个注册，入口与出口各过一次 Zod。
 *
 * 失败一律返回契约错误信封，不透传堆栈、绝对路径或提示词（NFR-06）；未知异常统一
 * `IPC_INTERNAL_ERROR`，详情只进主进程日志。
 */

type Handler = (payload: unknown) => unknown;

export type RegisterChannel = (
  channel: string,
  handler: (raw: unknown) => Promise<unknown>,
) => void;

export type RouterOptions = {
  service: GuiService;
  /** 主进程传 `ipcMain.handle` 适配器；测试传空实现。 */
  register?: RegisterChannel;
  log?: (message: string) => void;
};

export type Router = {
  channels: readonly InvokeChannelName[];
  /** 直接调用某通道，供集成测试与主进程内部使用。 */
  dispatch(channel: string, raw: unknown): Promise<unknown>;
};

function errorEnvelope(requestId: string, code: string, message: string, detail?: string): unknown {
  return {
    requestId,
    ok: false,
    code,
    message,
    ...(detail === undefined ? {} : { detail }),
  };
}

function requestIdOf(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null || !('requestId' in raw)) return 'unknown';
  return typeof raw.requestId === 'string' ? raw.requestId : 'unknown';
}

function errorCodeOf(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return ERROR.IPC_INTERNAL_ERROR;
  }
  return typeof error.code === 'string' ? error.code : ERROR.IPC_INTERNAL_ERROR;
}

export function createRouter(options: RouterOptions): Router {
  const { service } = options;
  const log = options.log ?? ((message: string) => console.error(message));

  const dispatch = async (channel: string, raw: unknown): Promise<unknown> => {
    const parsed = validateInvokeRequest(channel, raw);
    if (!parsed.ok) {
      return errorEnvelope(requestIdOf(raw), parsed.code, parsed.message);
    }

    const name = parsed.channel;
    const method = CHANNEL_METHOD[name];
    let data: unknown;
    try {
      const call = service[method] as Handler;
      data = await call.call(service, parsed.payload);
    } catch (error) {
      log(`[ipc] ${name} 失败：${error instanceof Error ? error.message : String(error)}`);
      // 只有显式标记的「未接线」错误把中文说明带回渲染进程；其余错误保留通用文案，
      // 避免把绝对路径、堆栈或提示词带进 IPC（NFR-06）。detail 是契约内的诊断码。
      const unwired = error instanceof LingyiError && error.detail === 'unwired';
      return errorEnvelope(
        parsed.requestId,
        errorCodeOf(error),
        unwired ? error.message : '处理请求时出错，请打开日志',
        error instanceof LingyiError ? error.detail : undefined,
      );
    }

    const envelope = { requestId: parsed.requestId, ok: true as const, data };
    const checked = validateInvokeResponse(name, envelope);
    if (!checked.ok) {
      log(`[ipc] ${name} 响应不合法：${checked.message}`);
      return errorEnvelope(
        parsed.requestId,
        ERROR.IPC_RESPONSE_INVALID,
        '主进程返回了不合法的响应',
      );
    }
    return envelope;
  };

  // 注册函数由调用方注入：主进程传 `ipcMain.handle`，测试传空实现。
  const register =
    options.register ?? ((_channel: string, _handler: (raw: unknown) => Promise<unknown>) => {});

  for (const channel of INVOKE_CHANNELS) {
    register(channel, (raw: unknown) => dispatch(channel, raw));
  }

  return { channels: INVOKE_CHANNELS, dispatch };
}

/** 通道清单自检：路由注册的通道必须与契约白名单逐项一致。 */
export function assertChannelCoverage(router: Router): void {
  const expected = Object.keys(IPC_INVOKE_CHANNELS);
  if (router.channels.length !== expected.length) {
    throw new Error(`通道数量不一致：${router.channels.length} / ${expected.length}`);
  }
}
