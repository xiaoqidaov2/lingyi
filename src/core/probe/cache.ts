import type { InputMode, ProbeCacheRecord, ProbePlan } from '../../contracts/device.js';

/**
 * 探测缓存端口（TRD §6.4「探测缓存」、PRD §5.1）。
 *
 * 设备层不自己决定存哪里：运行时要能换内存实现（测试）、文件实现（真实运行）
 * 或未来的资产库实现，所以这里只定义读写语义。缓存键由调用方算好传入，
 * 本端口不做键的构造或失效判断——失效来自 `ProbeCacheKey` 字段变化，
 * 键一变就是另一个键，旧记录自然读不到（§6.4 失效条件 1–8）。
 */
export interface ProbeCacheStore {
  /** 按 `keyHash` 读取；不存在或已被清理返回 `null`。 */
  read(keyHash: string): Promise<ProbeCacheRecord | null>;
  /** 覆盖写入同一 `keyHash` 的记录。 */
  write(record: ProbeCacheRecord): Promise<void>;
  /** 标记 `suspect`（§6.4 失效条件 9）；记录不存在时返回 `false`。 */
  markSuspect(args: { keyHash: string; runId: string; markedAt: string }): Promise<boolean>;
}

/**
 * 命中判定：只有 `status === 'verified'` 的记录可以直接复用。
 *
 * `suspect` 记录必须重新探测（§6.4 条件 9：连续 2 次复跑首个输入「接口成功
 * 但后置断言不成立」后标记，下次运行前重探，不在任务中途插探测点击）。
 */
export function isCacheUsable(record: ProbeCacheRecord | null): record is ProbeCacheRecord {
  return record !== null && record.status === 'verified';
}

/** 缓存命中的探测结果：不发送任何输入，直接沿用上次结论。 */
export function cacheHitResult(args: {
  record: ProbeCacheRecord;
  cacheKeyHash: string;
  decidedAt: string;
}): {
  status: 'verified';
  inputMode: InputMode | 'unverified';
  keyMode: InputMode | 'unverified';
  captureMode: ProbeCacheRecord['result']['captureMode'];
  cacheHit: true;
  cacheKeyHash: string;
  anchoredTouch: ProbeCacheRecord['result']['anchoredTouch'];
  attempts: ProbeCacheRecord['probeLog'];
  decidedAt: string;
} {
  return {
    status: 'verified',
    inputMode: args.record.result.inputMode,
    keyMode: args.record.result.keyMode,
    captureMode: args.record.result.captureMode,
    cacheHit: true,
    cacheKeyHash: args.cacheKeyHash,
    anchoredTouch: args.record.result.anchoredTouch,
    attempts: args.record.probeLog,
    decidedAt: args.decidedAt,
  };
}

/**
 * 内存实现：测试与单次运行用。
 *
 * 真实运行由组合根换成文件实现（09 章的存储键），这里不落盘。
 */
export class MemoryProbeCacheStore implements ProbeCacheStore {
  private readonly records = new Map<string, ProbeCacheRecord>();

  async read(keyHash: string): Promise<ProbeCacheRecord | null> {
    const record = this.records.get(keyHash);
    return record === undefined ? null : structuredClone(record);
  }

  async write(record: ProbeCacheRecord): Promise<void> {
    this.records.set(record.keyHash, structuredClone(record));
  }

  async markSuspect(args: { keyHash: string; runId: string; markedAt: string }): Promise<boolean> {
    const record = this.records.get(args.keyHash);
    if (record === undefined) return false;
    const existing = record.suspicion;
    const runIds =
      existing === undefined ? [args.runId] : [...new Set([...existing.runIds, args.runId])];
    this.records.set(args.keyHash, {
      ...record,
      status: 'suspect',
      suspicion: { reason: 'repeated_replay_failure', runIds, markedAt: args.markedAt },
    });
    return true;
  }

  /** 测试辅助：直接取原始记录，不经克隆。 */
  peek(keyHash: string): ProbeCacheRecord | undefined {
    return this.records.get(keyHash);
  }
}

/** 由探测结果构造缓存记录（§6.4 流程第 6、8 步）。 */
export function recordFromProbe(args: {
  plan: ProbePlan;
  keyHash: string;
  result: {
    inputMode: InputMode | 'unverified';
    keyMode: InputMode | 'unverified';
    captureMode: ProbeCacheRecord['result']['captureMode'];
    anchoredTouch: ProbeCacheRecord['result']['anchoredTouch'];
    decidedAt: string;
    attempts: ProbeCacheRecord['probeLog'];
  };
  evidenceRefs: string[];
}): ProbeCacheRecord {
  return {
    schemaVersion: 1,
    keyHash: args.keyHash,
    key: args.plan.cacheKey,
    result: {
      inputMode: args.result.inputMode,
      keyMode: args.result.keyMode,
      captureMode: args.result.captureMode,
      anchoredTouch: args.result.anchoredTouch,
      decidedAt: args.result.decidedAt,
    },
    probeLog: args.result.attempts,
    evidenceRefs: args.evidenceRefs,
    status: 'verified',
  };
}
