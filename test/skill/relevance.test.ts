import assert from 'node:assert/strict';
import test from 'node:test';
import type { GameProfileRef } from '../../src/contracts/game.js';
import type {
  RelevanceCandidate,
  RelevanceDecision,
  SkillManifest,
  SkillQuery,
  SkillStatus,
} from '../../src/contracts/skill.js';
import {
  relevanceCandidateSchema,
  relevanceDecisionSchema,
  skillManifestSchema,
} from '../../src/contracts/skill.js';
import { canonicalJson, sha256Hex } from '../../src/core/compiler/canonical.js';
import {
  computeAuditId,
  computeTermScore,
  DeterministicRelevanceSelector,
  GAME_EXACT_SCORE,
  GAME_GENERIC_SCORE,
  manifestHashOf,
  RELEVANCE_THRESHOLD,
  skillTokens,
  TASK_EXACT_SCORE,
  TASK_GENERIC_SCORE,
  TERM_WEIGHT,
  tokenize,
} from '../../src/core/skill/relevance.js';

/**
 * Skill 相关性选择（Issue #21；TRD §5.9、§5.10A；PRD §9.3；LY-09）。
 *
 * F-34 原样用例：A 分量 0.35 / 0.30 / 0.21（总 0.86，strength 0.3）对 B
 * 0.15 / 0.10 / 0（总 0.25，strength 0.8）→ 选 A；交换 strength 后结果不变。
 */

const GAME: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};

/** 用户目标：5 个词项（bag / now / open / potion / use）。 */
const F34_GOAL = 'open bag use potion now';

function manifest(overrides: Partial<SkillManifest> & Pick<SkillManifest, 'id'>): SkillManifest {
  return skillManifestSchema.parse({
    schemaVersion: 1,
    name: 'Placeholder',
    description: 'Placeholder description',
    applicableGames: [],
    taskGoalTypes: [],
    tags: [],
    keywords: [],
    version: '1.0.0',
    author: 'fixture',
    permissions: 'readOnlyText',
    ...overrides,
  });
}

/** F-34 的 Skill A：精确游戏 + 精确任务 + 3/5 词项命中 → 0.35 + 0.30 + 0.21 = 0.86。 */
const SKILL_A = manifest({
  id: 'skill-a',
  name: 'Bag Opener',
  description: 'Opens the bag quickly.',
  applicableGames: [GAME.id],
  taskGoalTypes: ['inventory_manage'],
  tags: ['inventory'],
  keywords: ['open', 'bag', 'potion'],
});

/** F-34 的 Skill B：通用游戏 + 通用任务 + 零词项命中 → 0.15 + 0.10 + 0 = 0.25。 */
const SKILL_B = manifest({
  id: 'skill-b',
  name: 'Generic Checklist',
  description: 'A generic walkthrough.',
  applicableGames: [],
  taskGoalTypes: [],
  tags: ['checklist'],
  keywords: ['crafting', 'walkthrough'],
});

function f34Query(): SkillQuery {
  return { gameProfileRef: GAME, taskGoalType: 'inventory_manage', userGoalText: F34_GOAL };
}

function candidateOf(decision: RelevanceDecision, skillId: string): RelevanceCandidate {
  const found = decision.candidates.find((candidate) => candidate.skillId === skillId);
  assert.ok(found !== undefined, `candidate ${skillId} missing from decision`);
  return found;
}

test('tokenizer: lowercase, split on punctuation, CJK bigrams, dedupe and sort', () => {
  assert.deepEqual(tokenize('Open, BAG! open'), ['bag', 'open']);
  assert.deepEqual(tokenize('打开背包'), ['开背', '打开', '背包']);
  assert.deepEqual(tokenize('药'), ['药']);
  assert.deepEqual(tokenize('use potion-now'), ['now', 'potion', 'use']);
  assert.deepEqual(tokenize('   '), []);
});

