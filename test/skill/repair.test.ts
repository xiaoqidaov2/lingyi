import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AtomicEdit, EvidencePackage } from '../../src/contracts/candidate.js';
import { skillCandidateSchema, workflowCandidateSchema } from '../../src/contracts/candidate.js';
import type { Trace, TraceStep } from '../../src/contracts/trace.js';
import { traceSchema } from '../../src/contracts/trace.js';
import { compile } from '../../src/core/compiler/compile.js';
import {
  createRepairJob,
  REPAIR_EDIT_BUDGET,
  type RejectedCandidateRecord,
  type RepairJobDeps,
  sequenceSimilarity,
} from '../../src/core/skill/repair.js';
import { AssetStore } from '../../src/core/store/asset-store.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);
const CREATED_AT = '2026-12-08T08:00:00.000Z';

function frame(sha: string) {
  return {
    sha256: sha,
    relPath: `blobs/sha256/${sha.slice(0, 2)}/${sha}.png`,
    width: 960,
    height: 540,
    space: 'screenshot' as const,
    kind: 'full' as const,
    capturedAt: '2026-12-08T07:00:00.000Z',
  };
}

function step(seq: number, overrides: Partial<TraceStep> = {}): TraceStep {
  return {
    seq,
    startedAt: '2026-12-08T07:00:00.000Z',
    durationMs: 320,
    beforeFrame: frame(SHA_A),
    action: {
      kind: 'tap',
      target: {
        strategy: 'normalized',
        x: 0.5,
        y: 0.5,
        region: { x: 0.4, y: 0.45, width: 0.2, height: 0.1 },
      },
      sideEffect: 'reversible',
    },
    assertionResults: [{ index: 0, kind: 'element', passed: true, elapsedMs: 40 }],
    status: 'success',
    ...overrides,
  };
}

/** 一条成功探索 Trace：点「开始」，等任务开始，关掉对话。 */
function fixtureTrace(traceId = 'trace-syn-001'): Trace {
  return traceSchema.parse({
    schemaVersion: 1,
    traceId,
    source: 'exploration',
    gameProfileRef: { id: 'game.demo', version: '1.0.0', contentHash: SHA_D },
    goal: {
      text: 'start the quest',
      taskGoalType: 'start_quest',
      goalAssertions: [
        {
          kind: 'ocr',
          mode: 'contains',
          text: 'Quest Started',
          region: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
          threshold: 0.86,
          ledgerField: 'quest.stage',
        },
      ],
    },
    env: {
      schemaVersion: 1,
      gameProfileRef: { id: 'game.demo', version: '1.0.0', contentHash: SHA_D },
      windowClass: 'DemoGameWindow',
      windowMode: 'windowed',
      clientArea: { width: 1920, height: 1080 },
      dpi: 96,
      screenshotSpace: { width: 960, height: 540 },
      captureMode: 'frame_pool',
      displayHandleResolution: 'matched',
      monitorTopologySignature: 'mono-1920x1080',
      contentProtected: false,
      inputMode: 'post_message',
      maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
      piVersion: '1.0.0',
      binding: { package: 'game-input-binding', version: '5.14.2' },
      hostIntegrity: 'medium',
      gameIntegrity: 'medium',
      windowsBuild: '10.0.26100',
      recordedAt: '2026-12-08T06:59:00.000Z',
    },
    startedAt: '2026-12-08T07:00:00.000Z',
    endedAt: '2026-12-08T07:00:05.000Z',
    result: 'success',
    steps: [
      step(1, { beforeFrame: frame(SHA_A), afterFrame: frame(SHA_B) }),
      step(2, {
        beforeFrame: frame(SHA_B),
        afterFrame: frame(SHA_C),
        action: {
          kind: 'wait',
          sideEffect: 'readOnly',
          until: [
            {
              kind: 'ocr',
              mode: 'contains',
              text: 'Quest Started',
              region: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
              threshold: 0.8,
            },
          ],
        },
      }),
      step(3, {
        beforeFrame: frame(SHA_C),
        afterFrame: frame(SHA_D),
        action: {
          kind: 'key',
          keys: ['Escape'],
          sideEffect: 'readOnly',
          until: [
            {
              kind: 'element',
              state: 'disappears',
              target: { strategy: 'normalized', x: 0.5, y: 0.5 },
              region: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
            },
          ],
        },
      }),
    ],
    modelCalls: [
      {
        callId: 'call-1',
        purpose: 'repair',
        usage: { inputTokens: 1200, outputTokens: 90 },
        at: '2026-12-08T07:00:01.000Z',
      },
    ],
    userMarks: [{ seq: 1, mark: 'success' }],
    retention: { pinned: false, referencePins: [] },
  });
}

