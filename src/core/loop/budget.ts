import type { Usage } from '../../contracts/model.js';
import type { BudgetPolicy, BudgetRemaining, BudgetSnapshot } from '../../contracts/run.js';
import type { Clock } from './ports.js';

/**
 * Budget accounting (TRD §4.7). One meter per run: steps count decision rounds
 * (TRD §4.12-3 default), tokens and cost accumulate over every model call —
 * including parse retries and failed calls.
 *
 * `costUsed` stays `null` while pricing is unknown; a cost cap is inert then and
 * is never faked as 0.
 */

export type BudgetExhaustedBy = 'steps' | 'duration' | 'tokens' | 'cost';

export type BudgetStart = {
  /** Steps, tokens and cost already spent before a resumed run (§4.6 step 6). */
  steps?: number;
  tokens?: number;
  costUsed?: number | null;
};

export class BudgetMeter {
  readonly policy: BudgetPolicy;
  readonly startedAt: number;

  private readonly clock: Clock;
  private steps = 0;
  private tokens = 0;
  private cost = 0;
  private hasCost = false;
  /** Wall-clock spent paused; excluded from the duration budget (TRD §4.3). */
  private pausedMs = 0;
  private pauseStartedAt: number | undefined;

  constructor(
    policy: BudgetPolicy,
    clock: Clock,
    startedAt: number = clock.now(),
    start?: BudgetStart,
  ) {
    this.policy = policy;
    this.clock = clock;
    this.startedAt = startedAt;
    if (start?.steps !== undefined) this.steps = start.steps;
    if (start?.tokens !== undefined) this.tokens = start.tokens;
    if (start?.costUsed !== undefined && start.costUsed !== null) {
      this.cost = start.costUsed;
      this.hasCost = true;
    }
  }

  /** Count one decision round. */
  recordStep(count = 1): void {
    this.steps += count;
  }

  /**
   * Add one model call. `usage.costUsd` is `null` when the endpoint reports no
   * price; those calls leave the cost dimension unknown instead of adding 0.
   * Prompt-cache reads and writes consume context too, so they count as tokens.
   */
  recordUsage(usage: Usage): void {
    this.tokens +=
      (usage.inputTokens ?? 0) +
      (usage.outputTokens ?? 0) +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
    if (usage.costUsd !== null) {
      this.cost += usage.costUsd;
      this.hasCost = true;
    }
  }

  durationMs(): number {
    const now = this.clock.now();
    const runningPause =
      this.pauseStartedAt === undefined ? 0 : Math.max(0, now - this.pauseStartedAt);
    return Math.max(0, now - this.startedAt - this.pausedMs - runningPause);
  }

  /** Start excluding wall-clock from the duration budget (idempotent). */
  pause(): void {
    this.pauseStartedAt ??= this.clock.now();
  }

  /** Stop excluding wall-clock; the paused span never counts toward duration. */
  resume(): void {
    if (this.pauseStartedAt === undefined) return;
    this.pausedMs += Math.max(0, this.clock.now() - this.pauseStartedAt);
    this.pauseStartedAt = undefined;
  }

  get stepsUsed(): number {
    return this.steps;
  }

  get tokensUsed(): number {
    return this.tokens;
  }

  snapshot(): BudgetSnapshot {
    const exhaustedBy = this.exhausted();
    return {
      stepsUsed: this.steps,
      durationMs: this.durationMs(),
      tokensUsed: this.tokens,
      costUsed: this.hasCost ? this.cost : null,
      ...(exhaustedBy === undefined ? {} : { exhaustedBy }),
    };
  }

  /** The first exhausted dimension in fixed order, or `undefined`. */
  exhausted(): BudgetExhaustedBy | undefined {
    if (this.steps >= this.policy.maxSteps) return 'steps';
    if (this.durationMs() >= this.policy.maxDurationMs) return 'duration';
    if (this.tokens >= this.policy.maxTokens) return 'tokens';
    const cap = this.policy.maxCost;
    if (cap !== undefined && this.hasCost && this.cost >= cap.amount) return 'cost';
    return undefined;
  }

  /**
   * What is left in each dimension (TRD §4.9 constraints layer). The fields are
   * `*Left`, never `*Used`: the prompt renders them directly, so a "remaining"
   * value can no longer be subtracted a second time.
   */
  remaining(): BudgetRemaining {
    const exhaustedBy = this.exhausted();
    const cap = this.policy.maxCost;
    return {
      stepsLeft: Math.max(0, this.policy.maxSteps - this.steps),
      durationLeftMs: Math.max(0, this.policy.maxDurationMs - this.durationMs()),
      tokensLeft: Math.max(0, this.policy.maxTokens - this.tokens),
      costLeft: cap !== undefined && this.hasCost ? Math.max(0, cap.amount - this.cost) : null,
      ...(exhaustedBy === undefined ? {} : { exhaustedBy }),
    };
  }

  /** Guard check 4: can one more round be decided and dispatched? */
  hasRoomForStep(): boolean {
    return this.exhausted() === undefined;
  }
}
