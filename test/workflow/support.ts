import type { Frame } from '../../src/contracts/device.js';
import type {
  Assertion,
  ParamDefinition,
  Workflow,
  WorkflowRef,
  WorkflowStep,
} from '../../src/contracts/workflow.js';
import { DEFAULT_BACKOFF_POLICY, workflowSchema } from '../../src/contracts/workflow.js';
import type { AssertionEvaluation, AssertionEvaluator } from '../../src/core/loop/ports.js';
import { HASH_A } from '../loop/fixtures.js';

/**
 * Fixtures for the Workflow rerun suite. The loop fakes live in
 * `test/loop/fixtures.ts` and are reused unchanged; this file only builds
 * contract-legal Workflows and the assertion doubles a rerun needs.
 */

/** `template` assertion carrying a label; verdicts are keyed by label. */
export function labelAssertion(label: string, ledgerField?: string): Assertion {
  return {
    kind: 'template',
    templateId: label,
    region: { x: 0, y: 0, width: 1, height: 1 },
    threshold: 0.9,
    ...(ledgerField === undefined ? {} : { ledgerField }),
  };
}

/** Labels of a batch, so a script can decide per assertion. */
export function labelsOf(assertions: readonly Assertion[]): string[] {
  return assertions.map((assertion) =>
    assertion.kind === 'template' ? assertion.templateId : `combined:${assertion.kind}`,
  );
}

export type AssertionCall = { labels: string[]; frameSha: string };

/** `AssertionEvaluator` double with per-call verdicts, for driving a source directly. */
export function makeAssertions(verdict: (labels: string[]) => boolean): {
  evaluator: AssertionEvaluator;
  calls: AssertionCall[];
} {
  const calls: AssertionCall[] = [];
  const evaluator: AssertionEvaluator = {
    evaluate: async (args): Promise<AssertionEvaluation> => {
      const labels = labelsOf(args.assertions);
      calls.push({ labels, frameSha: args.frame.contentHash });
      const passed = verdict(labels);
      return {
        passed,
        results: labels.map((_, index) =>
          passed
            ? { index, kind: 'template' as const, passed: true, elapsedMs: 1 }
            : {
                index,
                kind: 'template' as const,
                passed: false,
                elapsedMs: 1,
                failure: { reason: 'not found' },
              },
        ),
      };
    },
  };
  return { evaluator, calls };
}

type StepOverrides = Partial<Omit<WorkflowStep, 'action'>> & { action: WorkflowStep['action'] };

export function makeStep(overrides: StepOverrides): WorkflowStep {
  return {
    stepId: overrides.stepId ?? 'step-1',
    name: overrides.name ?? 'step',
    action: overrides.action,
    preconditions: overrides.preconditions ?? [],
    postconditions: overrides.postconditions ?? [],
    ledgerWrites: overrides.ledgerWrites ?? [],
    timeoutMs: overrides.timeoutMs ?? 5_000,
    maxRetries: overrides.maxRetries ?? 0,
    backoff: overrides.backoff ?? DEFAULT_BACKOFF_POLICY,
    sideEffect: overrides.sideEffect ?? 'reversible',
    unattendedAllowed: overrides.unattendedAllowed ?? true,
    onFailure: overrides.onFailure ?? 'stop',
    ...(overrides.failureHandler === undefined ? {} : { failureHandler: overrides.failureHandler }),
  };
}

/** A `click` step; pre/postconditions default to the `pre`/`post` labels. */
export function clickStep(stepId: string, overrides: Partial<StepOverrides> = {}): WorkflowStep {
  return makeStep({
    stepId,
    name: stepId,
    action: { kind: 'click', target: { strategy: 'normalized', x: 0.5, y: 0.5 } },
    preconditions: [labelAssertion('pre')],
    postconditions: [labelAssertion('post')],
    ...overrides,
  });
}

export const WORKFLOW_REF: WorkflowRef = {
  id: 'workflow-test',
  version: '1.0.0',
  contentHash: HASH_A,
};

export type WorkflowOverrides = {
  steps: WorkflowStep[];
  goalAssertions?: Assertion[];
  params?: ParamDefinition[];
  progressFields?: string[];
  noProgressWindowSteps?: number;
  entryAssertions?: Assertion[];
};

/** Builds a Workflow and validates it, so every fixture is a real published asset. */
export function makeWorkflow(overrides: WorkflowOverrides): Workflow {
  const candidate = {
    schemaVersion: 1 as const,
    id: WORKFLOW_REF.id,
    version: WORKFLOW_REF.version,
    name: 'rerun fixture',
    compatibility: {
      platform: 'windows' as const,
      gameProfileRef: { id: 'game', version: '1.0.0', contentHash: HASH_A },
      windowMode: ['windowed' as const],
      referenceClientArea: { width: 1280, height: 720 },
      aspectRatio: '16:9',
      dpi: 96,
      locale: 'zh-CN',
      screenshotSpace: { width: 1280, height: 720 },
    },
    params: overrides.params ?? [],
    steps: overrides.steps,
    entryAssertions: overrides.entryAssertions ?? [labelAssertion('entry')],
    goalAssertions: overrides.goalAssertions ?? [labelAssertion('goal')],
    progressFields: overrides.progressFields ?? ['stage'],
    noProgressWindowSteps: overrides.noProgressWindowSteps ?? 3,
  };
  const parsed = workflowSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(
      `workflow fixture is invalid: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  return parsed.data;
}

/** Frame the source hands to the assertion double; the loop's own frames are used. */
export const NO_FRAME = undefined satisfies Frame | undefined;