test('F-34: A (0.86, strength 0.3) beats B (0.25, strength 0.8)', () => {
  const selector = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'published', strength: 0.3 },
    { manifest: SKILL_B, status: 'published', strength: 0.8 },
  ]);
  const decision = selector.select(f34Query());

  assert.equal(decision.selectedSkillId, 'skill-a');
  assert.equal(decision.userOverride, false);
  assert.equal(decision.threshold, RELEVANCE_THRESHOLD);

  const a = candidateOf(decision, 'skill-a');
  const b = candidateOf(decision, 'skill-b');

  assert.equal(a.hardFilter, 'passed');
  assert.equal(b.hardFilter, 'passed');
  assert.equal(a.gameScore, 0.35);
  assert.equal(a.taskScore, 0.3);
  assert.ok(Math.abs(a.termScore - 0.21) < 1e-9, `A termScore ${a.termScore}`);
  assert.ok(Math.abs(a.total - 0.86) < 1e-9, `A total ${a.total}`);
  assert.deepEqual(a.matchedTerms, ['bag', 'open', 'potion']);
  assert.equal(a.userTokenCount, 5);
  assert.equal(a.strengthSnapshot, 0.3);

  assert.equal(b.gameScore, 0.15);
  assert.equal(b.taskScore, 0.1);
  assert.equal(b.termScore, 0);
  assert.equal(b.total, 0.25);
  assert.deepEqual(b.matchedTerms, []);
  assert.equal(b.strengthSnapshot, 0.8);

  assert.deepEqual(
    decision.candidates.map((candidate) => candidate.skillId),
    ['skill-a', 'skill-b'],
  );
  assert.deepEqual(decision.userTokens, ['bag', 'now', 'open', 'potion', 'use']);
  assert.doesNotThrow(() => relevanceDecisionSchema.parse(decision));
});

test('F-34: swapping the two strength values leaves selection and order unchanged', () => {
  const forward = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'published', strength: 0.3 },
    { manifest: SKILL_B, status: 'published', strength: 0.8 },
  ]).select(f34Query());

  const swapped = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'published', strength: 0.8 },
    { manifest: SKILL_B, status: 'published', strength: 0.3 },
  ]).select(f34Query());

  assert.equal(swapped.selectedSkillId, forward.selectedSkillId);
  assert.deepEqual(
    swapped.candidates.map((candidate) => [candidate.skillId, candidate.total]),
    forward.candidates.map((candidate) => [candidate.skillId, candidate.total]),
  );
  assert.deepEqual(swapped.tieBreakPath, forward.tieBreakPath);

  // strength 只改快照，不改任何分数。
  assert.equal(candidateOf(swapped, 'skill-a').strengthSnapshot, 0.8);
  assert.equal(candidateOf(swapped, 'skill-b').strengthSnapshot, 0.3);
  assert.equal(candidateOf(swapped, 'skill-a').total, candidateOf(forward, 'skill-a').total);
});

test('F-34: selection is deterministic across repeated runs and input order', () => {
  const skills = [
    { manifest: SKILL_A, status: 'published' as SkillStatus, strength: 0.3 },
    { manifest: SKILL_B, status: 'published' as SkillStatus, strength: 0.8 },
  ];
  const first = new DeterministicRelevanceSelector(skills).select(f34Query());
  const second = new DeterministicRelevanceSelector([...skills].reverse()).select(f34Query());

  assert.deepEqual(second, first);
});

test('F-34: the decision carries no skill body, only metadata', () => {
  const decision = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'published', strength: 0.3 },
    { manifest: SKILL_B, status: 'published', strength: 0.8 },
  ]).select(f34Query());

  for (const candidate of decision.candidates) {
    assert.equal(Object.hasOwn(candidate, 'body'), false);
  }
  assert.deepEqual(Object.keys(decision).sort(), [
    'auditId',
    'candidates',
    'query',
    'selectedSkillId',
    'threshold',
    'tieBreakPath',
    'userOverride',
    'userTokens',
  ]);
});

test('hard filter: all six outcomes', () => {
  const query = f34Query();
  const cases: {
    label: string;
    status: SkillStatus;
    manifest: SkillManifest;
    allowed: readonly string[] | undefined;
  }[] = [
    { label: 'passed', status: 'published', manifest: SKILL_A, allowed: undefined },
    { label: 'unpublished', status: 'candidate', manifest: SKILL_A, allowed: undefined },
    { label: 'archived', status: 'archived', manifest: SKILL_A, allowed: undefined },
    {
      label: 'permission',
      status: 'published',
      manifest: SKILL_A,
      allowed: ['somethingElse'],
    },
    {
      label: 'game_mismatch',
      status: 'published',
      manifest: manifest({ id: 'skill-x', applicableGames: ['other-game'] }),
      allowed: undefined,
    },
    {
      label: 'task_mismatch',
      status: 'published',
      manifest: manifest({ id: 'skill-x', taskGoalTypes: ['other_task'] }),
      allowed: undefined,
    },
  ];

  for (const item of cases) {
    const selector = new DeterministicRelevanceSelector(
      [{ manifest: item.manifest, status: item.status }],
      item.allowed === undefined ? {} : { allowedPermissions: item.allowed },
    );
    const decision = selector.select(query);
    const candidate = candidateOf(decision, item.manifest.id);
    assert.equal(candidate.hardFilter, item.label, `hard filter for ${item.label}`);
    if (item.label === 'passed') {
      assert.equal(decision.selectedSkillId, item.manifest.id);
    } else {
      assert.equal(decision.selectedSkillId, null);
      assert.equal(candidate.total, 0);
      assert.deepEqual(candidate.matchedTerms, []);
    }
  }
});

