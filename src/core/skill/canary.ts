import type { CanaryResult, ReviewBadge } from '../../contracts/candidate.js';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import type { Assertion } from '../../contracts/workflow.js';
import { canonicalJson } from '../compiler/canonical.js';

/**
 * Canary 证据隔离（TRD §5.10、§5.10A；PRD §9.4-4）。
 *
 * 首版 Canary 只是探索性对比：在最近 3 条同类 Trace 上离线比较新旧 Skill 的探索
 * 步数与复跑成功率，辅助用户审查，不作发布门，也不宣称有效性证明。
 *
 * 三条硬规则：
 * 1. 含提案证据步骤的整条 Trace 不得进入 Canary 样本——先排除，再取最近 3 条；
 * 2. 隔离后不足 3 条时只报证据不足，不下胜负结论，且两种不足状态必须可区分：
 *    不排除也凑不满 3 条 → `insufficient_evidence`；
 *    只有把证据 Trace 算进来才凑满 3 条 → `insufficient_evidence_with_overlap`；
 * 3. 有效 Canary 的样本与证据 Trace 交集恒为空（契约 refine 兜底，这里再显式断言）。
 *
 * 入口断言兼容谓词与排序键是本文件唯一的实现点：排序按录制时间降序、同刻按
 * Trace ID 字典序升序；兼容性只忽略 `timeoutMs`/`onFailCapture`/`ledgerField`
 * 三个不改变“观察到什么”的字段，其余（目标、区域、阈值、模式）改动即视为不可比。
 */

/** 样本大小：最近 3 条同类 Trace（TRD §5.10）。 */
export const CANARY_SAMPLE_SIZE = 3;

/** 单条 Trace 在新旧 Skill 下的离线对比观测；缺任一条则本次 Canary 无法给指标。 */
export type CanaryObservation = {
  oldExplorationSteps: number;
  newExplorationSteps: number;
  oldReplayPassed: boolean;
  newReplayPassed: boolean;
  userCorrected: boolean;
};

/** 候选池中的一条同类 Trace：游戏档案与任务目标类型已由调用方筛过。 */
export type CanaryPoolTrace = {
  traceId: string;
  /** 录制时间（ISO-8601）；排序键。 */
  recordedAt: string;
  /**
   * 游戏档案标识。TRD §9「同类 Trace」要求同一游戏档案，缺省时不参与该维度过滤
   * （调用方保证池内同类时可不填）。
   */
  gameProfileId?: string;
  /** 任务目标类型；同上。 */
  taskGoalType?: string;
  /** 录制时保存的入口断言；缺省视为未记录。 */
  entryAssertions?: readonly Assertion[];
  /** 离线对比观测；未跑 Canary 时缺省。 */
  observation?: CanaryObservation;
};

/** 同类判定条件（TRD §9：同一游戏档案 + 同一任务目标类型 + 入口断言兼容）。 */
export type SameClassFilter = {
  gameProfileId: string;
  taskGoalType: string;
};

/**
 * 按「同类」过滤候选池（TRD §9）。
 *
 * 三个条件里前两项在这里判定，第三项（入口断言兼容）在 `buildCanaryResult` 里
 * 用 `entryAssertionsCompatible` 判定。池里缺 `gameProfileId`/`taskGoalType` 的
 * Trace 视为未知同类，一律排除——宁可少取也不把不同任务的 Trace 混进来对比。
 */
export function filterSameClass(
  pool: readonly CanaryPoolTrace[],
  filter: SameClassFilter,
): CanaryPoolTrace[] {
  return pool.filter(
    (trace) =>
      trace.gameProfileId === filter.gameProfileId && trace.taskGoalType === filter.taskGoalType,
  );
}

