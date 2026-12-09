import type {
  ActivitySummary,
  CapabilitySnapshot,
  InvokeChannelName,
  ScheduleSummary,
  SessionSummary,
  SessionView,
} from '../../contracts/ipc.js';
import type { BudgetPolicy, BudgetSnapshot } from '../../contracts/run.js';

/**
 * 首屏加载（TRD §7.7）：会话、可选的首个会话视图、右栏快照。
 *
 * 关键约束：会话为空时右栏仍然要加载。右栏的定时任务/能力/活动是独立事实，
 * 不能因为「还没有对话」就整块跳过。
 */

export type InitialEnvelope =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type InitialBridge = {
  invoke<C extends InvokeChannelName>(channel: C, payload: unknown): Promise<InitialEnvelope>;
};

export type Snapshots = {
  readonly capability: CapabilitySnapshot | undefined;
  readonly budget: { readonly policy: BudgetPolicy; readonly snapshot: BudgetSnapshot } | undefined;
  readonly schedules: readonly ScheduleSummary[];
  readonly activity: ActivitySummary | undefined;
};

export type InitialLoad = {
  readonly sessions: readonly SessionSummary[];
  readonly sessionView: SessionView | undefined;
  readonly snapshot: Snapshots;
  /** 调度列表读取失败的原始消息；文案由调用方按语言字典组装。 */
  readonly scheduleError: string | undefined;
  readonly lastRunId: string | undefined;
};

export async function loadInitialState(bridge: InitialBridge): Promise<InitialLoad | undefined> {
  const listed = await bridge.invoke('lingyi:session:list', {});
  if (!listed.ok) return undefined;
  const sessions = listed.data as SessionSummary[];

  const first = sessions[0];
  let sessionView: SessionView | undefined;
  if (first !== undefined) {
    const opened = await bridge.invoke('lingyi:session:open', { sessionId: first.sessionId });
    if (opened.ok) sessionView = opened.data as SessionView;
  }

  const [capability, budget, schedules, activity] = await Promise.all([
    bridge.invoke('lingyi:capability:get', {}),
    bridge.invoke('lingyi:budget:get', {}),
    bridge.invoke('lingyi:schedule:list', {}),
    bridge.invoke('lingyi:activity:today', {}),
  ]);

  return {
    sessions,
    sessionView,
    snapshot: {
      capability: capability.ok ? (capability.data as CapabilitySnapshot) : undefined,
      budget: budget.ok
        ? (budget.data as { policy: BudgetPolicy; snapshot: BudgetSnapshot })
        : undefined,
      schedules: schedules.ok ? (schedules.data as ScheduleSummary[]) : [],
      activity: activity.ok ? (activity.data as ActivitySummary) : undefined,
    },
    scheduleError: schedules.ok ? undefined : schedules.message,
    lastRunId: first?.lastRun?.runId,
  };
}