test('hard filter: archived wins over unpublished when both would apply', () => {
  const decision = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'archived' },
  ]).select(f34Query());
  assert.equal(candidateOf(decision, 'skill-a').hardFilter, 'archived');
});

test('hard filter: archived skill is never selected even with the highest score', () => {
  const decision = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'archived' },
    { manifest: SKILL_B, status: 'published' },
  ]).select(f34Query());

  assert.equal(decision.selectedSkillId, null);
  assert.equal(decision.candidates[0]?.skillId, 'skill-b');
  assert.equal(decision.candidates[1]?.skillId, 'skill-a');
});

test('threshold: a candidate below 0.3 is not selected', () => {
  const lowOnly = manifest({ id: 'skill-low', name: 'Low', description: 'Nothing relevant.' });
  const decision = new DeterministicRelevanceSelector([
    { manifest: lowOnly, status: 'published' },
  ]).select(f34Query());

  assert.equal(candidateOf(decision, 'skill-low').total, 0.25);
  assert.equal(decision.selectedSkillId, null);
});

test('tie break: equal totals fall back to game, task, term, then skillId ascending', () => {
  // 两个候选同为 0.5：一个靠精确游戏分，一个靠精确任务分。
  const gameHeavy = manifest({
    id: 'skill-zeta',
    name: 'Zeta',
    description: 'Nothing shared.',
    applicableGames: [GAME.id],
    taskGoalTypes: [],
    keywords: [],
  });
  const taskHeavy = manifest({
    id: 'skill-alpha',
    name: 'Alpha',
    description: 'Nothing shared.',
    applicableGames: [],
    taskGoalTypes: ['inventory_manage'],
    keywords: [],
  });

  const decision = new DeterministicRelevanceSelector([
    { manifest: gameHeavy, status: 'published' },
    { manifest: taskHeavy, status: 'published' },
  ]).select(f34Query());

  const zeta = candidateOf(decision, 'skill-zeta');
  const alpha = candidateOf(decision, 'skill-alpha');
  assert.ok(Math.abs(zeta.total - 0.45) < 1e-9, `zeta total ${zeta.total}`);
  assert.ok(Math.abs(alpha.total - 0.45) < 1e-9, `alpha total ${alpha.total}`);

  assert.equal(decision.selectedSkillId, 'skill-zeta');
  assert.deepEqual(
    decision.candidates.map((candidate) => candidate.skillId),
    ['skill-zeta', 'skill-alpha'],
  );
  assert.deepEqual(decision.tieBreakPath, [
    `tie:total ${String(zeta.total)} = ${String(alpha.total)} skill-zeta vs skill-alpha`,
    'tie:gameScore 0.35 vs 0.15 -> skill-zeta',
  ]);
});

test('tie break: identical components fall back to skillId ascending and record every step', () => {
  const left = manifest({
    id: 'skill-b',
    name: 'Left',
    description: 'Nothing shared.',
    applicableGames: [GAME.id],
    taskGoalTypes: ['inventory_manage'],
  });
  const right = manifest({
    id: 'skill-a',
    name: 'Right',
    description: 'Nothing shared.',
    applicableGames: [GAME.id],
    taskGoalTypes: ['inventory_manage'],
  });

  const decision = new DeterministicRelevanceSelector([
    { manifest: left, status: 'published' },
    { manifest: right, status: 'published' },
  ]).select(f34Query());

  assert.equal(decision.selectedSkillId, 'skill-a');
  assert.deepEqual(
    decision.candidates.map((candidate) => candidate.skillId),
    ['skill-a', 'skill-b'],
  );
  const firstTotal = candidateOf(decision, 'skill-a').total;
  assert.deepEqual(decision.tieBreakPath, [
    `tie:total ${String(firstTotal)} = ${String(firstTotal)} skill-b vs skill-a`,
    'tie:skillId skill-b vs skill-a -> skill-a',
  ]);
});

