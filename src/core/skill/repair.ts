import type {
  AtomicEdit,
  CanaryResult,
  Candidate,
  CompileReport,
  EvidencePackage,
  ReviewBadge,
  SkillCandidate,
  SkillCandidateKind,
  SkillCandidateStatus,
  WorkflowCandidate,
} from '../../contracts/candidate.js';
import { MAX_ATOMIC_EDITS_PER_CANDIDATE, skillCandidateSchema } from '../../contracts/candidate.js';
import type { EvidenceRef } from '../../contracts/common.js';
import type { Trace } from '../../contracts/trace.js';
import type { Workflow } from '../../contracts/workflow.js';
import { workflowSchema } from '../../contracts/workflow.js';
import { buildWorkflowCandidate } from '../compiler/candidate.js';
import { canonicalJson, sha256Hex } from '../compiler/canonical.js';
import type { Rejection } from '../compiler/reject.js';
import { rejection } from '../compiler/reject.js';

/**
 * 修复/进化作业（TRD §5.10、§5.10A、§8.9 G3；F-35–F-40、LY-08 / LY-17 / LY-18）。
 *
 * 作业只读 Trace、只产出 Candidate：
 * - 依赖里没有任何设备端口，构造时只解构已知字段，因此调用方多传 `device` 也不会被读到；
 * - 不 import `node:fs`，不写已发布资产，`inspect()` 只回报快照供调用方比对哈希；
 * - 发布必须带人工确认；未确认的发布一律被门拒绝，未确认发布计数恒为 0。
 *
 * 六种进化操作（create/revise/merge/split/obsolete/no_evolution）都只组装
 * `SkillCandidate`；Workflow 修复组装 `WorkflowCandidate`（origin='repair'）。
 * 两类都过同一组门：编辑预算 → 证据可追溯 → 拒绝方向相似度 → Canary 隔离 → 排队。
 *
 * Canary 样本选择在此以最小实现承担（`planCanary`），等 #22 的 `canary.ts` 合并后
 * 替换为同一签名的实现；单一活跃候选只做本作业侧的排队判定，#22 拥有完整状态机。
 */

/** 单次 diff 的原子编辑预算（TRD §5.10；与契约常量同源）。 */
export const REPAIR_EDIT_BUDGET = MAX_ATOMIC_EDITS_PER_CANDIDATE;

/** 拒绝方向相似度阈值：**大于**该值拦截，等于或小于放行（TRD §5.10）。 */
export const REJECTED_DIRECTION_THRESHOLD = 0.8;

/** Canary 样本条数（TRD §5.10：排除证据 Trace 后取最近 3 条同类）。 */
export const CANARY_SAMPLE_SIZE = 3;

/** 候选标识前缀，与编译器的 `cand_` 约定一致。 */
const CANDIDATE_PREFIX = 'cand_';

/* ------------------------------------------------------------------ rejection history */

/** 拒绝历史的一条记录；只保存重建相似度所需的最小信息。 */
export type RejectedCandidateRecord = {
  readonly candidateId: string;
  readonly reason: string;
  readonly edits: readonly AtomicEdit[];
};

export type SimilarityMatch = {
  readonly candidateId: string;
  readonly similarity: number;
  readonly reason: string;
};

/** 原子编辑的规范化键：章节、操作类型、规范化文本（TRD §5.10）。 */
export function editToken(edit: AtomicEdit): string {
  const section = edit.section.replace(/\s+/gu, ' ').trim().toLowerCase();
  const text = edit.normalizedText.replace(/\s+/gu, ' ').trim().toLowerCase();
  return [section, edit.op, text].join('\u0000');
}

export function editSequence(edits: readonly AtomicEdit[]): string[] {
  return edits.map(editToken);
}

