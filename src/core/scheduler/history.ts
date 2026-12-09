/**
 * 调度运行历史与失败通知（TRD §9.7、LY-13）。
 *
 * 一条记录对应一次尝试：runId、触发方式、计划时间、开始/结束、结果与错误码。
 * 内存中保留固定窗口；给出 `filePath` 时同步写 JSONL，并在窗口收缩时重写文件，
 * 相当于滚动轮换。失败/被拒的尝试另外写一条 `Notice`，供界面直接展示。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TerminalState } from '../../contracts/common.js';
import type { ErrorCode } from '../../contracts/errors.js';
import type { Notice } from '../../contracts/ipc.js';

export type ScheduleTrigger = 'manual' | 'scheduled';

/** 一次尝试的结局；`blocked` 表示运行锁被占或 Workflow 不允许无人值守。 */
export type ScheduleOutcome = 'succeeded' | 'failed' | 'stopped' | 'missed' | 'blocked';

export type ScheduleHistoryEntry = {
  readonly scheduleId: string;
  readonly trigger: ScheduleTrigger;
  readonly runId?: string;
  /** 这次尝试原本对应的计划时间（epoch 毫秒）。 */
  readonly scheduledFor: number;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly outcome: ScheduleOutcome;
  readonly terminal?: TerminalState;
  readonly errorCode?: ErrorCode;
  /** 诊断用的短说明，不参与控制流。 */
  readonly detail?: string;
};

export type ScheduleHistoryOptions = {
  /** 保留的最近记录数；默认 200。 */
  readonly retention?: number;
  /** JSONL 路径；缺省只保存在内存。 */
  readonly filePath?: string;
};

export class ScheduleHistory {
  private readonly entries: ScheduleHistoryEntry[] = [];
  private readonly notices: Notice[] = [];
  private readonly retention: number;
  private readonly filePath: string | undefined;

  constructor(options: ScheduleHistoryOptions = {}) {
    this.retention = options.retention ?? 200;
    if (!Number.isInteger(this.retention) || this.retention < 1) {
      throw new RangeError(`history retention must be a positive integer, got ${this.retention}`);
    }
    this.filePath = options.filePath;
    if (this.filePath !== undefined) {
      this.load();
    }
  }

  /** 写入一条尝试记录；超出窗口时丢弃最旧的记录并同步重写文件。 */
  record(entry: ScheduleHistoryEntry): ScheduleHistoryEntry {
    this.entries.push(entry);
    if (this.entries.length > this.retention) {
      this.entries.splice(0, this.entries.length - this.retention);
    }
    this.flush();
    return entry;
  }

  /** 记一条用户可见通知（失败、被锁拒绝、危险步骤拦截、错过失败）。 */
  notify(notice: Notice): Notice {
    this.notices.push(notice);
    if (this.notices.length > this.retention) {
      this.notices.splice(0, this.notices.length - this.retention);
    }
    return notice;
  }

  /** 按时间正序返回最近 `limit` 条（缺省全部）。 */
  list(limit?: number): readonly ScheduleHistoryEntry[] {
    if (limit === undefined) return [...this.entries];
    if (!Number.isInteger(limit) || limit < 0) {
      throw new RangeError(`history limit must be a non-negative integer, got ${limit}`);
    }
    return limit === 0 ? [] : this.entries.slice(-limit);
  }

  latest(scheduleId: string): ScheduleHistoryEntry | undefined {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index];
      if (entry?.scheduleId === scheduleId) return entry;
    }
    return undefined;
  }

  lastOutcome(scheduleId: string): ScheduleOutcome | undefined {
    return this.latest(scheduleId)?.outcome;
  }

  /** 通知按写入顺序返回；与历史同样受保留窗口约束。 */
  listNotices(): readonly Notice[] {
    return [...this.notices];
  }

  get retainedCount(): number {
    return this.entries.length;
  }

  private load(): void {
    if (this.filePath === undefined || !existsSync(this.filePath)) return;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const lines = readFileSync(this.filePath, 'utf8').split('\n');
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isHistoryEntry(parsed)) this.entries.push(parsed);
      } catch {
        // 崩溃可能留下半行；跳过坏行，保留其余历史。
      }
    }
    if (this.entries.length > this.retention) {
      this.entries.splice(0, this.entries.length - this.retention);
    }
  }

  private flush(): void {
    if (this.filePath === undefined) return;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const text = this.entries.map((entry) => JSON.stringify(entry)).join('\n');
    writeFileSync(this.filePath, text.length === 0 ? '' : `${text}\n`, 'utf8');
  }
}

function isHistoryEntry(value: unknown): value is ScheduleHistoryEntry {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.scheduleId === 'string' &&
    (candidate.trigger === 'manual' || candidate.trigger === 'scheduled') &&
    typeof candidate.scheduledFor === 'number' &&
    typeof candidate.startedAt === 'number' &&
    typeof candidate.endedAt === 'number' &&
    ['succeeded', 'failed', 'stopped', 'missed', 'blocked'].includes(String(candidate.outcome))
  );
}
