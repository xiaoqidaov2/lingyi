import type { EvidenceRef } from '../../contracts/common.js';
import type {
  LedgerConfidence,
  LedgerDiff,
  LedgerEntry,
  LedgerEntrySource,
  LedgerValue,
  PendingSideEffect,
  StateLedger,
} from '../../contracts/run.js';
import { ledgerEntrySchema, stateLedgerSchema } from '../../contracts/run.js';
import type { Clock } from '../loop/ports.js';

/**
 * 状态账本构建与差异（TRD §4.9、§4.6、§5.10A）。
 *
 * - 每条字段记录值、来源、步骤、证据、置信度、stale 与更新时间；更新时间只来自注入的
 *   `Clock`，业务代码不读系统时间。
 * - `stale` 写入时缺省 false；`markStale` 只翻转标记，不改 `updatedAt`（值仍是当时观察到的值）。
 * - `snapshot()` 产出过 `stateLedgerSchema` 的快照；条目对象写入后不再原地修改，
 *   因此快照之间不会共享可变状态。
 * - `diffLedger` 只比较值：新增（before 为 null）、变更、删除（after 为 null）三类；
 *   字段按字典序输出，保证同一对快照得到同一差异序列。
 */

export type LedgerWrite = {
  value: LedgerValue;
  source: LedgerEntrySource;
  confidence: LedgerConfidence;
  stepId?: string;
  evidence?: EvidenceRef;
  /** 缺省 false。 */
  stale?: boolean;
};

function toIsoTimestamp(clock: Clock): string {
  const now = clock.now();
  if (!Number.isFinite(now)) {
    throw new Error(`ledger: clock returned a non-finite timestamp: ${String(now)}`);
  }
  return new Date(now).toISOString();
}

export class LedgerBuilder {
  private readonly entries = new Map<string, LedgerEntry>();
  private pendingSideEffects: PendingSideEffect[] = [];

  constructor(
    private readonly clock: Clock,
    initial?: StateLedger,
  ) {
    if (initial === undefined) return;
    for (const [field, entry] of Object.entries(initial.entries)) {
      this.entries.set(field, entry);
    }
    this.pendingSideEffects = [...initial.pendingSideEffects];
  }

  write(field: string, write: LedgerWrite): LedgerEntry {
    const entry: LedgerEntry = {
      field,
      value: write.value,
      source: write.source,
      confidence: write.confidence,
      stale: write.stale ?? false,
      updatedAt: toIsoTimestamp(this.clock),
      ...(write.stepId !== undefined ? { stepId: write.stepId } : {}),
      ...(write.evidence !== undefined ? { evidence: write.evidence } : {}),
    };
    const parsed = ledgerEntrySchema.parse(entry);
    this.entries.set(field, parsed);
    return parsed;
  }

  read(field: string): LedgerEntry | undefined {
    return this.entries.get(field);
  }

  fields(): string[] {
    return [...this.entries.keys()];
  }

  /** 场景切换后把页面类字段置 stale；未知字段忽略。返回实际标记的字段。 */
  markStale(fields: Iterable<string>): string[] {
    const marked: string[] = [];
    for (const field of fields) {
      const entry = this.entries.get(field);
      if (entry === undefined) continue;
      this.entries.set(field, { ...entry, stale: true });
      marked.push(field);
    }
    return marked;
  }

  setPendingSideEffects(pending: readonly PendingSideEffect[]): void {
    this.pendingSideEffects = [...pending];
  }

  snapshot(): StateLedger {
    return stateLedgerSchema.parse({
      schemaVersion: 1,
      entries: Object.fromEntries(this.entries),
      pendingSideEffects: this.pendingSideEffects,
    });
  }
}

/** JSON 值深比较；对象键序无关，数组顺序敏感。 */
export function ledgerValuesEqual(left: LedgerValue, right: LedgerValue): boolean {
  if (left === right) return true;

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      const leftValue = left[index];
      const rightValue = right[index];
      if (leftValue === undefined || rightValue === undefined) {
        if (leftValue !== rightValue) return false;
        continue;
      }
      if (!ledgerValuesEqual(leftValue, rightValue)) return false;
    }
    return true;
  }

  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null) {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    for (let index = 0; index < leftKeys.length; index += 1) {
      const key = leftKeys[index];
      if (key === undefined || key !== rightKeys[index]) return false;
      const leftValue = left[key];
      const rightValue = right[key];
      if (leftValue === undefined || rightValue === undefined) {
        if (leftValue !== rightValue) return false;
        continue;
      }
      if (!ledgerValuesEqual(leftValue, rightValue)) return false;
    }
    return true;
  }

  return false;
}

/**
 * 比较两个账本快照的字段值。`before` / `after` 为 null 表示该侧不存在
 * （契约本身用 null 表示缺失，因此真实的 null 值与缺失不可区分）。
 */
export function diffLedger(before: StateLedger, after: StateLedger): LedgerDiff[] {
  const fields = new Set([...Object.keys(before.entries), ...Object.keys(after.entries)]);
  const diffs: LedgerDiff[] = [];

  for (const field of [...fields].sort()) {
    const beforeEntry = before.entries[field];
    const afterEntry = after.entries[field];
    if (beforeEntry === undefined && afterEntry === undefined) continue;
    if (beforeEntry === undefined) {
      diffs.push({ field, before: null, after: afterEntry?.value ?? null });
      continue;
    }
    if (afterEntry === undefined) {
      diffs.push({ field, before: beforeEntry.value, after: null });
      continue;
    }
    if (!ledgerValuesEqual(beforeEntry.value, afterEntry.value)) {
      diffs.push({ field, before: beforeEntry.value, after: afterEntry.value });
    }
  }

  return diffs;
}
