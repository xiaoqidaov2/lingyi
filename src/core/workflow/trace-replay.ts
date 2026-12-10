import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Region, SideEffectLevel } from '../../contracts/common.js';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import type { AgentAction } from '../../contracts/model.js';
import type { RunRequest } from '../../contracts/run.js';
import type { RecordedTarget, TraceStep } from '../../contracts/trace.js';
import { traceSchema } from '../../contracts/trace.js';
import type { Assertion, TargetAnchor } from '../../contracts/workflow.js';
import type { ReplayDecision, ReplaySource } from '../loop/loop.js';
import { readTrace } from '../trace/trace-sink.js';

/**
 * Trace → deterministic decision source (TRD §4.3, §4.10, §5.5).
 *
 * Record and replay runs share the loop, the guard and the verifier with
 * exploration; only the decision source differs. This source answers in the
 * recorded order and never calls a model (LY-07). A recorded action the trace
 * cannot reconstruct (host payloads, evidence refs) stops the run with
 * `TRACE_INSUFFICIENT` instead of being skipped or invented.
 *
 * `record` labels the decisions `human` (a person produced the action journal);
 * `replay`/`rerun` labels them `workflow` (deterministic re-execution).
 */

export type TraceDecisionSource = 'human' | 'workflow';

function unreconstructable(step: TraceStep, why: string): LingyiError {
  return new LingyiError(
    ERROR.TRACE_INSUFFICIENT,
    `trace step ${step.seq} (${step.action.kind}) cannot be replayed: ${why}`,
    { detail: 'action_not_reconstructable' },
  );
}

function targetFromRecorded(step: TraceStep, target: RecordedTarget): TargetAnchor {
  // Recorded targets may omit the region; the whole frame is the truthful default.
  const region: Region = target.region ?? { x: 0, y: 0, width: 1, height: 1 };
  switch (target.strategy) {
    case 'normalized':
      if (target.x === undefined || target.y === undefined) {
        throw unreconstructable(step, 'normalized target has no coordinates');
      }
      return { strategy: 'normalized', x: target.x, y: target.y };
    case 'template':
      if (target.templateId === undefined) {
        throw unreconstructable(step, 'template target has no templateId');
      }
      return { strategy: 'template', templateId: target.templateId, region, threshold: 0.9 };
    case 'ocr':
      if (target.text === undefined) {
        throw unreconstructable(step, 'ocr target has no text');
      }
      return { strategy: 'ocr', mode: 'contains', text: target.text, region };
  }
}

type ActionCommon = {
  expectedPost: Assertion[];
  sideEffect: SideEffectLevel;
  reason: string;
};

/**
 * One recorded action → the structured action the loop would have received.
 * Fields the Trace does not store (expectedPost, host payloads) are either
 * empty or an explicit `TRACE_INSUFFICIENT`.
 */
export function actionFromTraceStep(step: TraceStep): AgentAction {
  const common: ActionCommon = {
    expectedPost: [],
    sideEffect: step.action.sideEffect,
    reason: step.action.reason ?? `replay ${step.action.kind}`,
  };
  switch (step.action.kind) {
    case 'tap': {
      const target = step.action.target;
      if (target === undefined) throw unreconstructable(step, 'tap has no recorded target');
      return { kind: 'tap', ...common, target: targetFromRecorded(step, target) };
    }
    case 'key': {
      const keys = step.action.keys;
      if (keys === undefined || keys.length === 0) {
        throw unreconstructable(step, 'key has no recorded keys');
      }
      return { kind: 'key', ...common, keys };
    }
    case 'wait': {
      const until = step.action.until;
      if (until === undefined || until.length === 0) {
        throw unreconstructable(step, 'wait has no recorded assertions');
      }
      return { kind: 'wait', ...common, until };
    }
    case 'queryState':
      // The query spec is not part of the recorded action; an empty spec means
      // "the whole ledger", which is the truthful reading of a ledger query.
      return { kind: 'queryState', ...common, query: {} };
    case 'screenshot':
      return { kind: 'screenshot', ...common };
    case 'done':
      return { kind: 'done', ...common };
    case 'fetchEvidence':
      throw unreconstructable(step, 'fetchEvidence refs are not stored in the Trace');
    default:
      throw unreconstructable(step, 'host-action payloads are not stored in the Trace');
  }
}

/** 顺序回放一条 Trace 的动作；模型调用恒为 0。 */
export class TraceReplaySource implements ReplaySource {
  private index = 0;
  private skip: number;
  private readonly steps: readonly TraceStep[];
  private readonly source: TraceDecisionSource;

  constructor(steps: readonly TraceStep[], source: TraceDecisionSource, skip = 0) {
    this.steps = steps;
    this.source = source;
    this.skip = Math.max(0, skip);
  }

  async next(_args: {
    runId: string;
    stepId: string;
    stepIndex: number;
    request: RunRequest;
  }): Promise<ReplayDecision | undefined> {
    while (this.index < this.steps.length) {
      const step = this.steps[this.index];
      this.index += 1;
      if (step === undefined) return undefined;
      // 被中断/跳过的步骤没有可作为动作回放的结果，继续下一条。
      if (step.status === 'interrupted' || step.status === 'skipped') continue;
      // 恢复：已应用的动作不再发第二次（TRD §4.6）。
      if (this.skip > 0) {
        this.skip -= 1;
        continue;
      }
      return { action: actionFromTraceStep(step), source: this.source };
    }
    return undefined;
  }
}

/**
 * Read a replay journal: either the JSONL trace written by `FileTraceSink`
 * (`{type:'step', seq, step}` per line) or a whole `Trace` document.
 */
export async function readTraceSteps(filePath: string): Promise<TraceStep[]> {
  const absolute = path.resolve(filePath);
  let text: string;
  try {
    text = await readFile(absolute, 'utf8');
  } catch (cause) {
    throw new LingyiError(ERROR.TRACE_INSUFFICIENT, `cannot read trace ${absolute}`, { cause });
  }
  if (text.trimStart().startsWith('{')) {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      // JSONL: the whole file is not one JSON document; read it line by line.
      raw = undefined;
    }
    if (raw !== undefined) {
      const parsed = traceSchema.safeParse(raw);
      if (parsed.success) return parsed.data.steps;
    }
  }
  return readTrace(absolute);
}
