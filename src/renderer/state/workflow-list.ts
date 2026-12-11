import type { AssetSummary, AssetVersionSummary } from '../../contracts/ipc.js';
import { selectPublishedWorkflows, type WorkflowChoice } from './rerun-workflows.js';

/**
 * 左栏 Workflow 列表的版本状态（Issue #66）。
 *
 * `asset:versions` 是 published 状态的唯一权威来源。单条读取失败时保留该条，
 * 标成「版本状态未知」并可重试；不得回退到 `asset:list` 摘要里的旧状态。
 */

export type WorkflowVersionError = {
  readonly code: string;
  readonly message: string;
};

/** 版本状态未能验证的 Workflow：保留 id 与摘要里的当前指针，但不给出可复跑选项。 */
export type UnknownWorkflow = {
  readonly assetId: string;
  readonly version: string;
  readonly updatedAt: string;
  readonly error: WorkflowVersionError;
};

export type WorkflowVersionsOutcome =
  | { readonly ok: true; readonly versions: readonly AssetVersionSummary[] }
  | { readonly ok: false; readonly error: WorkflowVersionError };

export type WorkflowVersionsResults = Readonly<Record<string, WorkflowVersionsOutcome>>;

export type WorkflowList = {
  readonly choices: readonly WorkflowChoice[];
  readonly unknown: readonly UnknownWorkflow[];
};

const UNCHECKED: WorkflowVersionError = {
  code: 'VERSION_STATE_UNKNOWN',
  message: '未取得版本状态',
};

/**
 * 所有有当前指针的 Workflow 都进入验证；摘要只决定要不要读版本，不决定最终状态。
 * 失败条目保留为 unknown，绝不落进 choices。
 */
export function workflowVersionCandidates(
  assets: readonly AssetSummary[],
): readonly AssetSummary[] {
  return assets.filter((asset) => asset.kind === 'workflow' && asset.currentVersion !== undefined);
}

export function collectWorkflowList(
  assets: readonly AssetSummary[],
  results: WorkflowVersionsResults,
): WorkflowList {
  const verified: Record<string, readonly AssetVersionSummary[]> = {};
  const unknown: UnknownWorkflow[] = [];

  for (const asset of workflowVersionCandidates(assets)) {
    const version = asset.currentVersion;
    if (version === undefined) continue;
    const outcome = results[asset.assetId];
    if (outcome === undefined) {
      unknown.push({
        assetId: asset.assetId,
        version,
        updatedAt: asset.updatedAt,
        error: UNCHECKED,
      });
    } else if (outcome.ok) {
      verified[asset.assetId] = outcome.versions;
    } else {
      unknown.push({
        assetId: asset.assetId,
        version,
        updatedAt: asset.updatedAt,
        error: outcome.error,
      });
    }
  }

  return {
    choices: selectPublishedWorkflows(assets, verified),
    unknown: unknown.sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.assetId.localeCompare(right.assetId),
    ),
  };
}

export async function readWorkflowVersions(
  assetId: string,
  fetchVersions: (assetId: string) => Promise<WorkflowVersionsOutcome>,
): Promise<WorkflowVersionsOutcome> {
  try {
    return await fetchVersions(assetId);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'VERSION_READ_FAILED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** 逐条读取所有候选的版本行；每个候选都留下结果，失败不会被静默丢弃。 */
export async function loadWorkflowVersionResults(
  assets: readonly AssetSummary[],
  fetchVersions: (assetId: string) => Promise<WorkflowVersionsOutcome>,
): Promise<WorkflowVersionsResults> {
  const results: Record<string, WorkflowVersionsOutcome> = {};
  await Promise.all(
    workflowVersionCandidates(assets).map(async (asset) => {
      results[asset.assetId] = await readWorkflowVersions(asset.assetId, fetchVersions);
    }),
  );
  return results;
}
