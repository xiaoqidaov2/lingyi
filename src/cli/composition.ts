import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PolicyAuthorizationGate } from '../app/authorization.js';
import { type BootstrapOptions, ensureBoundWindow } from '../app/bootstrap.js';
import { AssertionLedgerWriter, withLedgerWrites } from '../app/ledger-update.js';
import { AppObserver } from '../app/observer.js';
import {
  buildProbeCacheKey,
  DeviceRuntimeProbe,
  type ProbeEnvironment,
  probeCacheKeyHash,
} from '../app/probe.js';
import { StateChangeVerifier } from '../app/probe-verifier.js';
import type { FrameRef, RunMode } from '../contracts/common.js';
import type {
  DevicePort,
  DisplayHandleResolution,
  ForegroundConsent,
  IntegrityLevel,
  WindowBinding,
} from '../contracts/device.js';
import { ERROR, LingyiError } from '../contracts/errors.js';
import type { GameProfileRef, ProbeTarget } from '../contracts/game.js';
import { type GameProfile, gameProfileSchema } from '../contracts/game.js';
import type { HostPolicy, HostPort } from '../contracts/host.js';
import type { ModelPort, ModelProfile } from '../contracts/model.js';
import type {
  RecognitionImage,
  RecognitionRequest,
  RecognitionResult,
  Recognizer,
} from '../contracts/recognition.js';
import type { BudgetPolicy, RunProgress, RunRequest } from '../contracts/run.js';
import { runRequestSchema } from '../contracts/run.js';
import type { Assertion } from '../contracts/workflow.js';
import type { LoopControlChannel } from '../core/loop/control.js';
import type { LoopRunOptions } from '../core/loop/loop.js';
import { type LoopDependencies, type LoopResult, runLoop } from '../core/loop/loop.js';
import type {
  AuthorizationGate,
  AuthorizationRequest,
  Clock,
  EventSink,
  RuntimeProbe,
} from '../core/loop/ports.js';
import { MemoryProbeCacheStore, type ProbeCacheStore } from '../core/probe/cache.js';
import { FileCheckpointStore } from '../core/trace/checkpoint.js';
import { FileFrameStore } from '../core/trace/frame-store.js';
import { FileTraceSink } from '../core/trace/trace-sink.js';
import { createAssertionEvaluator } from '../core/verify/assertions.js';
import { readTraceSteps, TraceReplaySource } from '../core/workflow/trace-replay.js';
import { WindowsHost } from '../device/windows/host-actions.js';
import { Win32Query } from '../device/windows/win32-query.js';
import { WindowsDevice } from '../device/windows/windows-device.js';
import { PiModelPort } from '../model/port.js';
import { createModelRuntime, type ModelChoice, type ModelRuntime } from '../model/runtime.js';

/**
 * 组合根（`docs/HARNESS.md` §5 第 3 项）：唯一允许把 device / model 接到 app 与 core 的地方。
 *
 * 两层：
 *   1. `runComposition` —— 纯装配 + 跑一次。端口全部由调用方注入（测试用 Mock 设备与
 *      本地假端点，生产用 `createCliPorts`）。它只做接线，不做设备或模型的决策。
 *   2. `createCliPorts` —— 真实端口：文件存储、Windows 设备、Windows 执行层、
 *      OpenAI 兼容模型端口、探测缓存。
 *
 * 分层由 `scripts/check/import-boundaries.mjs` 守卫：`src/app` 不能引 device/model，
 * `src/cli/composition*.ts` 与 `src/cli/index.ts` 才可以。
 */

