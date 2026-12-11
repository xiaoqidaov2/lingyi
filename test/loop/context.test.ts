import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FrameRef } from '../../src/contracts/common.js';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type {
  AnchorHit,
  ConstraintsLayer,
  GoalLayer,
  HistoryLayer,
  OcrHit,
  SkillLayer,
  TrajectoryStep,
} from '../../src/contracts/model.js';
import type { BudgetPolicy, StateLedger } from '../../src/contracts/run.js';
import { estimateImageTokens } from '../../src/contracts/tokens.js';
import {
  assembleDecisionPackage,
  type ContextInput,
  dedupeObservationRecords,
  estimateTextTokens,
  type ObservationRecord,
  truncateText,
} from '../../src/core/loop/context.js';
import { assertionResult, HASH_A, START_MS } from './fixtures.js';

const BUDGET: BudgetPolicy = { maxSteps: 10, maxDurationMs: 60_000, maxTokens: 10_000 };

const constraints: ConstraintsLayer = {
  systemPolicy: 'Structured actions only.',
  dangerousElements: ['confirm purchase'],
  tools: ['screenshot', 'tap', 'done'],
  budget: BUDGET,
  budgetRemaining: {
    stepsLeft: 3,
    durationLeftMs: 59_000,
    tokensLeft: 9_500,
    costLeft: null,
  },
};

const goal: GoalLayer = {
  goalText: 'Open the settings dialog',
  taskGoalType: 'navigation',
  goalAssertions: [
    {
      kind: 'template',
      templateId: 'goal',
      region: { x: 0, y: 0, width: 1, height: 1 },
      threshold: 0.9,
      ledgerField: 'screen',
    },
  ],
  authorizations: [],
};

function frameRef(index: number): FrameRef {
  return {
    sha256: `${index}`.padStart(64, '0'),
    relPath: `frames/${index}.png`,
    width: 1280,
    height: 720,
    space: 'screenshot',
    kind: 'full',
    capturedAt: new Date(START_MS).toISOString(),
  };
}

function ledgerWith(fields: Record<string, string | number>): StateLedger {
  const entries: StateLedger['entries'] = {};
  for (const [field, value] of Object.entries(fields)) {
    entries[field] = {
      field,
      value,
      source: 'observation',
      confidence: 'confirmed',
      stale: false,
      updatedAt: new Date(START_MS).toISOString(),
    };
  }
  return { schemaVersion: 1, entries, pendingSideEffects: [] };
}

function trajectoryOf(count: number, brief = 'tap the start button'): TrajectoryStep[] {
  return Array.from({ length: count }, (_, index) => ({
    stepId: `step-${String(index + 1).padStart(3, '0')}`,
    seq: index + 1,
    actionKind: 'tap' as const,
    result: 'success' as const,
    brief,
  }));
}

function ocrHits(count: number): OcrHit[] {
  return Array.from({ length: count }, (_, index) => ({
    text: `label ${index}`,
    region: { x: 0, y: 0, width: 0.1, height: 0.05 },
  }));
}

function anchorHits(count: number): AnchorHit[] {
  return Array.from({ length: count }, (_, index) => ({
    strategy: 'template' as const,
    label: `anchor ${index}`,
    point: { x: 0.5, y: 0.5 },
  }));
}

function baseInput(overrides: Partial<ContextInput> = {}): ContextInput {
  return {
    budget: { contextWindowTokens: 100_000, maxOutputTokens: 2_000 },
    constraints,
    goal,
    skill: { sections: [] },
    ledger: ledgerWith({ screen: 'main menu' }),
    latest: {
      frame: frameRef(1),
      anchors: [],
      ocr: [],
      assertions: [assertionResult(0, false)],
      capturedAt: new Date(START_MS).toISOString(),
    },
    history: [],
    trajectory: { steps: [], summaries: [] },
    ...overrides,
  };
}

test('assembles all six layers and reports per-layer tokens', () => {
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      skill: {
        sections: [
          {
            skillId: 'skill-1',
            version: '1.0.0',
            title: 'Tap',
            content: 'Tap the button.',
            truncated: false,
          },
        ],
      },
      trajectory: { steps: trajectoryOf(2), summaries: [] },
    }),
  );

  assert.equal(decision.constraints.systemPolicy, 'Structured actions only.');
  assert.equal(decision.goal.goalText, 'Open the settings dialog');
  assert.equal(decision.skill.sections.length, 1);
  assert.equal(decision.ledger.entries.screen?.value, 'main menu');
  assert.equal(decision.observation.frame?.sha256, frameRef(1).sha256);
  assert.equal(decision.trajectory.steps.length, 2);
  assert.equal(report.compressed, false);
  assert.equal(report.degraded, false);
  assert.equal(
    report.totalTokens,
    Object.values(report.layerTokens).reduce((sum, value) => sum + value, 0),
  );
  assert.ok(report.layerTokens.observation >= 1000, 'a full frame is counted');
});

