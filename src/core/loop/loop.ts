import { createHash } from 'node:crypto';
import type { FrameRef, RelPoint, SideEffectLevel, TerminalState } from '../../contracts/common.js';
import type {
  DevicePort,
  Frame,
  InputDispatchResult,
  InputOptions,
  WindowState,
} from '../../contracts/device.js';
import { ERROR, type ErrorCode, LingyiError } from '../../contracts/errors.js';
import type { HostPolicy, HostPort } from '../../contracts/host.js';
import type {
  ActOutput,
  AgentAction,
  AnchorHit,
  ConstraintsLayer,
  GoalLayer,
  ModelPort,
  OcrHit,
  SkillLayer,
  ToolName,
  TrajectoryStep,
  Usage,
} from '../../contracts/model.js';
import { agentActionSchema, TOOL_NAMES } from '../../contracts/model.js';
import type {
  BudgetSnapshot,
  FrameStability,
  LedgerDiff,
  PendingSideEffect,
  RunCheckpoint,
  RunEvent,
  RunRequest,
  RunState,
  StateLedger,
  VerifyResult,
} from '../../contracts/run.js';
import type { RecordedAction, RecordedTarget } from '../../contracts/trace.js';
import type { Assertion, AssertionResult, TargetAnchor } from '../../contracts/workflow.js';
import { type BudgetExhaustedBy, BudgetMeter } from './budget.js';
import {
  assembleDecisionPackage,
  type ContextResult,
  type ObservationRecord,
  truncateText,
} from './context.js';
import { checkPathFence, checkShellCommand } from './host-guard.js';
import { NoProgressDetector } from './no-progress.js';
import type { LoopPorts, ProbeOutcome, WindowStateQuery } from './ports.js';
import {
  isTerminalState,
  nextState,
  RUN_TRANSITIONS,
  type RunTrigger,
  type TransitionContext,
} from './state.js';

/**
 * Agent loop (TRD §4.1–§4.10A). Every state change goes through `nextState()`;
 * the loop owns no business intelligence, only validation, dispatch, recording
 * and the terminate check.
 *
 * Deliberate readings of the registered table:
 *
 * - A verification failure ends the round and re-enters `Observing`; it never
 *   goes back to `Acting` directly (TRD §4.10A).
 * - A failed decision (timeout, auth, request, unparseable action) uses the only
 *   registered `Deciding → Failed` edge, `decision_parse_failed`; the actual
 *   error code rides on the event and the run result.
 * - An observation/guard failure has no direct `Failed` edge. Observation
 *   failures route through `Deciding` (the only live-state edge into `Failed`);
 *   guard failures commit through `Verifying` and then `unrecoverable`.
 * - `run.started` needs the environment fingerprint, which only probing can
 *   produce; probing therefore runs before the event is emitted, and a probe
 *   that never yields a fingerprint ends without `run.started`.
 */

export type ObservationRead = {
  anchors: AnchorHit[];
  ocr: OcrHit[];
  ledger: StateLedger;
  ledgerDiff: LedgerDiff[];
};

/** Frame analysis owned by the observation layer (anchors, OCR, ledger update). */
export interface ObservationPort {
  read(args: {
    request: RunRequest;
    frame: Frame;
    ledger: StateLedger;
    signal: AbortSignal;
  }): Promise<ObservationRead>;
}

export type ReplayDecision = {
  action: AgentAction;
  source: 'workflow' | 'human';
  callId?: string;
};

/** Deterministic decision source for rerun/record runs; never calls a model. */
export interface ReplaySource {
  next(args: {
    runId: string;
    stepId: string;
    stepIndex: number;
    request: RunRequest;
  }): Promise<ReplayDecision | undefined>;
}

export type LoopDependencies = {
  ports: LoopPorts;
  model: ModelPort;
  device: DevicePort;
  observer: ObservationPort;
  /** 通用执行端口（TRD §5.13）；未注入时 host 动作在护栏被拒，不会静默成功。 */
  host?: HostPort;
  /** 通用执行层的允许根；未声明时文件动作 fail-closed。 */
  hostPolicy?: Pick<HostPolicy, 'allowedRoots'>;
  /** Read-only window query; defaults to `device.queryWindowState()`. */
  windowState?: WindowStateQuery;
  /** Runtime side-effect escalation (TRD §4.4); defaults to the action kind floor. */
  resolveSideEffect?: (action: AgentAction) => SideEffectLevel;
  /** Required for `rerun` and `record`; the loop never calls the model then. */
  replay?: ReplaySource;
};

export type LoopRunOptions = {
  signal: AbortSignal;
  runId?: string;
  modelTimeoutMs?: number;
  assertionTimeoutMs?: number;
  /** Pause after an input action before the verification capture. */
  settleMs?: number;
  /**
   * 后置帧等待「画面先变化、再稳定」的上限（Issue #30）。
   * 缺省 1000ms。设 0 表示退回动作后立即截图。
   */
  stableFrameTimeoutMs?: number;
  /** 稳定帧轮询间隔；缺省沿用设备默认。 */
  stableFramePollIntervalMs?: number;
  progressFields?: readonly string[];
  noProgressWindowSteps?: number;
  maxDispatchRetries?: number;
  trajectoryLimit?: number;
  systemPolicy?: string;
  skill?: SkillLayer;
};

export type LoopResult = {
  runId: string;
  terminal: TerminalState;
  reason?: string;
  errorCode?: ErrorCode;
  /** `act` invocations; parse retries inside the adapter are not separate calls. */
  modelCalls: number;
  steps: number;
  budget: BudgetSnapshot;
  ledger: StateLedger;
  pendingSideEffects: PendingSideEffect[];
};

type GuardCheck =
  | 'tool_whitelist'
  | 'path_fence'
  | 'command_policy'
  | 'coordinate_bounds'
  | 'dangerous_authorization'
  | 'budget'
  | 'window_state';

type GuardOutcome =
  | { kind: 'pass'; effectiveSideEffect: SideEffectLevel; point?: RelPoint }
  | {
      kind: 'reject';
      check: GuardCheck;
      code: ErrorCode;
      detail?: string;
      effectiveSideEffect: SideEffectLevel;
    }
  | { kind: 'authorize'; effectiveSideEffect: SideEffectLevel; point?: RelPoint };

type DispatchOutcome =
  | { kind: 'sent'; dispatchMs: number }
  | { kind: 'unknown'; dispatchMs: number }
  | { kind: 'failed'; code: ErrorCode; dispatchMs: number };

type TapResolution =
  | { kind: 'point'; point: RelPoint }
  | { kind: 'missing' }
  | { kind: 'out_of_bounds' };

let runSequence = 0;