export type RunConfig = {
  readonly dataRoot: string;
  /** 通用执行层的允许根（同时也是循环里路径围栏的根）。 */
  readonly allowRoots: readonly string[];
  readonly gameProfileRef: GameProfileRef;
  readonly goal: { readonly text: string; readonly taskGoalType: string };
  readonly goalAssertions: readonly Assertion[];
  readonly budget: BudgetPolicy;
  /** 缺省 explore；record/replay 需要 traceIn。 */
  readonly mode?: RunMode;
  /** record/replay 的动作日志（JSONL Trace 或完整 Trace JSON）。 */
  readonly traceIn?: string;
  /** 覆盖默认 `<dataRoot>/traces/<runId>/trace.jsonl`。 */
  readonly traceOut?: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly params?: Record<string, string | number | boolean>;
  readonly authorizationRefs?: readonly string[];
  readonly progressFields?: readonly string[];
  readonly modelProfileId?: string;
  readonly foregroundConsent?: ForegroundConsent;
  readonly settleMs?: number;
  readonly modelTimeoutMs?: number;
  readonly assertionTimeoutMs?: number;
  readonly maxDispatchRetries?: number;
  readonly trajectoryLimit?: number;
  readonly noProgressWindowSteps?: number;
  readonly systemPolicy?: string;
  /** 运行中进度出口；服务层拼 runSnapshot 用。 */
  readonly onProgress?: (progress: RunProgress) => void;
  /** 观察层诊断出口（识别失败在这里出现，不会打断运行）。 */
  readonly onObservationFailure?: (failure: { message: string }) => void;
};

export type CompositionPorts = {
  readonly device: DevicePort;
  readonly host: HostPort;
  readonly model: ModelPort;
  readonly recognizer: Recognizer;
  readonly authorization: AuthorizationGate;
  readonly probeCache: ProbeCacheStore;
  readonly clock: Clock;
  readonly events: EventSink;
  /** 绑定完成后才能构造探测：探测持有 `binding`，不从窗口状态重拼。 */
  readonly createProbe: (binding: WindowBinding) => Promise<RuntimeProbe>;
};

export type CompositionResult = {
  readonly result: LoopResult;
  readonly binding: WindowBinding;
  readonly request: RunRequest;
  readonly launched: boolean;
  readonly waitedMs: number;
  readonly tracePath: string;
  readonly frameRoot: string;
  readonly checkpointRoot: string;
};

let runSequence = 0;

function nextRunId(clock: Clock): string {
  runSequence += 1;
  return `run-${clock.now().toString(36)}-${runSequence}`;
}

/** 读并校验游戏档案；不合法就抛出 zod 的具体问题，不带着半个档案继续。 */
export async function readGameProfile(filePath: string): Promise<GameProfile> {
  const text = await readFile(filePath, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`game profile is not valid JSON: ${filePath}`, { cause: error });
  }
  return gameProfileSchema.parse(raw);
}

/** 档案身份 → 运行请求要的引用（内容哈希由档案自报，仓库里已有 G0 证据）。 */
export function gameProfileRefOf(profile: GameProfile): GameProfileRef {
  return { id: profile.id, version: profile.version, contentHash: profile.contentHash };
}

export function buildRunRequest(config: RunConfig, windowBindingId: string): RunRequest {
  return runRequestSchema.parse({
    schemaVersion: 1,
    sessionId: config.sessionId ?? 'cli-session',
    mode: config.mode ?? 'explore',
    goal: { text: config.goal.text, taskGoalType: config.goal.taskGoalType },
    gameProfileRef: config.gameProfileRef,
    windowBindingId,
    params: config.params ?? {},
    goalAssertions: [...config.goalAssertions],
    authorizationRefs: [...(config.authorizationRefs ?? [])],
    budget: config.budget,
    ...(config.modelProfileId === undefined ? {} : { modelProfileId: config.modelProfileId }),
    ...(config.foregroundConsent === undefined
      ? {}
      : { foregroundConsent: config.foregroundConsent }),
  });
}

/**
 * 跑一次完整运行：引导 → 绑定 → 探测 → 观察/决策/执行/验证/记录 → 结束。
 *
 * 端口全部注入；本函数只负责装配与时序，不替任何一方做决定。
 */