test('history frames never enter the package; only the latest frame is sent', () => {
  const history: ObservationRecord[] = [
    {
      stepId: 'step-001',
      frame: frameRef(1),
      anchors: [],
      ocr: [{ text: 'old', region: { x: 0, y: 0, width: 0.1, height: 0.1 } }],
      assertions: [assertionResult(0, true)],
      ledgerDiff: [],
    },
  ];
  const { package: decision } = assembleDecisionPackage(
    baseInput({
      history,
      latest: {
        frame: frameRef(2),
        anchors: [],
        ocr: [],
        assertions: [],
        capturedAt: new Date(START_MS).toISOString(),
      },
    }),
  );

  assert.equal(decision.observation.frame?.sha256, frameRef(2).sha256);
  assert.equal(decision.observation.ocr.length, 0, 'historical OCR is not re-sent as an image');
});

test('consecutive frames without a state change collapse to the change points', () => {
  const record = (
    step: number,
    passed: boolean,
    diff: ObservationRecord['ledgerDiff'],
  ): ObservationRecord => ({
    stepId: `step-00${step}`,
    frame: frameRef(step),
    anchors: [],
    ocr: [],
    assertions: [assertionResult(0, passed)],
    ledgerDiff: diff,
  });
  const kept = dedupeObservationRecords([
    record(1, false, []),
    record(2, false, []),
    record(3, false, [{ field: 'screen', before: 'menu', after: 'dialog' }]),
    record(4, false, [{ field: 'screen', before: 'menu', after: 'dialog' }]),
  ]);

  assert.deepEqual(
    kept.map((item) => item.stepId),
    ['step-001', 'step-003'],
  );
});

test('trajectory over its 20% share is trimmed and marked degraded', () => {
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      budget: { contextWindowTokens: 6_000, maxOutputTokens: 1_000 },
      trajectory: {
        steps: trajectoryOf(80, 'tap a control that keeps moving'),
        summaries: ['old summary', 'mid summary', 'new summary'],
      },
    }),
  );

  assert.equal(report.compressed, true);
  assert.equal(report.degraded, true);
  assert.ok(decision.trajectory.steps.length < 80);
  assert.ok(decision.trajectory.summaries.length <= 2);
  // Usable window 6000 - 1000 output - 300 reserve = 4700; the layer cap is 20%.
  assert.ok(
    report.layerTokens.trajectory <= Math.floor(4700 * 0.2),
    `trajectory used ${report.layerTokens.trajectory} tokens`,
  );
  // The newest steps survive; the oldest are dropped.
  assert.equal(decision.trajectory.steps.at(-1)?.stepId, 'step-080');
});

test('skill sections are cut to the most relevant prefix and the last one is truncated', () => {
  const sections = Array.from({ length: 6 }, (_, index) => ({
    skillId: `skill-${index}`,
    version: '1.0.0',
    title: `Section ${index}`,
    content: 'x'.repeat(8_000),
    truncated: false,
  }));
  const skill: SkillLayer = { sections };
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      budget: { contextWindowTokens: 8_000, maxOutputTokens: 1_000 },
      skill,
    }),
  );

  assert.equal(report.compressed, true);
  assert.ok(decision.skill.sections.length < sections.length);
  assert.equal(decision.skill.sections.at(-1)?.truncated, true);
});

test('observation lists are capped so anchors and OCR never crowd out the frame', () => {
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      latest: {
        frame: frameRef(1),
        anchors: anchorHits(200),
        ocr: ocrHits(200),
        assertions: Array.from({ length: 40 }, (_, index) => assertionResult(index, true)),
        capturedAt: new Date(START_MS).toISOString(),
      },
    }),
  );

  assert.equal(report.compressed, true);
  assert.ok(decision.observation.ocr.length <= 20);
  assert.ok(decision.observation.anchors.length <= 20);
  assert.ok(decision.observation.assertions.length <= 10);
  assert.equal(decision.observation.frame?.sha256, frameRef(1).sha256);
});

