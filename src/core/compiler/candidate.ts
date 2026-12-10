import type {
  CandidateBaseRef,
  CompileReport,
  ReviewBadge,
  UncertaintyFlag,
  WorkflowCandidate,
  WorkflowCandidateStatus,
} from '../../contracts/candidate.js';
import { workflowCandidateSchema } from '../../contracts/candidate.js';
import type { EvidenceRef, JsonPatchOp } from '../../contracts/common.js';
import type { Trace, TraceStep } from '../../contracts/trace.js';
import type { Workflow } from '../../contracts/workflow.js';
import { canonicalJson, sha256Hex } from './canonical.js';

/**
 * Workflow Candidate 生成（TRD §5.6 确定性标识、§5.7 Candidate 与审查、§5.10A）。
 *
 * 三条硬规则：
 * - `candidateId = sha256(traceId + compilerVersion + executableHash)` 派生，重复编译幂等；
 * - diff 只覆盖负载白名单子树，路径不得指向 `version` / `schemaVersion` / `permissions` /
 *   `candidateId`（§5.7）；
 * - 迁移候选固定只读：不可发布、不可运行、不可调度（§5.4、§5.7）。
 */

/** diff 可覆盖的根子树（§5.7 负载白名单）。 */
export const DIFF_ROOT_SECTIONS = [
  'compatibility',
  'params',
  'steps',
  'entryAssertions',
  'goalAssertions',
  'progressFields',
  'noProgressWindowSteps',
] as const;

/** diff 路径禁止指向的段（§5.7）。 */
const FORBIDDEN_DIFF_SEGMENTS: Readonly<Record<string, true>> = {
  permissions: true,
  version: true,
  schemaVersion: true,
  candidateId: true,
};

/** 新建候选的基线：只含白名单子树，因此 diff 永远不会产出 `/version` 之类路径。 */
function emptyBaseline(proposed: Workflow): Workflow {
  return {
    ...proposed,
    compatibility: {
      ...proposed.compatibility,
      windowMode: [...proposed.compatibility.windowMode],
    },
    params: [],
    steps: [],
    entryAssertions: [],
    goalAssertions: [],
    progressFields: [],
  };
}

