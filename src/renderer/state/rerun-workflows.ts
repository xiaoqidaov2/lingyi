import type { RunMode } from '../../contracts/common.js';
import type { AssetSummary, AssetVersionSummary, GoalSubmitRequest } from '../../contracts/ipc.js';
import type { BudgetPolicy } from '../../contracts/run.js';

/**
 * 复跑候选（设计规范 §6.3）：只接受「当前指针版本且该版本已发布」的 Workflow。
 *
 * `asset:list` 的摘要可能落后于 `asset:versions`，所以哈希与状态以版本行为准；
 * 摘要只用来拿 `updatedAt` 与当前指针。
 */
export type WorkflowChoice = {
  readonly assetId: string;
  readonly version: string;
  readonly contentHash: string;
  readonly updatedAt: string;
};

/** 从列表摘要直接生成候选；有 `asset:versions` 时用 `selectPublishedWorkflows`。 */
export function workflowChoices(assets: readonly AssetSummary[]): readonly WorkflowChoice[] {
  return selectPublishedWorkflows(assets, {});
}

export function selectPublishedWorkflows(
  assets: readonly AssetSummary[],
  versions: Readonly<Record<string, readonly AssetVersionSummary[]>>,
): readonly WorkflowChoice[] {
  const choices: WorkflowChoice[] = [];
  for (const asset of assets) {
    if (asset.kind !== 'workflow') continue;
    if (asset.currentVersion === undefined || asset.currentStatus !== 'published') continue;

    const rows = versions[asset.assetId] ?? asset.versions;
    const row = rows.find((entry) => entry.version === asset.currentVersion);
    if (row === undefined || row.status !== 'published') continue;

    choices.push({
      assetId: asset.assetId,
      version: asset.currentVersion,
      contentHash: row.contentHash,
      updatedAt: asset.updatedAt,
    });
  }
  return choices.sort(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.assetId.localeCompare(right.assetId),
  );
}

export type GoalSubmitInput = {
  readonly text: string;
  readonly mode: RunMode;
  readonly workflowRef?: WorkflowChoice;
  readonly budget?: BudgetPolicy;
  /** work only: folder the service turns into the run's workspace fence. */
  readonly workspaceRoot?: string;
  /** Continue this session instead of starting a new one. */
  readonly sessionId?: string;
};

/**
 * 提交载荷的唯一构造点：explore 带模型预算，rerun 带 workflowRef 且不套模型预算
 * （复跑花步数不花 token，预算由服务端按 Workflow 取默认）。work 带工作区路径；
 * 它不进 `RunRequest`，由服务端组装成 `WorkspaceContext`。
 */
export function buildGoalSubmitRequest(input: GoalSubmitInput): GoalSubmitRequest {
  return {
    text: input.text,
    mode: input.mode,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input.mode === 'explore' && input.budget !== undefined ? { budget: input.budget } : {}),
    ...(input.mode === 'work' && input.workspaceRoot !== undefined
      ? { workspaceRoot: input.workspaceRoot }
      : {}),
    ...(input.mode === 'rerun' && input.workflowRef !== undefined
      ? {
          workflowRef: {
            id: input.workflowRef.assetId,
            version: input.workflowRef.version,
            contentHash: input.workflowRef.contentHash,
          },
        }
      : {}),
  };
}
