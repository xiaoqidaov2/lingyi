import type { BudgetPolicy, BudgetSnapshot } from '../../contracts/run.js';
import { formatCost } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import type { RunViewState } from './stores.js';

/**
 * 预算显示的唯一事实源（Issue #87）。
 *
 * 运行卡直接读 `RunViewState.budgetPolicy/budget`；输入区与右栏必须读同一个对象，
 * 不能各自调用 `budget:get` 或套不同的默认值。运行已带策略时以运行为准（含运行中、
 * 等待授权与刚结束的一轮），否则使用「下一次运行」的策略快照（按模式从主进程读取）。
 */
export type BudgetView = {
  readonly policy: BudgetPolicy;
  readonly snapshot: BudgetSnapshot;
};

export function budgetViewOf(
  run: RunViewState | undefined,
  fallback: BudgetView | undefined,
): BudgetView | undefined {
  if (run?.budgetPolicy === undefined) return fallback;
  return {
    policy: run.budgetPolicy,
    snapshot: run.budget ?? { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
  };
}

/** 输入区预算文案；与运行卡的四条预算条同源，数字必须一致。 */
export function composerBudgetLine(budget: BudgetView | undefined): string | undefined {
  if (budget === undefined) return undefined;
  return fill(T.composer.budget, {
    steps: budget.snapshot.stepsUsed,
    maxSteps: budget.policy.maxSteps,
    cost: formatCost(budget.snapshot.costUsed),
  });
}