function nowIso(clock: { now(): number }): string {
  return new Date(clock.now()).toISOString();
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((a, b) => a.localeCompare(b));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): ErrorCode | undefined {
  return error instanceof LingyiError ? error.code : undefined;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(abortError());
  signal.addEventListener('abort', onAbort, { once: true });
  const settle = (): void => signal.removeEventListener('abort', onAbort);
  promise.then(
    (value) => {
      settle();
      resolve(value);
    },
    (error: unknown) => {
      settle();
      reject(error);
    },
  );
  return raced;
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  code: ErrorCode,
  message: string,
): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
  let settled = false;
  const finishOnce = (): boolean => {
    if (settled) return false;
    settled = true;
    signal.removeEventListener('abort', onAbort);
    clearTimeout(timer);
    return true;
  };
  // Do not unref: the timer is what keeps the process alive while a call hangs.
  // With unref, a stalled model call lets Node exit instead of firing the timeout,
  // which is the opposite of what a timeout is for.
  const timer = setTimeout(() => {
    if (finishOnce()) reject(new LingyiError(code, message, { retryable: true }));
  }, timeoutMs);
  const onAbort = (): void => {
    if (finishOnce()) reject(abortError());
  };
  signal.addEventListener('abort', onAbort, { once: true });
  promise.then(
    (value) => {
      if (finishOnce()) resolve(value);
    },
    (error: unknown) => {
      if (finishOnce()) reject(error);
    },
  );
  return raced;
}

function emptyUsage(): Usage {
  return { inputTokens: null, outputTokens: null, imageCount: null, costUsd: null };
}

function emptyLedger(): StateLedger {
  return { schemaVersion: 1, entries: {}, pendingSideEffects: [] };
}

function transitionReason(from: RunState, trigger: RunTrigger): string {
  const rule = RUN_TRANSITIONS.find(
    (candidate) =>
      candidate.trigger === trigger &&
      (candidate.from === from ||
        (candidate.from === 'anyNonTerminal' &&
          !isTerminalState(from) &&
          !((candidate.except ?? []) as readonly RunState[]).includes(from))),
  );
  return rule?.reason ?? trigger;
}

const EXPLORATORY_TOOLS: ReadonlySet<ToolName> = new Set([
  'screenshot',
  'queryState',
  'fetchEvidence',
  'wait',
  'done',
]);

const SIDE_EFFECT_RANK: Record<SideEffectLevel, number> = {
  readOnly: 0,
  reversible: 1,
  irreversible: 2,
  dangerous: 3,
};

/**
 * 通用执行层的最低副作用等级（PRD §5.2、TRD §5.13）：shell 与写文件恒为
 * `dangerous`；读文件/列目录/读剪贴板恒为 `readOnly`。
 */
const HOST_ACTION_FLOOR: Record<string, SideEffectLevel> = {
  launchApp: 'reversible',
  shell: 'dangerous',
  readFile: 'readOnly',
  writeFile: 'dangerous',
  listDir: 'readOnly',
  osClick: 'reversible',
  osKey: 'reversible',
  clipboardRead: 'readOnly',
  clipboardWrite: 'reversible',
};

/**
 * 即使动作声明为 `reversible`，也必须逐次授权：启动程序与系统级输入默认需要
 * 用户确认（TRD §5.13）。当前版本没有「显式无人值守策略」配置，故一律要授权。
 */
const HOST_ALWAYS_AUTHORIZE: Record<string, true> = {
  launchApp: true,
  osClick: true,
  osKey: true,
};

function defaultSideEffect(action: AgentAction): SideEffectLevel {
  if (EXPLORATORY_TOOLS.has(action.kind)) return 'readOnly';
  // A tap or key always changes game state, so `readOnly` is never truthful.
  const floor: SideEffectLevel =
    HOST_ACTION_FLOOR[action.kind] ??
    (action.sideEffect === 'readOnly' ? 'reversible' : action.sideEffect);
  return SIDE_EFFECT_RANK[action.sideEffect] > SIDE_EFFECT_RANK[floor] ? action.sideEffect : floor;
}

function budgetDetail(exhaustedBy: BudgetExhaustedBy): string {
  switch (exhaustedBy) {
    case 'steps':
      return 'step_budget_exceeded';
    case 'tokens':
      return 'model_budget_exceeded';
    case 'duration':
      return 'duration_budget_exceeded';
    case 'cost':
      return 'cost_budget_exceeded';
  }
}

function matchesOcr(label: string, target: Extract<TargetAnchor, { strategy: 'ocr' }>): boolean {
  switch (target.mode) {
    case 'contains':
      return label.includes(target.text);
    case 'equals':
      return label === target.text;
    case 'regex':
      try {
        return new RegExp(target.text).test(label);
      } catch {
        return false;
      }
  }
}

function resolveTapPoint(target: TargetAnchor, anchors: readonly AnchorHit[]): TapResolution {
  let base: RelPoint;
  switch (target.strategy) {
    case 'normalized':
      base = { x: target.x, y: target.y };
      break;
    case 'fixed':
      base = { x: target.x, y: target.y };
      break;
    case 'template': {
      const hit = anchors.find(
        (anchor) => anchor.strategy === 'template' && anchor.label === target.templateId,
      );
      if (hit === undefined) return { kind: 'missing' };
      base = hit.point;
      break;
    }
    case 'ocr': {
      const hit = anchors.find(
        (anchor) => anchor.strategy === 'ocr' && matchesOcr(anchor.label, target),
      );
      if (hit === undefined) return { kind: 'missing' };
      base = hit.point;
      break;
    }
  }
  const offset = 'offset' in target ? target.offset : undefined;
  const x = base.x + (offset?.dx ?? 0);
  const y = base.y + (offset?.dy ?? 0);
  if (x < 0 || x > 1 || y < 0 || y > 1) return { kind: 'out_of_bounds' };
  return { kind: 'point', point: { x, y } };
}

function toRecordedTarget(target: TargetAnchor): RecordedTarget {
  switch (target.strategy) {
    case 'normalized':
      return { strategy: 'normalized', x: target.x, y: target.y };
    case 'fixed':
      return { strategy: 'normalized', x: target.x, y: target.y };
    case 'template':
      return { strategy: 'template', templateId: target.templateId, region: target.region };
    case 'ocr':
      return { strategy: 'ocr', text: target.text, region: target.region };
  }
}

