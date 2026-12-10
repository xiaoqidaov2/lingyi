#!/usr/bin/env node
/**
 * G3 修复与进化验收：七项门控（TRD §5.10、§8.9、§8.9A；F-35–F-40、LY-08 / LY-17 / LY-18）。
 *
 * 只消费 `dist/` 里的编译产物（先 `npm run build`），不 import `src/`。
 * 每项检查打印一行 `PASS <name>` 或 `FAIL <name> — 原因`；任一失败退出码 1。
 *
 *   1. repair-no-device         修复/进化作业零设备输入，且模块图里没有设备端口
 *   2. repair-candidate-only     作业只产出 Candidate；未确认发布计数 0，已发布资产哈希不变
 *   3. gate-similarity           > 0.80 拦截并给出命中 ID；恰好 0.80 的负对照放行
 *   4. gate-edit-budget          6 处原子编辑整份拒绝，不截断、不产出半成品
 *   5. gate-evidence-ref         缺证据引用拒绝；指向不存在步骤的引用同样拒绝
 *   6. canary-isolation          证据 Trace 与候选池重叠时整条排除（F-37）
 *   7. single-active-candidate   同一 Skill 活跃候选 ≤ 1，新候选排队（F-38）
 *
 * **替身已移除**：#21/#22 合并后，第 6 项走 `src/core/skill/canary.ts` 的真实
 * `buildCanaryResult`（含 TRD §9 的三条件同类过滤），第 7 项验的是
 * `src/core/skill/repair.ts` 作业侧的排队判定——完整状态机在
 * `src/core/skill/active-candidate.ts`，那是运行时的职责，不在修复作业范围内。
 *
 * 报告 `artifacts/accept/g3/report.json` 符合 `src/contracts/reports.ts` 的
 * `acceptanceReportSchema`（TRD §3.13），写盘前自校验；`verdict` 由用例推出。
 *
 * 用法：node scripts/accept/repair.mjs [--root <repo-root>]
 * 退出码：0 全部通过，1 有失败用例，2 用法或 IO 错误。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = (() => {
  const index = process.argv.indexOf('--root');
  if (index >= 0 && process.argv[index + 1] !== undefined)
    return path.resolve(process.argv[index + 1]);
  return path.resolve(HERE, '..', '..');
})();

const DIST = path.join(ROOT, 'dist', 'src');
const REPORT_DIR = path.join(ROOT, 'artifacts', 'accept', 'g3');
const STARTED_AT = new Date().toISOString();
const EVIDENCE = 'artifacts/accept/g3/summary.md';

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

const CREATED_AT = '2026-12-08T08:00:00.000Z';
const SHA = (letter) => letter.repeat(64);
const GAME = 'game.demo';
const GOAL = 'start_quest';

function die(message) {
  console.error(`[accept:repair] ${message}`);
  process.exit(2);
}

/* ------------------------------------------------------------ compiled modules */

if (!existsSync(path.join(DIST, 'core', 'skill', 'repair.js'))) {
  die('dist is missing; run `npm run build` first');
}
const load = (relative) => import(pathToFileURL(path.join(DIST, relative)).href);
const repair = await load('core/skill/repair.js');
const { traceSchema } = await load('contracts/trace.js');
const { skillCandidateSchema } = await load('contracts/candidate.js');
const { acceptanceReportSchema, verdictOf } = await load('contracts/reports.js');

/* ------------------------------------------------------------------- fixtures */

function frame(sha) {
  return {
    sha256: sha,
    relPath: `blobs/sha256/${sha.slice(0, 2)}/${sha}.png`,
    width: 960,
    height: 540,
    space: 'screenshot',
    kind: 'full',
    capturedAt: '2026-12-08T07:00:00.000Z',
  };
}

