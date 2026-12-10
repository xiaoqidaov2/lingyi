import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DecisionInput, DecisionPackage } from '../../src/contracts/model.js';
import { buildSystemPrompt, buildUserText } from '../../src/model/prompt.js';

function decisionInput(): DecisionInput {
  const pkg: DecisionPackage = {
    constraints: {
      systemPolicy: 'structured actions only',
      dangerousElements: [],
      tools: ['applyPatch'],
      budget: { maxSteps: 10, maxDurationMs: 60_000, maxTokens: 10_000 },
      budgetRemaining: { stepsUsed: 1, durationMs: 1, tokensUsed: 1, costUsed: null },
    },
    goal: {
      goalText: 'fix the failing test',
      taskGoalType: 'coding',
      goalAssertions: [],
      authorizations: [],
    },
    skill: { sections: [] },
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    observation: {
      frame: null,
      anchors: [],
      ocr: [],
      assertions: [],
      capturedAt: new Date(0).toISOString(),
    },
    trajectory: {
      steps: [],
      summaries: [],
      toolResult: {
        stepId: 'step-002',
        actionKind: 'shell',
        ok: true,
        summary: 'exit=1\nstderr:\nAssertionError: expected 1 to equal 2',
        truncated: true,
        artifact: {
          relPath: 'tool-results/run-1/step-002/shell.json',
          bytes: 20_000,
          sha256: 'a'.repeat(64),
        },
      },
    },
  };
  return {
    package: pkg,
    tools: ['applyPatch', 'readFile'],
    budgetRemaining: pkg.constraints.budgetRemaining,
  };
}

test('the system prompt teaches patches, ranges, and tail-preserving results', () => {
  const prompt = buildSystemPrompt(['applyPatch', 'readFile', 'searchFiles']);
  assert.match(prompt, /"kind":"applyPatch"/);
  assert.match(prompt, /"offset":120,"limit":80/);
  assert.match(prompt, /Never rewrite a whole file/);
  assert.match(prompt, /keep the END/);
});

test('the decision message carries the latest tool result and its artifact', () => {
  const text = buildUserText(decisionInput());
  assert.match(text, /last tool result #step-002 shell/);
  assert.match(text, /AssertionError: expected 1 to equal 2/);
  assert.match(text, /artifact tool-results\/run-1\/step-002\/shell\.json/);
});
