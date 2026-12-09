import type { StrengthEvent } from '../../contracts/skill.js';
import { strengthEventSchema } from '../../contracts/skill.js';
import type { Clock } from '../loop/ports.js';

/**
 * Skill `strength` 存储与复算（TRD §5.10、§5.10A；PRD §9.4）。
 *
 * 首版 `strength` **只记录、不决策**：不参与相关性排序、平局、阈值与自动归档，
 * `RelevanceCandidate.strengthSnapshot` 只写快照。这里实现的是存储语义与可复算的
 * 取值函数，不是决策逻辑。
 *
 * 复算规则（全部确定性，不读系统时钟；时间一律由调用方或注入的 `Clock` 给出）：
 *
 * - 记录按 `skillId + skillVersion` 归属：新版本从初始值重新开始，旧版本的记录保留。
 * - 初始值 `INITIAL_STRENGTH`（估算，待真实数据校准）。
 * - 事件转移：`replay_assertion_passed` +0.15；`user_accepted` +0.15；
 *   `replay_failed` ×0.7；`pinned` / `unpinned` 只翻转固定标记，不改数值；
 *   `decay` 把当时的值衰减到事件时刻（显式落盘用）。
 * - 上下限：所有结果钳制在 [0, 1]。
 * - 衰减：Ebbinghaus 指数曲线，以最后一次事件时刻为起点，
 *   `value(t) = value × 2^(-(t - lastEventAt) / DECAY_HALF_LIFE_MS)`；
 *   `pinned` 的记录豁免衰减。
 * - 幂等：`eventId` 是幂等键，重复提交同一事件不改变记录，返回 `applied: false`。
 * - 校验：事件必须通过 `strengthEventSchema`；`skillId`/`skillVersion` 必须与记录归属
 *   一致；`strengthBefore` 必须等于事件时刻的复算值，`strengthAfter` 必须等于转移后的
 *   复算值（容差 `STRENGTH_EPSILON`），否则拒绝——伪造或过期的事件不得写入。
 */

/** 初始 strength（估算，待真实数据校准；§5.12 未定值）。 */
export const INITIAL_STRENGTH = 0.5;

/** 复跑后置断言通过 / 用户确认接受的正向增量（PRD §9.4）。 */
export const PASS_GAIN = 0.15;

/** 应用后复跑失败的乘性惩罚（PRD §9.4）。 */
export const FAILURE_FACTOR = 0.7;

/** 衰减半衰期：14 天（估算，待校准）。 */
export const DECAY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;

/** 复算比较容差：只吸收浮点运算误差，不放宽业务含义。 */
export const STRENGTH_EPSILON = 1e-9;

export type StrengthRecord = {
  skillId: string;
  skillVersion: string;
  /** 最后一次事件时刻的强度（未衰减的存储值）。 */
  value: number;
  pinned: boolean;
  /** 最后一次事件时刻（ISO 8601）。 */
  lastEventAt: string;
  /** 已应用的事件 ID，按写入顺序；用于幂等与审计复算。 */
  appliedEventIds: string[];
};

export type StrengthApplyResult = {
  applied: boolean;
  record: StrengthRecord;
  /** 重复事件时为 `null`，否则为刚应用的事件。 */
  event: StrengthEvent | null;
};

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`strength: non-finite value ${String(value)}`);
  }
  return Math.min(1, Math.max(0, value));
}

/** Ebbinghaus 指数衰减因子：`2^(-elapsed / halfLife)`；`elapsed <= 0` 时为 1。 */
export function decayFactor(elapsedMs: number, halfLifeMs: number = DECAY_HALF_LIFE_MS): number {
  if (!Number.isFinite(elapsedMs)) {
    throw new RangeError(`strength: non-finite elapsed time ${String(elapsedMs)}`);
  }
  if (!Number.isFinite(halfLifeMs) || halfLifeMs <= 0) {
    throw new RangeError('strength: half-life must be a positive finite duration');
  }
  if (elapsedMs <= 0) return 1;
  return 2 ** (-elapsedMs / halfLifeMs);
}

/**
 * 事件时刻的复算值：固定记录不衰减；没有任何事件的记录也不衰减（衰减起点是最后一次
 * 事件，尚无事件时强度就是初始值）；其余按半衰期指数衰减后钳制。
 */
