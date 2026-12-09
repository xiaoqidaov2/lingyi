import type { PendingSideEffect, StateLedger } from '../contracts/run.js';
import type { AssertionResult } from '../contracts/workflow.js';
import type { AssertionEvaluator, Clock } from '../core/loop/ports.js';
import { LedgerBuilder } from '../core/verify/ledger.js';

/**
 * 断言结果写入状态账本（TRD §4.5、§4.9、§5.4）。
 *
 * 分工：`Observing` 只产出观察（锚点、OCR），账本更新由断言结果驱动——
 * 一条断言声明了 `ledgerField`，它的通过/失败就是那个字段的值。值只能是断言
 * 结果真正携带的东西：`passed` 布尔值。断言结果没有别的观测值，因此这里不推断
 * 文本、坐标或任何“看起来合理”的内容。
 *
 * 为什么不在 `ObservationPort.read` 里改账本：端口没有上一轮的断言结果，
 * 也不该知道验证阶段发生了什麼。组合根把本类同时交给观察层（读快照）和一个
 * `AssertionEvaluator` 包装器（写结果），两者共享同一份账本；循环把观察到的
 * `ledgerDiff` 当作“自上次观察以来发生的变化”，于是 `progressFields` 的变化
 * 正是本类写入的产物（TRD §5.4 进展关联）。
 *
 * 步骤号：`AssertionEvaluator.evaluate` 的入参没有 `stepId`，所以条目不写
 * `stepId`（契约可选），证据用调用方给的真实帧哈希。
 */

export type AssertionLedgerWrite = {
  readonly field: string;
  readonly value: boolean;
};

export class AssertionLedgerWriter {
  private readonly ledger: LedgerBuilder;

  constructor(clock: Clock, initial?: StateLedger) {
    this.ledger = new LedgerBuilder(clock, initial);
  }

  /**
   * 把带 `ledgerField` 的断言结果写进账本；同一字段多次出现时以最后一次为准。
   * 返回本次真正写入的字段（按首次出现顺序，去重）。
   */
  apply(args: {
    results: readonly AssertionResult[];
    /** 断言所在帧的内容哈希，写入 `LedgerEntry.evidence`。 */
    frameSha256?: string;
  }): AssertionLedgerWrite[] {
    const written = new Map<string, boolean>();
    for (const result of args.results) {
      const field = result.ledgerField;
      if (field === undefined) continue;
      this.ledger.write(field, {
        value: result.passed,
        source: 'assertion',
        // 通过是“已验证的事实”；失败只说明这次没观察到，不能当成反证。
        confidence: result.passed ? 'confirmed' : 'unknown',
        ...(args.frameSha256 === undefined ? {} : { evidence: { frameSha256: args.frameSha256 } }),
      });
      written.set(field, result.passed);
    }
    return [...written].map(([field, value]) => ({ field, value }));
  }

  /** 当前快照；待确认副作用由循环维护，每次读取时带上它。 */
  snapshot(pending: readonly PendingSideEffect[] = []): StateLedger {
    this.ledger.setPendingSideEffects(pending);
    return this.ledger.snapshot();
  }

  fields(): string[] {
    return this.ledger.fields();
  }
}

/**
 * 包装一个 `AssertionEvaluator`：求值后把结果写进账本，再原样返回。
 * 包装器不改变失败语义——求值抛错时账本不动，错误照常往上抛。
 */
export function withLedgerWrites(args: {
  inner: AssertionEvaluator;
  ledger: AssertionLedgerWriter;
}): AssertionEvaluator {
  return {
    evaluate: async (request) => {
      const evaluation = await args.inner.evaluate(request);
      args.ledger.apply({
        results: evaluation.results,
        frameSha256: request.frame.contentHash,
      });
      return evaluation;
    },
  };
}