function diffValue(path: string, base: unknown, proposed: unknown, out: JsonPatchOp[]): void {
  if (canonicalJson(base) === canonicalJson(proposed)) return;

  if (Array.isArray(base) && Array.isArray(proposed)) {
    const shared = Math.min(base.length, proposed.length);
    for (let index = 0; index < shared; index += 1) {
      diffValue(`${path}/${index}`, base[index], proposed[index], out);
    }
    for (let index = proposed.length - 1; index >= shared; index -= 1) {
      out.push({ op: 'add', path: `${path}/${index}`, value: proposed[index] });
    }
    for (let index = base.length - 1; index >= shared; index -= 1) {
      out.push({ op: 'remove', path: `${path}/${index}` });
    }
    return;
  }

  if (isPlainRecord(base) && isPlainRecord(proposed)) {
    const keys = new Set([...Object.keys(base), ...Object.keys(proposed)]);
    for (const key of [...keys].sort()) {
      // RFC 6901 转义：`~` → `~0`，`/` → `~1`。
      const childPath = `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      const inBase = Object.hasOwn(base, key);
      const inProposed = Object.hasOwn(proposed, key);
      if (inBase && !inProposed) {
        out.push({ op: 'remove', path: childPath });
      } else if (!inBase && inProposed) {
        out.push({ op: 'add', path: childPath, value: proposed[key] });
      } else {
        diffValue(childPath, base[key], proposed[key], out);
      }
    }
    return;
  }

  out.push({ op: 'replace', path, value: proposed });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 断言 diff 路径不含元数据或权限段；命中即调用方错误，绝不静默产出。 */
export function assertDiffPathsAllowed(diff: readonly JsonPatchOp[]): void {
  for (const patch of diff) {
    for (const raw of patch.path.split('/')) {
      const segment = raw.replaceAll('~1', '/').replaceAll('~0', '~');
      if (FORBIDDEN_DIFF_SEGMENTS[segment] === true) {
        throw new RangeError(`diff path may not touch ${segment}: ${patch.path}`);
      }
    }
  }
}

/**
 * 两个 Workflow 的 RFC 6902 差分。`base` 缺省时按白名单空基线比较（新资产），
 * 因此路径只会落在 `DIFF_ROOT_SECTIONS` 内。
 */
export function diffWorkflow(base: Workflow | undefined, proposed: Workflow): JsonPatchOp[] {
  const baseline = base ?? emptyBaseline(proposed);
  const out: JsonPatchOp[] = [];
  for (const section of DIFF_ROOT_SECTIONS) {
    diffValue(`/${section}`, baseline[section], proposed[section], out);
  }
  assertDiffPathsAllowed(out);
  return out;
}

/** 确定性候选标识：同一 Trace + compilerVersion + executableHash 永远同一 ID。 */
export function deriveCandidateId(
  traceId: string,
  compilerVersion: string,
  executableHash: string,
): string {
  const digest = sha256Hex(canonicalJson({ traceId, compilerVersion, executableHash }));
  return `cand_${digest.slice(0, 32)}`;
}

/** 一条 Trace 步骤的证据引用：traceId + seq + 帧哈希（work 步骤无帧）。 */
export function stepEvidence(trace: Trace, step: TraceStep): EvidenceRef {
  return {
    traceId: trace.traceId,
    seq: step.seq,
    ...(step.beforeFrame === undefined ? {} : { frameSha256: step.beforeFrame.sha256 }),
  };
}

/** 去重后的证据列表，保持首次出现顺序（确定性）。 */
export function dedupeEvidence(refs: readonly EvidenceRef[]): EvidenceRef[] {
  const seen = new Set<string>();
  const out: EvidenceRef[] = [];
  for (const ref of refs) {
    const key = canonicalJson(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

/**
 * 审查徽标。`not_golden_validated` 是默认状态（PRD §9.4-5）：只有显式声明已通过
 * Golden 评测集才摘掉；迁移候选恒带 `migration_read_only`。
 */
export function candidateBadges(input: {
  origin: WorkflowCandidate['origin'];
  goldenValidated: boolean;
}): ReviewBadge[] {
  const badges: ReviewBadge[] = [];
  if (!input.goldenValidated) badges.push('not_golden_validated');
  if (input.origin === 'migration') badges.push('migration_read_only');
  return badges;
}

/** 迁移候选只允许停留在不可发布状态（§5.4、§5.7）。 */
const NON_PUBLISHABLE_STATUSES: readonly WorkflowCandidateStatus[] = ['draft', 'verifying'];

export type BuildWorkflowCandidateInput = {
  trace: Trace;
  proposed: Workflow;
  compileReport: CompileReport;
  executableHash: string;
  origin: WorkflowCandidate['origin'];
  /** 修订/修复的基准版本；新资产留空。 */
  baseRef?: CandidateBaseRef;
  /** 基准 Workflow，用于生成真实 diff；缺省按白名单空基线。 */
  baseWorkflow?: Workflow;
  uncertainty?: readonly UncertaintyFlag[];
  status?: WorkflowCandidateStatus;
  createdAt: string;
  goldenValidated?: boolean;
};

/**
 * 组装并校验 Workflow Candidate。返回对象一定通过 `workflowCandidateSchema`：
 * 结构不合格说明编译器自身有缺陷，因此抛错而不是产出半成品。
 */
export function buildWorkflowCandidate(input: BuildWorkflowCandidateInput): WorkflowCandidate {
  const { origin } = input;
  const status: WorkflowCandidateStatus = input.status ?? 'draft';

  if (origin === 'migration' && !NON_PUBLISHABLE_STATUSES.includes(status)) {
    throw new RangeError(`migration candidates are read-only: ${status} is not allowed (TRD §5.7)`);
  }

  const uncertainty = [...(input.uncertainty ?? [])];
  const candidate: WorkflowCandidate = {
    schemaVersion: 1,
    candidateType: 'workflow',
    candidateId: deriveCandidateId(
      input.trace.traceId,
      input.compileReport.compilerVersion,
      input.executableHash,
    ),
    origin,
    ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
    proposed: input.proposed,
    diff: diffWorkflow(input.baseWorkflow, input.proposed),
    evidence: dedupeEvidence(input.trace.steps.map((step) => stepEvidence(input.trace, step))),
    compileReport: input.compileReport,
    uncertainty,
    badges: candidateBadges({ origin, goldenValidated: input.goldenValidated ?? false }),
    status,
    createdAt: input.createdAt,
  };

  const parsed = workflowCandidateSchema.safeParse(candidate);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new Error(`compiler produced an invalid candidate: ${detail}`);
  }
  return parsed.data;
}