function edit(section: string, text: string, op: AtomicEdit['op'] = 'replace'): AtomicEdit {
  return { section, op, normalizedText: text };
}

/** 每处编辑都指向 trace 第 1 步。 */
function evidence(traceId: string, editCount: number, seq = 1): EvidencePackage {
  return {
    traces: [{ traceId, seq }],
    editEvidence: Array.from({ length: editCount }, (_, index) => ({
      editIndex: index,
      refs: [{ traceId, seq }],
    })),
  };
}

function deps(overrides: Partial<RepairJobDeps> = {}): RepairJobDeps {
  const trace = fixtureTrace();
  return {
    traces: [trace],
    createdAt: CREATED_AT,
    ...overrides,
  };
}

test('the job exposes no device or input method and never reads a device port', () => {
  let touched = 0;
  const device = new Proxy(
    {},
    {
      get() {
        touched += 1;
        throw new Error('repair job must not touch the device');
      },
    },
  );
  const job = createRepairJob({ ...deps(), device } as unknown as RepairJobDeps);
  const outcome = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'press start then wait')],
    evidence: evidence('trace-syn-001', 1),
    expectedBenefit: 'fewer exploration steps',
    regressionSurface: ['quest_start'],
  });

  assert.equal(outcome.ok, true);
  assert.equal(touched, 0);
  const names = Object.keys(job).map((name) => name.toLowerCase());
  for (const banned of ['tap', 'click', 'key', 'sendinput', 'press', 'screenshot']) {
    assert.equal(
      names.some((name) => name.includes(banned)),
      false,
      `job exposes ${banned}`,
    );
  }
});

test('inspect reports published asset hashes unchanged by any proposal', () => {
  const job = createRepairJob(
    deps({ published: [{ id: 'skill.quest', version: '1.0.0', contentHash: SHA_A }] }),
  );
  const before = job.inspect();
  job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'press start')],
    evidence: evidence('trace-syn-001', 1),
    expectedBenefit: 'shorter path',
    regressionSurface: [],
  });
  assert.deepEqual(job.inspect().publishedAssetHashes, before.publishedAssetHashes);
});

test('every evolution kind produces a schema-valid candidate of the right shape', () => {
  const kinds = ['create', 'revise', 'merge', 'split', 'obsolete'] as const;
  for (const kind of kinds) {
    // 每种操作单独一个作业：前一个候选占住该 Skill 的活跃槽位（F-38）。
    const outcome = createRepairJob(deps()).proposeSkill({
      kind,
      skillId: 'skill.quest',
      baseVersion: '1.0.0',
      edits: [edit('steps', `${kind} body`)],
      evidence: evidence('trace-syn-001', 1),
      expectedBenefit: `${kind} benefit`,
      regressionSurface: ['quest_start'],
    });
    assert.equal(outcome.ok, true, kind);
    if (!outcome.ok) continue;
    assert.equal(skillCandidateSchema.safeParse(outcome.candidate).success, true, kind);
    assert.equal(outcome.candidate.kind, kind);
    assert.equal(outcome.candidate.status, 'ready_for_review');
  }

  const noop = createRepairJob(deps()).proposeSkill({
    kind: 'no_evolution',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [],
    evidence: evidence('trace-syn-001', 0),
    expectedBenefit: 'nothing reusable yet',
    regressionSurface: [],
  });
  assert.equal(noop.ok, true);
  if (!noop.ok) return;
  assert.equal(noop.candidate.edits.length, 0);
  assert.equal(noop.candidate.status, 'shelved');
});

