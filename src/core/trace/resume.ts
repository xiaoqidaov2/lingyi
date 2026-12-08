import type { Frame } from '../../contracts/device.js';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import type { BudgetSnapshot, PendingSideEffect, RunCheckpoint } from '../../contracts/run.js';
import type { Assertion, AssertionResult } from '../../contracts/workflow.js';
import type { AssertionEvaluator, Clock } from '../loop/ports.js';

/**
 * Run recovery gate (TRD §4.6, §9.3). Recovery is not "continue from the next
 * line": it re-observes the live screen and re-checks the entry assertions
 * first, refuses to move while a side effect is unconfirmed, and hands the
 * caller budget counters that continue from the checkpoint instead of resetting.
 */

const RESUME_SCHEMA_VERSION = 1;

export type ResumeArgs = {
  checkpoint: RunCheckpoint;
  /** Entry assertions of the workflow/goal; the fresh frame must satisfy them. */
  entryAssertions: Assertion[];
  clock: Clock;
  /** Fresh capture through the device layer; never a frame from the checkpoint. */
  capture: (args: { signal: AbortSignal }) => Promise<Frame>;
  assertions: AssertionEvaluator;
  assertionTimeoutMs: number;
  signal: AbortSignal;
};

export type ResumedRun = {
  checkpoint: RunCheckpoint;
  frame: Frame;
  entryAssertionResults: AssertionResult[];
  /** Budget already consumed; never reset by recovery. */
  budget: BudgetSnapshot;
  /** Pass as the meter's `startedAt` so duration continues, not restarts. */
  budgetStartedAt: number;
  /** Trace appends continue after this seq (TRD §4.6 step 6). */
  traceSeq: number;
  /** Trace seq the new segment resumes from. */
  resumedFrom: number;
  workflowState: RunCheckpoint['workflowState'];
  /** The next decision round counts as this ordinal (stepsUsed + 1). */
  nextStepOrdinal: number;
  observedAt: number;
};

export async function resumeRun(args: ResumeArgs): Promise<ResumedRun> {
  const { checkpoint } = args;

  if (checkpoint.schemaVersion !== RESUME_SCHEMA_VERSION) {
    throw new LingyiError(
      ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
      `checkpoint schemaVersion ${checkpoint.schemaVersion} is not supported (expected ${RESUME_SCHEMA_VERSION})`,
    );
  }

  const pending = findPendingSideEffect(checkpoint);
  if (pending !== undefined) {
    throw new LingyiError(
      ERROR.RUN_RESUME_BLOCKED,
      `run ${checkpoint.runId} cannot resume: step ${pending.stepId} has an unconfirmed ${pending.sideEffect} side effect (status ${pending.status})`,
    );
  }

  if (args.entryAssertions.length === 0) {
    throw new LingyiError(
      ERROR.CONTRACT_PARAM_INVALID,
      'resume needs at least one entry assertion to validate the starting state',
    );
  }
  if (!Number.isInteger(args.assertionTimeoutMs) || args.assertionTimeoutMs <= 0) {
    throw new LingyiError(
      ERROR.CONTRACT_PARAM_INVALID,
      `assertionTimeoutMs must be a positive integer, got ${String(args.assertionTimeoutMs)}`,
    );
  }

  // TRD §9.3 step 4: re-observe, then validate; the screen may have moved on.
  const frame = await args.capture({ signal: args.signal });
  const evaluation = await args.assertions.evaluate({
    assertions: args.entryAssertions,
    frame,
    timeoutMs: args.assertionTimeoutMs,
    signal: args.signal,
  });
  if (!evaluation.passed) {
    const failed = evaluation.results.filter((result) => !result.passed);
    const reasons = failed
      .map((result) => result.failure?.reason)
      .filter((reason): reason is string => reason !== undefined)
      .join('; ');
    throw new LingyiError(
      ERROR.WORKFLOW_ASSERTION_FAILED,
      `entry assertions failed after re-observation (${failed.length}/${evaluation.results.length})${reasons.length > 0 ? `: ${reasons}` : ''}`,
      { cause: evaluation },
    );
  }

  const observedAt = args.clock.now();
  return {
    checkpoint,
    frame,
    entryAssertionResults: evaluation.results,
    budget: { ...checkpoint.budget },
    budgetStartedAt: observedAt - checkpoint.budget.durationMs,
    traceSeq: checkpoint.traceSeq,
    resumedFrom: checkpoint.traceSeq,
    workflowState: {
      ...checkpoint.workflowState,
      counters: { ...checkpoint.workflowState.counters },
    },
    nextStepOrdinal: checkpoint.budget.stepsUsed + 1,
    observedAt,
  };
}

/**
 * An unconfirmed `irreversible` / `dangerous` input blocks resume whether its
 * status is `possibly_executed` or `unknown`: both mean the harness cannot prove
 * the input did not land (TRD §4.3, §4.6 step 5).
 */
function findPendingSideEffect(checkpoint: RunCheckpoint): PendingSideEffect | undefined {
  const candidates = [...checkpoint.pendingSideEffects, ...checkpoint.ledger.pendingSideEffects];
  return candidates.find((effect) => effect.confirmation === 'pending');
}