function step(seq, overrides = {}) {
  return {
    seq,
    startedAt: '2026-12-08T07:00:00.000Z',
    durationMs: 320,
    beforeFrame: frame(SHA('a')),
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
function fixtureTrace(traceId = 'trace-g3-001') {
  return traceSchema.parse({
    schemaVersion: 1,
    traceId,
    source: 'exploration',
    gameProfileRef: { id: GAME, version: '1.0.0', contentHash: SHA('d') },
    goal: {
      text: 'start the quest',
      taskGoalType: GOAL,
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
      gameProfileRef: { id: GAME, version: '1.0.0', contentHash: SHA('d') },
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
      step(1, { beforeFrame: frame(SHA('a')), afterFrame: frame(SHA('b')) }),
      step(2, {
        beforeFrame: frame(SHA('b')),
        afterFrame: frame(SHA('c')),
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
        beforeFrame: frame(SHA('c')),
        afterFrame: frame(SHA('d')),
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

const TRACE = fixtureTrace();

function edit(section, text, op = 'replace') {
  return { section, op, normalizedText: text };
}

/** 每处编辑都指向 trace 第 1 步。 */
function evidence(traceId, editCount, seq = 1) {
  return {
    traces: [{ traceId, seq }],
    editEvidence: Array.from({ length: editCount }, (_, index) => ({
      editIndex: index,
      refs: [{ traceId, seq }],
    })),
  };
}

function proposal(overrides = {}) {
  return {
    kind: 'revise',
    skillId: 'skill.quest',
    baseVersion: '1.0.0',
    edits: [edit('steps', 'press start then wait for the banner')],
    evidence: evidence(TRACE.traceId, 1),
    expectedBenefit: 'fewer exploration steps on the next attempt',
    regressionSurface: ['quest_start'],
    subject: { gameProfileId: GAME, taskGoalType: GOAL },
    ...overrides,
  };
}

function deps(overrides = {}) {
  return { traces: [TRACE], createdAt: CREATED_AT, ...overrides };
}

/* ---------------------------------------------------------------- check harness */

/** 用例是 §3.13 报告的唯一定论来源：`verdict` 由它们推出，不能手写。 */
const cases = [];
function record(name, problems, detail) {
  const ok = problems.length === 0;
  cases.push({
    id: name,
    name,
    status: ok ? 'pass' : 'fail',
    detail: problems.join('; ') || detail,
    evidence: EVIDENCE,
  });
  console.log(ok ? `PASS ${name}` : `FAIL ${name} — ${problems.join('; ')}`);
  return ok;
}

/* ------------------------------------------------- 1: zero device input (F-40) */

{
  const problems = [];
  let touched = 0;
  const poisonedDevice = new Proxy(
    {},
    {
      get() {
        touched += 1;
        throw new Error('device touched');
      },
    },
  );

  const job = repair.createRepairJob({ ...deps(), device: poisonedDevice });
  const outcome = job.proposeSkill(proposal());
  if (!outcome.ok) problems.push(`proposal rejected: ${outcome.rejection.detail}`);
  if (touched !== 0) problems.push(`device port was read ${touched} time(s)`);

  // 作业表面只有四个方法；任何发送输入的入口都会出现在这里。
  const surface = Object.keys(job).sort();
  const expected = ['inspect', 'proposeSkill', 'proposeWorkflow', 'publish'];
  if (JSON.stringify(surface) !== JSON.stringify(expected)) {
    problems.push(`unexpected job surface ${JSON.stringify(surface)}`);
  }
  for (const name of surface) {
    if (/tap|click|key|input|press|drag|scroll|screenshot|capture/i.test(name)) {
      problems.push(`job exposes an input method: ${name}`);
    }
  }

  // 模块图：作业不得 import 设备层或任何输入端口。
  const source = readFileSync(path.join(DIST, 'core', 'skill', 'repair.js'), 'utf8');
  const specifiers = [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
  for (const specifier of specifiers) {
    if (/device|ports/.test(specifier)) {
      problems.push(`repair module imports ${specifier}`);
    }
  }

  record('repair-no-device', problems, `${specifiers.length} imports, 0 device calls`);
}

/* --------------------------------------- 2: candidate only, nothing published (F-39) */

{
  const problems = [];
  const publishedAssets = [{ id: 'skill.quest', version: '1.0.0', contentHash: SHA('e') }];
  const job = repair.createRepairJob(deps({ published: publishedAssets }));
  const before = job.inspect();

  const outcome = job.proposeSkill(proposal());
  if (!outcome.ok) {
    problems.push(`proposal rejected: ${outcome.rejection.detail}`);
  } else {
    const candidate = outcome.candidate;
    if (candidate.candidateType !== 'skill') problems.push('candidate is not a skill candidate');
    if (skillCandidateSchema.safeParse(candidate).success !== true) {
      problems.push('candidate does not satisfy skillCandidateSchema');
    }
    if (candidate.status === 'published') problems.push('candidate is already published');
  }

  let published = 0;
  if (outcome.ok) {
    const attempt = job.publish(outcome.candidate);
    if (attempt.published) published += 1;
    if (attempt.published !== false) problems.push('unconfirmed publish succeeded');
    else if (attempt.reason !== 'confirmation_required') {
      problems.push(`unconfirmed publish refused with ${attempt.reason}`);
    }
  }
  if (published !== 0) problems.push(`unconfirmed publish count is ${published}, expected 0`);

  const after = job.inspect();
  if (JSON.stringify(before.publishedAssetHashes) !== JSON.stringify(after.publishedAssetHashes)) {
    problems.push('published asset hashes changed');
  }

  // 作业不得写盘：模块图里没有 fs。
  const source = readFileSync(path.join(DIST, 'core', 'skill', 'repair.js'), 'utf8');
  if (/from 'node:fs/.test(source)) problems.push('repair module imports node:fs');

  record(
    'repair-candidate-only',
    problems,
    `status ${outcome.ok ? outcome.candidate.status : 'n/a'}, published count ${published}`,
  );
}

/* ------------------------------------------------- 3: rejected-direction gate (F-35) */

{
  const problems = [];
  const history = [
    {
      candidateId: 'cand_rejected_dir',
      reason: 'user rejected: the boundary note was wrong',
      edits: [edit('steps', 'press start then wait for the banner')],
    },
  ];

  const repeat = repair
    .createRepairJob(deps({ rejections: history }))
    .proposeSkill(proposal({ edits: [edit('steps', 'press start then wait for the banner')] }));
  if (repeat.ok) {
    problems.push('identical direction was accepted');
  } else if (repeat.rejection.detail !== 'rejected_direction_repeat') {
    problems.push(`expected rejected_direction_repeat, got ${repeat.rejection.detail}`);
  } else {
    if (!repeat.rejection.message.includes('cand_rejected_dir')) {
      problems.push('rejection does not name the hit candidate id');
    }
    if (!/1\.0000/.test(repeat.rejection.message)) {
      problems.push('rejection does not record the similarity');
    }
  }

  // 负对照：4 处对 5 处逐条相同 → 1 - 1/5 = 0.80，不高于阈值，必须放行。
  const boundary = Array.from({ length: 5 }, (_, index) => edit('steps', `step ${index}`));
  const control = repair
    .createRepairJob(
      deps({
        rejections: [{ candidateId: 'cand_rejected_ctl', reason: 'too specific', edits: boundary }],
      }),
    )
    .proposeSkill(
      proposal({
        edits: boundary.slice(0, 4),
        evidence: evidence(TRACE.traceId, 4),
      }),
    );
  if (!control.ok) {
    problems.push(`0.80 negative control was blocked: ${control.rejection.detail}`);
  }

  // 阈值比较本身：0.80 放行、0.8001 拦截。
  const similarity = repair.sequenceSimilarity(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'e']);
  if (similarity !== 0.8) problems.push(`0.80 boundary computes as ${similarity}`);
  if (repair.REJECTED_DIRECTION_THRESHOLD !== 0.8) {
    problems.push(`threshold is ${repair.REJECTED_DIRECTION_THRESHOLD}, expected 0.8`);
  }

  record('gate-similarity', problems, 'blocked 1.0000, passed 0.8000');
}

/* ---------------------------------------------------- 4: edit budget rejects whole (F-36) */

{
  const problems = [];
  const six = Array.from({ length: 6 }, (_, index) => edit('steps', `edit ${index}`));
  const job = repair.createRepairJob(deps());
  const outcome = job.proposeSkill(proposal({ edits: six, evidence: evidence(TRACE.traceId, 6) }));
  if (outcome.ok) {
    problems.push(`6 edits produced a candidate with ${outcome.candidate.edits.length} edits`);
  } else {
    if (outcome.rejection.code !== 'CANDIDATE_INVALID') {
      problems.push(`expected CANDIDATE_INVALID, got ${outcome.rejection.code}`);
    }
    if (outcome.rejection.detail !== 'edit_budget_exceeded') {
      problems.push(`expected edit_budget_exceeded, got ${outcome.rejection.detail}`);
    }
    if (outcome.candidate !== undefined) problems.push('rejection carried a partial candidate');
  }
  if (repair.REPAIR_EDIT_BUDGET !== 4) {
    problems.push(`budget is ${repair.REPAIR_EDIT_BUDGET}, expected 4`);
  }

  const atBudget = job.proposeSkill(
    proposal({ edits: six.slice(0, 4), evidence: evidence(TRACE.traceId, 4) }),
  );
  if (!atBudget.ok) problems.push(`4 edits were rejected: ${atBudget.rejection.detail}`);

  record(
    'gate-edit-budget',
    problems,
    outcome.ok ? '' : `${outcome.rejection.code}/${outcome.rejection.detail}, budget 4 passes`,
  );
}

/* ------------------------------------------------- 5: every edit needs evidence (F-39) */

{
  const problems = [];
  const job = repair.createRepairJob(deps());

  const pack = evidence(TRACE.traceId, 2);
  const missing = job.proposeSkill(
    proposal({
      edits: [edit('steps', 'one'), edit('steps', 'two')],
      evidence: { ...pack, editEvidence: pack.editEvidence.slice(0, 1) },
    }),
  );
  if (missing.ok) problems.push('candidate with an unreferenced edit was accepted');
  else if (missing.rejection.detail !== 'evidence_ref_missing') {
    problems.push(`expected evidence_ref_missing, got ${missing.rejection.detail}`);
  }

  const badStep = job.proposeSkill(proposal({ evidence: evidence(TRACE.traceId, 1, 99) }));
  if (badStep.ok) problems.push('evidence pointing at a non-existent step was accepted');
  else if (badStep.rejection.detail !== 'evidence_ref_missing') {
    problems.push(`non-existent step gave ${badStep.rejection.detail}`);
  }

  const feedback = job.proposeSkill(
    proposal({
      evidence: {
        traces: [{ feedbackId: 'feedback-1' }],
        editEvidence: [{ editIndex: 0, refs: [{ feedbackId: 'feedback-1' }] }],
      },
    }),
  );
  if (!feedback.ok) {
    problems.push(`feedback-id evidence was rejected: ${feedback.rejection.detail}`);
  }

  record('gate-evidence-ref', problems, 'missing edit ref and dead step ref both rejected');
}

/* ------------------------------------------------------- 6: canary isolation (F-37) */

{
  const problems = [];
  const pool = [
    {
      traceId: TRACE.traceId,
      gameProfileId: GAME,
      taskGoalType: GOAL,
      startedAt: '2026-12-08T07:00:00.000Z',
    },
    {
      traceId: 'trace-old-1',
      gameProfileId: GAME,
      taskGoalType: GOAL,
      startedAt: '2026-12-07T07:00:00.000Z',
    },
    {
      traceId: 'trace-old-2',
      gameProfileId: GAME,
      taskGoalType: GOAL,
      startedAt: '2026-12-06T07:00:00.000Z',
    },
    {
      traceId: 'trace-other-goal',
      gameProfileId: GAME,
      taskGoalType: 'buy_item',
      startedAt: '2026-12-08T07:00:00.000Z',
    },
    {
      traceId: 'trace-other-game',
      gameProfileId: 'game.other',
      taskGoalType: GOAL,
      startedAt: '2026-12-08T07:00:00.000Z',
    },
  ];

  const overlap = repair.createRepairJob(deps({ canaryPool: pool })).proposeSkill(proposal());
  if (!overlap.ok) {
    problems.push(`proposal rejected: ${overlap.rejection.detail}`);
  } else {
    const canary = overlap.candidate.canary;
    if (canary === undefined) {
      problems.push('candidate carries no canary result');
    } else {
      if (canary.canaryTraceIds.includes(TRACE.traceId)) {
        problems.push('the evidence trace entered the canary sample');
      }
      if (canary.overlapTraceIds.length === 0) problems.push('overlap was not recorded');
      if (canary.status !== 'insufficient_evidence_with_overlap') {
        problems.push(`status is ${canary.status}, expected insufficient_evidence_with_overlap`);
      }
      const badges = overlap.candidate.badges ?? [];
      if (!badges.includes('canary_insufficient_with_overlap')) {
        problems.push(`badges ${JSON.stringify(badges)} lack canary_insufficient_with_overlap`);
      }
      if (badges.includes('canary_insufficient')) {
        problems.push('overlap case was presented as a plain evidence shortfall');
      }
      if (canary.canaryTraceIds.length >= 3) {
        problems.push('fewer than 3 isolated traces still produced a verdict sample');
      }
    }
  }

  // 负对照：候选池足够且不重叠时，样本取满 3 条并进入待运行。
  const cleanPool = ['trace-c1', 'trace-c2', 'trace-c3'].map((traceId, index) => ({
    traceId,
    gameProfileId: GAME,
    taskGoalType: GOAL,
    startedAt: `2026-12-0${8 - index}T07:00:00.000Z`,
  }));
  const clean = repair.createRepairJob(deps({ canaryPool: cleanPool })).proposeSkill(proposal());
  if (!clean.ok) problems.push(`clean pool rejected: ${clean.rejection.detail}`);
  else if (clean.candidate.canary?.status !== 'not_run') {
    problems.push(`clean pool canary status ${clean.candidate.canary?.status}`);
  } else if (clean.candidate.canary.canaryTraceIds.length !== 3) {
    problems.push(`clean pool sample size ${clean.candidate.canary.canaryTraceIds.length}`);
  }

  record(
    'canary-isolation',
    problems,
    overlap.ok && overlap.candidate.canary
      ? `evidence excluded, ${overlap.candidate.canary.canaryTraceIds.length} isolated trace(s), overlap badge shown`
      : '',
  );
}

/* ------------------------------------------- 7: one active candidate per skill (F-38) */

{
  const problems = [];
  const pool = ['trace-c1', 'trace-c2', 'trace-c3'].map((traceId, index) => ({
    traceId,
    gameProfileId: GAME,
    taskGoalType: GOAL,
    startedAt: `2026-12-0${8 - index}T07:00:00.000Z`,
  }));

  // 7a 作业自己发出的候选占位：同一 Skill 的第二个提案必须排队，且不跑 Canary。
  const fresh = repair.createRepairJob(deps({ canaryPool: pool }));
  const first = fresh.proposeSkill(proposal());
  if (!first.ok) problems.push(`first proposal rejected: ${first.rejection.detail}`);
  else if (first.candidate.status !== 'active') {
    problems.push(`first candidate is ${first.candidate.status}, expected active`);
  } else if (first.candidate.canary?.status !== 'not_run') {
    problems.push(`first canary status ${first.candidate.canary?.status}, expected not_run`);
  }

  const second = fresh.proposeSkill(proposal({ edits: [edit('steps', 'a different wording')] }));
  if (!second.ok) problems.push(`second proposal rejected: ${second.rejection.detail}`);
  else if (second.candidate.status !== 'queued') {
    problems.push(`second candidate is ${second.candidate.status}, expected queued`);
  } else if (second.candidate.canary !== undefined) {
    problems.push('a queued candidate ran a canary');
  }

  // 7b 外部声明的活跃候选同样让新提案排队。
  const declared = repair
    .createRepairJob(deps({ canaryPool: pool, activeCandidateSkillIds: ['skill.quest'] }))
    .proposeSkill(proposal());
  if (!declared.ok)
    problems.push(`declared-active proposal rejected: ${declared.rejection.detail}`);
  else if (declared.candidate.status !== 'queued') {
    problems.push(`declared-active candidate is ${declared.candidate.status}, expected queued`);
  }

  // 7c 不同 Skill 不受影响，仍可进入活跃。
  const other = repair
    .createRepairJob(deps({ canaryPool: pool }))
    .proposeSkill(proposal({ skillId: 'skill.other' }));
  if (!other.ok) problems.push(`other skill rejected: ${other.rejection.detail}`);
  else if (other.candidate.status !== 'active') {
    problems.push(`other skill is ${other.candidate.status}, expected active`);
  }

  // 硬约束：同一 Skill 的活跃候选计数 ≤ 1。
  const activeForQuest = [first, second]
    .filter((entry) => entry.ok)
    .map((entry) => entry.candidate)
    .filter((candidate) => candidate.skillId === 'skill.quest')
    .filter(
      (candidate) => candidate.status === 'active' || candidate.status === 'ready_for_review',
    );
  if (activeForQuest.length > 1) {
    problems.push(`skill.quest has ${activeForQuest.length} active candidates`);
  }

  record(
    'single-active-candidate',
    problems,
    first.ok && second.ok
      ? `${first.candidate.status} then ${second.candidate.status}, no canary while queued`
      : '',
  );
}

/* ------------------------------------------------------------------ report (§8.5) */

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function writeReport() {
  const commit = gitHead();
  if (commit === null || commit.length === 0) {
    die('cannot resolve git HEAD; an acceptance report needs §3.13 commit provenance');
  }
  const lockfile = path.join(ROOT, 'package-lock.json');
  if (!existsSync(lockfile))
    die('missing package-lock.json; an acceptance report needs its sha256');
  const report = {
    schemaVersion: 1,
    gate: 'G3',
    commit,
    lockfileSha256: sha256(readFileSync(lockfile)),
    nodeVersion: process.version,
    os: `${process.platform}-${process.arch}`,
    startedAt: STARTED_AT,
    endedAt: new Date().toISOString(),
    cases,
    verdict: verdictOf(cases),
  };
  const parsed = acceptanceReportSchema.safeParse(report);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      console.error(`[accept:repair] reportSchema: ${issue.path.join('.')} — ${issue.message}`);
    }
    die('generated report does not satisfy acceptanceReportSchema');
  }
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(path.join(REPORT_DIR, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  const lines = [
    `# G3 修复与进化验收 (${report.verdict === 'pass' ? 'PASS' : 'FAIL'})`,
    '',
    `- commit: ${report.commit}`,
    `- node: ${report.nodeVersion} on ${report.os}`,
    `- edit budget: ${repair.REPAIR_EDIT_BUDGET}`,
    `- similarity threshold: > ${repair.REJECTED_DIRECTION_THRESHOLD} blocks`,
    '- 无替身：全部走真实实现',
    '',
    '| 用例 | 结果 | 说明 |',
    '| --- | --- | --- |',
    ...cases.map(
      (entry) => `| ${entry.name} | ${entry.status.toUpperCase()} | ${entry.detail ?? ''} |`,
    ),
    '',
  ];
  writeFileSync(path.join(REPORT_DIR, 'summary.md'), lines.join('\n'));
}

writeReport();

const failed = cases.filter((entry) => entry.status === 'fail');
if (failed.length > 0) {
  console.error(
    `[accept:repair] ${failed.length} failing case(s); report: artifacts/accept/g3/report.json`,
  );
  process.exit(1);
}
console.log(
  `[accept:repair] ${cases.length} case(s) passed · budget ${repair.REPAIR_EDIT_BUDGET} · similarity > ${repair.REJECTED_DIRECTION_THRESHOLD} blocks`,
);
