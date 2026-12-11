import { z } from 'zod';
import type { EvidenceRef, FrameRef, Region, RelPoint, RunMode } from './common.js';
import { evidenceRefSchema, sideEffectLevelSchema, terminalStateSchema } from './common.js';
import { hostActionSchema } from './host.js';
import type { BudgetPolicy, BudgetRemaining, StateLedger, VerifyResult } from './run.js';
import type { Assertion, AssertionResult } from './workflow.js';
import { assertionSchema, targetAnchorSchema } from './workflow.js';

// Model contract (TRD §3.11, §4.8–§4.9). OpenAI-compatible endpoints only; the
// profile is identified by a local id, and no vendor or model name appears in
// code, events, Trace or logs.

/* ------------------------------------------------------------------- tools */

/** PRD §9.2 tool whitelist plus §9.5 evidence retrieval. */
export const TOOL_NAMES = [
  // 游戏动作层：作用于一个已绑定窗口
  'screenshot',
  'tap',
  'key',
  'wait',
  'queryState',
  'fetchEvidence',
  'done',
  // 通用执行层（TRD §5.13）：作用于整台电脑
  'launchApp',
  'shell',
  'readFile',
  'writeFile',
  'applyPatch',
  'deletePath',
  'movePath',
  'makeDir',
  'searchFiles',
  'listDir',
  'osClick',
  'osKey',
  'clipboardRead',
  'clipboardWrite',
] as const;

export const toolNameSchema = z.enum(TOOL_NAMES);
export type ToolName = z.infer<typeof toolNameSchema>;

/* ----------------------------------------------------------------- profile */

export const MODEL_STRUCTURED_OUTPUTS = ['json_schema', 'tool_call', 'text_only'] as const;

export const modelCapabilitiesSchema = z.strictObject({
  imageInput: z.boolean(),
  /** Strict structured output path; `text_only` profiles cannot explore. */
  structuredOutput: z.enum(MODEL_STRUCTURED_OUTPUTS),
  /** Endpoint accepts the normalized strict schema (root object, no root unions). */
  portableSchema: z.boolean(),
  contextWindowTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  streaming: z.boolean(),
});

export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export const modelPricingSchema = z.strictObject({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  /** Cache-read price per million tokens; absent when the catalog does not say. */
  cacheReadPerMTok: z.number().nonnegative().optional(),
  /** Cache-write price per million tokens; absent when the catalog does not say. */
  cacheWritePerMTok: z.number().nonnegative().optional(),
  imagePerImage: z.number().nonnegative().optional(),
  currency: z.literal('USD'),
});

export type ModelPricing = z.infer<typeof modelPricingSchema>;

/**
 * A local endpoint profile. `endpointId`, `modelId` and `credentialRef` are
 * configuration identifiers (TRD §4.10A): they never become event, Trace or log
 * fields (TRD §3.11) and `credentialRef` is a reference, never a secret.
 */
export const modelProfileSchema = z.strictObject({
  id: z.string().min(1),
  endpointId: z.string().min(1),
  modelId: z.string().min(1),
  credentialRef: z.string().min(1),
  capabilities: modelCapabilitiesSchema,
  pricing: modelPricingSchema.optional(),
});

export type ModelProfile = z.infer<typeof modelProfileSchema>;

/* ------------------------------------------------------------------- usage */

/** Token, image and cost accounting; unknown values are `null`, never faked. */
export const usageSchema = z.strictObject({
  /** Fresh (uncached) input tokens, as the provider reports them. */
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  imageCount: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  /** Prompt-cache reads; absent when the provider has no cache accounting. */
  cacheReadTokens: z.number().int().nonnegative().nullable().optional(),
  /** Prompt-cache writes; absent when the provider has no cache accounting. */
  cacheWriteTokens: z.number().int().nonnegative().nullable().optional(),
});

export type Usage = z.infer<typeof usageSchema>;

/* ---------------------------------------------------------------- cache/estimate */

/**
 * What the adapter actually asked the endpoint to cache (Issue #47). `status`
 * is evidence, not a guess: `unsupported` means no cache mechanism was
 * configured and the provider reported no cache reads.
 */
export const cacheObservationSchema = z.strictObject({
  mode: z.enum(['cache_control', 'prompt_cache_key', 'none']),
  status: z.enum(['hit', 'miss', 'unsupported']),
});

export type CacheObservation = z.infer<typeof cacheObservationSchema>;

/**
 * The request estimate the adapter recorded for this call. `rawInputTokens` is
 * the deterministic estimate before calibration; `inputTokens` applies the
 * model-scoped factor learned from earlier provider usage.
 */
export const tokenEstimateSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  rawInputTokens: z.number().int().nonnegative(),
  factor: z.number().positive(),
});

export type TokenEstimate = z.infer<typeof tokenEstimateSchema>;

/* ------------------------------------------------------------- ledger query */

/** Read-only query against the state ledger (`queryState` action). */
export const querySpecSchema = z.strictObject({
  fields: z.array(z.string().min(1)).min(1).optional(),
  includeStale: z.boolean().optional(),
});

