import type { TerminalState } from '../contracts/common.js';
import type { ErrorCode } from '../contracts/errors.js';
import type { SequencedRunEvent } from '../contracts/ipc.js';
import { type RunSnapshot, runSnapshotSchema } from '../contracts/ipc.js';
import type { RunProgress, RunReport, TraceRef } from '../contracts/run.js';
import { runReportSchema } from '../contracts/run.js';

/**
 * 运行中快照的拼装（TRD §4.2、§8.9 `run:snapshot`）。
 *
 * 循环通过 `onProgress` 提供运行中报告字段；事件流由服务层持有（seq、
 * 最近事件）。这里只做纯拼装与契约校验，不伪造终态：运行中的报告没有
 * `terminal`，只有当前 `state`。
 */

export type ReportExtras = {
  traceRef: TraceRef;
  /** 终态运行才填；运行中必须省略。 */
  terminal?: TerminalState;
  terminalReason?: string;
  endedAt?: string;
  errorCode?: ErrorCode;
};

export function reportFromProgress(progress: RunProgress, extras: ReportExtras): RunReport {
  const report: RunReport = {
    schemaVersion: 2,
    runId: progress.runId,
    sessionId: progress.sessionId,
    mode: progress.mode,
    ...(progress.workflowRef === undefined ? {} : { workflowRef: progress.workflowRef }),
    ...(progress.gameProfileRef === undefined ? {} : { gameProfileRef: progress.gameProfileRef }),
    startedAt: progress.startedAt,
    ...(extras.endedAt === undefined ? {} : { endedAt: extras.endedAt }),
    ...(extras.terminal === undefined ? {} : { terminal: extras.terminal }),
    ...(extras.terminal === undefined ? { state: progress.state } : {}),
    ...(extras.terminalReason === undefined ? {} : { terminalReason: extras.terminalReason }),
    modelCalls: progress.modelCalls,
    steps: progress.steps,
    budget: progress.budget,
    ...(progress.envFingerprint === undefined ? {} : { envFingerprint: progress.envFingerprint }),
    ...(progress.workspace === undefined ? {} : { workspace: progress.workspace }),
    traceRef: extras.traceRef,
    pendingSideEffects: progress.pendingSideEffects,
    ...(extras.errorCode === undefined ? {} : { errorCode: extras.errorCode }),
  };
  const parsed = runReportSchema.safeParse(report);
  if (!parsed.success) {
    throw new Error(
      `live report does not match the contract: ${parsed.error.issues
        .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

/**
 * `run:snapshot` 的完整形状：报告 + 事件水位 + 最近事件 + 待确认副作用。
 * 调用方保证 `recent` 的 seq 连续且不超过 `lastSeq`。
 */
export function snapshotFromProgress(args: {
  progress: RunProgress;
  traceRef: TraceRef;
  lastSeq: number;
  recent: readonly SequencedRunEvent[];
  terminal?: TerminalState;
  terminalReason?: string;
  endedAt?: string;
  errorCode?: ErrorCode;
}): RunSnapshot {
  const report = reportFromProgress(args.progress, {
    traceRef: args.traceRef,
    ...(args.terminal === undefined ? {} : { terminal: args.terminal }),
    ...(args.terminalReason === undefined ? {} : { terminalReason: args.terminalReason }),
    ...(args.endedAt === undefined ? {} : { endedAt: args.endedAt }),
    ...(args.errorCode === undefined ? {} : { errorCode: args.errorCode }),
  });
  const parsed = runSnapshotSchema.safeParse({
    report,
    lastSeq: args.lastSeq,
    recent: [...args.recent],
    pendingSideEffects: [...args.progress.pendingSideEffects],
  });
  if (!parsed.success) {
    throw new Error(
      `run snapshot does not match the contract: ${parsed.error.issues
        .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}
