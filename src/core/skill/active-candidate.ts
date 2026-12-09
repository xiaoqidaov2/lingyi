import type { SkillCandidateStatus } from '../../contracts/candidate.js';
import { ERROR, LingyiError } from '../../contracts/errors.js';

/**
 * 单一活跃候选（TRD §5.10、§5.10A；PRD §9.4-4；F-38）。
 *
 * 同一 Skill 任意时刻最多一个活跃 Canary 候选。“活跃”包括 Canary 待运行、Canary
 * 已完成但用户审查未结束；槽位被占时新候选只能排队——不运行 Canary，也不进入
 * 审查。释放条件三种：活跃候选被拒、已发布、搁置到期。搁置不立即腾位，到期才腾。
 *
 * 审计记录每个候选使用的 Trace ID、与同 Skill 历史候选复用的 Trace ID 数量与排队
 * 原因。复用数量只审计、不设硬阈值；单一活跃候选是硬约束。
 *
 * 时间只从注入的 `clock` 取（TRD §2.8），搁置到期因此可在测试里精确推进。
 */

export type Clock = { now(): number };

export type QueueReason = {
  kind: 'active_candidate_exists';
  activeCandidateId: string;
  activeStatus: SkillCandidateStatus;
  /** 队列中排在它前面的候选数（1 表示队首）。 */
  position: number;
};

export type CandidateAudit = {
  skillId: string;
  candidateId: string;
  at: string;
  decision: 'activated' | 'queued' | 'promoted' | 'released' | 'shelved';
  /** 该候选登记的 Trace ID，原样保留顺序。 */
  traceIds: string[];
  /** 与同 Skill 其他候选复用的 Trace ID 数量；只审计，不设阈值。 */
  reusedTraceIdCount: number;
  reusedTraceIds: string[];
  /** 本次调用后的活跃候选数，恒 ≤ 1。 */
  activeCandidateCount: number;
  queueReason?: QueueReason;
};

export type RegisterArgs = {
  skillId: string;
  candidateId: string;
  /** 本次 Canary 计划使用的 Trace ID；用于审计跨候选复用。 */
  traceIds: readonly string[];
};

export type RegisterOutcome = {
  status: 'active' | 'queued';
  candidateId: string;
  skillId: string;
  /** 是否允许运行 Canary；排队时恒为 false。 */
  mayRunCanary: boolean;
  /** 是否允许进入审查；排队时恒为 false。 */
  mayEnterReview: boolean;
  queueReason?: QueueReason;
  audit: CandidateAudit;
};

export type ReleaseOutcome = {
  released: { candidateId: string; status: 'rejected' | 'published' | 'shelved' };
  /** 队列头部被提升为活跃的候选；队列为空时为 `undefined`。 */
  promoted: RegisterOutcome | undefined;
  audit: CandidateAudit[];
};

export type SkillLaneSnapshot = {
  skillId: string;
  activeCandidateId: string | null;
  activeStatus: SkillCandidateStatus | null;
  /** 搁置中的活跃候选的到期时刻。 */
  shelvedUntilMs: number | null;
  queuedCandidateIds: string[];
};

type LaneCandidate = {
  candidateId: string;
  status: SkillCandidateStatus;
  traceIds: string[];
  shelvedUntilMs?: number;
};

type Lane = {
  skillId: string;
  active: LaneCandidate | null;
  queue: LaneCandidate[];
  /** 该 Skill 出现过的所有候选，用于复用审计。 */
  history: LaneCandidate[];
};

function assertNonEmpty(value: string, field: string): void {
  if (value.length === 0) {
    throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `${field} must not be empty`);
  }
}

export class ActiveCandidateRegistry {
  private readonly clock: Clock;
  private readonly lanes = new Map<string, Lane>();
  private readonly log: CandidateAudit[] = [];

  constructor(clock: Clock) {
    this.clock = clock;
  }

  private lane(skillId: string): Lane {
    const existing = this.lanes.get(skillId);
    if (existing !== undefined) return existing;
    const created: Lane = { skillId, active: null, queue: [], history: [] };
    this.lanes.set(skillId, created);
    return created;
  }

