/**
 * 本地定时调度（TRD §9.7、LY-13）。
 *
 * 职责边界：
 *   - 只消费 `RunController`，不碰 `core/loop` 内部，也不直接操作设备；
 *   - 到点触发前先让控制器取锁；锁被占时后到者收到 `RUN_ALREADY_ACTIVE` 并留历史；
 *   - 含 `dangerous` 或不允许无人值守步骤的 Workflow 一律不启动，并在入队/触发记录里留证；
 *   - 所有“现在几点”都来自注入的 `Clock`，不读系统时钟。
 */

import type { TerminalState } from '../../contracts/common.js';
import { ERROR, type ErrorCode, LingyiError } from '../../contracts/errors.js';
import type { Notice, ScheduleSummary } from '../../contracts/ipc.js';
import type { RunRequest } from '../../contracts/run.js';
import type { WorkflowStep } from '../../contracts/workflow.js';
import type { RunController, RunControlState, RunHandle } from '../loop/controller.js';
import type { LoopResult, LoopRunOptions } from '../loop/loop.js';
import { type CronSpec, nextCronOccurrence, parseCron } from './cron.js';
import {
  ScheduleHistory,
  type ScheduleHistoryEntry,
  type ScheduleOutcome,
  type ScheduleTrigger,
} from './history.js';

export type SchedulerClock = { now(): number };

export type MissedPolicy = 'skip' | 'run_once' | 'fail';

/** 调度只关心步骤的副作用与无人值守资格，因此接受任意 Workflow 的 steps。 */
export type ScheduledWorkflow = { readonly steps: readonly WorkflowStep[] };

export type ScheduleJob = {
  readonly id: string;
  readonly name: string;
  /** 五段式 cron（分 时 日 月 周）。 */
  readonly cron: string;
  /** 显式 IANA 时区；例如 `Asia/Hong_Kong`。 */
  readonly timeZone: string;
  readonly workflow: ScheduledWorkflow;
  readonly request: RunRequest;
  readonly state: RunControlState;
  /** 传给 `RunController.start` 的选项；`signal` 与 `runId` 由调度器补。 */
  readonly runOptions?: Omit<LoopRunOptions, 'signal' | 'runId'>;
  readonly enabled?: boolean;
  /** 应用离线错过计划时间后的处理；默认 `skip`。 */
  readonly missedPolicy?: MissedPolicy;
};

export type SchedulerOptions = {
  readonly controller: RunController;
  readonly clock: SchedulerClock;
  readonly history?: ScheduleHistory;
  /** 迟到多少毫秒以上算“错过”；默认 60 000。 */
  readonly missedGraceMs?: number;
};

export type TriggerResult = {
  readonly scheduleId: string;
  readonly trigger: ScheduleTrigger;
  readonly scheduledFor: number;
  readonly started: boolean;
  readonly runId?: string;
  readonly outcome?: 'running' | 'missed' | 'blocked';
  readonly errorCode?: ErrorCode;
};

type Entry = {
  readonly job: ScheduleJob;
  readonly spec: CronSpec;
  readonly enabled: boolean;
  nextRunAt: number;
};

const DEFAULT_MISSED_GRACE_MS = 60_000;

export class Scheduler {
  private readonly entries = new Map<string, Entry>();
  private readonly controller: RunController;
  private readonly clock: SchedulerClock;
  private readonly history: ScheduleHistory;
  private readonly missedGraceMs: number;

  constructor(options: SchedulerOptions) {
    this.controller = options.controller;
    this.clock = options.clock;
    this.history = options.history ?? new ScheduleHistory();
    this.missedGraceMs = options.missedGraceMs ?? DEFAULT_MISSED_GRACE_MS;
    if (!Number.isFinite(this.missedGraceMs) || this.missedGraceMs < 0) {
      throw new RangeError(
        `missedGraceMs must be a non-negative number, got ${this.missedGraceMs}`,
      );
    }
  }

  get historyLog(): ScheduleHistory {
    return this.history;
  }

