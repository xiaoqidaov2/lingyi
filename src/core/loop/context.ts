import type { EvidenceRef, FrameRef } from '../../contracts/common.js';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import type {
  AnchorHit,
  ConstraintsLayer,
  DecisionPackage,
  GoalLayer,
  HistoryLayer,
  ObservationLayer,
  OcrHit,
  SkillLayer,
  TrajectoryLayer,
  TrajectoryStep,
} from '../../contracts/model.js';
import { EMPTY_HISTORY_LAYER } from '../../contracts/model.js';
import type { LayerTokens, LedgerDiff, StateLedger } from '../../contracts/run.js';
import { estimateImageTokens, estimateTextTokens } from '../../contracts/tokens.js';
import type { AssertionResult } from '../../contracts/workflow.js';

export { estimateTextTokens } from '../../contracts/tokens.js';

/**
 * Decision-package assembly (TRD §4.9, LY-19/LY-20).
 *
 * Six layers with fixed shares of the model's usable window. Constraints and
 * goal are never compressed; the other layers are trimmed deterministically in
 * this order: trajectory, skill, observation lists, ledger. If the minimal
 * package still does not fit, assembly fails loudly — it never truncates the
 * constraints or goal and never pretends the package fits.
 *
 * Token counts are conservative estimates (ASCII ≈ 4 chars/token, non-ASCII ≈
 * 1 token/char, image tokens by frame-size table). They are deterministic so
 * tests and budgets are reproducible; calibration against a real endpoint
 * belongs to the model adapter, not to this pure assembler.
 */

const MAX_TRAJECTORY_SUMMARIES = 2;
const MAX_SUMMARY_TOKENS = 300;
/** Exported for the loop's stage-summary trigger (Issue #47). */
export const MAX_STAGE_SUMMARY_TOKENS = MAX_SUMMARY_TOKENS;
export const MAX_STAGE_SUMMARIES = MAX_TRAJECTORY_SUMMARIES;
const MAX_STEP_BRIEF_TOKENS = 200;
const MAX_TOOL_RESULT_TOKENS = 2000;
const MAX_HISTORY_FRAMES = 4;
const MAX_OCR_HITS = 20;
const MAX_ANCHOR_HITS = 20;
const MAX_ASSERTIONS = 10;
/** Session history: at most three retained rounds; older rounds live in `summary`. */
export const MAX_HISTORY_TURNS = 3;
export const MAX_HISTORY_SUMMARY_TOKENS = 300;
export const MAX_HISTORY_EVIDENCE = 6;
export const MAX_HISTORY_EVIDENCE_CHARS = 200;

export type ContextBudget = {
  contextWindowTokens: number;
  maxOutputTokens: number;
  /** Tool schemas, system prompt and safety margin; defaults to 5% (max 1024). */
  reserveTokens?: number;
};

/** One observation retained for history; only `frame` survives into the package. */
export type ObservationRecord = {
  stepId: string;
  frame: FrameRef;
  anchors: AnchorHit[];
  ocr: OcrHit[];
  assertions: AssertionResult[];
  ledgerDiff: LedgerDiff[];
};

export type ContextInput = {
  budget: ContextBudget;
  constraints: ConstraintsLayer;
  goal: GoalLayer;
  skill: SkillLayer;
  ledger: StateLedger;
  latest: ObservationLayer;
  history?: readonly ObservationRecord[];
  /** Earlier rounds of the same session; window modes pass an empty layer. */
  sessionHistory?: HistoryLayer;
  trajectory: TrajectoryLayer;
  maxHistoryFrames?: number;
};

export type ContextReport = {
  totalTokens: number;
  layerTokens: LayerTokens;
  compressed: boolean;
  degraded: boolean;
};

export type ContextResult = {
  package: DecisionPackage;
  report: ContextReport;
};

function estimateJsonTokens(value: unknown): number {
  return estimateTextTokens(JSON.stringify(value) ?? 'null');
}

function estimateObservationTokens(layer: ObservationLayer): number {
  const frame = layer.frame;
  const imageTokens =
    frame === null
      ? 0
      : estimateImageTokens(
          frame.kind === 'crop' && frame.region !== undefined
            ? Math.max(1, Math.round(frame.width * frame.region.width))
            : frame.width,
          frame.kind === 'crop' && frame.region !== undefined
            ? Math.max(1, Math.round(frame.height * frame.region.height))
            : frame.height,
        );
  return (
    imageTokens +
    estimateJsonTokens({
      anchors: layer.anchors,
      ocr: layer.ocr,
      assertions: layer.assertions,
      capturedAt: layer.capturedAt,
    })
  );
}