test('tie break path is reproducible for the same candidate set', () => {
  const left = manifest({ id: 'skill-b', applicableGames: [GAME.id], taskGoalTypes: [] });
  const right = manifest({ id: 'skill-a', applicableGames: [GAME.id], taskGoalTypes: [] });
  const run = () =>
    new DeterministicRelevanceSelector([
      { manifest: left, status: 'published' },
      { manifest: right, status: 'published' },
    ]).select(f34Query());

  assert.deepEqual(run().tieBreakPath, run().tieBreakPath);
});

test('user override: explicit published skill above threshold is selected and flagged', () => {
  // 覆盖目标必须自身达到阈值：契约要求被选中候选 total >= 0.3。
  const exactGameGenericTask = manifest({
    id: 'skill-b',
    name: 'Generic Checklist',
    description: 'A generic walkthrough.',
    applicableGames: [GAME.id],
    taskGoalTypes: [],
    keywords: [],
  });
  const decision = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'published', strength: 0.3 },
    { manifest: exactGameGenericTask, status: 'published', strength: 0.8 },
  ]).select({ ...f34Query(), explicitSkillId: 'skill-b' });

  assert.equal(decision.selectedSkillId, 'skill-b');
  assert.equal(decision.userOverride, true);
  assert.ok(decision.tieBreakPath.includes('override:selected:skill-b'));
  // 排序结果照常记录，覆盖不冒充排序结论。
  assert.equal(decision.candidates[0]?.skillId, 'skill-a');
  assert.doesNotThrow(() => relevanceDecisionSchema.parse(decision));
});

test('user override: unpublished, mismatched, unknown or low candidates are refused', () => {
  const cases: { query: SkillQuery; reason: string }[] = [
    {
      query: { ...f34Query(), explicitSkillId: 'skill-b' },
      reason: 'override:rejected:skill-b:unpublished',
    },
    {
      query: { ...f34Query(), explicitSkillId: 'missing' },
      reason: 'override:rejected:missing:unknown_skill',
    },
    {
      query: { ...f34Query(), explicitSkillId: 'skill-low' },
      reason: 'override:rejected:skill-low:below_threshold',
    },
    {
      query: { ...f34Query(), explicitSkillId: 'skill-x' },
      reason: 'override:rejected:skill-x:game_mismatch',
    },
  ];
  const low = manifest({ id: 'skill-low', name: 'Low', description: 'Nothing relevant.' });
  const wrongGame = manifest({ id: 'skill-x', applicableGames: ['other-game'] });

  for (const item of cases) {
    const decision = new DeterministicRelevanceSelector([
      { manifest: SKILL_A, status: 'published' },
      { manifest: SKILL_B, status: 'candidate' },
      { manifest: low, status: 'published' },
      { manifest: wrongGame, status: 'published' },
    ]).select(item.query);

    assert.equal(decision.userOverride, false, `override flag for ${item.reason}`);
    assert.ok(decision.tieBreakPath.includes(item.reason), `path for ${item.reason}`);
    assert.doesNotThrow(() => relevanceDecisionSchema.parse(decision));
  }
});

