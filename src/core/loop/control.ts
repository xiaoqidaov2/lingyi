import type { SideEffectLevel } from '../../contracts/common.js';
import type { CancelStepResult, Correction, RunProgress } from '../../contracts/run.js';

/**
 * 运行控制通道（TRD §4.3「运行控制接口」，§4.10A）。
 *
 * 两条方向：
 *   - 服务层调用 `LoopControl.pause/resume/correct/cancelStep`；
 *   - 循环在每个安全点读取请求并回填自己的状态，控制器不猜运行状态。
 *
 * 取消当前步骤与取消整个 Loop 是两件事：前者只作用于当前一轮，后者由
 * 调用方的 `AbortSignal` 结束运行（RunController 实现）。
 */

/** 运行内部向控制器暴露的最小状态面；控制器不猜测运行状态。 */
export type RunControlState = {
  inputSent(): boolean;
  waiting(): boolean;
  sideEffect(): SideEffectLevel;
};

/** 循环在安全点消费的取消请求；`immediate` 决定是否停止等待后置断言。 */
export type StepCancelRequest = { immediate: boolean };

/** 循环侧通道：只读请求 + 等待恢复。 */
export type LoopControlChannel = {
  /** 循环启动时回填自己的状态与当前步骤中断钩子。 */
  bind(runtime: RunControlState, interrupt: () => void): void;
  /** 待生效的纠正；不消费，由 `consumeCorrection` 在决策处取走。 */
  pendingCorrection(): Correction | undefined;
  /** 取走并清空待生效的纠正；决策处调用一次。 */
  consumeCorrection(): Correction | undefined;
  /** 取走一次步骤取消请求（安全点消费）。 */
  takeCancelStep(): StepCancelRequest | undefined;
  /** 是否有未处理的暂停请求。 */
  pauseRequested(): boolean;
  /** 阻塞到 resume() 被调用；运行取消时 reject AbortError。 */
  whenResumed(signal: AbortSignal): Promise<void>;
  /** 运行发布进行中快照；服务层 `snapshot()` 读它。 */
  publish(progress: RunProgress): void;
};

/**
 * 一次运行的控制器。服务层持有它调用 pause/resume/correct/cancelStep；
 * `runLoop` 在启动时 `bind` 自己的状态与当前步骤中断钩子，结束时 `unbind`。
 */
export class LoopControl implements LoopControlChannel {
  private runtime: RunControlState | undefined;
  private interrupt: (() => void) | undefined;
  private correction: Correction | undefined;
  private cancel: StepCancelRequest | undefined;
  private paused = false;
  private progress: RunProgress | undefined;
  private readonly resumeWaiters = new Set<() => void>();

  /** 由 runLoop 在每一轮重新绑定：钩子总是中断“当前”步骤。 */
  bind(runtime: RunControlState, interrupt: () => void): void {
    this.runtime = runtime;
    this.interrupt = interrupt;
  }

  unbind(): void {
    this.runtime = undefined;
    this.interrupt = undefined;
  }

  /** 运行中快照（report 的运行中投影）；未启动时为 undefined。 */
  snapshot(): RunProgress | undefined {
    return this.progress;
  }

  /** 由 runLoop 在每次提交、暂停与结束前调用。 */
  publish(progress: RunProgress): void {
    this.progress = progress;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    const waiters = [...this.resumeWaiters];
    this.resumeWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  /** `true` 表示运行仍应停在暂停点；无活跃运行或已 resume 时为 `false`。 */
  pauseRequested(): boolean {
    return this.paused;
  }

  whenResumed(signal: AbortSignal): Promise<void> {
    if (!this.paused) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const finish = (): void => {
      this.resumeWaiters.delete(onResume);
      signal.removeEventListener('abort', onAbort);
    };
    const onResume = (): void => {
      finish();
      resolve();
    };
    const onAbort = (): void => {
      finish();
      reject(signal.reason instanceof Error ? signal.reason : abortError());
    };
    if (signal.aborted) {
      onAbort();
      return promise;
    }
    this.resumeWaiters.add(onResume);
    signal.addEventListener('abort', onAbort, { once: true });
    return promise;
  }

  correct(correction: Correction): boolean {
    // 控制器保证只有活跃运行才会调用；未 bind 时也要先记住，等循环启动后生效。
    this.correction = correction;
    return true;
  }

  pendingCorrection(): Correction | undefined {
    return this.correction;
  }

  consumeCorrection(): Correction | undefined {
    const correction = this.correction;
    this.correction = undefined;
    return correction;
  }

  /**
   * 取消当前步骤。边界判定用运行内状态（TRD §4.3 三边界表）：
   * 未发输入立即生效；等待中结束等待；已发输入默认等到验证边界，
   * `immediate` 时停止等待；已发的不可逆/危险步骤进入待确认。
   */
  cancelStep(opts: { immediate: boolean }): CancelStepResult {
    const result = classifyCancelBoundary(this.runtime, opts);
    this.cancel = { immediate: opts.immediate };
    if (result === 'wait_ended' || opts.immediate) this.interrupt?.();
    return result;
  }

  takeCancelStep(): StepCancelRequest | undefined {
    const request = this.cancel;
    this.cancel = undefined;
    return request;
  }
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * 边界判定（TRD §4.3 三边界表）。
 *
 * 只看运行内状态，不做猜测：已发输入且副作用是 `irreversible`/`dangerous`
 * 且要求立即中断时，必须走待确认，不能仅标 `interrupted` 后继续。
 */
export function classifyCancelBoundary(
  state: RunControlState | undefined,
  opts: { immediate: boolean },
): CancelStepResult {
  if (state === undefined) return 'cancelled_before_input';
  if (!state.inputSent()) {
    // 边界 A（未发输入）或 B（等待中）：都不撤回任何东西。
    return state.waiting() ? 'wait_ended' : 'cancelled_before_input';
  }

  const sideEffect = state.sideEffect();
  if ((sideEffect === 'irreversible' || sideEffect === 'dangerous') && opts.immediate) {
    return 'interrupted_pending_confirmation';
  }

  // 其余已发情形：等断言或本步 timeoutMs 到期，在下一轮决策前生效。
  return 'deferred_to_verify_boundary';
}
