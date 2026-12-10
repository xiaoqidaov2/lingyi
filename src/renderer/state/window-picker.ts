import type { WindowFilter, WindowSummary, WindowTarget } from '../../contracts/device.js';
import type { CapabilitySnapshot } from '../../contracts/ipc.js';

/**
 * 窗口选择器的渲染层事实（TRD §7.10）。
 *
 * 渲染层拿不到 `gui-runtime.json` 里的游戏档案引用，而 `capability:listWindows` /
 * `capability:bind` 的请求契约要求 `gameProfileRef`。这里发一个固定占位，主进程用运行
 * 配置里的真实引用覆盖（`RealGuiService.listWindows` / `bindWindow`），设备层不读该字段。
 */

export const WINDOW_FILTER_PROFILE_REF = {
  id: 'gui-runtime',
  version: '0.0.0',
  contentHash: '0'.repeat(64),
} as const;

export type WindowPickerErrorKind = 'list' | 'bind' | 'reprobe' | 'lost';

/** 选择器里的一条失败记录；中文说明由字典按 `code` 映射，原始消息不进界面（NFR-06）。 */
export type WindowPickerError = {
  readonly kind: WindowPickerErrorKind;
  readonly code: string;
};

export function windowFilter(): WindowFilter {
  return { gameProfileRef: WINDOW_FILTER_PROFILE_REF };
}

/** 绑定请求带上目标窗口的进程与类名，主进程据此拒绝已消失或被复用的句柄。 */
export function bindTargetFor(window: WindowSummary): WindowTarget {
  return {
    gameProfileRef: WINDOW_FILTER_PROFILE_REF,
    hwndHex: window.hwndHex,
    expected: { processName: window.processName, className: window.className },
  };
}

/**
 * 列表中哪一行是当前绑定。知道句柄时按句柄判定；否则退回标题、类名、客户区与 DPI
 * （PRD §5.1：PID 与标题只用于校验绑定，不进入缓存键）。
 */
export function isCurrentBinding(
  window: WindowSummary,
  binding: CapabilitySnapshot['binding'],
  boundHwnd?: string,
): boolean {
  if (binding === undefined) return false;
  if (boundHwnd !== undefined) return window.hwndHex === boundHwnd;
  return (
    window.title === binding.windowTitle &&
    window.className === binding.windowClass &&
    window.clientArea.width === binding.clientArea.width &&
    window.clientArea.height === binding.clientArea.height &&
    window.dpi === binding.dpi
  );
}