function toRecordedAction(action: AgentAction, rejected: boolean): RecordedAction {
  const base: RecordedAction = {
    kind: action.kind,
    sideEffect: action.sideEffect,
    reason: action.reason,
  };
  // A rejected action may carry coordinates the contract forbids; keep the kind
  // and the reason, drop the payload rather than writing invalid evidence.
  if (rejected) return base;
  switch (action.kind) {
    case 'tap':
      return { ...base, target: toRecordedTarget(action.target) };
    case 'key':
      return { ...base, keys: action.keys };
    case 'wait':
      return { ...base, until: action.until };
    // 通用执行层（TRD §5.13）：不写进游戏 Trace 的 target/keys，用 reason 承载摘要。
    // 完整命令与路径由 HostPort 侧的审计记录承担，那里有专用字段。
    case 'launchApp':
    case 'shell':
    case 'readFile':
    case 'writeFile':
    case 'listDir':
    case 'osClick':
    case 'osKey':
    case 'clipboardRead':
    case 'clipboardWrite':
      return base;
    default:
      return base;
  }
}

function traceLedgerDiff(
  diffs: readonly LedgerDiff[],
): Record<string, { from: unknown; to: unknown }> | undefined {
  if (diffs.length === 0) return undefined;
  const record: Record<string, { from: unknown; to: unknown }> = {};
  for (const diff of diffs) record[diff.field] = { from: diff.before, to: diff.after };
  return record;
}

/** Returns a precise error for a structurally invalid action before Zod runs. */
function classifyInvalidAction(action: unknown): { code: ErrorCode; detail?: string } | undefined {
  if (action === null || typeof action !== 'object') return { code: ERROR.MODEL_PARSE_FAILED };
  const record = action as Record<string, unknown>;
  if (typeof record.kind !== 'string' || !(TOOL_NAMES as readonly string[]).includes(record.kind)) {
    return { code: ERROR.MODEL_TOOL_NOT_ALLOWED, detail: 'unknown_tool' };
  }
  if (record.kind === 'tap') {
    const target = record.target as Record<string, unknown> | undefined;
    if (target !== undefined && (target.strategy === 'normalized' || target.strategy === 'fixed')) {
      const { x, y } = target;
      if (typeof x === 'number' && typeof y === 'number' && (x < 0 || x > 1 || y < 0 || y > 1)) {
        return { code: ERROR.MODEL_ACTION_INVALID, detail: 'coordinate_out_of_bounds' };
      }
    }
  }
  return undefined;
}