export type BuildCanaryArgs = {
  /** 提案证据包里的 Trace ID：整条不得进入样本。 */
  evidenceTraceIds: readonly string[];
  /** 候选池；给了 `sameClass` 时会先按同类过滤。 */
  candidatePool: readonly CanaryPoolTrace[];
  /**
   * 同类过滤条件（TRD §9）。给了就先把池过滤到同一游戏档案 + 同一任务目标类型，
   * 再排除证据 Trace；不给则假设池内已经同类。
   */
  sameClass?: SameClassFilter;
  /** 旧 Skill 的入口断言。 */
  oldEntryAssertions: readonly Assertion[];
  /** 新 Skill 的入口断言。 */
  newEntryAssertions: readonly Assertion[];
};

export type EntryAssertionConflict = {
  compatible: false;
  reason: 'one_side_empty' | 'conflicting_assertions';
  /** 无法配对的断言身份（规范化 JSON），供审查卡说明为何不可比。 */
  conflicting: string[];
};

export type EntryAssertionCompatibility = { compatible: true } | EntryAssertionConflict;

export type CanaryBuild =
  | {
      /** 入口断言不兼容：不静默对比，状态固定为 `not_run`。 */
      kind: 'incomparable';
      canary: CanaryResult;
      /** 被排除的证据 Trace；即使契约要求 `overlapTraceIds` 为空也保留供审计。 */
      excludedTraceIds: string[];
      entryAssertions: EntryAssertionConflict;
    }
  | {
      kind: 'comparable';
      canary: CanaryResult;
      excludedTraceIds: string[];
      /** 实际选中的样本（证据不足时为空）。 */
      sample: CanaryPoolTrace[];
    };

type CanaryMetrics = NonNullable<CanaryResult['metrics']>;

/** 不改变“观察到什么”的断言字段：等待上限、失败截图、账本字段。 */
const VOLATILE_ASSERTION_KEYS: Readonly<Record<string, true>> = {
  timeoutMs: true,
  onFailCapture: true,
  ledgerField: true,
};

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const total = values.reduce((sum, value) => sum + value, 0);
  return Math.round((total / values.length) * 100) / 100;
}

function stripVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripVolatile(item));
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      if (VOLATILE_ASSERTION_KEYS[key] === true) continue;
      const entry = source[key];
      if (entry === undefined) continue;
      out[key] = stripVolatile(entry);
    }
    return out;
  }
  return value;
}

/** 断言身份：去掉易变字段后的规范化 JSON，坐标与阈值按 §3.15 精度归一。 */
export function assertionIdentity(assertion: Assertion): string {
  return canonicalJson(stripVolatile(assertion));
}

function countIdentities(identities: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const identity of identities) {
    counts.set(identity, (counts.get(identity) ?? 0) + 1);
  }
  return counts;
}

/** `small` 的每个条目（按重数）都能在 `large` 中找到。 */
function isSubMultiset(small: readonly string[], large: readonly string[]): boolean {
  const available = countIdentities(large);
  for (const identity of small) {
    const left = available.get(identity) ?? 0;
    if (left === 0) return false;
    available.set(identity, left - 1);
  }
  return true;
}

function symmetricDifference(left: readonly string[], right: readonly string[]): string[] {
  const out: string[] = [];
  const l = countIdentities(left);
  const r = countIdentities(right);
  for (const [identity, count] of l) {
    const other = r.get(identity) ?? 0;
    for (let index = other; index < count; index += 1) out.push(identity);
  }
  for (const [identity, count] of r) {
    const other = l.get(identity) ?? 0;
    for (let index = other; index < count; index += 1) out.push(identity);
  }
  return out.sort();
}

/**
 * 入口断言兼容谓词（TRD §5.10A）。
 *
 * 可比当且仅当一侧的断言集合是另一侧的多重子集：允许一侧新增或删除检查，
 * 但已存在的检查不得被改目标、改区域或改阈值。两侧都为空视为兼容；只有一侧
 * 为空说明起始状态的记录不一致，不可比。
 */