export function strengthAt(
  record: Pick<StrengthRecord, 'value' | 'pinned' | 'lastEventAt'> & {
    appliedEventIds?: readonly string[];
  },
  atMs: number,
  halfLifeMs: number = DECAY_HALF_LIFE_MS,
): number {
  if (record.pinned) return clampUnit(record.value);
  if ((record.appliedEventIds ?? []).length === 0) return clampUnit(record.value);
  const lastMs = Date.parse(record.lastEventAt);
  if (!Number.isFinite(lastMs)) {
    throw new RangeError(`strength: unreadable lastEventAt ${record.lastEventAt}`);
  }
  return clampUnit(record.value * decayFactor(atMs - lastMs, halfLifeMs));
}

/** 一次事件转移：返回事件之后、尚未衰减的强度。 */
export function applyTransition(kind: StrengthEvent['kind'], before: number): number {
  switch (kind) {
    case 'replay_assertion_passed':
    case 'user_accepted':
      return clampUnit(before + PASS_GAIN);
    case 'replay_failed':
      return clampUnit(before * FAILURE_FACTOR);
    case 'decay':
    case 'pinned':
    case 'unpinned':
      return clampUnit(before);
    default: {
      const exhaustive: never = kind;
      throw new Error(`strength: unknown event kind ${String(exhaustive)}`);
    }
  }
}

/**
 * 内存实现。持久化由组合根换成文件/资产库实现（09 章存储键），本类只定义语义。
 *
 * 构造时注入 `Clock`，仅用于 `apply` 缺省时间与 `snapshotNow`；所有取值函数都接受显式
 * 时间参数，因此审计可以在任意历史时刻复算，不依赖运行时钟。
 */
export class StrengthStore {
  private readonly records = new Map<string, StrengthRecord>();
  private readonly applied = new Map<string, StrengthRecord>();

  constructor(
    private readonly clock: Clock,
    private readonly halfLifeMs: number = DECAY_HALF_LIFE_MS,
  ) {}

  private key(skillId: string, skillVersion: string): string {
    return `${skillId}\u0000${skillVersion}`;
  }

  /**
   * 读取记录（未衰减的存储值）；不存在时按初始值构造，不写入。
   *
   * `lastEventAt` 对尚无事件的记录取当前时钟，仅作展示锚点：`strengthAt` 对空事件链
   * 不衰减，因此该值不参与计算，重复读取得到相同强度。
   */
  read(skillId: string, skillVersion: string): StrengthRecord {
    const existing = this.records.get(this.key(skillId, skillVersion));
    if (existing !== undefined) return structuredClone(existing);
    return {
      skillId,
      skillVersion,
      value: INITIAL_STRENGTH,
      pinned: false,
      lastEventAt: new Date(this.clock.now()).toISOString(),
      appliedEventIds: [],
    };
  }

  /** 指定时刻的强度；不存在记录时按初始值衰减（起点为当前时钟）。 */
  valueAt(skillId: string, skillVersion: string, atMs: number): number {
    return strengthAt(this.read(skillId, skillVersion), atMs, this.halfLifeMs);
  }

  /** 当前时刻的强度（供 `strengthSnapshot` 使用）。 */
  snapshotNow(skillId: string, skillVersion: string): number {
    return this.valueAt(skillId, skillVersion, this.clock.now());
  }

  /** 是否已应用过某事件（幂等查询）。 */
  hasEvent(eventId: string): boolean {
    return this.applied.has(eventId);
  }