export type QuerySpec = z.infer<typeof querySpecSchema>;

/* ------------------------------------------------------------- AgentAction */

const actionCommon = {
  expectedPost: z.array(assertionSchema),
  sideEffect: sideEffectLevelSchema,
  reason: z.string().min(1),
};

export const tapActionSchema = z.strictObject({
  kind: z.literal('tap'),
  ...actionCommon,
  target: targetAnchorSchema,
});

export const keyActionSchema = z.strictObject({
  kind: z.literal('key'),
  ...actionCommon,
  keys: z.array(z.string().min(1)).min(1),
});

export const waitActionSchema = z.strictObject({
  kind: z.literal('wait'),
  ...actionCommon,
  until: z.array(assertionSchema).min(1),
  timeoutMs: z.number().int().positive().optional(),
});

export const queryStateActionSchema = z.strictObject({
  kind: z.literal('queryState'),
  ...actionCommon,
  query: querySpecSchema,
});

export const screenshotActionSchema = z.strictObject({
  kind: z.literal('screenshot'),
  ...actionCommon,
});

export const fetchEvidenceActionSchema = z.strictObject({
  kind: z.literal('fetchEvidence'),
  ...actionCommon,
  refs: z.array(evidenceRefSchema).min(1),
});

export const doneActionSchema = z.strictObject({
  kind: z.literal('done'),
  ...actionCommon,
});

/**
 * Structured action (PRD §5.1-2). Free text never drives execution; this is the
 * only shape the guard accepts.
 */
export const agentActionSchema = z.discriminatedUnion('kind', [
  // 游戏动作层
  tapActionSchema,
  keyActionSchema,
  waitActionSchema,
  queryStateActionSchema,
  screenshotActionSchema,
  fetchEvidenceActionSchema,
  doneActionSchema,
  // 通用执行层（TRD §5.13）：同一套护栏，更大的作用面
  ...hostActionSchema.options,
]);

export type AgentAction = z.infer<typeof agentActionSchema>;
export type TapAction = z.infer<typeof tapActionSchema>;
export type KeyAction = z.infer<typeof keyActionSchema>;
export type WaitAction = z.infer<typeof waitActionSchema>;
export type QueryStateAction = z.infer<typeof queryStateActionSchema>;
export type ScreenshotAction = z.infer<typeof screenshotActionSchema>;
export type FetchEvidenceAction = z.infer<typeof fetchEvidenceActionSchema>;
export type DoneAction = z.infer<typeof doneActionSchema>;

/* ---------------------------------------------------------------- ActOutput */

export const actOutputSchema = z.strictObject({
  action: agentActionSchema,
  /** Raw model text: Trace and diagnostics only, never a business input. */
  rawText: z.string(),
  usage: usageSchema,
  callId: z.string().min(1),
  /** Prompt-cache evidence for this call (Issue #47). */
  cache: cacheObservationSchema.optional(),
  /** Request-token estimate recorded before this call. */
  estimate: tokenEstimateSchema.optional(),
});

export type ActOutput = z.infer<typeof actOutputSchema>;

/* ------------------------------------------------------------ DecisionPackage */

/** One OCR hit inside the current observation layer. */
export type OcrHit = {
  text: string;
  region: Region;
  confidence?: number;
};

/** One resolved anchor inside the current observation layer. */
export type AnchorHit = {
  strategy: 'template' | 'ocr' | 'normalized' | 'fixed';
  label: string;
  point: RelPoint;
  confidence?: number;
};

/** Constraints layer: never compressed, never summarized (TRD §4.9). */
export type ConstraintsLayer = {
  systemPolicy: string;
  dangerousElements: string[];
  tools: ToolName[];
  budget: BudgetPolicy;
  budgetRemaining: BudgetRemaining;
};

/** Goal layer: never compressed, only structured. */
export type GoalLayer = {
  goalText: string;
  taskGoalType: string;
  goalAssertions: Assertion[];
  /** Confirmed authorizations usable by this run. */
  authorizations: string[];
};

/** One Skill section loaded for this decision. */
export type SkillSection = {
  skillId: string;
  version: string;
  title: string;
  content: string;
  truncated: boolean;
};

/** Skill layer: only relevant sections plus the table of contents. */
export type SkillLayer = {
  sections: SkillSection[];
};

/** Current observation layer: latest frame only. */
export type ObservationLayer = {
  frame: FrameRef | null;
  anchors: AnchorHit[];
  ocr: OcrHit[];
  assertions: AssertionResult[];
  capturedAt: string;
};

/** One step of the recent trajectory as shown to the model. */
export type TrajectoryStep = {
  stepId: string;
  seq: number;
  actionKind: ToolName;
  result: 'success' | 'failed' | 'interrupted' | 'skipped';
  brief: string;
  evidence?: EvidenceRef[];
  /** Consecutive identical steps folded into this one (Issue #47). */
  repeatCount?: number;
};