export function entryAssertionsCompatible(
  oldAssertions: readonly Assertion[],
  newAssertions: readonly Assertion[],
): EntryAssertionCompatibility {
  if (oldAssertions.length === 0 && newAssertions.length === 0) return { compatible: true };
  if (oldAssertions.length === 0 || newAssertions.length === 0) {
    return { compatible: false, reason: 'one_side_empty', conflicting: [] };
  }
  const left = oldAssertions.map((assertion) => assertionIdentity(assertion));
  const right = newAssertions.map((assertion) => assertionIdentity(assertion));
  if (isSubMultiset(left, right) || isSubMultiset(right, left)) return { compatible: true };
  return {
    compatible: false,
    reason: 'conflicting_assertions',
    conflicting: symmetricDifference(left, right),
  };
}

/** 排序键：录制时间降序，同刻按 Trace ID 字典序升序（确定性）。 */
function compareRecent(left: CanaryPoolTrace, right: CanaryPoolTrace): number {
  const leftAt = Date.parse(left.recordedAt);
  const rightAt = Date.parse(right.recordedAt);
  if (leftAt !== rightAt) return rightAt - leftAt;
  if (left.traceId === right.traceId) return 0;
  return left.traceId < right.traceId ? -1 : 1;
}

function decideVerdict(metrics: CanaryMetrics): NonNullable<CanaryResult['verdict']> {
  if (metrics.newReplayPassRate > metrics.oldReplayPassRate) return 'new_better';
  if (metrics.newReplayPassRate < metrics.oldReplayPassRate) return 'old_better';
  if (metrics.newExplorationSteps < metrics.oldExplorationSteps) return 'new_better';
  if (metrics.newExplorationSteps > metrics.oldExplorationSteps) return 'old_better';
  return 'inconclusive';
}

function summarize(observations: readonly CanaryObservation[]): CanaryMetrics {
  return {
    oldExplorationSteps: mean(observations.map((observation) => observation.oldExplorationSteps)),
    newExplorationSteps: mean(observations.map((observation) => observation.newExplorationSteps)),
    oldReplayPassRate:
      observations.filter((observation) => observation.oldReplayPassed).length /
      observations.length,
    newReplayPassRate:
      observations.filter((observation) => observation.newReplayPassed).length /
      observations.length,
    userCorrections: observations.filter((observation) => observation.userCorrected).length,
  };
}