test('audit: three components, total, manifest hashes and audit id recompute offline', () => {
  const decision = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'published', strength: 0.3 },
    { manifest: SKILL_B, status: 'published', strength: 0.8 },
  ]).select(f34Query());

  const manifests = new Map([
    [SKILL_A.id, SKILL_A],
    [SKILL_B.id, SKILL_B],
  ]);

  for (const candidate of decision.candidates) {
    const source = manifests.get(candidate.skillId);
    assert.ok(source !== undefined);

    const isGenericGame =
      source.applicableGames.length === 0 || source.applicableGames.includes('*');
    const isGenericTask = source.taskGoalTypes.length === 0 || source.taskGoalTypes.includes('*');
    const expectedGame =
      candidate.hardFilter === 'passed'
        ? isGenericGame
          ? GAME_GENERIC_SCORE
          : GAME_EXACT_SCORE
        : 0;
    const expectedTask =
      candidate.hardFilter === 'passed'
        ? isGenericTask
          ? TASK_GENERIC_SCORE
          : TASK_EXACT_SCORE
        : 0;
    const recomputed = {
      gameScore: expectedGame,
      taskScore: expectedTask,
      termScore: computeTermScore(candidate.matchedTerms.length, candidate.userTokenCount),
    };
    assert.equal(candidate.gameScore, recomputed.gameScore);
    assert.equal(candidate.taskScore, recomputed.taskScore);
    assert.ok(Math.abs(candidate.termScore - recomputed.termScore) < 1e-12);
    assert.ok(
      Math.abs(
        candidate.total - (recomputed.gameScore + recomputed.taskScore + recomputed.termScore),
      ) < 1e-12,
    );
    assert.equal(candidate.manifestHash, sha256Hex(canonicalJson(source)));
    assert.equal(candidate.manifestHash, manifestHashOf(source));
  }

  const { auditId, ...payload } = decision;
  assert.equal(auditId, computeAuditId(payload));
  assert.equal(decision.auditId, computeAuditId(JSON.parse(JSON.stringify(payload))));

  // 词项命中可以从审计字段独立复算。
  const skillSet = skillTokens(SKILL_A);
  assert.deepEqual(
    decision.userTokens.filter((token) => skillSet.has(token)),
    candidateOf(decision, 'skill-a').matchedTerms,
  );
});

test('audit: same query and candidate set produce the same audit id', () => {
  const skills = [
    { manifest: SKILL_A, status: 'published' as SkillStatus, strength: 0.3 },
    { manifest: SKILL_B, status: 'published' as SkillStatus, strength: 0.8 },
  ];
  const first = new DeterministicRelevanceSelector(skills).select(f34Query());
  const second = new DeterministicRelevanceSelector(skills).select(f34Query());
  assert.equal(second.auditId, first.auditId);
});

test('generic declarations: empty list and ["*"] both count as generic', () => {
  const starGames = manifest({
    id: 'skill-star',
    applicableGames: ['*'],
    taskGoalTypes: ['*'],
  });
  const decision = new DeterministicRelevanceSelector([
    { manifest: starGames, status: 'published' },
  ]).select(f34Query());

  const candidate = candidateOf(decision, 'skill-star');
  assert.equal(candidate.hardFilter, 'passed');
  assert.equal(candidate.gameScore, GAME_GENERIC_SCORE);
  assert.equal(candidate.taskScore, TASK_GENERIC_SCORE);
});

test('term score: bounded by 0.35 and zero when the user goal has no tokens', () => {
  assert.equal(computeTermScore(0, 0), 0);
  assert.equal(computeTermScore(5, 0), 0);
  assert.equal(computeTermScore(5, 5), TERM_WEIGHT);
  assert.ok(computeTermScore(9, 5) <= 1);

  const decision = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'published' },
  ]).select({ gameProfileRef: GAME, taskGoalType: 'inventory_manage', userGoalText: '  ,. ' });

  const candidate = candidateOf(decision, 'skill-a');
  assert.equal(candidate.userTokenCount, 0);
  assert.equal(candidate.termScore, 0);
  // 词项分为 0 时仍有 0.35 + 0.30 = 0.65，高于阈值，因此仍会被选中。
  assert.equal(decision.selectedSkillId, 'skill-a');
  assert.ok(candidate.total >= RELEVANCE_THRESHOLD);
});

test('duplicate skill ids are rejected instead of silently ranked twice', () => {
  assert.throws(
    () =>
      new DeterministicRelevanceSelector([
        { manifest: SKILL_A, status: 'published' },
        { manifest: SKILL_A, status: 'candidate' },
      ]).select(f34Query()),
    /duplicate skillId/,
  );
});

test('unpublished candidates keep the manifest hash and strength snapshot for audit', () => {
  const decision = new DeterministicRelevanceSelector([
    { manifest: SKILL_A, status: 'candidate', strength: 0.4 },
  ]).select(f34Query());

  const candidate = candidateOf(decision, 'skill-a');
  assert.equal(candidate.hardFilter, 'unpublished');
  assert.equal(candidate.strengthSnapshot, 0.4);
  assert.equal(candidate.manifestHash, manifestHashOf(SKILL_A));
  assert.doesNotThrow(() => relevanceCandidateSchema.parse(candidate));
});