export async function runLoop(
  deps: LoopDependencies,
  request: RunRequest,
  options: LoopRunOptions,
): Promise<LoopResult> {
  const { ports, device, model, observer } = deps;
  const { signal } = options;
  const clock = ports.clock;
  const timestamp = (): string => nowIso(clock);
  const runId = options.runId ?? `run-${clock.now().toString(36)}-${++runSequence}`;
  const modelTimeoutMs = options.modelTimeoutMs ?? 30_000;
  const assertionTimeoutMs = options.assertionTimeoutMs ?? 2_000;
  const settleMs = options.settleMs ?? 0;
  const stableFrameTimeoutMs = options.stableFrameTimeoutMs ?? 1_000;
  const maxDispatchRetries = options.maxDispatchRetries ?? 1;
  const trajectoryLimit = options.trajectoryLimit ?? 8;

  const meter = new BudgetMeter(request.budget, clock);
  const detector = new NoProgressDetector({
    ...(options.progressFields === undefined ? {} : { progressFields: options.progressFields }),
    ...(options.noProgressWindowSteps === undefined
      ? {}
      : { windowSteps: options.noProgressWindowSteps }),
  });

  let state: RunState = 'Idle';
  let stepId = '';
  let stepIndex = 0;
  let modelCalls = 0;
  let checkpointSeq = 0;
  let ledger = emptyLedger();
  let envDigest = '';
  let lastGoalPassed = false;
  let lastVerify: VerifyResult | undefined;
  let correction: string | undefined;
  let forcedStrategy = false;
  let verifyAttempt = 0;
  let fatalError: { code: ErrorCode; message: string } | undefined;
  const history: ObservationRecord[] = [];
  const trajectorySteps: TrajectoryStep[] = [];

  const emit = (event: RunEvent): void => {
    ports.events.emit(event);
  };

  const base = (): { runId: string; stepId: string; state: RunState; timestamp: string } => ({
    runId,
    stepId,
    state,
    timestamp: timestamp(),
  });

  // Read through a call: TypeScript keeps the narrowed literal type of a `let`
  // that is only reassigned inside `move()`, which would make the phase checks
  // below look unreachable.
  const currentState = (): RunState => state;

  const move = (trigger: RunTrigger, context?: TransitionContext, reason?: string): RunState => {
    const from = state;
    const to = nextState(from, trigger, context);
    state = to;
    emit({
      ...base(),
      type: 'run.state',
      from,
      to,
      reason: reason ?? transitionReason(from, trigger),
    });
    return to;
  };

  const finish = (terminal: TerminalState, reason?: string, errorCode?: ErrorCode): LoopResult => {
    emit({
      ...base(),
      type: 'run.ended',
      terminal,
      ...(reason === undefined ? {} : { reason }),
      ...(errorCode === undefined ? {} : { errorCode }),
    });
    return {
      runId,
      terminal,
      ...(reason === undefined ? {} : { reason }),
      ...(errorCode === undefined ? {} : { errorCode }),
      modelCalls,
      steps: stepIndex,
      budget: meter.snapshot(),
      ledger,
      pendingSideEffects: ledger.pendingSideEffects,
    };
  };

  const abortNow = (): LoopResult => {
    if (!isTerminalState(state)) move('cancel');
    return finish('Aborted', 'cancelled');
  };

  const evaluate = async (
    assertions: readonly Assertion[],
    frame: Frame,
  ): Promise<{ passed: boolean; results: AssertionResult[] }> => {
    const evaluation = await raceAbort(
      ports.assertions.evaluate({
        assertions: [...assertions],
        frame,
        timeoutMs: assertionTimeoutMs,
        signal,
      }),
      signal,
    );
    return { passed: evaluation.passed, results: evaluation.results };
  };

  const writeCheckpoint = async (
    workflowStepId: string,
    attempt: number,
    traceSeq: number,
  ): Promise<void> => {
    const checkpoint: RunCheckpoint = {
      runId,
      seq: checkpointSeq,
      mode: request.mode,
      schemaVersion: 1,
      ...(request.workflowRef === undefined ? {} : { workflowRef: request.workflowRef }),
      workflowState: {
        stepId: workflowStepId,
        attempt,
        counters: { rounds: stepIndex, modelCalls },
      },
      ledger,
      pendingSideEffects: ledger.pendingSideEffects,
      budget: meter.snapshot(),
      envFingerprint: envDigest,
      traceSeq,
      createdAt: timestamp(),
    };
    await raceAbort(ports.checkpoints.write(checkpoint), signal);
    emit({
      ...base(),
      type: 'checkpoint.written',
      seq: checkpointSeq,
      ledgerHash: sha256(stableStringify(ledger)),
      budget: meter.snapshot(),
    });
    checkpointSeq += 1;
  };

  const traceModelCall = async (callId: string, usage: Usage): Promise<void> => {
    await raceAbort(
      ports.trace.appendModelCall({
        callId,
        purpose: 'act',
        usage: {
          // Trace's record cannot express "unknown"; 0 is the only representable
          // value, and the event's usage keeps the nulls.
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
        },
        ...(usage.costUsd === null ? {} : { cost: usage.costUsd }),
        at: timestamp(),
      }),
      signal,
    );
  };

  const inputOptions = (probe: ProbeOutcome): InputOptions => ({
    mode: probe.inputMode,
    signal,
    ...(request.foregroundConsent === undefined
      ? {}
      : { foregroundConsent: request.foregroundConsent }),
  });

  // 通用执行层没有帧可看，模型只能从轨迹摘要里拿回命令输出与文件内容。
  // 摘要走既有的 TrajectoryStep.brief 通道，不新增契约字段。
  let lastHostSummary: string | undefined;

  const dispatchHost = async (action: AgentAction): Promise<void> => {
    const host = deps.host;
    if (host === undefined) {
      throw new LingyiError(ERROR.DEVICE_INPUT_UNAVAILABLE, 'host port is not wired');
    }
    switch (action.kind) {
      case 'launchApp': {
        const result = await raceAbort(
          host.launch({
            executable: action.executable,
            ...(action.args === undefined ? {} : { args: action.args }),
            ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
          }),
          signal,
        );
        lastHostSummary = `launched ${result.executable} pid=${result.pid ?? 'unknown'}`;
        return;
      }
      case 'shell': {
        const result = await raceAbort(
          host.runShell({
            command: action.command,
            ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
            ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
          }),
          signal,
        );
        const flags = [
          result.timedOut ? 'timeout' : undefined,
          result.truncated ? 'truncated' : undefined,
        ].filter((value) => value !== undefined);
        lastHostSummary = `exit=${result.exitCode ?? 'killed'}${flags.length === 0 ? '' : ` (${flags.join(', ')})`} stdout=${truncateText(result.stdout, 400)} stderr=${truncateText(result.stderr, 200)}`;
        return;
      }
      case 'readFile': {
        const result = await raceAbort(
          host.readFile({
            path: action.path,
            ...(action.maxBytes === undefined ? {} : { maxBytes: action.maxBytes }),
          }),
          signal,
        );
        lastHostSummary = `read ${result.bytes}B${result.truncated ? ' (truncated)' : ''}: ${truncateText(result.content, 800)}`;
        return;
      }
      case 'writeFile': {
        await raceAbort(
          host.writeFile({
            path: action.path,
            content: action.content,
            ...(action.encoding === undefined ? {} : { encoding: action.encoding }),
          }),
          signal,
        );
        lastHostSummary = `wrote ${action.path}`;
        return;
      }
      case 'listDir': {
        const result = await raceAbort(
          host.listDir({
            path: action.path,
            ...(action.maxEntries === undefined ? {} : { maxEntries: action.maxEntries }),
          }),
          signal,
        );
        const names = result.entries.map((entry) => `${entry.kind}:${entry.name}`).join(', ');
        lastHostSummary = `${result.entries.length} entries${result.truncated ? ' (truncated)' : ''}: ${truncateText(names, 800)}`;
        return;
      }
      case 'osClick': {
        await raceAbort(
          host.osClick({
            x: action.x,
            y: action.y,
            ...(action.button === undefined ? {} : { button: action.button }),
          }),
          signal,
        );
        lastHostSummary = `clicked ${action.x},${action.y}`;
        return;
      }
      case 'osKey': {
        await raceAbort(host.osKey({ keys: action.keys }), signal);
        lastHostSummary = `keys=${action.keys.join('+')}`;
        return;
      }
      case 'clipboardRead': {
        const text = await raceAbort(host.clipboardRead(), signal);
        lastHostSummary = `clipboard ${text.length} chars: ${truncateText(text, 400)}`;
        return;
      }
      case 'clipboardWrite': {
        await raceAbort(host.clipboardWrite({ text: action.text }), signal);
        lastHostSummary = `clipboard written ${action.text.length} chars`;
        return;
      }
      default:
        return;
    }
  };

  const dispatchOnce = async (
    action: AgentAction,
    point: RelPoint | undefined,
    probe: ProbeOutcome,
  ): Promise<InputDispatchResult> => {
    if (HOST_ACTION_FLOOR[action.kind] !== undefined) {
      await dispatchHost(action);
      return {
        mode: probe.inputMode,
        dispatched: true,
        outcome: 'sent',
        at: timestamp(),
        dispatchMs: 0,
      };
    }
    switch (action.kind) {
      case 'tap': {
        if (point === undefined) {
          throw new LingyiError(ERROR.MODEL_ACTION_INVALID, 'tap has no resolved point', {
            detail: 'anchor_not_found',
          });
        }
        return raceAbort(device.click(point, inputOptions(probe)), signal);
      }
      case 'key':
        return raceAbort(device.key(action.keys, inputOptions(probe)), signal);
      case 'wait': {
        const timeoutMs = action.timeoutMs ?? 1_000;
        await raceAbort(device.wait(timeoutMs, signal), signal);
        return {
          mode: probe.inputMode,
          dispatched: false,
          outcome: 'sent',
          at: timestamp(),
          dispatchMs: timeoutMs,
        };
      }
      case 'screenshot': {
        const shot = await raceAbort(device.screenshot({ signal }), signal);
        await raceAbort(ports.frames.put(shot), signal);
        return {
          mode: probe.inputMode,
          dispatched: false,
          outcome: 'sent',
          at: timestamp(),
          dispatchMs: 0,
        };
      }
      default:
        return {
          mode: probe.inputMode,
          dispatched: false,
          outcome: 'sent',
          at: timestamp(),
          dispatchMs: 0,
        };
    }
  };

  const dispatchAction = async (
    action: AgentAction,
    point: RelPoint | undefined,
    probe: ProbeOutcome,
  ): Promise<DispatchOutcome> => {
    let attempts = 0;
    for (;;) {
      const started = clock.now();
      let result: InputDispatchResult;
      try {
        result = await dispatchOnce(action, point, probe);
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        return {
          kind: 'failed',
          code: codeOf(error) ?? ERROR.DEVICE_INPUT_UNAVAILABLE,
          dispatchMs: Math.max(0, clock.now() - started),
        };
      }
      const dispatchMs = Math.max(result.dispatchMs, clock.now() - started);
      if (result.outcome === 'sent') return { kind: 'sent', dispatchMs };
      if (result.outcome === 'unknown') return { kind: 'unknown', dispatchMs };
      if (attempts >= maxDispatchRetries) {
        return {
          kind: 'failed',
          code: result.errorCode ?? ERROR.DEVICE_INPUT_UNAVAILABLE,
          dispatchMs,
        };
      }
      attempts += 1;
      move('dispatch_retry');
    }
  };

  const evaluateGuard = async (
    action: AgentAction,
    anchors: readonly AnchorHit[],
    probe: ProbeOutcome,
  ): Promise<GuardOutcome> => {
    const effectiveSideEffect = deps.resolveSideEffect?.(action) ?? defaultSideEffect(action);
    const isHostAction = HOST_ACTION_FLOOR[action.kind] !== undefined;
    if (!(TOOL_NAMES as readonly string[]).includes(action.kind)) {
      return {
        kind: 'reject',
        check: 'tool_whitelist',
        code: ERROR.MODEL_TOOL_NOT_ALLOWED,
        detail: 'unknown_tool',
        effectiveSideEffect,
      };
    }
    // A host action without a wired HostPort would otherwise be "dispatched" and
    // silently do nothing; treat the tool as unavailable for this run.
    if (isHostAction && deps.host === undefined) {
      return {
        kind: 'reject',
        check: 'tool_whitelist',
        code: ERROR.MODEL_TOOL_NOT_ALLOWED,
        detail: 'unknown_tool',
        effectiveSideEffect,
      };
    }
    // 通用执行层预检（TRD §5.13）：只读词法检查，不执行命令、不碰文件系统。
    if (action.kind === 'shell') {
      const refusal = checkShellCommand(action.command);
      if (refusal !== undefined) {
        return {
          kind: 'reject',
          check: refusal.check,
          code: refusal.code,
          detail: refusal.detail,
          effectiveSideEffect,
        };
      }
    } else if (
      action.kind === 'readFile' ||
      action.kind === 'writeFile' ||
      action.kind === 'listDir'
    ) {
      const refusal = checkPathFence(action.path, deps.hostPolicy?.allowedRoots);
      if (refusal !== undefined) {
        return {
          kind: 'reject',
          check: refusal.check,
          code: refusal.code,
          detail: refusal.detail,
          effectiveSideEffect,
        };
      }
    }

    let point: RelPoint | undefined;
    if (action.kind === 'tap') {
      const resolved = resolveTapPoint(action.target, anchors);
      if (resolved.kind === 'missing') {
        return {
          kind: 'reject',
          check: 'coordinate_bounds',
          code: ERROR.MODEL_ACTION_INVALID,
          detail: 'anchor_not_found',
          effectiveSideEffect,
        };
      }
      if (resolved.kind === 'out_of_bounds') {
        return {
          kind: 'reject',
          check: 'coordinate_bounds',
          code: ERROR.MODEL_ACTION_INVALID,
          detail: 'coordinate_out_of_bounds',
          effectiveSideEffect,
        };
      }
      point = resolved.point;
    }

    const exhaustedBy = meter.exhausted();
    if (exhaustedBy !== undefined) {
      return {
        kind: 'reject',
        check: 'budget',
        code: ERROR.BUDGET_EXCEEDED,
        detail: budgetDetail(exhaustedBy),
        effectiveSideEffect,
      };
    }

    // 通用执行动作作用于整台电脑，不依赖已绑定窗口：即使游戏还没打开，
    // `launchApp` 也必须能通过护栏，否则「自己启动游戏」永远做不到。
    if (!isHostAction) {
      const windowQuery: WindowStateQuery =
        deps.windowState ?? ((): Promise<WindowState> => device.queryWindowState());
      const window = await raceAbort(windowQuery(), signal);
      if (!window.windowExists || window.minimized) {
        return {
          kind: 'reject',
          check: 'window_state',
          code: ERROR.DEVICE_WINDOW_LOST,
          detail: 'window_lost',
          effectiveSideEffect,
        };
      }
      if (
        window.clientArea.width !== probe.clientArea.width ||
        window.clientArea.height !== probe.clientArea.height
      ) {
        return {
          kind: 'reject',
          check: 'window_state',
          code: ERROR.ENVIRONMENT_UNSUPPORTED,
          detail: 'window_mode_mismatch',
          effectiveSideEffect,
        };
      }
    }

    // Authorization is a pause, not a failed check; only ask once the step is
    // otherwise executable so a spent budget never opens a confirmation card.
    const mustAuthorize =
      effectiveSideEffect === 'dangerous' ||
      effectiveSideEffect === 'irreversible' ||
      HOST_ALWAYS_AUTHORIZE[action.kind] === true;
    if (mustAuthorize) {
      return {
        kind: 'authorize',
        effectiveSideEffect,
        ...(point === undefined ? {} : { point }),
      };
    }
    return {
      kind: 'pass',
      effectiveSideEffect,
      ...(point === undefined ? {} : { point }),
    };
  };

  // ---------------------------------------------------------------- probing

  let probe: ProbeOutcome;
  try {
    probe = await raceAbort(ports.probe.run({ request, signal }), signal);
  } catch (error) {
    if (isAbort(error, signal)) return abortNow();
    move('start');
    move('probe_failed', undefined, messageOf(error));
    return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.ENVIRONMENT_UNSUPPORTED);
  }

  move('start');
  envDigest = sha256(stableStringify(probe.envFingerprint));
  emit({
    ...base(),
    type: 'run.started',
    mode: request.mode,
    ...(request.workflowRef === undefined ? {} : { workflowRef: request.workflowRef }),
    ...(request.modelProfileId === undefined ? {} : { modelProfileId: request.modelProfileId }),
    budgetPolicy: request.budget,
    envFingerprint: probe.envFingerprint,
  });
  emit({
    ...base(),
    type: 'probe.completed',
    inputMode: probe.inputMode,
    captureMode: probe.captureMode,
    cacheHit: probe.cacheHit,
    evidenceRefs: probe.evidenceRefs,
  });
  try {
    await writeCheckpoint('run-start', 0, 0);
  } catch (error) {
    if (isAbort(error, signal)) return abortNow();
    move('probe_failed', undefined, messageOf(error));
    return finish('Failed', messageOf(error), ERROR.STORE_ATOMIC_WRITE_FAILED);
  }
  move('probe_succeeded');

  // -------------------------------------------------------------- round loop

  for (;;) {
    if (signal.aborted) return abortNow();

    stepIndex += 1;
    stepId = `step-${String(stepIndex).padStart(3, '0')}`;
    const roundStartedAt = timestamp();
    const roundStartMs = clock.now();

    // 1. Observing
    let frame: Frame;
    let frameRef: FrameRef;
    let read: ObservationRead;
    let goalEvaluation: { passed: boolean; results: AssertionResult[] };
    try {
      frame = await raceAbort(device.screenshot({ signal }), signal);
      frameRef = await raceAbort(ports.frames.put(frame), signal);
      read = await raceAbort(observer.read({ request, frame, ledger, signal }), signal);
      goalEvaluation = await evaluate(request.goalAssertions, frame);
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      move('observation_completed', undefined, `observation failed: ${messageOf(error)}`);
      move('decision_parse_failed', undefined, messageOf(error));
      return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.DEVICE_CAPTURE_FAILED);
    }
    ledger = { ...read.ledger, pendingSideEffects: [...ledger.pendingSideEffects] };
    lastGoalPassed = goalEvaluation.passed;
    history.push({
      stepId,
      frame: frameRef,
      anchors: read.anchors,
      ocr: read.ocr,
      assertions: goalEvaluation.results,
      ledgerDiff: read.ledgerDiff,
    });
    emit({
      ...base(),
      type: 'observe.completed',
      frameRef,
      assertions: goalEvaluation.results,
      ledgerDiff: read.ledgerDiff,
    });
    move('observation_completed');

    // 2. Deciding
    let action: AgentAction;
    let decisionSource: 'model' | 'workflow' | 'human';
    let decisionCallId: string | undefined;
    let acted = false;
    let rejectedByGuard = false;

    const exhaustedBeforeDecision = meter.exhausted();
    if (exhaustedBeforeDecision !== undefined) {
      // No model call after the budget is spent. The synthetic read-only action
      // still travels the registered edges so the run ends as BudgetExhausted.
      action = {
        kind: 'done',
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: `budget exhausted: ${exhaustedBeforeDecision}`,
      };
      decisionSource = 'human';
      move('decision_ready', undefined, `budget exhausted before deciding`);
    } else if (request.mode !== 'explore') {
      const replay = deps.replay;
      if (replay === undefined) {
        move('decision_parse_failed', undefined, 'replay source missing');
        return finish('Failed', 'replay source missing', ERROR.TRACE_INSUFFICIENT);
      }
      let decision: ReplayDecision | undefined;
      try {
        decision = await raceAbort(replay.next({ runId, stepId, stepIndex, request }), signal);
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        move('decision_parse_failed', undefined, messageOf(error));
        return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.TRACE_INSUFFICIENT);
      }
      if (decision === undefined) {
        move('decision_parse_failed', undefined, 'replay has no action for this step');
        return finish('Failed', 'replay has no action for this step', ERROR.TRACE_INSUFFICIENT);
      }
      const invalid = classifyInvalidAction(decision.action);
      if (invalid !== undefined) {
        move('decision_parse_failed', undefined, invalid.code);
        return finish('Failed', 'replay action is invalid', invalid.code);
      }
      const parsed = agentActionSchema.safeParse(decision.action);
      if (!parsed.success) {
        move('decision_parse_failed', undefined, 'replay action is unparseable');
        return finish('Failed', 'replay action is unparseable', ERROR.MODEL_PARSE_FAILED);
      }
      action = parsed.data;
      decisionSource = decision.source;
      decisionCallId = decision.callId;
      emit({
        ...base(),
        type: 'decision.ready',
        source: decisionSource,
        action,
        ...(decisionCallId === undefined ? {} : { callId: decisionCallId }),
      });
      move('decision_ready');
    } else {
      const constraints: ConstraintsLayer = {
        systemPolicy:
          options.systemPolicy ?? 'Execute only structured actions that pass every guard check.',
        dangerousElements: [],
        tools: [...TOOL_NAMES],
        budget: request.budget,
        budgetRemaining: meter.remaining(),
      };
      const goal: GoalLayer = {
        goalText: request.goal.text,
        taskGoalType: request.goal.taskGoalType ?? request.mode,
        goalAssertions: request.goalAssertions,
        authorizations: request.authorizationRefs,
      };
      let assembled: ContextResult;
      try {
        assembled = assembleDecisionPackage({
          budget: {
            contextWindowTokens: model.profile.capabilities.contextWindowTokens,
            maxOutputTokens: model.profile.capabilities.maxOutputTokens,
          },
          constraints,
          goal,
          skill: options.skill ?? { sections: [] },
          ledger,
          latest: {
            frame: frameRef,
            anchors: read.anchors,
            ocr: read.ocr,
            assertions: goalEvaluation.results,
            capturedAt: frame.capturedAt,
          },
          history,
          trajectory: { steps: trajectorySteps.slice(-trajectoryLimit), summaries: [] },
        });
      } catch (error) {
        move('decision_parse_failed', undefined, messageOf(error));
        return finish(
          'Failed',
          messageOf(error),
          codeOf(error) ?? ERROR.MODEL_CAPABILITY_UNSUPPORTED,
        );
      }
      emit({
        ...base(),
        type: 'context.assembled',
        layerTokens: assembled.report.layerTokens,
        totalTokens: assembled.report.totalTokens,
        compressed: assembled.report.compressed,
        degraded: assembled.report.degraded,
      });

      const callStarted = clock.now();
      const callId = `call-${stepId}`;
      modelCalls += 1;
      let output: ActOutput;
      try {
        output = await raceWithTimeout(
          model.act(
            {
              package: assembled.package,
              tools: [...TOOL_NAMES],
              budgetRemaining: meter.remaining(),
              ...(lastVerify === undefined ? {} : { lastResult: lastVerify }),
            },
            { signal, timeoutMs: modelTimeoutMs, parseRetries: 1 },
          ),
          modelTimeoutMs,
          signal,
          ERROR.MODEL_TIMEOUT,
          `model call exceeded ${modelTimeoutMs}ms`,
        );
      } catch (error) {
        const aborted = isAbort(error, signal);
        emit({
          ...base(),
          type: 'model.called',
          purpose: 'act',
          callId,
          latencyMs: Math.max(0, clock.now() - callStarted),
          usage: emptyUsage(),
          outcome: aborted ? 'aborted' : modelFailureOutcome(error),
        });
        if (aborted) return abortNow();
        move('decision_parse_failed', undefined, messageOf(error));
        return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.MODEL_REQUEST_FAILED);
      }

      // A correction applies to exactly one decision (TRD §4.3 applyAt).
      correction = undefined;
      meter.recordUsage(output.usage);
      try {
        await traceModelCall(output.callId, output.usage);
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        move('decision_parse_failed', undefined, messageOf(error));
        return finish('Failed', messageOf(error), ERROR.STORE_ATOMIC_WRITE_FAILED);
      }

      const invalid = classifyInvalidAction(output.action);
      let parsedAction: AgentAction | undefined;
      if (invalid === undefined) {
        const parsed = agentActionSchema.safeParse(output.action);
        if (parsed.success) parsedAction = parsed.data;
      }
      emit({
        ...base(),
        type: 'model.called',
        purpose: 'act',
        callId: output.callId,
        latencyMs: Math.max(0, clock.now() - callStarted),
        usage: output.usage,
        outcome: parsedAction === undefined ? 'parse_failed' : 'ok',
      });
      if (parsedAction === undefined) {
        const failure = invalid ?? { code: ERROR.MODEL_PARSE_FAILED };
        move('decision_parse_failed', undefined, failure.code);
        return finish('Failed', 'model action is invalid', failure.code);
      }

      action = parsedAction;
      decisionSource = 'model';
      decisionCallId = output.callId;
      emit({
        ...base(),
        type: 'decision.ready',
        source: decisionSource,
        action,
        callId: output.callId,
        usage: output.usage,
      });
      move('decision_ready');
    }

    // 3. Guarding
    let guardOutcome: GuardOutcome;
    try {
      guardOutcome = await evaluateGuard(action, read.anchors, probe);
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      // A guard that cannot read the window is a lost window, not a crash; the
      // round still commits through Verifying before the run stops.
      fatalError ??= {
        code: codeOf(error) ?? ERROR.DEVICE_WINDOW_LOST,
        message: messageOf(error),
      };
      guardOutcome = {
        kind: 'reject',
        check: 'window_state',
        code: codeOf(error) ?? ERROR.DEVICE_WINDOW_LOST,
        detail: 'window_lost',
        effectiveSideEffect: defaultSideEffect(action),
      };
    }

    const effectiveSideEffect = guardOutcome.effectiveSideEffect;
    const point = guardOutcome.kind === 'reject' ? undefined : guardOutcome.point;
    if (guardOutcome.kind === 'reject') {
      rejectedByGuard = true;
      emit({
        ...base(),
        type: 'guard.rejected',
        check: guardOutcome.check,
        code: guardOutcome.code,
        ...(guardOutcome.detail === undefined ? {} : { detail: guardOutcome.detail }),
      });
      move('guard_rejected');
    } else if (guardOutcome.kind === 'authorize') {
      const actionDigest = sha256(stableStringify(action));
      move('authorization_required');
      let granted = false;
      let authId = `auth-${stepId}`;
      try {
        const decision = await raceAbort(
          ports.authorization.request({
            runId,
            stepId,
            actionDigest,
            sideEffect: guardOutcome.effectiveSideEffect,
          }),
          signal,
        );
        authId = decision.authId;
        granted = decision.granted;
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        fatalError ??= {
          code: codeOf(error) ?? ERROR.AUTHORIZATION_REQUIRED,
          message: messageOf(error),
        };
      }
      emit({
        ...base(),
        type: 'authorization.required',
        authId,
        actionDigest,
        sideEffect: guardOutcome.effectiveSideEffect,
        ...(request.workflowRef === undefined
          ? {}
          : { workflowVersion: request.workflowRef.version }),
      });
      if (granted) {
        move('authorization_granted');
        // The window can change while the card is open; re-check before input.
        // Host actions do not target the bound window, so nothing to re-check.
        if (HOST_ACTION_FLOOR[action.kind] === undefined) {
          const window = await raceAbort(device.queryWindowState(), signal);
          if (!window.windowExists || window.minimized) {
            move('dispatch_failed', undefined, 'window lost after authorization');
            return finish('Failed', 'window lost after authorization', ERROR.DEVICE_WINDOW_LOST);
          }
        }
      } else {
        rejectedByGuard = true;
        emit({
          ...base(),
          type: 'guard.rejected',
          check: 'dangerous_authorization',
          code: ERROR.AUTHORIZATION_REQUIRED,
          detail: 'dangerous_step_unconfirmed',
        });
        move('authorization_refused');
      }
    } else {
      move('guard_passed');
    }

    // 4. Acting
    let afterFrameRef: FrameRef | undefined;
    let status: 'success' | 'failed' = rejectedByGuard ? 'failed' : 'success';
    if (currentState() === 'Acting') {
      let dispatch: DispatchOutcome;
      lastHostSummary = undefined;
      try {
        dispatch = await dispatchAction(action, point, probe);
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        move('dispatch_failed', undefined, messageOf(error));
        return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.DEVICE_INPUT_UNAVAILABLE);
      }
      emit({
        ...base(),
        type: 'action.dispatched',
        inputMode: probe.inputMode,
        sideEffect: effectiveSideEffect,
        dispatchMs: dispatch.dispatchMs,
      });
      if (dispatch.kind === 'failed') {
        status = 'failed';
        move('dispatch_failed', undefined, `dispatch failed: ${dispatch.code}`);
        return finish('Failed', `dispatch failed: ${dispatch.code}`, dispatch.code);
      }
      if (dispatch.kind === 'unknown') {
        if (effectiveSideEffect === 'irreversible' || effectiveSideEffect === 'dangerous') {
          const pending: PendingSideEffect = {
            stepId,
            actionDigest: sha256(stableStringify(action)),
            sideEffect: effectiveSideEffect,
            status: 'unknown',
            confirmation: 'pending',
            recordedAt: timestamp(),
          };
          ledger = { ...ledger, pendingSideEffects: [...ledger.pendingSideEffects, pending] };
          move('cancel');
          return finish(
            'Aborted',
            'side effect outcome unknown; confirmation required',
            ERROR.DEVICE_TIMEOUT,
          );
        }
      }
      acted = true;
      move('action_dispatched');
    } else if (rejectedByGuard) {
      status = 'failed';
    }

    // 5. Verifying
    let verifyFrame: Frame | undefined;
    let frameStability: FrameStability | undefined;
    let verify: VerifyResult;
    if (currentState() === 'Verifying' && acted) {
      try {
        if (action.kind === 'tap' || action.kind === 'key' || action.kind === 'wait') {
          if (settleMs > 0) await raceAbort(device.wait(settleMs, signal), signal);
          // 动作后立即截图会拍到重绘中的旧帧（红箭头问题的根源）。
          // 等画面先变化、再连续两帧相同才当作后置帧；超时则用最后一帧并留痕。
          if (stableFrameTimeoutMs > 0) {
            const settled = await raceAbort(
              device.screenshotStable({
                timeoutMs: stableFrameTimeoutMs,
                signal,
                ...(options.stableFramePollIntervalMs !== undefined
                  ? { pollIntervalMs: options.stableFramePollIntervalMs }
                  : {}),
              }),
              signal,
            );
            // 帧存储只接受纯 Frame（严格校验），稳定判定单独走 verify.frameStability。
            const { stable, observedChange, polls, elapsedMs, ...plainFrame } = settled;
            verifyFrame = plainFrame;
            frameStability = { stable, observedChange, polls, elapsedMs };
          } else {
            verifyFrame = await raceAbort(device.screenshot({ signal }), signal);
          }
          afterFrameRef = await raceAbort(ports.frames.put(verifyFrame), signal);
        } else {
          verifyFrame = frame;
        }
        const assertionsToCheck =
          action.kind === 'done'
            ? request.goalAssertions
            : // 通用执行层的 expectedPost 可选；缺省视为无断言要验。
              (action.expectedPost ?? []);
        const evaluation = await evaluate(assertionsToCheck, verifyFrame);
        verify = {
          passed: evaluation.passed,
          assertions: evaluation.results,
          attempt: verifyAttempt,
          ...(frameStability === undefined ? {} : { frameStability }),
        };
        if (!evaluation.passed) status = 'failed';
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        fatalError ??= {
          code: codeOf(error) ?? ERROR.WORKFLOW_ASSERTION_FAILED,
          message: messageOf(error),
        };
        verify = { passed: false, assertions: [], attempt: verifyAttempt };
        status = 'failed';
      }
    } else {
      verify = { passed: false, assertions: [], attempt: verifyAttempt };
    }
    verifyAttempt += 1;
    if (correction !== undefined) verify = { ...verify, correction };
    lastVerify = verify;
    emit({
      ...base(),
      type: 'verify.completed',
      passed: verify.passed,
      assertions: verify.assertions,
      attempt: verify.attempt,
      ...(verify.frameStability === undefined ? {} : { frameStability: verify.frameStability }),
    });

    // 6. Record: trace, checkpoint, budget
    meter.recordStep();
    let traceSeq = ports.trace.seq + 1;
    try {
      traceSeq = await raceAbort(
        ports.trace.appendStep({
          seq: traceSeq,
          startedAt: roundStartedAt,
          durationMs: Math.max(0, clock.now() - roundStartMs),
          beforeFrame: frameRef,
          ...(afterFrameRef === undefined ? {} : { afterFrame: afterFrameRef }),
          action: toRecordedAction(action, rejectedByGuard),
          assertionResults: verify.assertions,
          ...(traceLedgerDiff(read.ledgerDiff) === undefined
            ? {}
            : { ledgerDiff: traceLedgerDiff(read.ledgerDiff) }),
          status,
        }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      fatalError ??= { code: ERROR.STORE_ATOMIC_WRITE_FAILED, message: messageOf(error) };
    }
    try {
      await writeCheckpoint(stepId, verify.attempt, traceSeq);
    } catch (error) {
      if (isAbort(error, signal)) return abortNow();
      fatalError ??= { code: ERROR.STORE_ATOMIC_WRITE_FAILED, message: messageOf(error) };
    }
    const budget = meter.snapshot();
    emit({
      ...base(),
      type: 'budget.updated',
      stepsUsed: budget.stepsUsed,
      durationMs: budget.durationMs,
      tokensUsed: budget.tokensUsed,
      costUsed: budget.costUsed,
    });
    trajectorySteps.push({
      stepId,
      seq: traceSeq,
      actionKind: action.kind,
      result: status,
      brief: truncateText(
        lastHostSummary === undefined
          ? `${action.kind}: ${action.reason}`
          : `${action.kind}: ${lastHostSummary}`,
        200,
      ),
      evidence: [{ stepId, seq: traceSeq }],
    });

    // 7. Terminate check: goal, budget, no-progress, then next round.
    if (fatalError !== undefined) {
      move('unrecoverable', undefined, fatalError.message);
      return finish('Failed', fatalError.message, fatalError.code);
    }

    let goalPassed = false;
    if (acted && action.kind === 'done') {
      goalPassed = verify.passed;
    } else if (verifyFrame !== undefined) {
      try {
        goalPassed = (await evaluate(request.goalAssertions, verifyFrame)).passed;
      } catch (error) {
        if (isAbort(error, signal)) return abortNow();
        move('unrecoverable', undefined, messageOf(error));
        return finish('Failed', messageOf(error), codeOf(error) ?? ERROR.WORKFLOW_ASSERTION_FAILED);
      }
    } else {
      goalPassed = lastGoalPassed;
    }
    if (goalPassed) {
      move('goal_asserted');
      return finish('Done');
    }

    const exhaustedBy = meter.exhausted();
    if (exhaustedBy !== undefined) {
      move('budget_exhausted');
      return finish('BudgetExhausted', `budget exhausted: ${exhaustedBy}`, ERROR.BUDGET_EXCEEDED);
    }

    const verdict = detector.observe(
      {
        stepId,
        actionKind: action.kind,
        actionDigest: sha256(stableStringify(action)),
        ledgerDiff: read.ledgerDiff,
        counts: acted && action.kind !== 'wait',
      },
      ledger,
    );
    if (verdict.detected) {
      emit({
        ...base(),
        type: 'no_progress.detected',
        windowStepCount: verdict.windowStepCount,
        progressFieldsSnapshot: verdict.progressFieldsSnapshot,
        repeatedActionCount: verdict.repeatedActionCount,
      });
      if (request.mode !== 'explore' || forcedStrategy) {
        move('no_progress');
        return finish('Failed', `no progress: ${verdict.reason}`, ERROR.WORKFLOW_ASSERTION_FAILED);
      }
      forcedStrategy = true;
      detector.reset();
      correction = `No progress detected (${verdict.reason}); change strategy and do not repeat the same action.`;
      // The next decision sees it as `lastResult.correction` (TRD §4.3).
      if (lastVerify !== undefined) lastVerify = { ...lastVerify, correction };
    }

    if (verify.passed) move('verification_passed');
    else move('verification_failed');
  }
}

function modelFailureOutcome(
  error: unknown,
): 'parse_failed' | 'timeout' | 'request_failed' | 'auth_failed' | 'capability_unsupported' {
  if (!(error instanceof LingyiError)) return 'request_failed';
  switch (error.code) {
    case ERROR.MODEL_PARSE_FAILED:
      return 'parse_failed';
    case ERROR.MODEL_TIMEOUT:
      return 'timeout';
    case ERROR.MODEL_AUTH_FAILED:
      return 'auth_failed';
    case ERROR.MODEL_CAPABILITY_UNSUPPORTED:
      return 'capability_unsupported';
    default:
      return 'request_failed';
  }
}