export async function runComposition(args: {
  readonly config: RunConfig;
  readonly ports: CompositionPorts;
  readonly launch: BootstrapOptions;
  readonly signal: AbortSignal;
  /** 服务层控制面（pause/resume/cancelStep/correct/snapshot）。 */
  readonly control?: LoopControlChannel;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<CompositionResult> {
  const { config, ports } = args;
  const mode = config.mode ?? 'explore';

  if (mode === 'rerun') {
    throw new LingyiError(
      ERROR.CONTRACT_PARAM_INVALID,
      'a workflow rerun needs a Workflow replay source; use runWorkflowReplay',
    );
  }
  if (mode !== 'explore' && config.traceIn === undefined) {
    throw new LingyiError(
      ERROR.TRACE_INSUFFICIENT,
      `${mode} mode needs traceIn: the action journal to record or replay`,
    );
  }

  const bootstrap = await ensureBoundWindow({
    device: ports.device,
    host: ports.host,
    gameProfileRef: config.gameProfileRef,
    options: args.launch,
    clock: ports.clock,
    ...(args.sleep === undefined ? {} : { sleep: args.sleep }),
  });

  const runId = config.runId ?? nextRunId(ports.clock);
  const frameRoot = join(config.dataRoot, 'frames');
  const checkpointRoot = join(config.dataRoot, 'checkpoints');
  const frames = new FileFrameStore(frameRoot);
  const tracePath = config.traceOut ?? join(config.dataRoot, 'traces', runId, 'trace.jsonl');
  const trace = await FileTraceSink.open(tracePath);
  // 每个存储自己负责目录后缀：checkpoint 落在 <root>/checkpoints/<runId>/。
  const checkpoints = new FileCheckpointStore(config.dataRoot);

  const ledger = new AssertionLedgerWriter(ports.clock);
  const observer = new AppObserver({
    recognizer: ports.recognizer,
    ledger,
    ...(config.onObservationFailure === undefined
      ? {}
      : { onFailure: config.onObservationFailure }),
  });
  const assertions = withLedgerWrites({
    inner: createAssertionEvaluator({ recognizer: ports.recognizer, clock: ports.clock }),
    ledger,
  });
  const probe = await ports.createProbe(bootstrap.binding);
  const request = buildRunRequest(config, bootstrap.binding.bindingId);

  const traceIn = config.traceIn;
  let replay: TraceReplaySource | undefined;
  if (mode !== 'explore' && traceIn !== undefined) {
    replay = new TraceReplaySource(
      await readTraceSteps(traceIn),
      mode === 'record' ? 'human' : 'workflow',
    );
  }

  const dependencies: LoopDependencies = {
    ports: {
      clock: ports.clock,
      events: ports.events,
      frames,
      trace,
      checkpoints,
      assertions,
      probe,
      authorization: ports.authorization,
    },
    model: ports.model,
    device: ports.device,
    observer,
    host: ports.host,
    hostPolicy: { allowedRoots: [...config.allowRoots] },
    ...(replay === undefined ? {} : { replay }),
  };

  const options: LoopRunOptions = {
    signal: args.signal,
    runId,
    ...(args.control === undefined ? {} : { control: args.control }),
    ...(config.onProgress === undefined ? {} : { onProgress: config.onProgress }),
    ...(config.settleMs === undefined ? {} : { settleMs: config.settleMs }),
    ...(config.modelTimeoutMs === undefined ? {} : { modelTimeoutMs: config.modelTimeoutMs }),
    ...(config.assertionTimeoutMs === undefined
      ? {}
      : { assertionTimeoutMs: config.assertionTimeoutMs }),
    ...(config.maxDispatchRetries === undefined
      ? {}
      : { maxDispatchRetries: config.maxDispatchRetries }),
    ...(config.trajectoryLimit === undefined ? {} : { trajectoryLimit: config.trajectoryLimit }),
    ...(config.noProgressWindowSteps === undefined
      ? {}
      : { noProgressWindowSteps: config.noProgressWindowSteps }),
    ...(config.progressFields === undefined ? {} : { progressFields: config.progressFields }),
    ...(config.systemPolicy === undefined ? {} : { systemPolicy: config.systemPolicy }),
  };

  const result = await runLoop(dependencies, request, options);
  if (mode !== 'explore' && result.modelCalls !== 0) {
    throw new LingyiError(
      ERROR.MODEL_REQUEST_FAILED,
      `${mode} called a model ${result.modelCalls} time(s); the deterministic run is invalid`,
    );
  }
  return {
    result,
    binding: bootstrap.binding,
    request,
    launched: bootstrap.launched,
    waitedMs: bootstrap.waitedMs,
    tracePath: trace.filePath,
    frameRoot,
    checkpointRoot,
  };
}

/* ------------------------------------------------------------------ recognizer */

/**
 * 本构建没有把识别引擎接上：MaaFramework 的识别上下文只能在 Tasker 回调里拿到，
 * 仓库里还没有那条装配。`none` 是显式选择，不是静默降级——OCR/模板/元素断言
 * 因此只能失败，像素断言与模型看图不受影响。组合根把它打进 `--dry-run` 输出。
 */
export class NoRecognition implements Recognizer {
  async recognize(
    request: RecognitionRequest,
    _image: RecognitionImage,
    signal?: AbortSignal,
  ): Promise<RecognitionResult> {
    if (signal?.aborted === true) throw signal.reason;
    switch (request.kind) {
      case 'template':
        return { kind: 'template', hit: false, score: 0 };
      case 'ocr':
        return { kind: 'ocr', hit: false, candidates: [] };
      case 'feature':
        return { kind: 'feature', hit: false, count: 0 };
      case 'color':
        return { kind: 'color', hit: false, score: 0 };
    }
  }
}

export type RecognizerChoice = 'none';

export function createRecognizer(choice: RecognizerChoice): Recognizer {
  switch (choice) {
    case 'none':
      return new NoRecognition();
  }
}

/* ------------------------------------------------------------------- ports */

export type CliModelOptions = {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly apiKeyFile?: string;
  readonly endpointId?: string;
  readonly modelId?: string;
  readonly credentialRef?: string;
};

export type CliPortsOptions = {
  readonly dataRoot: string;
  readonly allowRoots: readonly string[];
  readonly executable: string;
  readonly model: CliModelOptions;
  readonly events: EventSink;
  readonly clock: Clock;
  readonly unattended: boolean;
  readonly hostIntegrity: IntegrityLevel;
  readonly probeTargets: readonly ProbeTarget[];
  readonly gameProfileRef: GameProfileRef;
  readonly recognizer?: RecognizerChoice;
  /**
   * 设备端口不回报这两项，由组合根声明。缺省：
   * - `matched`：绑定按窗口句柄完成，设备层没有「按边界回退」的路径；
   * - `false`：探测帧由设备层正常截出（内容保护会让 FramePool 拿不到有效帧）。
   */
  readonly displayHandleResolution?: DisplayHandleResolution;
  readonly contentProtected?: boolean;
  /** record/replay 不需要模型端点；true 时端口对任何调用都报 MODEL_REQUEST_FAILED。 */
  readonly skipModel?: boolean;
  /** 值守时的确认回调；缺省表示没有人可问。 */
  readonly confirm?: (request: AuthorizationRequest) => Promise<boolean>;
};

export type CliModelSummary = {
  readonly endpointId: string;
  readonly modelId: string;
  readonly imageInput: boolean;
  readonly contextWindowTokens: number;
  readonly offered: string[];
};

export type CliPorts = {
  readonly ports: CompositionPorts;
  readonly model: CliModelSummary;
  readonly recognizer: RecognizerChoice;
  readonly close: () => Promise<void>;
};

function frameBytesReader(dataRoot: string): (ref: FrameRef) => Promise<Uint8Array | undefined> {
  return async (ref: FrameRef) => {
    try {
      const bytes = await readFile(join(dataRoot, 'frames', ref.relPath));
      return new Uint8Array(bytes);
    } catch {
      return undefined;
    }
  };
}

/** record/replay 的模型端口：任何调用都是运行缺陷，必须显式失败。 */
function noModelPort(): ModelPort {
  const profile: ModelProfile = {
    id: 'deterministic',
    endpointId: 'none',
    modelId: 'none',
    credentialRef: 'none',
    capabilities: {
      imageInput: false,
      structuredOutput: 'text_only',
      portableSchema: false,
      contextWindowTokens: 1,
      maxOutputTokens: 1,
      streaming: false,
    },
  };
  const reject = (): Promise<never> =>
    Promise.reject(
      new LingyiError(ERROR.MODEL_REQUEST_FAILED, 'this run mode must never call a model'),
    );
  return { profile, act: reject, summarize: reject };
}

/** 真实端口装配。`--dry-run` 也会走这里的前半段（设备能力、模型列表）。 */
export async function createCliPorts(options: CliPortsOptions): Promise<CliPorts> {
  const recognizerChoice: RecognizerChoice = options.recognizer ?? 'none';
  const recognizer = createRecognizer(recognizerChoice);
  const query = new Win32Query();
  // 探测的前后帧判定走真实断言求值器：识别类断言需要识别引擎，像素类不需要。
  const verifier = new StateChangeVerifier({
    evaluator: createAssertionEvaluator({ recognizer, clock: options.clock }),
  });
  const device = new WindowsDevice({ query, verifier });
  const policy: HostPolicy = {
    allowedRoots: [...options.allowRoots],
    allowedExecutables: [options.executable],
  };
  const host = new WindowsHost({ policy });
  const runtime: ModelRuntime | undefined =
    options.skipModel === true
      ? undefined
      : createModelRuntime({
          ...(options.model.baseUrl === undefined ? {} : { baseUrl: options.model.baseUrl }),
          ...(options.model.apiKey === undefined ? {} : { apiKey: options.model.apiKey }),
          ...(options.model.apiKeyFile === undefined
            ? {}
            : { apiKey: readApiKeyFile(options.model.apiKeyFile) }),
          ...(options.model.endpointId === undefined
            ? {}
            : { endpointId: options.model.endpointId }),
          ...(options.model.credentialRef === undefined
            ? {}
            : { credentialRef: options.model.credentialRef }),
        });
  const available = runtime === undefined ? [] : await runtime.list();
  const choice: ModelChoice | undefined =
    runtime === undefined ? undefined : runtime.select(options.model.modelId ?? 'auto', available);

  let callSeq = 0;
  const model =
    runtime === undefined || choice === undefined
      ? noModelPort()
      : new PiModelPort({
          runtime,
          choice,
          frameBytes: frameBytesReader(options.dataRoot),
          nextCallId: () => {
            callSeq += 1;
            return `cli-call-${callSeq}`;
          },
          ...(choice.inputPerMTok === null || choice.outputPerMTok === null
            ? {}
            : {
                pricing: {
                  inputPerMTok: choice.inputPerMTok,
                  outputPerMTok: choice.outputPerMTok,
                },
              }),
        });

  const cache = new MemoryProbeCacheStore();
  const displayHandleResolution = options.displayHandleResolution ?? 'matched';
  const contentProtected = options.contentProtected ?? false;

  const ports: CompositionPorts = {
    device,
    host,
    model,
    recognizer,
    authorization: new PolicyAuthorizationGate({
      unattended: options.unattended,
      ...(options.confirm === undefined ? {} : { confirm: options.confirm }),
    }),
    probeCache: cache,
    clock: options.clock,
    events: options.events,
    createProbe: async (binding) => {
      const facts = await query.query(binding.hwndHex);
      const gameIntegrity = facts?.integrity ?? null;
      if (gameIntegrity === null) {
        throw new Error(
          'cannot read the game process integrity level; the probe cache key and the ' +
            'elevation diagnosis both need it',
        );
      }
      const environment: ProbeEnvironment = {
        hostIntegrity: options.hostIntegrity,
        gameIntegrity,
        displayHandleResolution,
        contentProtected,
      };
      return new DeviceRuntimeProbe({
        device,
        binding,
        gameProfileRef: options.gameProfileRef,
        probeTargets: options.probeTargets,
        cache,
        clock: options.clock,
        environment,
      });
    },
  };

  return {
    ports,
    model:
      runtime === undefined || choice === undefined
        ? {
            endpointId: '(none)',
            modelId: '(none)',
            imageInput: false,
            contextWindowTokens: 1,
            offered: [],
          }
        : {
            endpointId: runtime.config.endpointId,
            modelId: choice.id,
            imageInput: choice.imageInput,
            contextWindowTokens: choice.contextWindow,
            offered: available.map((entry) => entry.id),
          },
    recognizer: recognizerChoice,
    close: async () => {
      await device.dispose();
    },
  };
}

function readApiKeyFile(filePath: string): string {
  return readFileSync(filePath, 'utf8').trim();
}

export function preflightKeyHash(args: {
  binding: WindowBinding;
  gameProfileRef: GameProfileRef;
  capabilities: ReturnType<DevicePort['capabilities']>;
  environment: ProbeEnvironment;
}): string {
  return probeCacheKeyHash(
    buildProbeCacheKey({
      binding: args.binding,
      gameProfileRef: args.gameProfileRef,
      capabilities: args.capabilities,
      environment: args.environment,
    }),
  );
}