  /** 加入任务并立即算出下一次触发；重复 id 或非法 cron/时区直接拒绝。 */
  add(job: ScheduleJob): ScheduleSummary {
    if (this.entries.has(job.id)) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `schedule already exists: ${job.id}`);
    }
    const spec = parseCron(job.cron);
    const nextRunAt = nextCronOccurrence(spec, job.timeZone, this.clock.now());
    this.entries.set(job.id, {
      job,
      spec,
      enabled: job.enabled ?? true,
      nextRunAt,
    });
    return this.summaryOf(job.id);
  }

  remove(id: string): boolean {
    return this.entries.delete(id);
  }

  /** 按下次触发时间排序；`lastResult` 取自历史中最新的那次尝试。 */
  list(): readonly ScheduleSummary[] {
    return [...this.entries.keys()]
      .map((id) => this.summaryOf(id))
      .sort((left, right) => (left.nextRunAt ?? '').localeCompare(right.nextRunAt ?? ''));
  }

  /** 已到期且启用的任务，按计划时间正序；不改变调度状态。 */
  dueAt(now: number): readonly ScheduleJob[] {
    return [...this.entries.values()]
      .filter((entry) => entry.enabled && entry.nextRunAt <= now)
      .sort((left, right) => left.nextRunAt - right.nextRunAt)
      .map((entry) => entry.job);
  }

  /** 从 `now` 起算的下一次触发（纯计算，不受 tick 已推进的状态影响）。 */
  nextRunAt(id: string, now: number): number {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `unknown schedule: ${id}`);
    }
    return nextCronOccurrence(entry.spec, entry.job.timeZone, now);
  }

  /**
   * 触发所有到期任务。每个任务先推进下一次触发，再尝试启动，避免一次失败后每个 tick
   * 都重试同一分钟。锁冲突不排队：写历史并返回拒绝，其余到期任务继续处理。
   */
  tick(now: number): readonly TriggerResult[] {
    const due = [...this.entries.values()]
      .filter((entry) => entry.enabled && entry.nextRunAt <= now)
      .sort((left, right) => left.nextRunAt - right.nextRunAt);

    const results: TriggerResult[] = [];
    for (const entry of due) {
      const scheduledFor = entry.nextRunAt;
      entry.nextRunAt = nextCronOccurrence(entry.spec, entry.job.timeZone, now);
      results.push(this.launch(entry, 'scheduled', now, scheduledFor));
    }
    return results;
  }

  /** 手动“立即运行”也走同一把锁，因此与定时触发天然互斥。 */
  runNow(id: string): TriggerResult {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `unknown schedule: ${id}`);
    }
    const now = this.clock.now();
    return this.launch(entry, 'manual', now, now);
  }

  private launch(
    entry: Entry,
    trigger: ScheduleTrigger,
    startedAt: number,
    scheduledFor: number,
  ): TriggerResult {
    const violation = findUnattendedViolation(entry.job.workflow.steps);
    if (violation !== undefined) {
      const record = this.record(entry, {
        trigger,
        startedAt,
        scheduledFor,
        endedAt: startedAt,
        outcome: 'blocked',
        errorCode: ERROR.AUTHORIZATION_REQUIRED,
        detail: violation,
      });
      this.notify(
        'error',
        `定时任务「${entry.job.name}」未启动：${violation}`,
        ERROR.AUTHORIZATION_REQUIRED,
      );
      return this.resultOf(record);
    }

    if (trigger === 'scheduled' && startedAt - scheduledFor > this.missedGraceMs) {
      const policy = entry.job.missedPolicy ?? 'skip';
      if (policy !== 'run_once') {
        const errorCode = policy === 'fail' ? ERROR.SCHED_MISSED_POLICY_REJECTED : undefined;
        const record = this.record(entry, {
          trigger,
          startedAt,
          scheduledFor,
          endedAt: startedAt,
          outcome: policy === 'fail' ? 'failed' : 'missed',
          ...(errorCode === undefined ? {} : { errorCode }),
          detail: `missed by ${startedAt - scheduledFor}ms`,
        });
        if (errorCode !== undefined) {
          this.notify(
            'warning',
            `定时任务「${entry.job.name}」错过计划时间，按 missedPolicy=fail 记为失败`,
            errorCode,
          );
        }
        return this.resultOf(record);
      }
      // run_once：补跑一次，随后照常推进到 now 之后的下一次。
    }

    const runId = `${entry.job.id}-${startedAt.toString(36)}`;
    const abort = new AbortController();
    let handle: RunHandle;
    try {
      handle = this.controller.start({
        request: entry.job.request,
        options: {
          ...(entry.job.runOptions ?? {}),
          runId,
          signal: abort.signal,
        },
        state: entry.job.state,
      });
    } catch (error) {
      if (error instanceof LingyiError && error.code === ERROR.RUN_ALREADY_ACTIVE) {
        const record = this.record(entry, {
          trigger,
          startedAt,
          scheduledFor,
          endedAt: startedAt,
          outcome: 'blocked',
          errorCode: ERROR.RUN_ALREADY_ACTIVE,
          detail: 'run controller already has an active run',
        });
        this.notify(
          'warning',
          `定时任务「${entry.job.name}」未启动：已有运行在继续`,
          ERROR.RUN_ALREADY_ACTIVE,
        );
        return this.resultOf(record);
      }
      throw error;
    }

    void handle.done.then(
      (result) => {
        this.finish(entry, runId, trigger, startedAt, scheduledFor, result);
      },
      (error: unknown) => {
        const code = error instanceof LingyiError ? error.code : undefined;
        const message = error instanceof Error ? error.message : String(error);
        const record = this.record(entry, {
          trigger,
          startedAt,
          scheduledFor,
          endedAt: Math.max(startedAt, this.clock.now()),
          runId,
          outcome: 'failed',
          ...(code === undefined ? {} : { errorCode: code }),
          detail: message,
        });
        this.notifyFailure(entry, record);
      },
    );

    return {
      scheduleId: entry.job.id,
      trigger,
      scheduledFor,
      started: true,
      runId,
      outcome: 'running',
    };
  }

  private finish(
    entry: Entry,
    runId: string,
    trigger: ScheduleTrigger,
    startedAt: number,
    scheduledFor: number,
    result: LoopResult,
  ): void {
    const record = this.record(entry, {
      trigger,
      startedAt,
      scheduledFor,
      endedAt: Math.max(startedAt, this.clock.now()),
      runId,
      outcome: outcomeOf(result.terminal),
      terminal: result.terminal,
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
    });
    if (record.outcome === 'failed') {
      this.notifyFailure(entry, record);
    }
  }

  private record(
    entry: Entry,
    fields: {
      readonly trigger: ScheduleTrigger;
      readonly startedAt: number;
      readonly scheduledFor: number;
      readonly endedAt: number;
      readonly outcome: ScheduleOutcome;
      readonly runId?: string;
      readonly terminal?: TerminalState;
      readonly errorCode?: ErrorCode;
      readonly detail?: string;
    },
  ): ScheduleHistoryEntry {
    return this.history.record({
      scheduleId: entry.job.id,
      trigger: fields.trigger,
      scheduledFor: fields.scheduledFor,
      startedAt: fields.startedAt,
      endedAt: fields.endedAt,
      outcome: fields.outcome,
      ...(fields.runId === undefined ? {} : { runId: fields.runId }),
      ...(fields.terminal === undefined ? {} : { terminal: fields.terminal }),
      ...(fields.errorCode === undefined ? {} : { errorCode: fields.errorCode }),
      ...(fields.detail === undefined ? {} : { detail: fields.detail }),
    });
  }

  private resultOf(record: ScheduleHistoryEntry): TriggerResult {
    return {
      scheduleId: record.scheduleId,
      trigger: record.trigger,
      scheduledFor: record.scheduledFor,
      started: false,
      ...(record.runId === undefined ? {} : { runId: record.runId }),
      outcome: record.outcome === 'missed' ? 'missed' : 'blocked',
      ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
    };
  }

  private notifyFailure(entry: Entry, record: ScheduleHistoryEntry): void {
    const suffix = record.errorCode === undefined ? '' : `（${record.errorCode}）`;
    this.notify(
      'error',
      `定时任务「${entry.job.name}」执行失败：${record.terminal ?? 'Failed'}${suffix}`,
      record.errorCode,
    );
  }

  private notify(severity: Notice['severity'], text: string, code: ErrorCode | undefined): void {
    this.history.notify(code === undefined ? { severity, text } : { severity, code, text });
  }

  private summaryOf(id: string): ScheduleSummary {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `unknown schedule: ${id}`);
    }
    const outcome = this.history.lastOutcome(id);
    const lastResult = outcome === undefined ? undefined : summaryOutcome(outcome);
    return {
      scheduleId: entry.job.id,
      name: entry.job.name,
      enabled: entry.enabled,
      nextRunAt: new Date(entry.nextRunAt).toISOString(),
      ...(lastResult === undefined ? {} : { lastResult }),
    };
  }
}

/** 递归查找不允许无人值守执行的步骤（含 failureHandler 子树）。 */
export function findUnattendedViolation(steps: readonly WorkflowStep[]): string | undefined {
  for (const step of steps) {
    if (step.sideEffect === 'dangerous') {
      return `步骤 ${step.stepId} 的副作用为 dangerous`;
    }
    if (!step.unattendedAllowed) {
      return `步骤 ${step.stepId} 不允许无人值守`;
    }
    const nested =
      step.failureHandler === undefined ? undefined : findUnattendedViolation(step.failureHandler);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function outcomeOf(terminal: TerminalState): ScheduleOutcome {
  switch (terminal) {
    case 'Done':
      return 'succeeded';
    case 'Aborted':
      return 'stopped';
    case 'Failed':
    case 'BudgetExhausted':
      return 'failed';
  }
}

function summaryOutcome(outcome: ScheduleOutcome): 'succeeded' | 'failed' | 'stopped' | 'missed' {
  if (outcome === 'blocked') return 'failed';
  return outcome;
}
