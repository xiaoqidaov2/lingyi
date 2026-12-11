import type { SessionSummary } from '../../contracts/ipc.js';
import type { WorkflowChoice } from './rerun-workflows.js';

/**
 * 左栏联合搜索（PRD §11.1「会话与 Workflow 列表、搜索」）。
 *
 * 纯函数：同一个查询同时过滤会话标题与已发布 Workflow 的 id/版本；空查询返回全部。
 * 不做模糊音近，只做大小写无关的子串匹配，避免把不相关内容排进来。
 */

export function normalizeRailQuery(query: string): string {
  return query.trim().toLocaleLowerCase();
}

export function filterSessions(
  sessions: readonly SessionSummary[],
  query: string,
): readonly SessionSummary[] {
  const needle = normalizeRailQuery(query);
  if (needle.length === 0) return sessions;
  return sessions.filter((session) => session.title.toLocaleLowerCase().includes(needle));
}

export function filterWorkflows<T extends Pick<WorkflowChoice, 'assetId' | 'version'>>(
  workflows: readonly T[],
  query: string,
): readonly T[] {
  const needle = normalizeRailQuery(query);
  if (needle.length === 0) return workflows;
  return workflows.filter(
    (workflow) =>
      workflow.assetId.toLocaleLowerCase().includes(needle) ||
      `v${workflow.version}`.toLocaleLowerCase().includes(needle),
  );
}
