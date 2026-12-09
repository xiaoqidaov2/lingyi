import type { Frame, ProbeVerifier } from '../contracts/device.js';
import type { Assertion, AssertionResult } from '../contracts/workflow.js';
import type { AssertionEvaluator } from '../core/loop/ports.js';

/**
 * 探测断言求值器（TRD §6.4、§6.1 `ProbeVerifier`）。
 *
 * 设备层只负责“点一下、前后各截一帧”，是否被游戏接受由这里判定：探测目标的
 * `expectChange` 必须在**后帧成立且前帧不成立**。只有“变了”还不够——一个一直
 * 为真的断言证明不了这次点击送达；只有“后帧成立”也不够——前帧已成立说明变化
 * 与点击无关。
 *
 * 求值走注入的 `AssertionEvaluator`：识别类断言需要真实识别引擎，像素类断言
 * 本地解码即可。没有识别引擎时，OCR 断言自然判失败，探测因此 fail-closed。
 */

export type StateChangeVerifierOptions = {
  readonly evaluator: AssertionEvaluator;
  /** 单次求值上限；缺省 5 秒。 */
  readonly timeoutMs?: number;
};

export class StateChangeVerifier implements ProbeVerifier {
  private readonly evaluator: AssertionEvaluator;
  private readonly timeoutMs: number;

  constructor(options: StateChangeVerifierOptions) {
    this.evaluator = options.evaluator;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  async verifyStateChanged(args: {
    assertions: Assertion[];
    before: Frame;
    after: Frame;
  }): Promise<{ passed: boolean; results: AssertionResult[] }> {
    const signal = new AbortController().signal;
    const after = await this.evaluator.evaluate({
      assertions: args.assertions,
      frame: args.after,
      timeoutMs: this.timeoutMs,
      signal,
    });
    if (!after.passed) return { passed: false, results: after.results };

    const before = await this.evaluator.evaluate({
      assertions: args.assertions,
      frame: args.before,
      timeoutMs: this.timeoutMs,
      signal,
    });
    return { passed: !before.passed, results: after.results };
  }
}
