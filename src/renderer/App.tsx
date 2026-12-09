import { useCallback, useEffect, useMemo, useReducer, useState, type ReactNode } from 'react';
import type {
  CandidateView,
  CapabilityEvent,
  GoalAcceptance,
  PublishedRef,
  RunSnapshot,
  ScheduleSummary,
  SessionSummary,
  SessionView,
} from '../contracts/ipc.js';
import type { RunMode } from '../contracts/common.js';
import { Badge, Button, StatusDot } from './components/ui.js';
import { Conversation, sessionHeading } from './components/Conversation.js';
import type { GuiActions } from './components/actions.js';
import { EditCandidateDialog, PublishDialog, InterruptDialog } from './components/Dialogs.js';
import { ScheduleDialog, type ScheduleDraft } from './components/ScheduleDialog.js';
import { Composer } from './components/Composer.js';
import { RightRail } from './components/RightRail.js';
import { fill, T } from './i18n/zh-CN.js';
import { formatClock, formatCost } from './format.js';
import { intentForComposerKey } from './state/keyboard.js';
import { loadInitialState, type Snapshots } from './state/initial-load.js';
import {
  applyAuth,
  applyCandidateEdit,
  applyCandidateView,
  applyCapability,
  applyPublished,
  applyRejected,
  applyRunBatch,
  applySessionView,
  applySnapshot,
  authorizationCardOf,
  dangerStepsOf,
  type GuiAppState,
  initialAppState,
  setDialog,
  setDraft,
  setRunMenu,
  toggleExpanded,
} from './state/gui-reducer.js';
import { deriveRunCard, runCardStatus, type RunCardView } from './state/stores.js';

/**
 * 三栏壳（设计规范 §3）：左栏会话与 Workflow、中栏对话流与输入、右栏状态与预算。
 *
 * 所有事实经 preload 的 `window.lingyi` 进来；组件不直接发请求，动作集中在 `actions`。
 * 静态渲染测试只挂初始状态（`App` 的副作用在浏览器里才跑）。
 */

type AppAction =
  | { kind: 'session'; view: SessionView }
  | { kind: 'sessions'; sessions: readonly SessionSummary[] }
  | { kind: 'runBatch'; batch: Parameters<typeof applyRunBatch>[1] }
  | { kind: 'capability'; event: CapabilityEvent }
  | { kind: 'candidate'; view: Parameters<typeof applyCandidateView>[1] }
  | { kind: 'auth'; runId: string; authId: string; decision: 'approve_once' | 'deny'; at: string }
  | { kind: 'published'; candidateId: string; version: string; at: string }
  | { kind: 'rejected'; candidateId: string; reason: string | undefined }
  | { kind: 'candidateEdit'; from: string; to: string }
  | { kind: 'snapshot'; runId: string; snapshot: RunSnapshot }
  | { kind: 'toggle'; id: string }
  | { kind: 'menu'; id: string | undefined }
  | { kind: 'dialog'; dialog: GuiAppState['dialog'] }
  | { kind: 'draft'; text: string }
  | { kind: 'notice'; severity: 'info' | 'warning' | 'error'; text: string };

function reduce(state: GuiAppState, action: AppAction): GuiAppState {
  switch (action.kind) {
    case 'session':
      return applySessionView(state, action.view);
    case 'sessions':
      return {
        ...state,
        gui: { ...state.gui, session: { ...state.gui.session, sessions: [...action.sessions] } },
      };
    case 'runBatch':
      return applyRunBatch(state, action.batch).state;
    case 'capability':
      return applyCapability(state, action.event);
    case 'candidate':
      return applyCandidateView(state, action.view);
    case 'auth':
      return applyAuth(state, action.runId, action.authId, action.decision, action.at);
    case 'published':
      return applyPublished(state, action.candidateId, action.version, action.at);
    case 'rejected':
      return applyRejected(state, action.candidateId, action.reason);
    case 'candidateEdit':
      return applyCandidateEdit(state, action.from, action.to);
    case 'snapshot':
      return applySnapshot(state, action.runId, action.snapshot);
    case 'toggle':
      return toggleExpanded(state, action.id);
    case 'menu':
      return setRunMenu(state, action.id);
    case 'dialog':
      return setDialog(state, action.dialog);
    case 'draft':
      return setDraft(state, action.text);
    case 'notice': {
      const at = new Date().toISOString();
      return {
        ...state,
        gui: {
          ...state.gui,
          session: {
            ...state.gui.session,
            items: [
              ...state.gui.session.items,
              {
                kind: 'system_notice',
                itemId: `notice-${at}`,
                severity: action.severity,
                text: action.text,
                at,
              },
            ],
          },
        },
      };
    }
    default:
      return state;
  }
}