function dedupe(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

/**
 * 构造一次 Canary 结果。
 *
 * 顺序固定：先判入口断言兼容性 → 排除证据 Trace → 不足 3 条只报不足 → 取最近
 * 3 条 → 有观测才算完成。任何分支都不在证据不足时填 `verdict`。
 */
export function buildCanaryResult(args: BuildCanaryArgs): CanaryBuild {
  const evidenceTraceIds = dedupe(args.evidenceTraceIds);
  const evidenceSet = new Set(evidenceTraceIds);
  const pool =
    args.sameClass === undefined
      ? args.candidatePool
      : filterSameClass(args.candidatePool, args.sameClass);

  const seen = new Set<string>();
  for (const trace of pool) {
    if (seen.has(trace.traceId)) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        `candidate pool contains trace ${trace.traceId} twice`,
      );
    }
    seen.add(trace.traceId);
    if (Number.isNaN(Date.parse(trace.recordedAt))) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        `trace ${trace.traceId} has an unparsable recordedAt: ${trace.recordedAt}`,
      );
    }
  }

  const poolTraceIds = pool.map((trace) => trace.traceId);
  const overlap = pool.filter((trace) => evidenceSet.has(trace.traceId));
  const overlapTraceIds = overlap.map((trace) => trace.traceId);
  const isolated = pool.filter((trace) => !evidenceSet.has(trace.traceId));

  const compatibility = entryAssertionsCompatible(args.oldEntryAssertions, args.newEntryAssertions);
  if (!compatibility.compatible) {
    return {
      kind: 'incomparable',
      canary: {
        status: 'not_run',
        evidenceTraceIds,
        candidatePoolTraceIds: poolTraceIds,
        canaryTraceIds: [],
        overlapTraceIds,
      },
      excludedTraceIds: overlapTraceIds,
      entryAssertions: compatibility,
    };
  }

  if (isolated.length < CANARY_SAMPLE_SIZE) {
    // 只有把证据 Trace 算进来才凑满 3 条时，才允许报“不足且存在重叠”；
    // 两者都凑不满时是普通证据不足，契约要求此时 overlapTraceIds 为空。
    const onlyOverlapCouldFill = pool.length >= CANARY_SAMPLE_SIZE;
    const status: CanaryResult['status'] =
      onlyOverlapCouldFill && overlapTraceIds.length > 0
        ? 'insufficient_evidence_with_overlap'
        : 'insufficient_evidence';
    // `canaryTraceIds` 的语义是「Canary 样本」。不足 3 条时没有样本，所以留空：
    // 列出候选会让人误以为样本已定。可用的隔离 Trace 在 `candidatePoolTraceIds`
    // 里已可见（减去 `evidenceTraceIds` 与 `overlapTraceIds`）。
    return {
      kind: 'comparable',
      canary: {
        status,
        evidenceTraceIds,
        candidatePoolTraceIds: poolTraceIds,
        canaryTraceIds: [],
        overlapTraceIds: status === 'insufficient_evidence_with_overlap' ? overlapTraceIds : [],
      },
      excludedTraceIds: overlapTraceIds,
      sample: [],
    };
  }

  const sample = [...isolated].sort(compareRecent).slice(0, CANARY_SAMPLE_SIZE);
  const sampleTraceIds = sample.map((trace) => trace.traceId);

  for (const traceId of sampleTraceIds) {
    if (evidenceSet.has(traceId)) {
      // 构造上的不变式：有效样本与证据 Trace 交集恒为空。
      throw new LingyiError(
        ERROR.CANDIDATE_INVALID,
        `canary sample must not contain evidence trace ${traceId}`,
      );
    }
  }

  const observations: CanaryObservation[] = [];
  for (const trace of sample) {
    if (trace.observation !== undefined) observations.push(trace.observation);
  }
  if (observations.length < CANARY_SAMPLE_SIZE) {
    // 样本已选定但尚未跑对比：`not_run` 不等于证据不足，也不给任何结论。
    return {
      kind: 'comparable',
      canary: {
        status: 'not_run',
        evidenceTraceIds,
        candidatePoolTraceIds: poolTraceIds,
        canaryTraceIds: sampleTraceIds,
        overlapTraceIds,
      },
      excludedTraceIds: overlapTraceIds,
      sample,
    };
  }

  const metrics = summarize(observations);
  return {
    kind: 'comparable',
    canary: {
      status: 'completed',
      evidenceTraceIds,
      candidatePoolTraceIds: poolTraceIds,
      canaryTraceIds: sampleTraceIds,
      overlapTraceIds,
      metrics,
      verdict: decideVerdict(metrics),
    },
    excludedTraceIds: overlapTraceIds,
    sample,
  };
}

/** 审查卡徽标：两种证据不足各有专属徽标，不并入普通“证据不足”（F-37）。 */
export function canaryBadge(canary: CanaryResult): ReviewBadge | undefined {
  if (canary.status === 'insufficient_evidence') return 'canary_insufficient';
  if (canary.status === 'insufficient_evidence_with_overlap') {
    return 'canary_insufficient_with_overlap';
  }
  return undefined;
}

/** 审查卡文案：两种不足状态的说明必须不同，且都不下胜负结论。 */
export function canaryReviewLabel(canary: CanaryResult): string {
  switch (canary.status) {
    case 'insufficient_evidence':
      return '证据不足：隔离证据 Trace 后同类 Trace 不足 3 条，未下胜负结论';
    case 'insufficient_evidence_with_overlap':
      return '证据不足且存在重叠：只有算上证据 Trace 才够 3 条，未下胜负结论';
    case 'not_run':
      return 'Canary 未运行：未产生探索性对比';
    case 'completed':
      return '探索性对比（未经 Golden 评测集验证，不作发布门）';
  }
}