  /**
   * 应用一个事件。幂等键是 `eventId`：重复提交返回 `applied: false` 且记录不变。
   *
   * 校验顺序：schema → 幂等 → 归属 → `strengthBefore` 复算 → 转移 → `strengthAfter` 复算。
   * 任一步不符即抛错，不写入任何状态。
   */
  apply(event: StrengthEvent): StrengthApplyResult {
    const parsed = strengthEventSchema.parse(event);
    const duplicate = this.applied.get(parsed.eventId);
    if (duplicate !== undefined) {
      if (duplicate.skillId !== parsed.skillId || duplicate.skillVersion !== parsed.skillVersion) {
        throw new Error(
          `strength: eventId "${parsed.eventId}" was already applied to a different skill version`,
        );
      }
      return { applied: false, record: structuredClone(duplicate), event: null };
    }

    const eventMs = Date.parse(parsed.at);
    if (!Number.isFinite(eventMs)) {
      throw new RangeError(`strength: unreadable event timestamp ${parsed.at}`);
    }

    // 无事件记录不衰减，因此首个事件的 before 恒为初始值，不随运行时钟变化。
    const current = this.read(parsed.skillId, parsed.skillVersion);
    const before = strengthAt(current, eventMs, this.halfLifeMs);
    if (Math.abs(before - parsed.strengthBefore) > STRENGTH_EPSILON) {
      throw new Error(
        `strength: strengthBefore mismatch for event "${parsed.eventId}": expected ${String(before)}, got ${String(parsed.strengthBefore)}`,
      );
    }

    const after = applyTransition(parsed.kind, before);
    if (Math.abs(after - parsed.strengthAfter) > STRENGTH_EPSILON) {
      throw new Error(
        `strength: strengthAfter mismatch for event "${parsed.eventId}": expected ${String(after)}, got ${String(parsed.strengthAfter)}`,
      );
    }

    const next: StrengthRecord = {
      skillId: parsed.skillId,
      skillVersion: parsed.skillVersion,
      value: after,
      pinned: parsed.pinnedAfter,
      lastEventAt: parsed.at,
      appliedEventIds: [...current.appliedEventIds, parsed.eventId],
    };
    this.records.set(this.key(parsed.skillId, parsed.skillVersion), next);
    this.applied.set(parsed.eventId, next);
    return { applied: true, record: structuredClone(next), event: parsed };
  }

  /**
   * 显式落盘一次衰减事件：把值降到 `at` 时刻的复算值，并记录 `decay` 事件。
   *
   * 不写事件的两种情况（均返回 `applied: false`）：
   * - `pinned` 记录——`pinned` 豁免衰减；
   * - 尚无任何事件的记录——没有衰减起点，强度就是初始值，落一个 `decay` 事件只会
   *   伪造一次未发生的衰减。
   */
  recordDecay(args: {
    skillId: string;
    skillVersion: string;
    at: string;
    eventId: string;
  }): StrengthApplyResult {
    const current = this.read(args.skillId, args.skillVersion);
    if (current.pinned || current.appliedEventIds.length === 0) {
      return { applied: false, record: structuredClone(current), event: null };
    }
    const atMs = Date.parse(args.at);
    if (!Number.isFinite(atMs)) {
      throw new RangeError(`strength: unreadable decay timestamp ${args.at}`);
    }
    const before = strengthAt(current, atMs, this.halfLifeMs);
    return this.apply({
      eventId: args.eventId,
      skillId: args.skillId,
      skillVersion: args.skillVersion,
      kind: 'decay',
      strengthBefore: before,
      strengthAfter: before,
      pinnedAfter: false,
      at: args.at,
    });
  }
}

/**
 * 由记录复算整个事件链：从初始值出发按顺序重放，返回每一步的期望值。
 *
 * 审计用它核对存储中的 `value` 是否等于重放结果；`appliedEventIds` 只用于定位事件，
 * 不参与计算。
 */
export function replayStrength(
  events: readonly StrengthEvent[],
  halfLifeMs: number = DECAY_HALF_LIFE_MS,
): { eventId: string; before: number; after: number }[] {
  const steps: { eventId: string; before: number; after: number }[] = [];
  let record: StrengthRecord = {
    skillId: '',
    skillVersion: '',
    value: INITIAL_STRENGTH,
    pinned: false,
    lastEventAt: events[0]?.at ?? new Date(0).toISOString(),
    appliedEventIds: [],
  };
  for (const event of events) {
    const atMs = Date.parse(event.at);
    if (!Number.isFinite(atMs)) {
      throw new RangeError(`strength: unreadable event timestamp ${event.at}`);
    }
    const before = strengthAt(record, atMs, halfLifeMs);
    const after = applyTransition(event.kind, before);
    steps.push({ eventId: event.eventId, before, after });
    record = {
      skillId: event.skillId,
      skillVersion: event.skillVersion,
      value: after,
      pinned: event.pinnedAfter,
      lastEventAt: event.at,
      appliedEventIds: [...record.appliedEventIds, event.eventId],
    };
  }
  return steps;
}