function initialSnapshot(): Snapshots {
  return { capability: undefined, budget: undefined, schedules: [], activity: undefined };
}

export function App(): ReactNode {
  const [state, dispatch] = useReducer(reduce, undefined, initialAppState);
  const [snapshot, setSnapshot] = useState<Snapshots>(initialSnapshot);
  const [mode, setMode] = useState<RunMode>('explore');
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | undefined>(undefined);

  const bridge = typeof window === 'undefined' ? undefined : window.lingyi;

  useEffect(() => {
    if (bridge === undefined) return;
    let cancelled = false;
    void (async () => {
      const loaded = await loadInitialState(bridge);
      if (loaded === undefined || cancelled) return;
      dispatch({ kind: 'sessions', sessions: [...loaded.sessions] });
      if (loaded.sessionView !== undefined) {
        dispatch({ kind: 'session', view: loaded.sessionView });
      }
      setSnapshot(loaded.snapshot);
      if (loaded.scheduleError !== undefined) {
        setScheduleError(
          fill(T.scheduleDialog.loadFailed, { message: loaded.scheduleError }),
        );
      }
      if (loaded.lastRunId !== undefined) {
        await bridge.invoke('lingyi:run:subscribe', {
          runId: loaded.lastRunId,
          fromSeq: 0,
        });
      }
    })();

    const offRun = bridge.on('lingyi:run:event', (payload) => {
      dispatch({ kind: 'runBatch', batch: payload as Parameters<typeof applyRunBatch>[1] });
    });
    const offCapability = bridge.on('lingyi:capability:event', (payload) => {
      dispatch({ kind: 'capability', event: payload as CapabilityEvent });
    });
    return () => {
      cancelled = true;
      offRun();
      offCapability();
    };
  }, [bridge]);

  const run = useMemo(() => {
    const first = Object.values(state.gui.run.runs)[0];
    return first;
  }, [state.gui.run.runs]);

  const runCard: RunCardView | undefined = run === undefined ? undefined : deriveRunCard(run);
  const pendingAuth = run?.pendingAuthIds[0];
  const pendingSideEffects = run?.pendingSideEffects.length ?? 0;
  const running = runCard !== undefined && runCardStatus(run as never) !== undefined && runCard.canStop;

  const actions: GuiActions = useMemo(() => {
    const send = (channel: string, payload: unknown): void => {
      if (bridge === undefined) return;
      void bridge.invoke(channel as never, payload);
    };
    return {
      deriveRun: deriveRunCard,
      authorizationCard: (authId) => authorizationCardOf(state, authId),
      stepLabel: (stepId) => state.actionLabels[stepId]?.label,
      authorizationActionLabel: (authId) => {
        const card = authorizationCardOf(state, authId);
        return card === undefined ? '—' : (state.actionLabels[card.stepId]?.label ?? '—');
      },
      authorizationAnchorLabel: (authId) => {
        const card = authorizationCardOf(state, authId);
        return card === undefined ? '—' : (state.actionLabels[card.stepId]?.anchor ?? '—');
      },
      dangerStepsOf: (candidateId) => dangerStepsOf(state, candidateId),
      candidateCard: (candidateId) => state.gui.candidate.cards[candidateId],
      toggleCard: (id) => dispatch({ kind: 'toggle', id }),
      toggleRunMenu: (id) => dispatch({ kind: 'menu', id: state.runMenuOpen === id ? undefined : id }),
      stopRun: (runId) => send('lingyi:run:stop', { runId }),
      pauseRun: (runId) => send('lingyi:run:pause', { runId }),
      resumeRun: (runId) => send('lingyi:run:resume', { runId }),
      requestInterrupt: (runId) => dispatch({ kind: 'dialog', dialog: { kind: 'interrupt', runId } }),
      publishCandidate: (candidateId) => dispatch({ kind: 'dialog', dialog: { kind: 'publish', candidateId } }),
      requestEditCandidate: (candidateId) =>
        dispatch({ kind: 'dialog', dialog: { kind: 'edit', candidateId } }),
      rejectCandidate: (candidateId) => {
        if (bridge === undefined) return;
        void (async () => {
          const rejected = await bridge.invoke('lingyi:candidate:reject', {
            candidateId,
            reason: '用户拒绝',
          });
          if (!rejected.ok) {
            dispatch({ kind: 'notice', severity: 'error', text: rejected.message });
            return;
          }
          dispatch({ kind: 'rejected', candidateId, reason: '用户拒绝' });
        })();
      },
      respondAuthorization: (authId, decision) => {
        const card = authorizationCardOf(state, authId);
        if (card === undefined) return;
        const at = new Date().toISOString();
        send('lingyi:auth:respond', {
          authId,
          scope: {
            runId: card.runId,
            stepId: card.stepId,
            ...(card.workflowVersion === undefined
              ? {}
              : { workflowVersion: card.workflowVersion }),
          },
          decision,
        });
        dispatch({ kind: 'auth', runId: card.runId, authId, decision, at });
      },
    };
  }, [bridge, state]);

  const session = state.gui.session.sessions.find(
    (entry) => entry.sessionId === state.gui.session.currentSessionId,
  );

  const submit = (text: string): void => {
    if (bridge === undefined || text.trim().length === 0) return;
    dispatch({ kind: 'draft', text: '' });
    void (async () => {
      const submitted = await bridge.invoke('lingyi:goal:submit', {
        text,
        mode,
        ...(mode === 'explore' && snapshot.budget !== undefined
          ? { budget: snapshot.budget.policy }
          : {}),
      });
      if (!submitted.ok) {
        dispatch({ kind: 'notice', severity: 'error', text: submitted.message });
        return;
      }
      const acceptance = submitted.data as GoalAcceptance;
      if (!acceptance.accepted) {
        dispatch({
          kind: 'notice',
          severity: 'warning',
          text:
            acceptance.code === undefined
              ? T.notice.goalRejected
              : fill(T.notice.goalRejectedWithCode, { code: acceptance.code }),
        });
        return;
      }
      if (acceptance.runId !== undefined) {
        await bridge.invoke('lingyi:run:subscribe', {
          runId: acceptance.runId,
          fromSeq: 0,
        });
      }
      const opened = await bridge.invoke('lingyi:session:open', {
        sessionId: acceptance.sessionId,
      });
      if (opened.ok) dispatch({ kind: 'session', view: opened.data as SessionView });
    })();
  };

  const sendCorrection = (text: string): void => {
    if (bridge === undefined || run === undefined || text.trim().length === 0) return;
    void bridge.invoke('lingyi:run:correct', { runId: run.runId, text });
    dispatch({ kind: 'draft', text: '' });
  };

  const refreshSchedules = async (): Promise<void> => {
    if (bridge === undefined) return;
    const listed = await bridge.invoke('lingyi:schedule:list', {});
    if (!listed.ok) {
      setScheduleError(
        fill(T.scheduleDialog.loadFailed, { message: listed.message }),
      );
      return;
    }
    setSnapshot((previous) => ({
      ...previous,
      schedules: listed.data as ScheduleSummary[],
    }));
  };

  const createSchedule = (draft: ScheduleDraft): void => {
    if (bridge === undefined) return;
    setScheduleBusy(true);
    setScheduleError(undefined);
    void (async () => {
      const created = await bridge.invoke('lingyi:schedule:create', draft);
      if (!created.ok) {
        setScheduleError(
          fill(T.scheduleDialog.createFailed, { message: created.message }),
        );
        return;
      }
      await refreshSchedules();
    })().finally(() => setScheduleBusy(false));
  };

  const cancelSchedule = (scheduleId: string): void => {
    if (bridge === undefined) return;
    setScheduleBusy(true);
    setScheduleError(undefined);
    void (async () => {
      const cancelled = await bridge.invoke('lingyi:schedule:cancel', { scheduleId });
      if (!cancelled.ok) {
        setScheduleError(
          fill(T.scheduleDialog.cancelFailed, { message: cancelled.message }),
        );
        return;
      }
      await refreshSchedules();
    })().finally(() => setScheduleBusy(false));
  };

  useEffect(() => {
    if (bridge === undefined) return;
    const onKey = (event: KeyboardEvent): void => {
      const intent = intentForComposerKey({
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
      });
      if (intent.kind === 'stop' && run !== undefined) {
        event.preventDefault();
        actions.stopRun(run.runId);
      }
      if (intent.kind === 'escape') {
        dispatch({ kind: 'dialog', dialog: undefined });
        setScheduleOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions, bridge, run]);

  // 事件流出现无法补齐的缺口时，用主进程快照全量重建这张运行卡（TRD §7.8）。
  useEffect(() => {
    if (bridge === undefined) {
      return;
    }
    const runId = state.snapshotRequested;
    if (runId === undefined) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const snapshot = await bridge.invoke('lingyi:run:snapshot', { runId });
      if (cancelled) {
        return;
      }
      if (!snapshot.ok) {
        dispatch({ kind: 'notice', severity: 'error', text: snapshot.message });
        return;
      }
      // 主进程路由按契约校验每个响应（validateInvokeResponse）；渲染层只做类型收窄。
      const live = snapshot.data as RunSnapshot;
      dispatch({ kind: 'snapshot', runId, snapshot: live });
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, state.snapshotRequested]);

  const dialog = state.dialog;
  const candidate = dialog?.kind === 'publish' ? state.gui.candidate.cards[dialog.candidateId] : undefined;
  const publishView = dialog?.kind === 'publish' ? state.candidateViews[dialog.candidateId] : undefined;

  return (
    <div className="shell" data-right-collapsed={state.gui.ui.rightCollapsed}>
      <aside className="rail-left" aria-label="会话与 Workflow">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            弈
          </span>
          <span>
            {T.app.name} <span style={{ color: 'var(--text-3)', fontWeight: 400 }}>{T.app.subtitle}</span>
          </span>
        </div>
        <div className="rail-heading">
          <span>{T.app.sessions}</span>
          <span>{state.gui.session.sessions.length}</span>
        </div>
        <label className="search">
          <span aria-hidden="true">⌕</span>
          <input type="search" placeholder={T.app.searchPlaceholder} aria-label={T.app.searchPlaceholder} />
        </label>
        <div className="list">
          <div className="list-label">{T.app.today}</div>
          {state.gui.session.sessions.map((entry) => (
            <button
              key={entry.sessionId}
              type="button"
              className="session"
              aria-current={entry.sessionId === state.gui.session.currentSessionId}
            >
              <span className="session-title">{entry.title}</span>
              <span className="session-meta">
                <Badge tone={entry.mode === 'explore' ? 'accent' : 'neutral'}>
                  {T.modes[entry.mode]}
                </Badge>
                <StatusDot tone={entry.lastRun?.terminal === undefined ? 'accent' : 'neutral'} />
                <span>{entry.lastRun?.terminal === undefined ? T.app.running : T.terminal[entry.lastRun.terminal]}</span>
                <span style={{ marginLeft: 'auto' }}>{formatClock(entry.updatedAt)}</span>
              </span>
            </button>
          ))}
        </div>
      </aside>

      <main className="center">
        <header className="titlebar">
          <h1 title={sessionHeading(session, 3)}>{sessionHeading(session, 3)}</h1>
          {session === undefined ? null : <Badge tone="accent">{T.modes[session.mode]}</Badge>}
          <span className="titlebar-meta">
            {run?.startedAt === undefined ? null : `${T.titlebar.round} 3 · ${formatClock(run.startedAt)}`}
          </span>
          <span className="titlebar-spacer" />
          {snapshot.capability?.binding === undefined ? (
            <Button variant="primary">{T.titlebar.chooseWindow}</Button>
          ) : (
            <span className="titlebar-meta">
              {snapshot.capability.binding.windowTitle} ·{' '}
              {snapshot.capability.binding.clientArea.width}×
              {snapshot.capability.binding.clientArea.height} · DPI{' '}
              {snapshot.capability.binding.dpi}
            </span>
          )}
          <Button variant="quiet" ariaLabel={T.titlebar.more} title={T.titlebar.more}>
            ⋯
          </Button>
        </header>

        <Conversation
          items={state.gui.session.items}
          runs={state.gui.run.runs}
          candidates={state.gui.candidate.cards}
          candidateViews={state.candidateViews}
          actions={actions}
          expandedCards={state.expanded}
          runMenuOpen={state.runMenuOpen}
          empty={state.gui.session.items.length === 0}
          unbound={snapshot.capability?.binding === undefined}
          streamNotice={state.streamNotice}
        />

        <Composer
          mode={mode}
          onModeChange={setMode}
          locked={running}
          running={running}
          unbound={snapshot.capability?.binding === undefined}
          draft={state.gui.session.draft}
          onDraft={(text) => dispatch({ kind: 'draft', text })}
          onSubmit={running ? sendCorrection : submit}
          budget={
            snapshot.budget === undefined
              ? undefined
              : fill(T.composer.budget, {
                  steps: snapshot.budget.snapshot.stepsUsed,
                  maxSteps: snapshot.budget.policy.maxSteps,
                  cost: formatCost(snapshot.budget.snapshot.costUsed),
                })
          }
          onStop={() => {
            if (run !== undefined) actions.stopRun(run.runId);
          }}
        />
      </main>

      <RightRail
        collapsed={state.gui.ui.rightCollapsed}
        capability={snapshot.capability}
        run={runCard}
        budget={snapshot.budget}
        schedules={snapshot.schedules}
        activity={snapshot.activity}
        pendingAuthCount={run?.pendingAuthIds.length ?? 0}
        pendingSideEffectCount={pendingSideEffects}
        onJumpToCard={() => {
          if (pendingAuth !== undefined) dispatch({ kind: 'toggle', id: pendingAuth });
        }}
        onManageSchedules={() => {
          setScheduleError(undefined);
          setScheduleOpen(true);
        }}
      />

      {dialog?.kind === 'publish' && candidate !== undefined ? (
        <PublishDialog
          candidateId={dialog.candidateId}
          badges={candidate.badges}
          versionFrom={
            publishView?.candidate.candidateType === 'workflow'
              ? publishView.candidate.baseRef?.version
              : undefined
          }
          versionTo={
            publishView?.candidate.candidateType === 'workflow'
              ? publishView.candidate.proposed.version
              : undefined
          }
          dangerSteps={actions.dangerStepsOf(dialog.candidateId)}
          uncertainty={candidate.uncertaintyCount}
          blockers={candidate.blockers.map((blocker) => blocker.message)}
          onCancel={() => dispatch({ kind: 'dialog', dialog: undefined })}
          onConfirm={() => {
            if (bridge === undefined) {
              return;
            }
            const candidateId = dialog.candidateId;
            void (async () => {
              const published = await bridge.invoke('lingyi:candidate:publish', {
                candidateId,
                acknowledgedBadges: [...candidate.badges],
              });
              if (!published.ok) {
                dispatch({ kind: 'notice', severity: 'error', text: published.message });
                return;
              }
              const ref = published.data as PublishedRef;
              dispatch({
                kind: 'published',
                candidateId,
                version: ref.version,
                at: ref.publishedAt,
              });
              dispatch({ kind: 'dialog', dialog: undefined });
            })();
          }}
        />
      ) : null}

      {dialog?.kind === 'edit' ? (
        <EditCandidateDialog
          candidateId={dialog.candidateId}
          onCancel={() => dispatch({ kind: 'dialog', dialog: undefined })}
          onConfirm={(edits) => {
            if (bridge === undefined) {
              return;
            }
            const from = dialog.candidateId;
            void (async () => {
              const edited = await bridge.invoke('lingyi:candidate:edit', {
                candidateId: from,
                edits: [...edits],
              });
              if (!edited.ok) {
                dispatch({ kind: 'notice', severity: 'error', text: edited.message });
                return;
              }
              const created = edited.data;
              if (
                typeof created !== 'object' ||
                created === null ||
                !('candidateId' in created) ||
                typeof created.candidateId !== 'string'
              ) {
                dispatch({ kind: 'notice', severity: 'error', text: T.notice.badResponse });
                return;
              }
              dispatch({ kind: 'candidateEdit', from, to: created.candidateId });
              const view = await bridge.invoke('lingyi:candidate:get', {
                candidateId: created.candidateId,
              });
              if (view.ok) {
                dispatch({ kind: 'candidate', view: view.data as CandidateView });
              }
              const sessionId = state.gui.session.currentSessionId;
              if (sessionId !== undefined) {
                const opened = await bridge.invoke('lingyi:session:open', { sessionId });
                if (opened.ok) {
                  dispatch({ kind: 'session', view: opened.data as SessionView });
                }
              }
              dispatch({ kind: 'dialog', dialog: undefined });
            })();
          }}
        />
      ) : null}

      {dialog?.kind === 'interrupt' && run?.currentStep !== undefined ? (
        <InterruptDialog
          stepId={run.currentStep.stepId}
          attempt={run.currentStep.attempt}
          onCancel={() => dispatch({ kind: 'dialog', dialog: undefined })}
          onConfirm={() => {
            if (bridge !== undefined) {
              void bridge.invoke('lingyi:run:interruptStep', { runId: dialog.runId });
            }
            dispatch({ kind: 'dialog', dialog: undefined });
          }}
        />
      ) : null}

      {scheduleOpen ? (
        <ScheduleDialog
          schedules={snapshot.schedules}
          busy={scheduleBusy}
          error={scheduleError}
          onCreate={createSchedule}
          onCancel={cancelSchedule}
          onClose={() => setScheduleOpen(false)}
        />
      ) : null}
    </div>
  );
}
