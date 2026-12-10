import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AssetSummary,
  AssetVersionSummary,
  CandidateView,
  CapabilityEvent,
  CapabilitySnapshot,
  GoalAcceptance,
  PublishedRef,
  RecordStatusResponse,
  RecordStopResponse,
  RunSnapshot,
  RuntimeConfigGetResponse,
  RuntimeConfigSaveResponse,
  ScheduleSummary,
  LogFileSummary,
  LogReadResponse,
  SessionSummary,
  SessionView,
  SettingsUpdate,
  SettingsView,
} from '../contracts/ipc.js';
import type { WindowSummary } from '../contracts/device.js';
import type { RunMode } from '../contracts/common.js';
import { Badge, Button, StatusDot } from './components/ui.js';
import { Conversation, sessionHeading } from './components/Conversation.js';
import type { GuiActions } from './components/actions.js';
import { EditCandidateDialog, PublishDialog, InterruptDialog } from './components/Dialogs.js';
import { RuntimeConfigDialog } from './components/RuntimeConfigDialog.js';
import { ScheduleDialog, type ScheduleDraft } from './components/ScheduleDialog.js';
import { AssetSheet, type AssetLoadError } from './components/AssetSheet.js';
import { Composer } from './components/Composer.js';
import { LeftRail, type RailEntry } from './components/LeftRail.js';
import { LogsSheet, type LogsError } from './components/LogsSheet.js';
import { RecordingBar } from './components/RecordingBar.js';
import { RightRail } from './components/RightRail.js';
import { SettingsSheet } from './components/SettingsSheet.js';
import { WorkflowPicker } from './components/WorkflowPicker.js';
import { WindowPicker } from './components/WindowPicker.js';
import { errorText, fill, T } from './i18n/zh-CN.js';
import { formatClock, formatCost } from './format.js';
import { intentForComposerKey } from './state/keyboard.js';
import { loadInitialState, type Snapshots } from './state/initial-load.js';
import {
  IDLE_RECORDING,
  recordingAfterAcceptance,
  recordingFailure,
  recordingFromStatus,
  recordingStopped,
  type RecordingState,
} from './state/recording.js';
import {
  buildGoalSubmitRequest,
  selectPublishedWorkflows,
  type WorkflowChoice,
} from './state/rerun-workflows.js';
import {
  bindTargetFor,
  type WindowPickerError,
  windowFilter,
} from './state/window-picker.js';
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

/** 探测在后台跑；没有事件时用有界轮询收尾（失败只写 lastError，不发事件）。 */
const PROBE_POLL_INTERVAL_MS = 1500;
const PROBE_POLL_LIMIT_MS = 90_000;
/** 快照里已经有错误且没有别的变化：超过这个时间就停止「探测中」，避免无限转圈。 */
const PROBE_ERROR_GRACE_MS = 5000;

type WindowPickerState = {
  open: boolean;
  status: 'idle' | 'loading' | 'ready' | 'error';
  windows: readonly WindowSummary[];
  error: WindowPickerError | undefined;
  busyHwnd: string | undefined;
  /** 本地选中的窗口事实：快照里的 binding 不带 PID 与句柄。 */
  bound: { readonly pid: number; readonly hwndHex: string } | undefined;
  probing: boolean;
};

const INITIAL_WINDOW_PICKER: WindowPickerState = {
  open: false,
  status: 'idle',
  windows: [],
  error: undefined,
  busyHwnd: undefined,
  bound: undefined,
  probing: false,
};

/** 复跑选择器：列表、选中项与读取失败原因都留在界面，提交前可刷新。 */
type WorkflowListState = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly choices: readonly WorkflowChoice[];
  readonly error: { readonly code: string; readonly message: string } | undefined;
};

const INITIAL_WORKFLOWS: WorkflowListState = {
  status: 'idle',
  choices: [],
  error: undefined,
};

/** 资产/版本 Sheet：列表与版本分开加载，失败各自保留错误与重试入口。 */
type AssetSheetState = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly assets: readonly AssetSummary[];
  readonly error: AssetLoadError | undefined;
  readonly selectedAssetId: string | undefined;
  readonly versionsAssetId: string | undefined;
  readonly versionsStatus: 'idle' | 'loading' | 'ready' | 'error';
  readonly versions: readonly AssetVersionSummary[];
  readonly versionsError: AssetLoadError | undefined;
};

const INITIAL_ASSET_SHEET: AssetSheetState = {
  status: 'idle',
  assets: [],
  error: undefined,
  selectedAssetId: undefined,
  versionsAssetId: undefined,
  versionsStatus: 'idle',
  versions: [],
  versionsError: undefined,
};