test('no_evolution that carries edits is rejected instead of producing a hybrid', () => {
  const job = createRepairJob(deps());
  const outcome = job.proposeSkill({
    kind: 'no_evolution',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'press start')],
    evidence: evidence('trace-syn-001', 1),
    expectedBenefit: 'none',
    regressionSurface: [],
  });
  assert.equal(outcome.ok, false);
});

test('six atomic edits reject the whole candidate without truncation', () => {
  const job = createRepairJob(deps());
  const edits = Array.from({ length: 6 }, (_, index) => edit('steps', `edit ${index}`));
  const outcome = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits,
    evidence: evidence('trace-syn-001', 6),
    expectedBenefit: 'six changes',
    regressionSurface: [],
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.rejection.code, 'CANDIDATE_INVALID');
  assert.equal(outcome.rejection.detail, 'edit_budget_exceeded');
  assert.equal(outcome.rejection.controlFlow, false);

  const atBudget = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: edits.slice(0, REPAIR_EDIT_BUDGET),
    evidence: evidence('trace-syn-001', REPAIR_EDIT_BUDGET),
    expectedBenefit: 'four changes',
    regressionSurface: [],
  });
  assert.equal(atBudget.ok, true);
});

test('rejected direction above 0.80 is blocked and names the hit candidate', () => {
  const history: RejectedCandidateRecord[] = [
    {
      candidateId: 'cand_rejected_1',
      reason: 'user rejected: wrong boundary',
      edits: [edit('steps', 'press start'), edit('steps', 'wait for banner')],
    },
  ];
  const job = createRepairJob(deps({ rejections: history }));
  const outcome = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'press start'), edit('steps', 'wait for banner')],
    evidence: evidence('trace-syn-001', 2),
    expectedBenefit: 'same direction again',
    regressionSurface: [],
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.rejection.detail, 'rejected_direction_repeat');
  assert.match(outcome.rejection.message, /cand_rejected_1/);
  assert.match(outcome.rejection.message, /1\.0000/);
});

test('within the edit budget only an identical sequence can exceed 0.80', () => {
  // 预算 4 下，任何非完全相同的序列编辑距离 ≥ 1，相似度 ≤ 1 - 1/5 = 0.80。
  // 因此「> 0.80 拦截」在预算内等价于「拦截完全重复的方向」，0.80 恰好放行。
  const four = ['a', 'b', 'c', 'd'];
  const five = ['a', 'b', 'c', 'd', 'e'];
  assert.equal(sequenceSimilarity(four, four), 1);
  assert.equal(sequenceSimilarity(four, five), 0.8);
  assert.equal(sequenceSimilarity(['a', 'b', 'c', 'x'], four), 0.75);
  assert.equal(sequenceSimilarity(['a', 'b'], four), 0.5);
  assert.equal(sequenceSimilarity(['x', 'y'], four), 0);
  assert.equal(REPAIR_EDIT_BUDGET, 4);
});

test('exactly 0.80 similarity passes; the negative control is not blocked', () => {
  // 历史 5 处编辑，新候选 4 处与之逐条相同 → 1 - 1/5 = 0.80，不高于阈值。
  const history: RejectedCandidateRecord[] = [
    {
      candidateId: 'cand_rejected_2',
      reason: 'too specific',
      edits: Array.from({ length: 5 }, (_, index) => edit('steps', `step ${index}`)),
    },
  ];
  assert.equal(sequenceSimilarity(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'e']), 0.8);
  const job = createRepairJob(deps({ rejections: history }));
  const outcome = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: Array.from({ length: 4 }, (_, index) => edit('steps', `step ${index}`)),
    evidence: evidence('trace-syn-001', 4),
    expectedBenefit: 'narrower reuse',
    regressionSurface: [],
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.candidate.rejectionHistoryRefs, ['cand_rejected_2']);
});