test('stale ledger entries are trimmed first and goal-linked fields survive', () => {
  const fields: Record<string, string> = {};
  for (let index = 0; index < 120; index += 1)
    fields[`field.${index}`] = `value ${index}`.repeat(4);
  fields.screen = 'settings dialog';
  const ledger = ledgerWith(fields);
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({
      budget: { contextWindowTokens: 6_000, maxOutputTokens: 1_000 },
      ledger,
    }),
  );

  assert.equal(report.compressed, true);
  assert.equal(decision.ledger.entries.screen?.value, 'settings dialog');
  assert.ok(Object.keys(decision.ledger.entries).length < Object.keys(fields).length);
});

test('constraints and goal are never trimmed, and an impossible package fails loudly', () => {
  const hugeGoal: GoalLayer = {
    ...goal,
    goalText: 'g'.repeat(20_000),
  };
  assert.throws(
    () =>
      assembleDecisionPackage(
        baseInput({
          budget: { contextWindowTokens: 4_000, maxOutputTokens: 1_000 },
          goal: hugeGoal,
        }),
      ),
    (error: unknown) =>
      error instanceof LingyiError &&
      error.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED &&
      error.detail === 'context_window_exceeded',
  );
});

test('a window too small for output and reserves is refused', () => {
  assert.throws(
    () =>
      assembleDecisionPackage(
        baseInput({ budget: { contextWindowTokens: 1_000, maxOutputTokens: 2_000 } }),
      ),
    (error: unknown) =>
      error instanceof LingyiError && error.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED,
  );
});

test('token estimates and text truncation are deterministic', () => {
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('中文'), 2);
  assert.equal(truncateText('abcdefgh', 10), 'abcdefgh');
  const cut = truncateText('x'.repeat(400), 10);
  assert.ok(cut.endsWith('…'));
  assert.ok(estimateTextTokens(cut) <= 10);
  assert.equal(truncateText('anything', 0), '');
  assert.equal(
    assembleDecisionPackage(baseInput()).package.constraints.systemPolicy,
    constraints.systemPolicy,
  );
  assert.equal(HASH_A.length, 64);
});

test('image tokens come from the size table, with the tiling rule as fallback', () => {
  assert.equal(estimateImageTokens(1280, 720), 1105);
  assert.equal(estimateImageTokens(1920, 1080), 2125);
  // 640×360 → 2×1 tiles → 85 + 170×2.
  assert.equal(estimateImageTokens(640, 360), 425);

  const large = frameRef(1);
  const report = assembleDecisionPackage(
    baseInput({
      latest: {
        frame: { ...large, width: 1920, height: 1080 },
        anchors: [],
        ocr: [],
        assertions: [],
        capturedAt: new Date(START_MS).toISOString(),
      },
    }),
  ).report;
  assert.ok(
    report.layerTokens.observation >= 2125,
    `expected the 1080p image estimate, got ${report.layerTokens.observation}`,
  );
});

function historyLayer(count: number): HistoryLayer {
  return {
    turns: Array.from({ length: count }, (_, index) => ({
      goalText: `round ${index + 1}`,
      conclusion: { terminal: 'Done' as const, summary: `finished ${index + 1}` },
      evidence: [`evidence ${index + 1}`],
      at: new Date(START_MS + index).toISOString(),
    })),
    summary: 'older rounds',
    tokens: 0,
    compressed: false,
    droppedTurns: 0,
  };
}

test('session history is the seventh layer and is trimmed to the newest three rounds', () => {
  const { package: decision, report } = assembleDecisionPackage(
    baseInput({ sessionHistory: historyLayer(5) }),
  );
  assert.equal(decision.history.turns.length, 3);
  assert.equal(decision.history.turns[0]?.goalText, 'round 3');
  assert.equal(decision.history.droppedTurns, 2);
  assert.equal(decision.history.compressed, true);
  assert.ok(report.layerTokens.history > 0);
  assert.ok(
    report.layerTokens.trajectory <= Math.floor(0.1 * (100_000 - 2_000 - 1_024)),
    `trajectory used ${report.layerTokens.trajectory}`,
  );
  assert.ok(report.compressed);
});

test('without session history the trajectory layer keeps its full 20 percent', () => {
  const { package: decision, report } = assembleDecisionPackage(baseInput());
  assert.deepEqual(decision.history.turns, []);
  assert.equal(decision.history.tokens, 0);
  assert.equal(report.layerTokens.history, 0);
  assert.ok(
    report.layerTokens.trajectory <= Math.floor(0.2 * (100_000 - 2_000 - 1_024)) + 1,
    `trajectory used ${report.layerTokens.trajectory}`,
  );
});