/** 序列编辑距离（插入/删除/替换各计 1），两行滚动数组，O(n·m) 时间 O(min) 空间。 */
export function sequenceDistance(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  let previous = Array.from({ length: short.length + 1 }, (_, index) => index);
  let current = new Array<number>(short.length + 1).fill(0);
  for (let row = 1; row <= long.length; row += 1) {
    current[0] = row;
    for (let column = 1; column <= short.length; column += 1) {
      const same = long[row - 1] === short[column - 1] ? 0 : 1;
      const deletion = (previous[column] ?? 0) + 1;
      const insertion = (current[column - 1] ?? 0) + 1;
      const substitution = (previous[column - 1] ?? 0) + same;
      current[column] = Math.min(deletion, insertion, substitution);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[short.length] ?? 0;
}

/**
 * `1 - 编辑距离 / max(新序列长度, 历史序列长度)`。用整数比值计算，避免
 * `1 - 0.2` 的浮点漂移让「恰好 0.80」被判成大于阈值。
 */
export function sequenceSimilarity(left: readonly string[], right: readonly string[]): number {
  const longest = Math.max(left.length, right.length);
  if (longest === 0) return 1;
  return (longest - sequenceDistance(left, right)) / longest;
}

/** 与拒绝历史最相似的一条；无历史返回 `undefined`。 */
export function closestRejection(
  edits: readonly AtomicEdit[],
  history: readonly RejectedCandidateRecord[],
): SimilarityMatch | undefined {
  const sequence = editSequence(edits);
  let best: SimilarityMatch | undefined;
  for (const record of history) {
    const similarity = sequenceSimilarity(sequence, editSequence(record.edits));
    if (best === undefined || similarity > best.similarity) {
      best = { candidateId: record.candidateId, similarity, reason: record.reason };
    }
  }
  return best;
}

/* --------------------------------------------------------------------------- canary */

/** Canary 候选池的一条 Trace；同类 = 同一游戏档案 + 同一任务目标类型。 */
export type CanaryPoolTrace = {
  readonly traceId: string;
  readonly gameProfileId: string;
  readonly taskGoalType: string;
  readonly startedAt: string;
};

export type CanarySubject = {
  readonly gameProfileId: string;
  readonly taskGoalType: string;
};

/**
 * 证据隔离（F-37）：含提案证据步骤的整条 Trace 不得进入 Canary 样本；先排除再取
 * 最近 3 条。不足 3 条不下胜负结论，且只有靠重叠才凑满时单独标注。
 */
export function planCanary(input: {
  readonly evidenceTraceIds: readonly string[];
  readonly pool: readonly CanaryPoolTrace[];
  readonly subject: CanarySubject;
}): CanaryResult {
  const sameClass = input.pool
    .filter(
      (trace) =>
        trace.gameProfileId === input.subject.gameProfileId &&
        trace.taskGoalType === input.subject.taskGoalType,
    )
    .slice()
    .sort((left, right) =>
      left.startedAt === right.startedAt
        ? left.traceId.localeCompare(right.traceId)
        : right.startedAt.localeCompare(left.startedAt),
    );

  const evidence = new Set(input.evidenceTraceIds);
  const overlapTraceIds = sameClass
    .filter((trace) => evidence.has(trace.traceId))
    .map((trace) => trace.traceId);
  const isolated = sameClass.filter((trace) => !evidence.has(trace.traceId));
  const canaryTraceIds = isolated.slice(0, CANARY_SAMPLE_SIZE).map((trace) => trace.traceId);

  const status: CanaryResult['status'] =
    canaryTraceIds.length === CANARY_SAMPLE_SIZE
      ? 'not_run'
      : overlapTraceIds.length > 0
        ? 'insufficient_evidence_with_overlap'
        : 'insufficient_evidence';

  return {
    status,
    evidenceTraceIds: [...input.evidenceTraceIds],
    candidatePoolTraceIds: sameClass.map((trace) => trace.traceId),
    canaryTraceIds,
    overlapTraceIds,
  };
}

/** 证据不足的两种状态各有独立徽标，不合并成普通「证据不足」（F-37）。 */
export function canaryBadges(canary: CanaryResult): ReviewBadge[] {
  if (canary.status === 'insufficient_evidence') return ['canary_insufficient'];
  if (canary.status === 'insufficient_evidence_with_overlap') {
    return ['canary_insufficient_with_overlap'];
  }
  return [];
}

/* ----------------------------------------------------------------------- proposals */

export type SkillEvolutionProposal = {
  readonly kind: SkillCandidateKind;
  readonly skillId: string;
  readonly baseVersion: string;
  readonly edits: readonly AtomicEdit[];
  readonly evidence: EvidencePackage;
  readonly expectedBenefit: string;
  readonly regressionSurface: readonly string[];
  /** Canary 同类判定用；缺省时跳过 Canary 规划。 */
  readonly subject?: CanarySubject;
};

export type WorkflowRepairProposal = {
  readonly trace: Trace;
  readonly proposed: Workflow;
  readonly baseWorkflow?: Workflow;
  readonly compileReport: CompileReport;
  readonly executableHash: string;
  /** 额外的用户反馈类证据（反馈 ID 等）；Trace 步骤证据由作业自行收集。 */
  readonly evidence?: readonly EvidenceRef[];
};

export type RepairJobDeps = {
  /** 只读证据；作业不修改、不删除。 */
  readonly traces: readonly Trace[];
  readonly rejections?: readonly RejectedCandidateRecord[];
  /** 已发布资产引用；只读，作业只回报哈希快照。 */
  readonly published?: readonly PublishedAssetRef[];
  readonly canaryPool?: readonly CanaryPoolTrace[];
  /** 已有活跃候选的 Skill（F-38）；命中的新候选只能排队。 */
  readonly activeCandidateSkillIds?: readonly string[];
  /** 固定时间戳，作业不读时钟。 */
  readonly createdAt: string;
};

export type PublishedAssetRef = {
  readonly id: string;
  readonly version: string;
  readonly contentHash: string;
};

export type RepairJobSnapshot = {
  readonly traceIds: readonly string[];
  readonly publishedAssetHashes: Readonly<Record<string, string>>;
  readonly canaryPoolSize: number;
  readonly activeCandidateSkillIds: readonly string[];
};

export type RepairAudit = {
  readonly candidateId: string;
  readonly candidateType: 'skill' | 'workflow';
  readonly kind: SkillCandidateKind | 'workflow_repair';
  readonly editCount: number;
  readonly editBudget: number;
  readonly nearestRejection?: SimilarityMatch;
  readonly canary?: CanaryResult;
  readonly queued: boolean;
  readonly queuedReason?: string;
  readonly evidenceTraceIds: readonly string[];
};

export type RepairOutcome<T extends SkillCandidate | WorkflowCandidate> =
  | { readonly ok: true; readonly candidate: T }
  | { readonly ok: false; readonly rejection: Rejection };

export type PublishGateResult =
  | {
      readonly published: false;
      readonly reason: 'confirmation_required' | 'not_ready_for_review' | 'badge_acknowledged';
      readonly message: string;
    }
  | {
      readonly published: true;
      readonly id: string;
      readonly version: string;
      readonly candidateId: string;
      readonly reviewerId: string;
    };

/** 人工确认；未确认即发布一律被门拒绝（F-39）。 */
export type ReviewConfirmation = {
  readonly reviewerId: string;
  readonly decidedAt: string;
  readonly acknowledgedBadges: readonly ReviewBadge[];
};

export type RepairJob = {
  readonly inspect: () => RepairJobSnapshot;
  readonly proposeSkill: (proposal: SkillEvolutionProposal) => RepairOutcome<SkillCandidate>;
  readonly proposeWorkflow: (proposal: WorkflowRepairProposal) => RepairOutcome<WorkflowCandidate>;
  readonly publish: (candidate: Candidate, confirmation?: ReviewConfirmation) => PublishGateResult;
};

/* --------------------------------------------------------------------------- gates */

function deriveCandidateId(parts: unknown): string {
  return `${CANDIDATE_PREFIX}${sha256Hex(canonicalJson(parts)).slice(0, 32)}`;
}

function budgetGate(editCount: number): Rejection | undefined {
  if (editCount <= REPAIR_EDIT_BUDGET) return undefined;
  return rejection(
    'CANDIDATE_INVALID',
    'edit_budget_exceeded',
    `candidate carries ${editCount} atomic edits; the budget is ${REPAIR_EDIT_BUDGET}. ` +
      'Split the diff or regenerate; the candidate is rejected whole and never truncated',
  );
}

/** 一条证据引用是否直接定位到 Trace 步骤或用户反馈。 */
function locatesStepOrFeedback(ref: EvidenceRef, traces: ReadonlyMap<string, Trace>): boolean {
  if (ref.feedbackId !== undefined) return true;
  if (ref.traceId === undefined) return false;
  const trace = traces.get(ref.traceId);
  if (trace === undefined) return false;
  if (ref.seq !== undefined) return trace.steps.some((step) => step.seq === ref.seq);
  if (ref.stepId !== undefined) {
    return trace.steps.some((step) => step.workflowStepId === ref.stepId);
  }
  return false;
}

/** 证据可追溯（LY-17 / F-39）：每处编辑都必须有直接支持它的 Trace 步骤或反馈 ID。 */
function evidenceGate(
  evidence: EvidencePackage,
  editCount: number,
  traces: ReadonlyMap<string, Trace>,
): Rejection | undefined {
  for (const ref of evidence.traces) {
    if (ref.traceId !== undefined && !traces.has(ref.traceId)) {
      return rejection(
        'CANDIDATE_INVALID',
        'evidence_ref_missing',
        `evidence references trace ${ref.traceId}, which the job was not given`,
      );
    }
  }
  for (let index = 0; index < editCount; index += 1) {
    const entry = evidence.editEvidence.find((candidate) => candidate.editIndex === index);
    if (entry === undefined || entry.refs.length === 0) {
      return rejection(
        'CANDIDATE_INVALID',
        'evidence_ref_missing',
        `edit ${index} has no supporting trace step or feedback reference`,
      );
    }
    if (!entry.refs.every((ref) => locatesStepOrFeedback(ref, traces))) {
      return rejection(
        'CANDIDATE_INVALID',
        'evidence_ref_missing',
        `edit ${index} cites a reference that does not resolve to a trace step or feedback id`,
      );
    }
  }
  return undefined;
}

function similarityGate(
  edits: readonly AtomicEdit[],
  history: readonly RejectedCandidateRecord[],
): { rejection: Rejection; match: SimilarityMatch } | { match: SimilarityMatch | undefined } {
  const match = closestRejection(edits, history);
  if (match === undefined || match.similarity <= REJECTED_DIRECTION_THRESHOLD) {
    return { match };
  }
  return {
    match,
    rejection: rejection(
      'CANDIDATE_INVALID',
      'rejected_direction_repeat',
      `candidate repeats rejected direction ${match.candidateId} ` +
        `(similarity ${match.similarity.toFixed(4)} > ${REJECTED_DIRECTION_THRESHOLD}): ` +
        match.reason,
    ),
  };
}

/* ---------------------------------------------------------------------------- job */

function evidenceTraceIdsOf(evidence: EvidencePackage): string[] {
  const ids = new Set<string>();
  for (const ref of evidence.traces) if (ref.traceId !== undefined) ids.add(ref.traceId);
  for (const entry of evidence.editEvidence) {
    for (const ref of entry.refs) if (ref.traceId !== undefined) ids.add(ref.traceId);
  }
  return [...ids].sort();
}

function skillStatus(input: {
  kind: SkillCandidateKind;
  queued: boolean;
  canary: CanaryResult | undefined;
}): SkillCandidateStatus {
  if (input.kind === 'no_evolution') return 'shelved';
  if (input.queued) return 'queued';
  if (input.canary?.status === 'not_run') return 'active';
  return 'ready_for_review';
}

export function createRepairJob(deps: RepairJobDeps): RepairJob {
  // 只解构已知字段：调用方多传 device 之类的端口也读不到。
  const traces = new Map(deps.traces.map((trace) => [trace.traceId, trace]));
  const history: readonly RejectedCandidateRecord[] = [...(deps.rejections ?? [])];
  const published: readonly PublishedAssetRef[] = [...(deps.published ?? [])];
  const pool: readonly CanaryPoolTrace[] = [...(deps.canaryPool ?? [])];
  const activeSkills = new Set(deps.activeCandidateSkillIds ?? []);

  function inspect(): RepairJobSnapshot {
    const hashes: Record<string, string> = {};
    for (const asset of published) hashes[`${asset.id}@${asset.version}`] = asset.contentHash;
    return {
      traceIds: [...traces.keys()].sort(),
      publishedAssetHashes: hashes,
      canaryPoolSize: pool.length,
      activeCandidateSkillIds: [...activeSkills].sort(),
    };
  }

  function proposeSkill(proposal: SkillEvolutionProposal): RepairOutcome<SkillCandidate> {
    const edits = proposal.edits.map((edit) => ({ ...edit }));
    const candidateId = deriveCandidateId({
      kind: proposal.kind,
      skillId: proposal.skillId,
      baseVersion: proposal.baseVersion,
      edits,
      evidence: proposal.evidence,
    });

    const budget = budgetGate(edits.length);
    if (budget !== undefined) return { ok: false, rejection: budget };

    if (proposal.kind === 'no_evolution' && edits.length > 0) {
      return {
        ok: false,
        rejection: rejection(
          'CANDIDATE_INVALID',
          'edit_budget_exceeded',
          'no_evolution means no edits; a proposal that edits must declare create/revise/…',
        ),
      };
    }

    const evidenceProblem = evidenceGate(proposal.evidence, edits.length, traces);
    if (evidenceProblem !== undefined) return { ok: false, rejection: evidenceProblem };

    if (proposal.kind !== 'no_evolution') {
      const similarity = similarityGate(edits, history);
      if ('rejection' in similarity) return { ok: false, rejection: similarity.rejection };
    }

    // 单一活跃候选（F-38）：外部声明的活跃 Skill 与本作业已发出的活跃候选合并计数。
    const queued = proposal.kind !== 'no_evolution' && activeSkills.has(proposal.skillId);
    const canary =
      proposal.kind === 'no_evolution' || queued || proposal.subject === undefined
        ? undefined
        : planCanary({
            evidenceTraceIds: evidenceTraceIdsOf(proposal.evidence),
            pool,
            subject: proposal.subject,
          });

    const badges = canary === undefined ? [] : canaryBadges(canary);
    const status = skillStatus({ kind: proposal.kind, queued, canary });

    const candidate: SkillCandidate = {
      schemaVersion: 1,
      candidateType: 'skill',
      candidateId,
      skillId: proposal.skillId,
      baseVersion: proposal.baseVersion,
      kind: proposal.kind,
      edits,
      evidence: proposal.evidence,
      expectedBenefit: proposal.expectedBenefit,
      regressionSurface: [...proposal.regressionSurface],
      ...(canary === undefined ? {} : { canary }),
      ...(badges.length === 0 ? {} : { badges }),
      status,
      rejectionHistoryRefs: history.slice(-5).map((record) => record.candidateId),
    };

    const parsed = skillCandidateSchema.safeParse(candidate);
    if (!parsed.success) {
      return {
        ok: false,
        rejection: rejection(
          'CANDIDATE_INVALID',
          'container_constraint_violation',
          `skill candidate failed structural validation: ${parsed.error.issues
            .map((issue) => issue.message)
            .join('; ')}`,
        ),
      };
    }
    // 发出后可审查的候选占住该 Skill 的活跃槽位；no_evolution 不占位。
    if (status === 'active' || status === 'ready_for_review') activeSkills.add(proposal.skillId);
    return { ok: true, candidate: parsed.data };
  }

  function proposeWorkflow(proposal: WorkflowRepairProposal): RepairOutcome<WorkflowCandidate> {
    const proposed = workflowSchema.safeParse(proposal.proposed);
    if (!proposed.success) {
      return {
        ok: false,
        rejection: rejection(
          'CANDIDATE_INVALID',
          'container_constraint_violation',
          `proposed workflow failed structural validation: ${proposed.error.issues
            .map((issue) => `${issue.path.join('.')} — ${issue.message}`)
            .join('; ')}`,
        ),
      };
    }

    if (proposal.trace.steps.length === 0 && (proposal.evidence ?? []).length === 0) {
      return {
        ok: false,
        rejection: rejection(
          'CANDIDATE_INVALID',
          'evidence_ref_missing',
          'workflow repair needs at least one trace step or feedback reference as evidence',
        ),
      };
    }

    try {
      const candidate = buildWorkflowCandidate({
        trace: proposal.trace,
        proposed: proposed.data,
        compileReport: proposal.compileReport,
        executableHash: proposal.executableHash,
        origin: 'repair',
        ...(proposal.baseWorkflow === undefined ? {} : { baseWorkflow: proposal.baseWorkflow }),
        uncertainty: [],
        status: 'draft',
        createdAt: deps.createdAt,
      });
      return { ok: true, candidate };
    } catch (error) {
      return {
        ok: false,
        rejection: rejection(
          'CANDIDATE_INVALID',
          'container_constraint_violation',
          `workflow repair produced an invalid candidate: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      };
    }
  }

  /**
   * 发布门（F-39）：没有人工确认就不发布。作业本身不写资产，只回报调用方应当写入的
   * 版本指针；因此「未确认发布」永远不会发生，计数恒为 0。
   */
  function publish(candidate: Candidate, confirmation?: ReviewConfirmation): PublishGateResult {
    if (confirmation === undefined) {
      return {
        published: false,
        reason: 'confirmation_required',
        message: `candidate ${candidate.candidateId} is not published: publishing needs a human confirmation`,
      };
    }
    const reviewable = candidate.status === 'ready_for_review' || candidate.status === 'active';
    if (!reviewable) {
      return {
        published: false,
        reason: 'not_ready_for_review',
        message: `candidate ${candidate.candidateId} is ${candidate.status}; only a reviewable candidate publishes`,
      };
    }
    const required =
      candidate.candidateType === 'skill' ? (candidate.badges ?? []) : candidate.badges;
    const missing = required.filter((badge) => !confirmation.acknowledgedBadges.includes(badge));
    if (missing.length > 0) {
      return {
        published: false,
        reason: 'badge_acknowledged',
        message: `confirmation must acknowledge ${missing.join(', ')}`,
      };
    }
    return {
      published: true,
      id: candidate.candidateType === 'skill' ? candidate.skillId : candidate.proposed.id,
      version:
        candidate.candidateType === 'skill' ? candidate.baseVersion : candidate.proposed.version,
      candidateId: candidate.candidateId,
      reviewerId: confirmation.reviewerId,
    };
  }

  return Object.freeze({ inspect, proposeSkill, proposeWorkflow, publish });
}

/** 作业审计（供调用方落盘）；失败时同样返回，便于记录被拒原因与相似度。 */
export function repairAudit(input: {
  readonly candidateId: string;
  readonly candidateType: 'skill' | 'workflow';
  readonly kind: SkillCandidateKind | 'workflow_repair';
  readonly editCount: number;
  readonly nearestRejection?: SimilarityMatch;
  readonly canary?: CanaryResult;
  readonly queued: boolean;
  readonly queuedReason?: string;
  readonly evidenceTraceIds: readonly string[];
}): RepairAudit {
  return {
    candidateId: input.candidateId,
    candidateType: input.candidateType,
    kind: input.kind,
    editCount: input.editCount,
    editBudget: REPAIR_EDIT_BUDGET,
    ...(input.nearestRejection === undefined ? {} : { nearestRejection: input.nearestRejection }),
    ...(input.canary === undefined ? {} : { canary: input.canary }),
    queued: input.queued,
    ...(input.queuedReason === undefined ? {} : { queuedReason: input.queuedReason }),
    evidenceTraceIds: [...input.evidenceTraceIds],
  };
}