test('a missing evidence ref for an edit is rejected', () => {
  const job = createRepairJob(deps());
  const pack = evidence('trace-syn-001', 2);
  const outcome = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'one'), edit('steps', 'two')],
    evidence: { ...pack, editEvidence: pack.editEvidence.slice(0, 1) },
    expectedBenefit: 'two changes',
    regressionSurface: [],
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.rejection.detail, 'evidence_ref_missing');
});

test('evidence pointing at an unknown trace or a non-existent step is rejected', () => {
  const job = createRepairJob(deps());
  const unknownTrace = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'one')],
    evidence: evidence('trace-not-given', 1),
    expectedBenefit: 'x',
    regressionSurface: [],
  });
  assert.equal(unknownTrace.ok, false);

  const badStep = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'one')],
    evidence: evidence('trace-syn-001', 1, 99),
    expectedBenefit: 'x',
    regressionSurface: [],
  });
  assert.equal(badStep.ok, false);
  if (badStep.ok) return;
  assert.equal(badStep.rejection.detail, 'evidence_ref_missing');
});

test('unconfirmed publish is refused and the published count stays 0', () => {
  const job = createRepairJob(deps());
  const outcome = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'press start')],
    evidence: evidence('trace-syn-001', 1),
    expectedBenefit: 'shorter path',
    regressionSurface: [],
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;

  let published = 0;
  const attempt = job.publish(outcome.candidate);
  if (attempt.published) published += 1;
  assert.equal(published, 0);
  assert.equal(attempt.published, false);
  if (attempt.published) return;
  assert.equal(attempt.reason, 'confirmation_required');

  const confirmed = job.publish(outcome.candidate, {
    reviewerId: 'user',
    decidedAt: CREATED_AT,
    acknowledgedBadges: [],
  });
  assert.equal(confirmed.published, true);
});

test('canary excludes evidence traces and never reads them as a sample', () => {
  const job = createRepairJob(
    deps({
      canaryPool: [
        {
          traceId: 'trace-syn-001',
          gameProfileId: 'game.demo',
          taskGoalType: 'start_quest',
          startedAt: '2026-12-08T07:00:00.000Z',
        },
        {
          traceId: 'trace-old-1',
          gameProfileId: 'game.demo',
          taskGoalType: 'start_quest',
          startedAt: '2026-12-07T07:00:00.000Z',
        },
        {
          traceId: 'trace-old-2',
          gameProfileId: 'game.demo',
          taskGoalType: 'start_quest',
          startedAt: '2026-12-06T07:00:00.000Z',
        },
        {
          traceId: 'trace-other',
          gameProfileId: 'game.demo',
          taskGoalType: 'buy_item',
          startedAt: '2026-12-08T07:00:00.000Z',
        },
      ],
    }),
  );
  const outcome = job.proposeSkill({
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'press start')],
    evidence: evidence('trace-syn-001', 1),
    expectedBenefit: 'shorter path',
    regressionSurface: [],
    subject: { gameProfileId: 'game.demo', taskGoalType: 'start_quest' },
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const canary = outcome.candidate.canary;
  assert.ok(canary);
  assert.deepEqual(canary.overlapTraceIds, ['trace-syn-001']);
  // 不足 3 条时没有样本：canaryTraceIds 留空，可用的隔离 Trace 从
  // candidatePoolTraceIds 减去 evidenceTraceIds 与 overlapTraceIds 得到。
  assert.deepEqual(canary.canaryTraceIds, []);
  assert.equal(canary.status, 'insufficient_evidence_with_overlap');
  assert.deepEqual(outcome.candidate.badges, ['canary_insufficient_with_overlap']);
  // 证据 Trace 既不在样本里，也只出现在 overlap 与池清单中。
  const sample: readonly string[] = canary.canaryTraceIds;
  assert.equal(sample.includes('trace-syn-001'), false);
  // 不同任务类型的 Trace 已被同类过滤排除，不进池清单。
  assert.equal(canary.candidatePoolTraceIds.includes('trace-other'), false);
});

