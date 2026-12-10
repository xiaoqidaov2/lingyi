import type { TerminalState } from '../../contracts/common.js';
import type { HistoryLayer, HistoryTurn, ModelPort } from '../../contracts/model.js';
import { historyLayerSchema } from '../../contracts/model.js';
import {
  estimateHistoryTokens,
  MAX_HISTORY_SUMMARY_TOKENS,
  MAX_HISTORY_TURNS,
  truncateText,
} from '../loop/context.js';
import { readTrace } from '../trace/trace-sink.js';

/**
 * Session history bridge (TRD §4.9): `StoredSession.items` → `HistoryTurn[]` →
 * `HistoryLayer` for the model.
 *
 * The raw session record is the only source of round boundaries; the evidence is
 * derived from each round's Trace (`TraceStep.toolResult.summary` and the `done`
 * reason). Model prose and full tool output never enter the history layer.
 */

/** The subset of a stored conversation item the bridge reads. */
export type SessionHistoryItem = {
  kind: string;
  itemId?: string;
  text?: string;
  runId?: string;
  terminal?: TerminalState;
  summary?: string;
  at?: string;
};

export type SessionHistoryRunExtras = {
  terminated?: { tracePath?: string };
};

export type SessionHistorySession = {
  items: readonly SessionHistoryItem[];
  runExtras?: Readonly<Record<string, SessionHistoryRunExtras>>;
};

export type DeriveTurnsArgs = {
  session: SessionHistorySession;
  /**
   * The current round's `user_goal` item id: everything from it onward is
   * excluded, so the current goal only appears in the current user message.
   */
  currentGoalItemId?: string;
  /** Test seam; defaults to the Trace reader. */
  readTraceSteps?: (tracePath: string) => Promise<readonly SessionTraceStep[]>;
};

type SessionTraceStep = {
  action: { kind: string; reason?: string | undefined };
  toolResult?: { summary?: string | undefined } | undefined;
};

const MAX_EVIDENCE_LINES = 6;
const MAX_EVIDENCE_CHARS = 200;

type OpenTurn = {
  goalText: string;
  at: string;
};

/**
 * Pair each `user_goal` with the first following `agent_conclusion`, keeping
 * only rounds that ended before the current round. Unfinished rounds and UI-only
 * items (`agent_progress`, `card`, `system_notice`, `user_correction`) are not
 * history.
 */
export async function deriveHistoryTurns(args: DeriveTurnsArgs): Promise<HistoryTurn[]> {
  const read = args.readTraceSteps ?? ((tracePath: string) => readTrace(tracePath));
  const traceCache = new Map<string, readonly SessionTraceStep[]>();
  const turns: HistoryTurn[] = [];
  let open: OpenTurn | undefined;

  for (const item of args.session.items) {
    if (item.kind === 'user_goal' && item.text !== undefined) {
      if (args.currentGoalItemId !== undefined && item.itemId === args.currentGoalItemId) break;
      open = { goalText: item.text, at: item.at ?? new Date(0).toISOString() };
      continue;
    }
    if (item.kind !== 'agent_conclusion' || open === undefined) continue;
    const runId = item.runId;
    const evidence: string[] = [];
    let closingReason: string | undefined;
    const tracePath =
      runId === undefined ? undefined : args.session.runExtras?.[runId]?.terminated?.tracePath;
    if (tracePath !== undefined) {
      let steps: readonly SessionTraceStep[] | undefined = traceCache.get(tracePath);
      if (steps === undefined) {
        steps = await read(tracePath);
        traceCache.set(tracePath, steps);
      }
      for (const step of steps.slice(-MAX_EVIDENCE_LINES)) {
        const summary = step.toolResult?.summary;
        if (summary !== undefined && summary.length > 0) {
          evidence.push(
            summary.length <= MAX_EVIDENCE_CHARS
              ? summary
              : `${summary.slice(0, MAX_EVIDENCE_CHARS - 1)}…`,
          );
        }
        if (step.action.kind === 'done' && step.action.reason !== undefined) {
          closingReason = step.action.reason;
        }
      }
    }
    turns.push({
      goalText: open.goalText,
      ...(item.terminal === undefined || item.summary === undefined
        ? {}
        : { conclusion: { terminal: item.terminal, summary: item.summary } }),
      ...(closingReason === undefined ? {} : { closingReason }),
      evidence,
      ...(runId === undefined ? {} : { runId }),
      at: item.at ?? open.at,
    });
    open = undefined;
  }
  return turns;
}

export type SummarizeTurns = (turns: readonly HistoryTurn[]) => Promise<string | undefined>;

export type DeriveHistoryLayerArgs = DeriveTurnsArgs & {
  /** Optional model summary for rounds older than the retained three. */
  summarize?: SummarizeTurns;
};

/** Deterministic fallback when no summarizer is wired or it fails (TRD §4.9 rule 5). */
export function deterministicHistorySummary(turns: readonly HistoryTurn[]): string {
  const lines = turns.map((turn) => {
    const conclusion =
      turn.conclusion === undefined
        ? 'no conclusion'
        : `${turn.conclusion.terminal}: ${turn.conclusion.summary}`;
    return `${turn.goalText} → ${conclusion}`;
  });
  return truncateText(lines.join('\n'), MAX_HISTORY_SUMMARY_TOKENS);
}

/**
 * Build the layer: the newest three ended rounds stay verbatim; older rounds are
 * summarized (model first, deterministic fallback); if the summary itself fails
 * or overflows, context assembly drops the oldest rounds deterministically.
 */
export async function deriveHistoryLayer(args: DeriveHistoryLayerArgs): Promise<HistoryLayer> {
  const turns = await deriveHistoryTurns(args);
  const recent = turns.slice(-MAX_HISTORY_TURNS);
  const older = turns.slice(0, Math.max(0, turns.length - MAX_HISTORY_TURNS));
  let summary: string | undefined;
  if (older.length > 0) {
    if (args.summarize !== undefined) {
      try {
        const produced = await args.summarize(older);
        if (produced !== undefined && produced.trim().length > 0) summary = produced.trim();
      } catch {
        summary = undefined;
      }
    }
    summary ??= deterministicHistorySummary(older);
    summary = truncateText(summary, MAX_HISTORY_SUMMARY_TOKENS);
  }
  const layer: HistoryLayer = {
    turns: recent,
    ...(summary === undefined ? {} : { summary }),
    tokens: estimateHistoryTokens({ turns: recent, ...(summary === undefined ? {} : { summary }) }),
    compressed: older.length > 0,
    droppedTurns: 0,
  };
  return historyLayerSchema.parse(layer);
}

/** Model-backed summarizer for the older rounds; `degraded` falls back deterministically. */
export function modelTurnSummarizer(model: ModelPort, timeoutMs = 30_000): SummarizeTurns {
  return async (turns) => {
    const controller = new AbortController();
    const result = await model.summarize(
      {
        steps: turns.map((turn, index) => ({
          stepId: `history-${index + 1}`,
          seq: index + 1,
          actionKind: 'done' as const,
          result: 'success' as const,
          brief: deterministicHistorySummary([turn]),
        })),
        previousSummaries: [],
        maxTokens: MAX_HISTORY_SUMMARY_TOKENS,
      },
      { signal: controller.signal, timeoutMs, parseRetries: 0 },
    );
    return result.degraded ? undefined : result.text;
  };
}
