import type {
  FocusRecoveryBackend,
  FocusRecoveryFailureReason,
  FocusRecoveryResult,
} from '../windows/win32-focus.js';

/**
 * `FocusRecoveryBackend` 的测试替身（与 `Win32Focus` 同一接口）。
 *
 * 记录每次恢复请求；默认失败（`verification_failed`），显式 `recovered: true`
 * 才模拟恢复成功。`onRecover` 可让测试同步修改窗口事实，例如把
 * `foregroundHwndHex` 改成绑定句柄。
 */
export type MockFocusRecoveryOptions = {
  recovered?: boolean;
  reason?: FocusRecoveryFailureReason;
  /** 恢复成功时报告的前台句柄；缺省回显请求句柄。 */
  foregroundHwndHex?: string | null;
  onRecover?: (hwndHex: string) => void;
  clock?: () => number;
};

export class MockFocusRecovery implements FocusRecoveryBackend {
  readonly calls: string[] = [];
  closed = false;
  recovered: boolean;
  reason: FocusRecoveryFailureReason;
  foregroundHwndHex: string | null;
  private readonly onRecover: ((hwndHex: string) => void) | undefined;
  private readonly clock: () => number;

  constructor(options: MockFocusRecoveryOptions = {}) {
    this.recovered = options.recovered ?? false;
    this.reason = options.reason ?? 'verification_failed';
    this.foregroundHwndHex = options.foregroundHwndHex ?? null;
    this.onRecover = options.onRecover;
    this.clock = options.clock ?? Date.now;
  }

  async recover(hwndHex: string): Promise<FocusRecoveryResult> {
    const started = this.clock();
    this.calls.push(hwndHex);
    this.onRecover?.(hwndHex);
    if (this.recovered) {
      return {
        recovered: true,
        foregroundHwndHex: this.foregroundHwndHex ?? hwndHex,
        alreadyFocused: false,
        elapsedMs: Math.max(0, this.clock() - started),
      };
    }
    return {
      recovered: false,
      reason: this.reason,
      foregroundHwndHex: this.foregroundHwndHex,
      elapsedMs: Math.max(0, this.clock() - started),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