test('a skill with an active candidate queues the new one without a canary', () => {
  const job = createRepairJob(
    deps({
      activeCandidateSkillIds: ['skill.quest'],
      canaryPool: ['t1', 't2', 't3'].map((traceId, index) => ({
        traceId,
        gameProfileId: 'game.demo',
        taskGoalType: 'start_quest',
        startedAt: `2026-12-0${8 - index}T07:00:00.000Z`,
      })),
    }),
  );
  const proposal = {
    kind: 'revise' as const,
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'press start')],
    evidence: evidence('trace-syn-001', 1),
    expectedBenefit: 'shorter path',
    regressionSurface: [],
    subject: { gameProfileId: 'game.demo', taskGoalType: 'start_quest' },
  };
  const queued = job.proposeSkill(proposal);
  assert.equal(queued.ok, true);
  if (!queued.ok) return;
  assert.equal(queued.candidate.status, 'queued');
  assert.equal(queued.candidate.canary, undefined);

  const other = job.proposeSkill({ ...proposal, skillId: 'skill.other' });
  assert.equal(other.ok, true);
  if (!other.ok) return;
  assert.equal(other.candidate.status, 'active');
  assert.equal(other.candidate.canary?.status, 'not_run');

  // 作业自己发出的活跃候选也占位：同一 Skill 的第二个提案必须排队。
  const second = job.proposeSkill({
    ...proposal,
    skillId: 'skill.other',
    edits: [edit('steps', 'x')],
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.candidate.status, 'queued');
  assert.equal(second.candidate.canary, undefined);
});

test('workflow repair produces a workflow candidate with origin=repair', () => {
  const trace = fixtureTrace();
  const compiled = compile(trace, {
    workflowId: 'wf.start_quest',
    createdAt: CREATED_AT,
    confirmedProgressFields: ['quest.stage'],
  });
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;

  const job = createRepairJob(deps());
  const outcome = job.proposeWorkflow({
    trace,
    proposed: compiled.candidate.proposed,
    compileReport: compiled.report,
    executableHash: compiled.report.executableHash ?? SHA_A,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.candidate.candidateType, 'workflow');
  assert.equal(workflowCandidateSchema.safeParse(outcome.candidate).success, true);
  assert.equal(outcome.candidate.origin, 'repair');
  assert.equal(outcome.candidate.status, 'draft');
  assert.equal(outcome.candidate.evidence.length, trace.steps.length);
});

test('workflow repair candidates land in the candidate store idempotently', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lingyi-repair-'));
  try {
    const trace = fixtureTrace();
    const compiled = compile(trace, {
      workflowId: 'wf.start_quest',
      createdAt: CREATED_AT,
      confirmedProgressFields: ['quest.stage'],
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;

    const outcome = createRepairJob(deps()).proposeWorkflow({
      trace,
      proposed: compiled.candidate.proposed,
      compileReport: compiled.report,
      executableHash: compiled.report.executableHash ?? SHA_A,
    });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;

    const store = new AssetStore(root, {
      clock: { now: () => Date.parse(CREATED_AT) },
    });
    const saved = await store.saveCandidate(outcome.candidate);
    const record = await store.candidates.get(outcome.candidate.candidateId);
    assert.equal(record.origin, 'repair');
    assert.equal(record.assetRef?.contentHash, saved.contentHash);
    assert.equal(record.status, 'draft');

    const again = await store.saveCandidate(outcome.candidate);
    assert.equal(again.contentHash, saved.contentHash);
    assert.equal((await store.candidates.list({ origin: 'repair' })).length, 1);
    assert.deepEqual(
      (await store.candidates.audit(outcome.candidate.candidateId)).map((entry) => entry.action),
      ['created'],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a structurally invalid workflow proposal is rejected, not repaired', () => {
  const trace = fixtureTrace();
  const compiled = compile(trace, {
    workflowId: 'wf.start_quest',
    createdAt: CREATED_AT,
    confirmedProgressFields: ['quest.stage'],
  });
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;

  const job = createRepairJob(deps());
  const outcome = job.proposeWorkflow({
    trace,
    proposed: { ...compiled.candidate.proposed, steps: [] },
    compileReport: compiled.report,
    executableHash: SHA_A,
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.rejection.detail, 'container_constraint_violation');
});