  private record(
    lane: Lane,
    candidate: LaneCandidate,
    decision: CandidateAudit['decision'],
    queueReason?: QueueReason,
  ): CandidateAudit {
    const others = new Set<string>();
    for (const past of lane.history) {
      if (past.candidateId === candidate.candidateId) continue;
      for (const traceId of past.traceIds) others.add(traceId);
    }
    const reusedTraceIds = [...new Set(candidate.traceIds)].filter((id) => others.has(id));
    const activeCandidateCount = lane.active === null ? 0 : 1;
    const audit: CandidateAudit = {
      skillId: lane.skillId,
      candidateId: candidate.candidateId,
      at: new Date(this.clock.now()).toISOString(),
      decision,
      traceIds: [...candidate.traceIds],
      reusedTraceIdCount: reusedTraceIds.length,
      reusedTraceIds,
      activeCandidateCount,
      ...(queueReason === undefined ? {} : { queueReason }),
    };
    this.log.push(audit);
    return audit;
  }

  /** 活跃候选的 ID；没有则为 `null`。 */
  activeCandidateId(skillId: string): string | null {
    return this.lanes.get(skillId)?.active?.candidateId ?? null;
  }

  /** 登记一个候选：槽位空则激活，否则排队。 */
  register(args: RegisterArgs): RegisterOutcome {
    assertNonEmpty(args.skillId, 'skillId');
    assertNonEmpty(args.candidateId, 'candidateId');
    const lane = this.lane(args.skillId);
    const duplicate = lane.history.find((entry) => entry.candidateId === args.candidateId);
    if (duplicate !== undefined) {
      throw new LingyiError(
        ERROR.CANDIDATE_INVALID,
        `candidate ${args.candidateId} is already registered for skill ${args.skillId} (status ${duplicate.status})`,
      );
    }

    const candidate: LaneCandidate = {
      candidateId: args.candidateId,
      status: 'queued',
      traceIds: [...args.traceIds],
    };
    lane.history.push(candidate);

    if (lane.active === null) {
      candidate.status = 'active';
      lane.active = candidate;
      return {
        status: 'active',
        candidateId: candidate.candidateId,
        skillId: args.skillId,
        mayRunCanary: true,
        mayEnterReview: false,
        audit: this.record(lane, candidate, 'activated'),
      };
    }

    lane.queue.push(candidate);
    const queueReason: QueueReason = {
      kind: 'active_candidate_exists',
      activeCandidateId: lane.active.candidateId,
      activeStatus: lane.active.status,
      position: lane.queue.length,
    };
    return {
      status: 'queued',
      candidateId: candidate.candidateId,
      skillId: args.skillId,
      mayRunCanary: false,
      mayEnterReview: false,
      queueReason,
      audit: this.record(lane, candidate, 'queued', queueReason),
    };
  }

  /** Canary 跑完、等待用户审查：仍在活跃槽位内，不释放。 */
  markReadyForReview(skillId: string, candidateId: string): void {
    const lane = this.lanes.get(skillId);
    if (lane === undefined || lane.active === null || lane.active.candidateId !== candidateId) {
      throw new LingyiError(
        ERROR.RUN_TRANSITION_INVALID,
        `candidate ${candidateId} is not the active candidate of skill ${skillId}`,
      );
    }
    if (lane.active.status !== 'active') {
      throw new LingyiError(
        ERROR.RUN_TRANSITION_INVALID,
        `candidate ${candidateId} is ${lane.active.status}, not awaiting review`,
      );
    }
    lane.active.status = 'ready_for_review';
  }

