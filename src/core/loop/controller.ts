import { ERROR, LingyiError } from '../../contracts/errors.js';
import type { CancelStepResult, Correction, RunRequest } from '../../contracts/run.js';
import type { LoopResult, LoopRunOptions } from './loop.js';

/**
 * 运行控制（TRD §4.3「运行控制接口」）。
 *
 * 三个职责：
 *   1. 运行锁：同一时刻只允许一个活跃运行（F-42 的 `RUN_ALREADY_ACTIVE`）。
 *   2. 取消当前步骤：按边界 A/B/C 返回 `CancelStepResult`（F-19）。
 *   3. 纠正注入：`applyAt: 'nextDecision'`，绝不撤回已发输入。
 */

/** 运行内部向控制器暴露的最小状态面；控制器不猜测运行状态。 */
export type RunControlState = {
  /** 当前是否已有输入被实际发送（边界 C 的判据）。 */
  inputSent(): boolean;
  /** 当前是否在等待（边界 B 的判据）。 */
  waiting(): boolean;
  /** 当前步骤的副作用等级。 */
  sideEffect(): 'readOnly' | 'reversible' | 'irreversible' | 'dangerous';
};

/** 控制器交给运行内部的信号通道。 */
export type RunControlChannel = {
  /** 待生效的纠正；运行在下一轮决策前读取并清空。 */
  pendingCorrection(): Correction | undefined;
  /** 本轮是否被要求取消当前步骤（边界 C 生效点）。 */
  cancelStepRequested(): boolean;
};

/** 一个活跃运行的句柄。 */
export type RunHandle = {
  readonly runId: string;
  readonly done: Promise<LoopResult>;
  cancelStep(opts: { immediate: boolean }): Promise<CancelStepResult>;
  correct(correction: Correction): void;
  cancel(): void;
};

/** 由组合根注入：跑一次循环，并把控制通道交给它。 */
export type LoopRunner = (args: {
  runId: string;
  request: RunRequest;
  options: LoopRunOptions;
  channel: RunControlChannel;
  /** 运行内状态，供边界判定读取。 */
  state: RunControlState;
}) => Promise<LoopResult>;

export type RunControllerOptions = {
  run: LoopRunner;
  clock: { now(): number };
};

/**
 * 单活跃运行的守卫。
 *
 * `start` 在锁被占时抛 `RUN_ALREADY_ACTIVE`（F-42），不排队、不静默丢弃：
 * 调度器与手动启动同时到达时，后到者必须看到明确拒绝，而不是两个 Loop 同时发输入。
 */
export class RunController {
  private active: RunHandle | undefined;
  private readonly run: LoopRunner;
  private readonly clock: { now(): number };

  constructor(options: RunControllerOptions) {
    this.run = options.run;
    this.clock = options.clock;
  }

  get busy(): boolean {
    return this.active !== undefined;
  }

  get activeRunId(): string | undefined {
    return this.active?.runId;
  }

  /**
   * 启动一次运行。锁被占时抛 `RUN_ALREADY_ACTIVE`。
   * 返回的句柄在运行结束后自动释放锁。
   */
  start(args: { request: RunRequest; options: LoopRunOptions; state: RunControlState }): RunHandle {
    if (this.active !== undefined) {
      throw new LingyiError(ERROR.RUN_ALREADY_ACTIVE, 'another run is active');
    }

    const runId = args.options.runId ?? `run-${this.clock.now().toString(36)}`;

    // 控制器拥有中止权：`cancel()` 必须真的让运行停下来，而不是只读检查。
    // 调用方的 signal 已经中止时沿用它，避免把「已取消」变成「从头开始」。
    const abort = new AbortController();
    const signal = args.options.signal.aborted ? args.options.signal : abort.signal;
    const options: LoopRunOptions = { ...args.options, runId, signal };

    let pendingCorrection: Correction | undefined;
    let cancelStepRequested = false;

    const channel: RunControlChannel = {
      pendingCorrection: () => pendingCorrection,
      cancelStepRequested: () => cancelStepRequested,
    };

    const done = this.run({
      runId,
      request: args.request,
      options,
      channel,
      state: args.state,
    });

    const handle: RunHandle = {
      runId,
      done,
      async cancelStep(opts) {
        const result = classifyCancelBoundary(args.state, opts);
        // 边界 C 与待确认：不撤回已发输入，只登记「本轮取消」，在下一轮决策前生效。
        if (
          result === 'deferred_to_verify_boundary' ||
          result === 'interrupted_pending_confirmation'
        ) {
          cancelStepRequested = true;
        }
        return result;
      },
      correct(correction) {
        // 契约固定 applyAt: 'nextDecision'；不撤回已发输入。
        pendingCorrection = correction;
      },
      cancel() {
        abort.abort();
      },
    };

    this.active = handle;
    // 释放锁必须同时覆盖成功与失败，且不能再抛出未处理拒绝。
    void done.then(
      () => {
        if (this.active === handle) this.active = undefined;
      },
      () => {
        if (this.active === handle) this.active = undefined;
      },
    );
    return handle;
  }

  cancel(): void {
    this.active?.cancel();
  }

  /** 注入纠正；无活跃运行时返回 `false`，不报错。 */
  correct(correction: Correction): boolean {
    if (this.active === undefined) return false;
    this.active.correct(correction);
    return true;
  }

  /**
   * 取消当前步骤。无活跃运行时返回 `cancelled_before_input`：
   * 没有在跑的东西，也就没有已发输入需要担心。
   */
  async cancelStep(opts: { immediate: boolean }): Promise<CancelStepResult> {
    if (this.active === undefined) return 'cancelled_before_input';
    return this.active.cancelStep(opts);
  }
}

/**
 * 边界判定（TRD §4.3 三边界表）。
 *
 * 只看运行内状态，不做猜测：已发输入且副作用是 `irreversible`/`dangerous`
 * 且要求立即中断时，必须走待确认，不能仅标 `interrupted` 后继续。
 */
export function classifyCancelBoundary(
  state: RunControlState,
  opts: { immediate: boolean },
): CancelStepResult {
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