/** 设置 Sheet：读取结果、写回执与错误都保留在界面。 */
type SettingsSheetState = {
  readonly load: SettingsView | undefined;
  readonly loadError: string | undefined;
  readonly busy: boolean;
  readonly saveError: string | undefined;
  readonly saved: boolean;
};

const INITIAL_SETTINGS_SHEET: SettingsSheetState = {
  load: undefined,
  loadError: undefined,
  busy: false,
  saveError: undefined,
  saved: false,
};

/** 日志 Sheet：列表与正文分开加载；只读，没有清空动作。 */
type LogsSheetState = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly files: readonly LogFileSummary[];
  readonly listError: LogsError | undefined;
  readonly selectedId: string | undefined;
  readonly readStatus: 'idle' | 'loading' | 'ready' | 'error';
  readonly read: LogReadResponse | undefined;
  readonly readError: LogsError | undefined;
};

const INITIAL_LOGS_SHEET: LogsSheetState = {
  status: 'idle',
  files: [],
  listError: undefined,
  selectedId: undefined,
  readStatus: 'idle',
  read: undefined,
  readError: undefined,
};

type SheetKind = 'assets' | 'versions' | 'logs' | 'settings';

export function App(): ReactNode {
  const [state, dispatch] = useReducer(reduce, undefined, initialAppState);
  const [snapshot, setSnapshot] = useState<Snapshots>(initialSnapshot);
  const [mode, setMode] = useState<RunMode>('explore');
  const [recording, setRecording] = useState<RecordingState>(IDLE_RECORDING);
  const [workflows, setWorkflows] = useState<WorkflowListState>(INITIAL_WORKFLOWS);
  const [selectedWorkflow, setSelectedWorkflow] = useState<WorkflowChoice | undefined>(undefined);
  const [railQuery, setRailQuery] = useState('');
  const [sheet, setSheet] = useState<SheetKind | undefined>(undefined);
  const [assetSheet, setAssetSheet] = useState<AssetSheetState>(INITIAL_ASSET_SHEET);
  const [settingsSheet, setSettingsSheet] =
    useState<SettingsSheetState>(INITIAL_SETTINGS_SHEET);
  const [logsSheet, setLogsSheet] = useState<LogsSheetState>(INITIAL_LOGS_SHEET);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | undefined>(undefined);
  const [runtimeConfigOpen, setRuntimeConfigOpen] = useState(false);
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfigGetResponse | undefined>(undefined);
  const [runtimeConfigLoadError, setRuntimeConfigLoadError] = useState<string | undefined>(undefined);
  const [runtimeConfigBusy, setRuntimeConfigBusy] = useState(false);
  const [runtimeConfigSaveError, setRuntimeConfigSaveError] = useState<string | undefined>(undefined);
  const [runtimeConfigSaved, setRuntimeConfigSaved] = useState<RuntimeConfigSaveResponse | undefined>(
    undefined,
  );

  const bridge = typeof window === 'undefined' ? undefined : window.lingyi;
  const [picker, setPicker] = useState<WindowPickerState>(INITIAL_WINDOW_PICKER);
  const probeBaseline = useRef<string | undefined>(undefined);
  const probeErrorBaseline = useRef<string | undefined>(undefined);

  const refreshCapability = useCallback(async (): Promise<CapabilitySnapshot | undefined> => {
    if (bridge === undefined) return undefined;
    const got = await bridge.invoke('lingyi:capability:get', {});
    if (!got.ok) return undefined;
    const next = got.data as CapabilitySnapshot;
    setSnapshot((previous) => ({ ...previous, capability: next }));
    return next;
  }, [bridge]);

  const refreshRuntimeConfig = useCallback(async (): Promise<void> => {
    if (bridge === undefined) return;
    const got = await bridge.invoke('lingyi:runtime-config:get', {});
    if (!got.ok) {
      setRuntimeConfig(undefined);
      setRuntimeConfigLoadError(fill(T.runtimeConfig.loadFailed, { message: got.message }));
      return;
    }
    setRuntimeConfig(got.data as RuntimeConfigGetResponse);
    setRuntimeConfigLoadError(undefined);
  }, [bridge]);

  useEffect(() => {
    void refreshRuntimeConfig();
  }, [refreshRuntimeConfig]);

  /** 复跑候选：先列 workflow，再用 `asset:versions` 补齐每个候选的权威哈希与状态。 */
  const loadWorkflows = useCallback((): void => {
    if (bridge === undefined) return;
    setWorkflows({ status: 'loading', choices: [], error: undefined });
    void (async () => {
      const listed = await bridge.invoke('lingyi:asset:list', { kind: 'workflow' });
      if (!listed.ok) {
        setWorkflows({
          status: 'error',
          choices: [],
          error: { code: listed.code, message: listed.message },
        });
        setSelectedWorkflow(undefined);
        return;
      }
      const assets = listed.data as AssetSummary[];
      const published = assets.filter(
        (asset) => asset.currentVersion !== undefined && asset.currentStatus === 'published',
      );
      const versions: Record<string, readonly AssetVersionSummary[]> = {};
      await Promise.all(
        published.map(async (asset) => {
          const rows = await bridge.invoke('lingyi:asset:versions', {
            assetId: asset.assetId,
          });
          if (rows.ok) versions[asset.assetId] = rows.data as AssetVersionSummary[];
        }),
      );
      const choices = selectPublishedWorkflows(assets, versions);
      setWorkflows({ status: 'ready', choices, error: undefined });
      setSelectedWorkflow((previous) =>
        previous === undefined
          ? undefined
          : choices.find(
              (choice) =>
                choice.assetId === previous.assetId &&
                choice.version === previous.version &&
                choice.contentHash === previous.contentHash,
            ),
      );
    })();
  }, [bridge]);

  useEffect(() => {
    loadWorkflows();
  }, [loadWorkflows]);

  const changeMode = useCallback(
    (next: RunMode): void => {
      setMode(next);
      if (next === 'rerun' && workflows.status !== 'ready') loadWorkflows();
    },
    [loadWorkflows, workflows.status],
  );

  /** 左栏点击 Workflow：进入复跑模式并选中该已发布版本，不重新拉列表。 */
  const chooseWorkflow = useCallback((choice: WorkflowChoice): void => {
    setMode('rerun');
    setSelectedWorkflow(choice);
  }, []);

  // 页面重开/刷新：主进程还记着的活跃录制要恢复成可停止的控制条。
  useEffect(() => {
    if (bridge === undefined) return;
    let cancelled = false;
    void (async () => {
      const status = await bridge.invoke('lingyi:record:status', {});
      if (cancelled || !status.ok) return;
      const next = recordingFromStatus(status.data as RecordStatusResponse);
      if (next.status !== 'active') return;
      setRecording(next);
      setMode('record');
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  const openRuntimeConfig = useCallback((): void => {
    setRuntimeConfigOpen(true);
    setRuntimeConfig(undefined);
    setRuntimeConfigLoadError(undefined);
    setRuntimeConfigSaveError(undefined);
    setRuntimeConfigSaved(undefined);
    void refreshRuntimeConfig();
  }, [refreshRuntimeConfig]);

  const closeRuntimeConfig = useCallback((): void => {
    setRuntimeConfigOpen(false);
  }, []);

  const submitRuntimeConfig = useCallback(
    (config: Record<string, unknown>): void => {
      if (bridge === undefined) return;
      setRuntimeConfigBusy(true);
      setRuntimeConfigSaveError(undefined);
      setRuntimeConfigSaved(undefined);
      void (async () => {
        const saved = await bridge.invoke('lingyi:runtime-config:save', { config });
        if (!saved.ok) {
          if (saved.detail !== undefined) {
            setRuntimeConfigSaveError(
              fill(T.runtimeConfig.fieldRejected, { field: saved.detail }),
            );
          } else if (saved.code === 'CONTRACT_PARAM_INVALID') {
            setRuntimeConfigSaveError(T.runtimeConfig.saveRejected);
          } else {
            setRuntimeConfigSaveError(
              fill(T.runtimeConfig.saveFailed, {
                code: saved.code,
                message: errorText(saved.code) ?? saved.message,
              }),
            );
          }
          return;
        }
        setRuntimeConfigSaved(saved.data as RuntimeConfigSaveResponse);
        await refreshRuntimeConfig();
      })().finally(() => setRuntimeConfigBusy(false));
    },
    [bridge, refreshRuntimeConfig],
  );

  const closeSheet = useCallback((): void => setSheet(undefined), []);

  const openSession = useCallback(
    (sessionId: string): void => {
      if (bridge === undefined) return;
      void (async () => {
        const opened = await bridge.invoke('lingyi:session:open', { sessionId });
        if (!opened.ok) {
          dispatch({
            kind: 'notice',
            severity: 'error',
            text: fill(T.rail.sessionOpenFailed, {
              code: opened.code,
              message: opened.message,
            }),
          });
          return;
        }
        dispatch({ kind: 'session', view: opened.data as SessionView });
      })();
    },
    [bridge],
  );

  /** 版本按资产单独加载；切换资产后迟到的响应不能覆盖当前选择。 */
  const loadAssetVersions = useCallback(
    (assetId: string): void => {
      if (bridge === undefined) return;
      setAssetSheet((previous) => ({
        ...previous,
        versionsAssetId: assetId,
        versionsStatus: 'loading',
        versions: [],
        versionsError: undefined,
      }));
      void (async () => {
        const rows = await bridge.invoke('lingyi:asset:versions', { assetId });
        setAssetSheet((previous) => {
          if (previous.versionsAssetId !== assetId) return previous;
          if (!rows.ok) {
            return {
              ...previous,
              versionsStatus: 'error',
              versions: [],
              versionsError: { code: rows.code, message: rows.message },
            };
          }
          return {
            ...previous,
            versionsStatus: 'ready',
            versions: rows.data as AssetVersionSummary[],
          };
        });
      })();
    },
    [bridge],
  );

  const selectAsset = useCallback(
    (assetId: string): void => {
      setAssetSheet((previous) => ({ ...previous, selectedAssetId: assetId }));
      loadAssetVersions(assetId);
    },
    [loadAssetVersions],
  );

  const refreshAssets = useCallback((): void => {
    if (bridge === undefined) return;
    setAssetSheet((previous) => ({ ...previous, status: 'loading', error: undefined }));
    void (async () => {
      const listed = await bridge.invoke('lingyi:asset:list', {});
      if (!listed.ok) {
        setAssetSheet((previous) => ({
          ...previous,
          status: 'error',
          assets: [],
          error: { code: listed.code, message: listed.message },
          selectedAssetId: undefined,
          versionsAssetId: undefined,
          versionsStatus: 'idle',
          versions: [],
          versionsError: undefined,
        }));
        return;
      }
      const rows = listed.data as AssetSummary[];
      setAssetSheet((previous) => ({
        ...previous,
        status: 'ready',
        assets: rows,
        error: undefined,
      }));
      const chosen =
        assetSheet.selectedAssetId !== undefined &&
        rows.some((asset) => asset.assetId === assetSheet.selectedAssetId)
          ? assetSheet.selectedAssetId
          : rows[0]?.assetId;
      if (chosen === undefined) {
        setAssetSheet((previous) => ({
          ...previous,
          selectedAssetId: undefined,
          versionsAssetId: undefined,
          versionsStatus: 'idle',
          versions: [],
          versionsError: undefined,
        }));
        return;
      }
      setAssetSheet((previous) => ({ ...previous, selectedAssetId: chosen }));
      loadAssetVersions(chosen);
    })();
  }, [assetSheet.selectedAssetId, bridge, loadAssetVersions]);

  const loadSettings = useCallback((): void => {
    if (bridge === undefined) return;
    setSettingsSheet({ ...INITIAL_SETTINGS_SHEET });
    void (async () => {
      const got = await bridge.invoke('lingyi:settings:get', {});
      if (!got.ok) {
        setSettingsSheet((previous) => ({
          ...previous,
          loadError: fill(T.settingsSheet.loadFailed, {
            code: got.code,
            message: got.message,
          }),
        }));
        return;
      }
      setSettingsSheet((previous) => ({
        ...previous,
        load: got.data as SettingsView,
        loadError: undefined,
      }));
    })();
  }, [bridge]);

  const saveSettings = useCallback(
    (update: SettingsUpdate): void => {
      if (bridge === undefined) return;
      setSettingsSheet((previous) => ({
        ...previous,
        busy: true,
        saveError: undefined,
        saved: false,
      }));
      void (async () => {
        const saved = await bridge.invoke('lingyi:settings:set', update);
        if (!saved.ok) {
          setSettingsSheet((previous) => ({
            ...previous,
            busy: false,
            saveError: fill(T.settingsSheet.saveFailed, {
              code: saved.code,
              message: saved.message,
            }),
          }));
          return;
        }
        setSettingsSheet((previous) => ({
          ...previous,
          busy: false,
          load: saved.data as SettingsView,
          saveError: undefined,
          saved: true,
        }));
      })();
    },
    [bridge],
  );

  const readLogFile = useCallback(
    (fileId: string): void => {
      if (bridge === undefined) return;
      setLogsSheet((previous) => ({
        ...previous,
        selectedId: fileId,
        readStatus: 'loading',
        read: undefined,
        readError: undefined,
      }));
      void (async () => {
        const got = await bridge.invoke('lingyi:logs:read', { fileId, maxLines: 200 });
        setLogsSheet((previous) => {
          if (previous.selectedId !== fileId) return previous;
          if (!got.ok) {
            return {
              ...previous,
              readStatus: 'error',
              read: undefined,
              readError: { code: got.code, message: got.message },
            };
          }
          return {
            ...previous,
            readStatus: 'ready',
            read: got.data as LogReadResponse,
            readError: undefined,
          };
        });
      })();
    },
    [bridge],
  );

  const refreshLogs = useCallback((): void => {
    if (bridge === undefined) return;
    setLogsSheet((previous) => ({
      ...previous,
      status: 'loading',
      listError: undefined,
      readStatus: 'idle',
      read: undefined,
      readError: undefined,
    }));
    void (async () => {
      const got = await bridge.invoke('lingyi:logs:list', {});
      if (!got.ok) {
        setLogsSheet((previous) => ({
          ...previous,
          status: 'error',
          files: [],
          listError: { code: got.code, message: got.message },
          selectedId: undefined,
          readStatus: 'idle',
          read: undefined,
          readError: undefined,
        }));
        return;
      }
      const files = got.data as LogFileSummary[];
      setLogsSheet((previous) => ({
        ...previous,
        status: 'ready',
        files,
        listError: undefined,
      }));
      const first = files[0]?.fileId;
      if (first === undefined) {
        setLogsSheet((previous) => ({
          ...previous,
          selectedId: undefined,
          readStatus: 'idle',
          read: undefined,
        }));
        return;
      }
      readLogFile(first);
    })();
  }, [bridge, readLogFile]);

  const openRailEntry = useCallback(
    (entry: RailEntry): void => {
      if (entry === 'assets' || entry === 'versions') {
        setSheet(entry);
        refreshAssets();
        return;
      }
      if (entry === 'settings') {
        setSheet('settings');
        loadSettings();
        return;
      }
      setSheet('logs');
      refreshLogs();
    },
    [loadSettings, refreshAssets, refreshLogs],
  );

  const markProbeBaseline = useCallback((): void => {
    const capability = snapshot.capability;
    probeBaseline.current = capability?.probe?.decidedAt;
    probeErrorBaseline.current =
      capability?.lastError === undefined
        ? undefined
        : `${capability.lastError.code}|${capability.lastError.message}`;
  }, [snapshot.capability]);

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
      const event = payload as CapabilityEvent;
      dispatch({ kind: 'capability', event });
      if (event.type === 'probe.completed') {
        setPicker((previous) => (previous.probing ? { ...previous, probing: false } : previous));
        void refreshCapability();
      }
      if (event.type === 'window.lost') {
        setPicker((previous) => ({
          ...previous,
          probing: false,
          error: { kind: 'lost', code: event.code },
        }));
        void refreshCapability();
      }
    });
    return () => {
      cancelled = true;
      offRun();
      offCapability();
    };
  }, [bridge, refreshCapability]);

  // 绑定/重新探测后没有事件可等时，用有界轮询收尾；探测结果一出现就停。
  useEffect(() => {
    if (bridge === undefined || !picker.probing) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      void (async () => {
        const next = await refreshCapability();
        if (next === undefined) return;
        const decidedAt = next.probe?.decidedAt;
        const errorKey =
          next.lastError === undefined
            ? undefined
            : `${next.lastError.code}|${next.lastError.message}`;
        const settled =
          (decidedAt !== undefined && decidedAt !== probeBaseline.current) ||
          (errorKey !== undefined && errorKey !== probeErrorBaseline.current) ||
          (next.lastError !== undefined && Date.now() - startedAt > PROBE_ERROR_GRACE_MS) ||
          Date.now() - startedAt > PROBE_POLL_LIMIT_MS;
        if (settled) setPicker((previous) => ({ ...previous, probing: false }));
      })();
    }, PROBE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [bridge, picker.probing, refreshCapability]);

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
      resumeRun: (runId) => {
        if (bridge === undefined) return;
        void (async () => {
          const receipt = await bridge.invoke('lingyi:run:resume', { runId });
          if (!receipt.ok) {
            dispatch({ kind: 'notice', severity: 'error', text: receipt.message });
            return;
          }
          const value = receipt.data as {
            kind: 'continued' | 'rebuilt';
            resumedFrom?: number;
          };
          dispatch({
            kind: 'notice',
            severity: 'info',
            text:
              value.kind === 'rebuilt'
                ? fill(T.notice.resumeRebuilt, { seq: value.resumedFrom ?? 0 })
                : T.notice.resumeContinued,
          });
        })();
      },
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

  const rerunBlockedHint =
    mode !== 'rerun' || selectedWorkflow !== undefined
      ? undefined
      : workflows.status === 'ready' && workflows.choices.length === 0
        ? T.workflowPicker.empty
        : T.workflowPicker.selectFirst;

  const submit = (text: string): void => {
    if (bridge === undefined) return;
    let goalText = text.trim();
    let workflowRef: WorkflowChoice | undefined;
    if (mode === 'rerun') {
      if (selectedWorkflow === undefined) return;
      workflowRef = selectedWorkflow;
      if (goalText.length === 0) {
        goalText = fill(T.composer.rerunDefaultGoal, {
          id: selectedWorkflow.assetId,
          version: selectedWorkflow.version,
        });
      }
    }
    if (goalText.length === 0) return;
    dispatch({ kind: 'draft', text: '' });
    void (async () => {
      const submitted = await bridge.invoke(
        'lingyi:goal:submit',
        buildGoalSubmitRequest({
          text: goalText,
          mode,
          ...(mode === 'explore' && snapshot.budget !== undefined
            ? { budget: snapshot.budget.policy }
            : {}),
          ...(workflowRef === undefined ? {} : { workflowRef }),
        }),
      );
      if (!submitted.ok) {
        if (mode === 'explore') {
          const configField =
            submitted.code === 'CONTRACT_PARAM_INVALID' ? submitted.detail : undefined;
          dispatch({
            kind: 'notice',
            severity: 'error',
            text:
              configField === undefined
                ? submitted.message
                : fill(T.notice.configInvalid, { field: configField }),
          });
        } else {
          dispatch({
            kind: 'notice',
            severity: 'error',
            text: fill(T.notice.submitFailedWithCode, {
              code: submitted.code,
              message: submitted.message,
            }),
          });
        }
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
      if (mode === 'record') {
        // 录制不是运行：受理结果没有 runId，录制标识与 Trace 路径来自 record:status。
        const status = await bridge.invoke('lingyi:record:status', {});
        if (!status.ok) {
          dispatch({
            kind: 'notice',
            severity: 'error',
            text: fill(T.notice.recordStatusFailed, {
              code: status.code,
              message: status.message,
            }),
          });
        } else {
          setRecording(
            recordingAfterAcceptance(acceptance, status.data as RecordStatusResponse, {
              goalText,
              now: new Date().toISOString(),
            }),
          );
        }
      } else if (acceptance.runId !== undefined) {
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

  /** 停止录制并等 Trace 落盘；失败保留 recordingId，控制条可重试。 */
  const stopRecording = useCallback((): void => {
    if (bridge === undefined) return;
    const recordingId =
      recording.status === 'active'
        ? recording.recordingId
        : recording.status === 'error'
          ? recording.recordingId
          : undefined;
    if (recordingId === undefined) return;
    if (recording.status === 'active') {
      setRecording({ ...recording, stopping: true });
    } else if (recording.status === 'error') {
      setRecording({
        status: 'active',
        recordingId,
        tracePath: recording.tracePath ?? '',
        goalText: recording.goalText ?? '',
        startedAt: recording.startedAt ?? '',
        stopping: true,
      });
    }
    void (async () => {
      const stopped = await bridge.invoke('lingyi:record:stop', { recordingId });
      if (!stopped.ok) {
        setRecording((previous) =>
          recordingFailure(previous, { code: stopped.code, message: stopped.message }),
        );
        return;
      }
      setRecording(
        recordingStopped(
          recordingId,
          stopped.data as RecordStopResponse,
          new Date().toISOString(),
        ),
      );
    })();
  }, [bridge, recording]);

  const sendCorrection = (text: string): void => {
    if (bridge === undefined || run === undefined || text.trim().length === 0) return;
    void bridge.invoke('lingyi:run:correct', { runId: run.runId, text });
    dispatch({ kind: 'draft', text: '' });
  };

  const refreshWindows = useCallback((): void => {
    if (bridge === undefined) return;
    setPicker((previous) => ({ ...previous, status: 'loading', error: undefined }));
    void (async () => {
      const listed = await bridge.invoke('lingyi:capability:listWindows', windowFilter());
      if (!listed.ok) {
        setPicker((previous) => ({
          ...previous,
          status: 'error',
          windows: [],
          error: { kind: 'list', code: listed.code },
        }));
        return;
      }
      setPicker((previous) => ({
        ...previous,
        status: 'ready',
        windows: listed.data as WindowSummary[],
        error: undefined,
      }));
    })();
  }, [bridge]);

  const openWindowPicker = useCallback((): void => {
    setPicker((previous) => ({ ...previous, open: true, error: undefined }));
    refreshWindows();
    void refreshCapability();
  }, [refreshCapability, refreshWindows]);

  const closeWindowPicker = useCallback((): void => {
    // 关闭时结束「探测中」指示，连带有界轮询一起停掉；结果仍由 capability 事件/快照刷新。
    setPicker((previous) => ({ ...previous, open: false, probing: false }));
  }, []);

  const bindWindow = useCallback(
    (window: WindowSummary): void => {
      if (bridge === undefined) return;
      markProbeBaseline();
      setPicker((previous) => ({ ...previous, busyHwnd: window.hwndHex, error: undefined }));
      void (async () => {
        const bound = await bridge.invoke('lingyi:capability:bind', bindTargetFor(window));
        if (!bound.ok) {
          setPicker((previous) => ({
            ...previous,
            busyHwnd: undefined,
            error: { kind: 'bind', code: bound.code },
          }));
          return;
        }
        setPicker((previous) => ({
          ...previous,
          busyHwnd: undefined,
          bound: { pid: window.pid, hwndHex: window.hwndHex },
          probing: true,
        }));
        await refreshCapability();
      })();
    },
    [bridge, markProbeBaseline, refreshCapability],
  );

  const reprobe = useCallback(
    (reason: 'user_request' | 'input_anomaly'): void => {
      if (bridge === undefined) return;
      markProbeBaseline();
      setPicker((previous) => ({ ...previous, probing: true, error: undefined }));
      void (async () => {
        const started = await bridge.invoke('lingyi:capability:reprobe', { reason });
        if (!started.ok) {
          setPicker((previous) => ({
            ...previous,
            probing: false,
            error: { kind: 'reprobe', code: started.code },
          }));
        }
      })();
    },
    [bridge, markProbeBaseline],
  );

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
        setRuntimeConfigOpen(false);
        closeSheet();
        setPicker((previous) =>
          previous.open ? { ...previous, open: false, probing: false } : previous,
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions, bridge, closeSheet, run]);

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
  const selectedAsset = assetSheet.assets.find(
    (asset) => asset.assetId === assetSheet.selectedAssetId,
  );

  return (
    <div className="shell" data-right-collapsed={state.gui.ui.rightCollapsed}>
      <LeftRail
        sessions={state.gui.session.sessions}
        currentSessionId={state.gui.session.currentSessionId}
        workflows={workflows}
        selectedWorkflow={selectedWorkflow}
        query={railQuery}
        onQuery={setRailQuery}
        onSelectSession={openSession}
        onSelectWorkflow={chooseWorkflow}
        onRefreshWorkflows={loadWorkflows}
        onOpenEntry={openRailEntry}
      />

      <main className="center">
        <header className="titlebar">
          <h1 title={sessionHeading(session, 3)}>{session?.title ?? sessionHeading(session, 3)}</h1>
          {session === undefined ? null : <Badge tone="accent">{T.modes[session.mode]}</Badge>}
          <span className="titlebar-meta">
            {run?.startedAt === undefined ? null : `${T.titlebar.round} 3 · ${formatClock(run.startedAt)}`}
          </span>
          <span className="titlebar-spacer" />
          {snapshot.capability?.binding === undefined ? (
            <Button variant="primary" onClick={openWindowPicker}>
              {T.titlebar.chooseWindow}
            </Button>
          ) : (
            <button
              type="button"
              className="binding-chip"
              aria-haspopup="dialog"
              title={T.titlebar.openPicker}
              onClick={openWindowPicker}
            >
              <span className="binding-chip-title">
                {snapshot.capability.binding.windowTitle}
              </span>
              {picker.bound === undefined ? null : (
                <span className="titlebar-meta">
                  {fill(T.titlebar.boundPid, { pid: picker.bound.pid })}
                </span>
              )}
              {picker.probing ? (
                <span className="titlebar-meta">{T.windowPicker.probing}</span>
              ) : null}
            </button>
          )}
          <Button
            variant="quiet"
            onClick={openRuntimeConfig}
            title={T.runtimeConfig.entry}
            ariaLabel={T.runtimeConfig.entry}
          >
            {T.runtimeConfig.entry}
          </Button>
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
          runtimeConfigMissing={runtimeConfig?.exists === false}
          onOpenRuntimeConfig={openRuntimeConfig}
        />

        <RecordingBar
          state={recording}
          onStop={stopRecording}
          onDismiss={() => setRecording(IDLE_RECORDING)}
        />

        <Composer
          mode={mode}
          onModeChange={changeMode}
          locked={running}
          running={running}
          recording={recording.status === 'active'}
          unbound={snapshot.capability?.binding === undefined}
          draft={state.gui.session.draft}
          onDraft={(text) => dispatch({ kind: 'draft', text })}
          onSubmit={running ? sendCorrection : submit}
          rerunSelected={selectedWorkflow !== undefined}
          blockedHint={rerunBlockedHint}
          picker={
            mode === 'rerun' ? (
              <WorkflowPicker
                status={
                  workflows.status === 'error'
                    ? 'error'
                    : workflows.status === 'ready'
                      ? 'ready'
                      : 'loading'
                }
                choices={workflows.choices}
                selected={selectedWorkflow}
                error={workflows.error}
                onSelect={setSelectedWorkflow}
                onRefresh={loadWorkflows}
              />
            ) : undefined
          }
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
        probing={picker.probing}
        pendingAuthCount={run?.pendingAuthIds.length ?? 0}
        pendingSideEffectCount={pendingSideEffects}
        onChooseWindow={openWindowPicker}
        onReprobe={() => reprobe('user_request')}
        onMarkAnomaly={() => reprobe('input_anomaly')}
        onJumpToCard={() => {
          if (pendingAuth !== undefined) dispatch({ kind: 'toggle', id: pendingAuth });
        }}
        onManageSchedules={() => {
          setScheduleError(undefined);
          setScheduleOpen(true);
        }}
        runtimeConfigMissing={runtimeConfig?.exists === false}
        onOpenRuntimeConfig={openRuntimeConfig}
      />

      {picker.open ? (
        <WindowPicker
          windows={picker.windows}
          status={picker.status}
          error={picker.error}
          binding={snapshot.capability?.binding}
          bound={picker.bound}
          probe={snapshot.capability?.probe}
          lastError={snapshot.capability?.lastError}
          probing={picker.probing}
          busyHwnd={picker.busyHwnd}
          onRefresh={refreshWindows}
          onBind={bindWindow}
          onReprobe={() => reprobe('user_request')}
          onMarkAnomaly={() => reprobe('input_anomaly')}
          onClose={closeWindowPicker}
        />
      ) : null}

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
              loadWorkflows();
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

      {sheet === 'assets' || sheet === 'versions' ? (
        <AssetSheet
          status={assetSheet.status}
          assets={assetSheet.assets}
          error={assetSheet.error}
          selectedAsset={selectedAsset}
          versionsStatus={assetSheet.versionsStatus}
          versions={assetSheet.versions}
          versionsError={assetSheet.versionsError}
          focus={sheet === 'versions' ? 'versions' : 'assets'}
          onSelectAsset={selectAsset}
          onReload={refreshAssets}
          onReloadVersions={() => {
            if (assetSheet.selectedAssetId !== undefined) {
              loadAssetVersions(assetSheet.selectedAssetId);
            }
          }}
          onClose={closeSheet}
        />
      ) : null}

      {sheet === 'settings' ? (
        <SettingsSheet
          load={settingsSheet.load}
          loadError={settingsSheet.loadError}
          busy={settingsSheet.busy}
          saveError={settingsSheet.saveError}
          saved={settingsSheet.saved}
          onReload={loadSettings}
          onSave={saveSettings}
          onClose={closeSheet}
        />
      ) : null}

      {sheet === 'logs' ? (
        <LogsSheet
          status={logsSheet.status}
          files={logsSheet.files}
          listError={logsSheet.listError}
          selectedId={logsSheet.selectedId}
          readStatus={logsSheet.readStatus}
          read={logsSheet.read}
          readError={logsSheet.readError}
          onReload={refreshLogs}
          onSelect={readLogFile}
          onRetryRead={() => {
            if (logsSheet.selectedId !== undefined) readLogFile(logsSheet.selectedId);
          }}
          onClose={closeSheet}
        />
      ) : null}

      {runtimeConfigOpen ? (
        <RuntimeConfigDialog
          load={runtimeConfig}
          loadError={runtimeConfigLoadError}
          busy={runtimeConfigBusy}
          saveError={runtimeConfigSaveError}
          saved={runtimeConfigSaved}
          onReload={() => {
            setRuntimeConfigSaveError(undefined);
            setRuntimeConfigSaved(undefined);
            void refreshRuntimeConfig();
          }}
          onClose={closeRuntimeConfig}
          onSave={submitRuntimeConfig}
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