/** Full tool output stored under `<dataRoot>/tool-results`, addressable by the model. */
export const toolArtifactRefSchema = z.strictObject({
  /** Relative to the data root; never absolute. For humans, not for `readFile`. */
  relPath: z.string().min(1),
  /**
   * Absolute path the model may pass to `readFile` (Issue #79). Present only when
   * the artifact is inside this run's allowed roots for both the lexical guard and
   * the executor's `realpath` fence; absent means human-readable only.
   */
  readPath: z.string().min(1).optional(),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'expected a lowercase hex sha256'),
});

export type ToolArtifactRef = z.infer<typeof toolArtifactRefSchema>;

/**
 * The latest tool result, shown to the model in full (bounded, tail-preserving)
 * instead of squeezing it into a trajectory brief. `summary` keeps the end of
 * the output — test failures and stack traces live there.
 */
export const toolResultSchema = z.strictObject({
  stepId: z.string().min(1),
  actionKind: toolNameSchema,
  ok: z.boolean(),
  /** Tail-preserving excerpt; bounded by the context assembler. */
  summary: z.string(),
  /** The excerpt dropped part of the output; the artifact holds all of it. */
  truncated: z.boolean(),
  artifact: toolArtifactRefSchema.optional(),
  /** True when an identical read hit the `path+mtime+size` cache. */
  cached: z.boolean().optional(),
  /** The earlier step whose result was reused. */
  cacheStepId: z.string().min(1).optional(),
  /** Failure code when `ok` is false. */
  errorCode: z.string().min(1).optional(),
});

export type ToolResult = z.infer<typeof toolResultSchema>;

/**
 * One earlier conversation round of the same session (TRD §4.9).
 * Derived from `StoredSession.items` plus that round's Trace; never model text.
 */
export const historyTurnSchema = z.strictObject({
  /** The round's user goal, verbatim. */
  goalText: z.string().min(1),
  taskGoalType: z.string().min(1).optional(),
  /** The round's recorded conclusion; absent when none was recorded. */
  conclusion: z
    .strictObject({
      terminal: terminalStateSchema,
      summary: z.string().min(1),
    })
    .optional(),
  /** The `done` reason from that round's Trace, when present. */
  closingReason: z.string().min(1).optional(),
  /** Last ≤6 tool-result summaries from the round's Trace, each ≤200 chars. */
  evidence: z.array(z.string().min(1).max(200)).max(6),
  runId: z.string().min(1).optional(),
  at: z.iso.datetime(),
});

export type HistoryTurn = z.infer<typeof historyTurnSchema>;

/** Session history layer: the seventh layer, 10% of the window when non-empty. */
export const historyLayerSchema = z.strictObject({
  /** Retained recent rounds, ascending by time; empty in window modes. */
  turns: z.array(historyTurnSchema),
  /** Summary of earlier rounds (≤300 tokens), merged into the first history user message. */
  summary: z.string().min(1).optional(),
  /** Estimated tokens, counted in the assembly budget. */
  tokens: z.number().int().nonnegative(),
  compressed: z.boolean(),
  /** Rounds dropped from the prompt; the raw session record still holds them. */
  droppedTurns: z.number().int().nonnegative(),
});

export type HistoryLayer = z.infer<typeof historyLayerSchema>;

export const EMPTY_HISTORY_LAYER: HistoryLayer = {
  turns: [],
  tokens: 0,
  compressed: false,
  droppedTurns: 0,
};

/** Trajectory layer: recent steps, at most two summaries, and the latest tool result. */
export type TrajectoryLayer = {
  steps: TrajectoryStep[];
  summaries: string[];
  toolResult?: ToolResult;
};

/** Six-layer decision package plus the session history layer (TRD §4.9). */
export type DecisionPackage = {
  constraints: ConstraintsLayer;
  goal: GoalLayer;
  skill: SkillLayer;
  ledger: StateLedger;
  observation: ObservationLayer;
  trajectory: TrajectoryLayer;
  history: HistoryLayer;
};

/* ------------------------------------------------------------- ModelPort IO */

export type CallOptions = {
  signal: AbortSignal;
  timeoutMs: number;
  /** Parse retry budget: at most one retry (TRD §4.8). */
  parseRetries: 0 | 1;
  /** Session scope for provider-side prompt-cache routing (never a secret). */
  sessionId?: string;
};

export type DecisionInput = {
  /** work / explore / …: the system prompt and whitelist branch on this. */
  mode: RunMode;
  package: DecisionPackage;
  tools: ToolName[];
  budgetRemaining: BudgetRemaining;
  lastResult?: VerifyResult;
};

/** Stage-narrative summary only; never rewrites constraints, goal or ledger (TRD §4.9). */
export type SummaryInput = {
  steps: TrajectoryStep[];
  previousSummaries: string[];
  maxTokens: number;
};

export type SummaryOutput = {
  text: string;
  usage: Usage;
  callId: string;
  /** True when the caller must fall back to deterministic trimming. */
  degraded: boolean;
  cache?: CacheObservation;
  estimate?: TokenEstimate;
};

export interface ModelPort {
  readonly profile: ModelProfile;
  act(input: DecisionInput, opts: CallOptions): Promise<ActOutput>;
  summarize(input: SummaryInput, opts: CallOptions): Promise<SummaryOutput>;
}
