import { ERROR, LingyiError } from '../../contracts/errors.js';
import type { CancelStepResult, Correction, RunProgress, RunRequest } from '../../contracts/run.js';
import { LoopControl, type RunControlState } from './control.js';
import type { LoopResult, LoopRunOptions } from './loop.js';

/**
 * 运行控制（TRD §4.3「运行控制接口」）。
 *
 * 三个职责：
 *   1. 运行锁：同一时刻只允许一个活跃运行（F-42 的 `RUN_ALREADY_ACTIVE`）。
 *   2. 取消整个 Loop：中止注入的 AbortSignal。
 *   3. 把 pause / resume / cancelStep / correct / snapshot 转交给 `LoopControl`；
 *      边界判定由循环回填的状态决定，控制器不猜运行状态。
 */

export type { RunControlState } from './control.js';
export { classifyCancelBoundary } from './control.js';

/** 一个活跃运行的句柄。 */
export type RunHandle = {
  readonly runId: string;
  readonly done: Promise<LoopResult>;
  /** 在下一个安全点暂停并写 checkpoint；暂停时长不计入 duration 预算。 */
  pause(): void;
  /** 从暂停点继续；暂停期间调用也安全（立即生效）。 */
  resume(): void;
  cancelStep(opts: { immediate: boolean }): Promise<CancelStepResult>;
  correct(correction: Correction): void;
  /** 运行中快照；运行尚未 bind 时为 undefined。 */
  snapshot(): RunProgress | undefined;
  cancel(): void;
};

/** 由组合根注入：跑一次循环，并把控制通道交给它。 */
export type LoopRunner = (args: {
  runId: string;
  request: RunRequest;
  options: LoopRunOptions;
  control: LoopControl;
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
  start(args: {
    request: RunRequest;
    options: LoopRunOptions;
    state?: RunControlState;
  }): RunHandle {
    if (this.active !== undefined) {
      throw new LingyiError(ERROR.RUN_ALREADY_ACTIVE, 'another run is active');
    }

    const runId = args.options.runId ?? `run-${this.clock.now().toString(36)}`;

    // 控制器拥有中止权：`cancel()` 必须真的让运行停下来，而不是只读检查。
    // 调用方的 signal 已经中止时沿用它，避免把「已取消」变成「从头开始」。
    const abort = new AbortController();
    const signal = args.options.signal.aborted ? args.options.signal : abort.signal;
    const control = new LoopControl();
    // 外部状态只是“循环 bind 之前”的兜底；runLoop 一启动就用运行内状态覆盖。
    // 兜底中断不改运行：探测阶段的取消请求会排队，由第一个安全点消费。
    if (args.state !== undefined) control.bind(args.state, () => undefined);
    const options: LoopRunOptions = { ...args.options, runId, signal, control };

    const done = this.run({ runId, request: args.request, options, control });

    const handle: RunHandle = {
      runId,
      done,
      pause() {
        control.pause();
      },
      resume() {
        control.resume();
      },
      async cancelStep(opts) {
        return control.cancelStep(opts);
      },
      correct(correction) {
        control.correct(correction);
      },
      snapshot() {
        return control.snapshot();
      },
      cancel() {
        abort.abort();
      },
    };

    this.active = handle;
    // 释放锁必须同时覆盖成功与失败，且不能再抛出未处理拒绝。
    void done.then(
      () => {
        control.unbind();
        if (this.active === handle) this.active = undefined;
      },
      () => {
        control.unbind();
        if (this.active === handle) this.active = undefined;
      },
    );
    return handle;
  }

  cancel(): void {
    this.active?.cancel();
  }

  pause(): boolean {
    if (this.active === undefined) return false;
    this.active.pause();
    return true;
  }

  resume(): boolean {
    if (this.active === undefined) return false;
    this.active.resume();
    return true;
  }

  snapshot(): RunProgress | undefined {
    return this.active?.snapshot();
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