function estimateSkillTokens(layer: SkillLayer): number {
  let total = 0;
  for (const section of layer.sections) {
    total += estimateTextTokens(section.title) + estimateTextTokens(section.content) + 4;
  }
  return total;
}

function estimateTrajectoryTokens(layer: TrajectoryLayer): number {
  return estimateJsonTokens(layer);
}

/** Trim `text` to at most `maxTokens` estimated tokens, with an ellipsis. */
export function truncateText(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return '';
  if (estimateTextTokens(text) <= maxTokens) return text;
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = chars.slice(0, mid).join('');
    if (estimateTextTokens(`${candidate}…`) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return `${chars.slice(0, low).join('')}…`;
}

function trimTrajectory(layer: TrajectoryLayer, cap: number): TrajectoryLayer {
  let steps: TrajectoryStep[] = layer.steps.map((step) => ({
    ...step,
    brief: truncateText(step.brief, MAX_STEP_BRIEF_TOKENS),
  }));
  let summaries = layer.summaries
    .slice(-MAX_TRAJECTORY_SUMMARIES)
    .map((summary) => truncateText(summary, MAX_SUMMARY_TOKENS));
  let toolResult = layer.toolResult;
  if (toolResult !== undefined) {
    const summary = truncateText(toolResult.summary, MAX_TOOL_RESULT_TOKENS);
    toolResult = {
      ...toolResult,
      summary,
      truncated: toolResult.truncated || summary !== toolResult.summary,
    };
  }
  const build = (): TrajectoryLayer => ({
    steps,
    summaries,
    ...(toolResult === undefined ? {} : { toolResult }),
  });
  let result = build();
  // The latest tool result is the most useful layer content; drop old steps first.
  while (estimateTrajectoryTokens(result) > cap && steps.length > 0) {
    steps = steps.slice(1);
    result = build();
  }
  while (estimateTrajectoryTokens(result) > cap && summaries.length > 0) {
    summaries = summaries.slice(1);
    result = build();
  }
  if (estimateTrajectoryTokens(result) > cap && toolResult !== undefined) {
    const summary = truncateText(toolResult.summary, Math.max(1, MAX_TOOL_RESULT_TOKENS / 2));
    toolResult = { ...toolResult, summary, truncated: true };
    result = build();
  }
  return result;
}

function trimSkill(layer: SkillLayer, cap: number): SkillLayer {
  let sections = [...layer.sections];
  while (sections.length > 1 && estimateSkillTokens({ sections }) > cap) {
    sections = sections.slice(0, -1);
  }
  const only = sections[0];
  if (only !== undefined && estimateSkillTokens({ sections }) > cap) {
    const overhead = estimateTextTokens(only.title) + 8;
    const content = truncateText(only.content, Math.max(1, cap - overhead));
    sections = [{ ...only, content, truncated: true }];
  }
  return { sections };
}

function trimObservation(layer: ObservationLayer, cap: number): ObservationLayer {
  let ocr = layer.ocr;
  let anchors = layer.anchors;
  let assertions = layer.assertions;
  let result: ObservationLayer = { ...layer, anchors, ocr, assertions };
  while (estimateObservationTokens(result) > cap && ocr.length > 0) {
    ocr = ocr.slice(0, Math.max(0, ocr.length - 5));
    result = { ...layer, anchors, ocr, assertions };
  }
  while (estimateObservationTokens(result) > cap && anchors.length > 0) {
    anchors = anchors.slice(0, Math.max(0, anchors.length - 5));
    result = { ...layer, anchors, ocr, assertions };
  }
  while (estimateObservationTokens(result) > cap && assertions.length > 0) {
    assertions = assertions.slice(0, assertions.length - 1);
    result = { ...layer, anchors, ocr, assertions };
  }
  return result;
}

/** Estimated tokens of the whole session-history layer (turns plus summary). */
export function estimateHistoryTokens(layer: Pick<HistoryLayer, 'turns' | 'summary'>): number {
  if (layer.turns.length === 0 && layer.summary === undefined) return 0;
  return (
    estimateJsonTokens(layer.turns) +
    (layer.summary === undefined ? 0 : estimateTextTokens(layer.summary))
  );
}

/** Normalize one round: at most 6 evidence lines, each at most 200 characters. */
export function normalizeHistoryLayer(layer: HistoryLayer): HistoryLayer {
  const turns = layer.turns.map((turn) => ({
    ...turn,
    evidence: turn.evidence
      .slice(-MAX_HISTORY_EVIDENCE)
      .map((line) => truncateChars(line, MAX_HISTORY_EVIDENCE_CHARS)),
  }));
  const summary = layer.summary?.trim();
  const normalized: Omit<HistoryLayer, 'tokens'> = {
    turns,
    ...(summary === undefined || summary.length === 0 ? {} : { summary }),
    compressed: layer.compressed,
    droppedTurns: layer.droppedTurns,
  };
  return { ...normalized, tokens: estimateHistoryTokens(normalized) };
}

function truncateChars(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Enforce the 10% history budget (TRD §4.9): keep at most three recent rounds,
 * truncate the summary to 300 tokens, then drop the oldest rounds (incrementing
 * `droppedTurns`) until the layer fits. Constraints, goal and the current round
 * are never touched.
 */
function trimHistory(layer: HistoryLayer, cap: number): HistoryLayer {
  let turns = [...layer.turns];
  let droppedTurns = layer.droppedTurns;
  let summary =
    layer.summary === undefined
      ? undefined
      : truncateText(layer.summary, MAX_HISTORY_SUMMARY_TOKENS);
  let compressed = layer.compressed;
  if (turns.length > MAX_HISTORY_TURNS) {
    droppedTurns += turns.length - MAX_HISTORY_TURNS;
    turns = turns.slice(-MAX_HISTORY_TURNS);
    compressed = true;
  }
  const build = (): HistoryLayer => ({
    turns,
    ...(summary === undefined ? {} : { summary }),
    tokens: estimateHistoryTokens({ turns, ...(summary === undefined ? {} : { summary }) }),
    compressed,
    droppedTurns,
  });
  let result = build();
  while (result.tokens > cap && turns.length > 0) {
    turns = turns.slice(1);
    droppedTurns += 1;
    compressed = true;
    result = build();
  }
  if (result.tokens > cap && summary !== undefined) {
    summary = truncateText(summary, Math.max(1, Math.floor(cap / 2)));
    compressed = true;
    result = build();
  }
  return result;
}

function confidenceRank(confidence: 'confirmed' | 'inferred' | 'unknown'): number {
  switch (confidence) {
    case 'confirmed':
      return 0;
    case 'inferred':
      return 1;
    case 'unknown':
      return 2;
  }
}

function trimLedger(
  layer: StateLedger,
  cap: number,
  protectedFields: ReadonlySet<string>,
): StateLedger {
  const entries = { ...layer.entries };
  const candidates = Object.values(entries).sort((a, b) => {
    if (a.stale !== b.stale) return a.stale ? -1 : 1;
    const confidence = confidenceRank(a.confidence) - confidenceRank(b.confidence);
    if (confidence !== 0) return confidence;
    return a.updatedAt.localeCompare(b.updatedAt);
  });
  let result: StateLedger = { ...layer, entries };
  for (const entry of candidates) {
    if (estimateJsonTokens(result) <= cap) break;
    if (protectedFields.has(entry.field)) continue;
    delete entries[entry.field];
    result = { ...layer, entries };
  }
  return result;
}

function observationSignature(record: ObservationRecord): string {
  const assertions = record.assertions
    .map((result) => `${result.index}:${result.passed}`)
    .join(',');
  const diff = record.ledgerDiff
    .map(
      (entry) => `${entry.field}:${JSON.stringify(entry.before)}->${JSON.stringify(entry.after)}`,
    )
    .join(',');
  return `${diff}|${assertions}`;
}

/**
 * Collapse runs of frames whose state signature did not change. A new frame
 * hash with identical ledger diff and assertion outcomes is animation only, so
 * only the first frame of each run (the state-change point) is retained.
 */
export function dedupeObservationRecords(
  records: readonly ObservationRecord[],
): ObservationRecord[] {
  const kept: ObservationRecord[] = [];
  let previous: string | undefined;
  for (const record of records) {
    const signature = observationSignature(record);
    if (signature === previous) continue;
    kept.push(record);
    previous = signature;
  }
  return kept;
}

function historyEvidence(
  history: readonly ObservationRecord[],
  maxFrames: number,
): Map<string, EvidenceRef> {
  const evidence = new Map<string, EvidenceRef>();
  for (const record of dedupeObservationRecords(history).slice(-maxFrames)) {
    evidence.set(record.stepId, { stepId: record.stepId, frameSha256: record.frame.sha256 });
  }
  return evidence;
}

export function assembleDecisionPackage(input: ContextInput): ContextResult {
  const { budget } = input;
  const reserve =
    budget.reserveTokens ??
    Math.min(1024, Math.max(128, Math.floor(budget.contextWindowTokens * 0.05)));
  const available = budget.contextWindowTokens - budget.maxOutputTokens - reserve;
  if (available <= 0) {
    throw new LingyiError(
      ERROR.MODEL_CAPABILITY_UNSUPPORTED,
      `context window ${budget.contextWindowTokens} leaves no room after output and reserves`,
      { detail: 'context_window_exceeded' },
    );
  }

  // TRD §4.9: constraints+goal 15%, skill 20%, ledger 15%, observation 30%,
  // trajectory 20% (hard cap). With session history the trajectory share is split
  // 10% history + 10% trajectory; the total stays 20%.
  const sessionHistory = normalizeHistoryLayer(input.sessionHistory ?? EMPTY_HISTORY_LAYER);
  const hasHistory = sessionHistory.turns.length > 0 || sessionHistory.summary !== undefined;
  const caps = {
    constraintsGoal: Math.floor(available * 0.15),
    skill: Math.floor(available * 0.2),
    ledger: Math.floor(available * 0.15),
    observation: Math.floor(available * 0.3),
    trajectory: Math.floor(available * (hasHistory ? 0.1 : 0.2)),
    history: Math.floor(available * (hasHistory ? 0.1 : 0)),
  };

  let compressed = false;
  let degraded = false;

  let history = sessionHistory;
  if (hasHistory && (history.turns.length > MAX_HISTORY_TURNS || history.tokens > caps.history)) {
    history = trimHistory(history, caps.history);
    compressed = true;
    degraded = true;
  }

  let trajectory = input.trajectory;
  if (estimateTrajectoryTokens(trajectory) > caps.trajectory) {
    trajectory = trimTrajectory(trajectory, caps.trajectory);
    compressed = true;
    degraded = true;
  }

  const evidenceByStep = historyEvidence(
    input.history ?? [],
    input.maxHistoryFrames ?? MAX_HISTORY_FRAMES,
  );
  if (evidenceByStep.size > 0) {
    trajectory = {
      ...trajectory,
      steps: trajectory.steps.map((step) => {
        if (step.evidence !== undefined) return step;
        const evidence = evidenceByStep.get(step.stepId);
        return evidence === undefined ? step : { ...step, evidence: [evidence] };
      }),
    };
  }

  let skill = input.skill;
  if (estimateSkillTokens(skill) > caps.skill) {
    skill = trimSkill(skill, caps.skill);
    compressed = true;
    degraded = true;
  }

  let observation = input.latest;
  if (observation.ocr.length > MAX_OCR_HITS) {
    observation = { ...observation, ocr: observation.ocr.slice(0, MAX_OCR_HITS) };
    compressed = true;
  }
  if (observation.anchors.length > MAX_ANCHOR_HITS) {
    observation = { ...observation, anchors: observation.anchors.slice(0, MAX_ANCHOR_HITS) };
    compressed = true;
  }
  if (observation.assertions.length > MAX_ASSERTIONS) {
    observation = { ...observation, assertions: observation.assertions.slice(0, MAX_ASSERTIONS) };
    compressed = true;
  }
  if (estimateObservationTokens(observation) > caps.observation) {
    observation = trimObservation(observation, caps.observation);
    compressed = true;
  }

  const protectedFields = new Set<string>();
  for (const assertion of input.goal.goalAssertions) {
    const field = 'ledgerField' in assertion ? assertion.ledgerField : undefined;
    if (field !== undefined) protectedFields.add(field);
  }
  let ledger = input.ledger;
  if (estimateJsonTokens(ledger) > caps.ledger) {
    ledger = trimLedger(ledger, caps.ledger, protectedFields);
    compressed = true;
  }

  const constraints = input.constraints;
  const goal = input.goal;
  const layerTokens: LayerTokens = {
    constraints: estimateJsonTokens(constraints),
    goal: estimateJsonTokens(goal),
    skill: estimateSkillTokens(skill),
    ledger: estimateJsonTokens(ledger),
    observation: estimateObservationTokens(observation),
    trajectory: estimateTrajectoryTokens(trajectory),
    history: history.tokens,
  };
  const totalTokens = Object.values(layerTokens).reduce((sum, value) => sum + value, 0);

  if (totalTokens > available) {
    throw new LingyiError(
      ERROR.MODEL_CAPABILITY_UNSUPPORTED,
      `decision package needs ${totalTokens} tokens but only ${available} are available`,
      { detail: 'context_window_exceeded' },
    );
  }

  return {
    package: { constraints, goal, skill, ledger, observation, trajectory, history },
    report: { totalTokens, layerTokens, compressed, degraded },
  };
}