  /**
   * 搁置活跃候选到指定时刻：期间仍占活跃槽位（新候选继续排队），到期后释放。
   */
  shelve(args: { skillId: string; candidateId: string; untilMs: number }): CandidateAudit {
    const lane = this.activeLane(args.skillId, args.candidateId);
    if (lane.active === null) {
      throw new LingyiError(ERROR.RUN_TRANSITION_INVALID, 'unreachable: active candidate missing');
    }
    if (!Number.isFinite(args.untilMs)) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, 'untilMs must be a finite timestamp');
    }
    if (args.untilMs <= this.clock.now()) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        `shelve deadline ${args.untilMs} is not in the future (now ${this.clock.now()})`,
      );
    }
    lane.active.status = 'shelved';
    lane.active.shelvedUntilMs = args.untilMs;
    return this.record(lane, lane.active, 'shelved');
  }

  /** 被拒或已发布：立即释放活跃槽位，队列头部提升。 */
  release(args: {
    skillId: string;
    candidateId: string;
    status: 'rejected' | 'published';
  }): ReleaseOutcome {
    const lane = this.activeLane(args.skillId, args.candidateId);
    if (lane.active === null) {
      throw new LingyiError(ERROR.RUN_TRANSITION_INVALID, 'unreachable: active candidate missing');
    }
    return this.freeSlot(lane, args.status);
  }

  /**
   * 推进搁置到期检查：到期的活跃候选释放槽位，队列头部提升。
   * 返回被提升的候选；没有可提升项或尚未到期时为 `undefined`。
   */
  releaseExpiredShelves(skillId: string): RegisterOutcome | undefined {
    const lane = this.lanes.get(skillId);
    if (lane === undefined || lane.active === null) return undefined;
    const deadline = lane.active.shelvedUntilMs;
    if (lane.active.status !== 'shelved' || deadline === undefined) return undefined;
    if (this.clock.now() < deadline) return undefined;
    const outcome = this.freeSlot(lane, 'shelved');
    return outcome.promoted;
  }

  snapshot(skillId: string): SkillLaneSnapshot {
    const lane = this.lanes.get(skillId);
    if (lane === undefined) {
      return {
        skillId,
        activeCandidateId: null,
        activeStatus: null,
        shelvedUntilMs: null,
        queuedCandidateIds: [],
      };
    }
    return {
      skillId,
      activeCandidateId: lane.active?.candidateId ?? null,
      activeStatus: lane.active?.status ?? null,
      shelvedUntilMs: lane.active?.shelvedUntilMs ?? null,
      queuedCandidateIds: lane.queue.map((entry) => entry.candidateId),
    };
  }

  /** 全量审计记录（按发生顺序）。 */
  auditTrail(): readonly CandidateAudit[] {
    return this.log;
  }

  private activeLane(skillId: string, candidateId: string): Lane {
    const lane = this.lanes.get(skillId);
    if (lane === undefined || lane.active === null) {
      throw new LingyiError(
        ERROR.RUN_TRANSITION_INVALID,
        `skill ${skillId} has no active candidate`,
      );
    }
    if (lane.active.candidateId !== candidateId) {
      throw new LingyiError(
        ERROR.RUN_TRANSITION_INVALID,
        `candidate ${candidateId} is not the active candidate of skill ${skillId}`,
      );
    }
    return lane;
  }

  private freeSlot(lane: Lane, status: 'rejected' | 'published' | 'shelved'): ReleaseOutcome {
    const released = lane.active;
    if (released === null) {
      throw new LingyiError(ERROR.RUN_TRANSITION_INVALID, 'unreachable: active candidate missing');
    }
    released.status = status;
    lane.active = null;

    const audit: CandidateAudit[] = [this.record(lane, released, 'released')];
    const next = lane.queue.shift();
    if (next === undefined) {
      return {
        released: { candidateId: released.candidateId, status },
        promoted: undefined,
        audit,
      };
    }
    next.status = 'active';
    lane.active = next;
    const promotedAudit = this.record(lane, next, 'promoted');
    audit.push(promotedAudit);
    return {
      released: { candidateId: released.candidateId, status },
      promoted: {
        status: 'active',
        candidateId: next.candidateId,
        skillId: lane.skillId,
        mayRunCanary: true,
        mayEnterReview: false,
        audit: promotedAudit,
      },
      audit,
    };
  }
}
