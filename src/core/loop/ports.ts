import type { EvidenceRef, FrameRef, Region, SideEffectLevel } from '../../contracts/common.js';
import type {
  CaptureMode,
  ClientArea,
  EnvFingerprint,
  Frame,
  InputMode,
  ProbeRecoveryResult,
  WindowState,
} from '../../contracts/device.js';
import type { ToolArtifactRef } from '../../contracts/model.js';
import type { RunCheckpoint, RunEvent, RunRequest, WorkspaceContext } from '../../contracts/run.js';
import type { ModelCallRecord, TraceStep } from '../../contracts/trace.js';
import type { Assertion, AssertionResult } from '../../contracts/workflow.js';

/**
 * Ports the Agent Loop drives (TRD §4.1). Each one is owned by another layer and
 * injected by the composition root, so the loop itself never touches the device
 * host, a model SDK or the filesystem — and tests run with fakes only.
 */

/** Injected clock (TRD §2.8): business code never reads the system time directly. */
export interface Clock {
  now(): number;
}

/** Consumers of the 16 run events (GUI, CLI, Trace, report). */
export interface EventSink {
  emit(event: RunEvent): void;
}

/** Content-addressed frame store; the loop only keeps `FrameRef`s (TRD §9.1). */
export interface FrameStore {
  put(frame: Frame): Promise<FrameRef>;
}

/** Append-only Trace writer (TRD §3.6, §5.5). */
export interface TraceSink {
  /** Last committed trace sequence number; 0 before the first step. */
  readonly seq: number;
  /** Append one step and return its `seq` (contiguous from 1). */
  appendStep(step: TraceStep): Promise<number>;
  appendModelCall(record: ModelCallRecord): Promise<void>;
}

/** Atomic checkpoint writer (TRD §4.6, §9.3). */
export interface CheckpointStore {
  write(checkpoint: RunCheckpoint): Promise<void>;
}

/** Full tool-output store; the model gets a bounded excerpt plus this reference. */
export interface ArtifactStore {
  put(args: {
    runId: string;
    stepId: string;
    name: string;
    content: string;
  }): Promise<ToolArtifactRef>;
}

/** Assertion evaluation (TRD §4.5, §5.2); owned by the assertion engine. */
export interface AssertionEvaluator {
  evaluate(args: {
    assertions: Assertion[];
    frame: Frame;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<AssertionEvaluation>;
}

export type AssertionEvaluation = {
  passed: boolean;
  results: AssertionResult[];
};

/** Result of the probe phase (TRD §4.2 `Probing`, §6.4). */
export type ProbeOutcome = {
  inputMode: InputMode;
  captureMode: CaptureMode;
  cacheHit: boolean;
  evidenceRefs: EvidenceRef[];
  envFingerprint: EnvFingerprint;
  clientArea: ClientArea;
  /** 探测后目标恢复结果；缓存命中时没有执行恢复，字段缺省。 */
  recovery?: ProbeRecoveryResult;
};

/** Device probe chain, owned by the device layer (TRD §6.4). */
export interface RuntimeProbe {
  run(args: { request: RunRequest; signal: AbortSignal }): Promise<ProbeOutcome>;
}

/**
 * Workspace precheck for `work` runs (TRD §3.9A rule 2): the roots exist and are
 * writable, `cwd` stays inside one root, and the host layer is wired. It replays
 * no device probe and captures nothing.
 */
export interface WorkspaceProbe {
  run(args: { workspace: WorkspaceContext; signal: AbortSignal }): Promise<void>;
}

export type AuthorizationRequest = {
  runId: string;
  stepId: string;
  actionDigest: string;
  sideEffect: SideEffectLevel;
  targetRegion?: Region;
};

export type AuthorizationDecision = {
  authId: string;
  granted: boolean;
  reason?: string;
};

/**
 * Per-step authorization gate (TRD §4.10A). The GUI confirmation card and the
 * scheduler resolve here; the loop never sends input while waiting.
 */
export interface AuthorizationGate {
  request(args: AuthorizationRequest): Promise<AuthorizationDecision>;
}

/** Everything the loop needs from the outside world. */
export type LoopPorts = {
  clock: Clock;
  events: EventSink;
  frames: FrameStore;
  trace: TraceSink;
  checkpoints: CheckpointStore;
  assertions: AssertionEvaluator;
  probe: RuntimeProbe;
  authorization: AuthorizationGate;
};

/** Read-only window query used by guard check 5 (TRD §4.4). */
export type WindowStateQuery = () => Promise<WindowState>;
