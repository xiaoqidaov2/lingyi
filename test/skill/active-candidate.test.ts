import assert from 'node:assert/strict';
import test from 'node:test';
import { ActiveCandidateRegistry } from '../../src/core/skill/active-candidate.js';

/**
 * F-38（TRD §8.3）：同一 Skill 已有活跃候选时生成新候选 → 排队。
 *
 * 新候选不运行 Canary、不进入审查；审计记录排队原因与跨候选复用 Trace ID 数；
 * 活跃候选数恒 ≤ 1。释放条件三种：被拒、已发布、搁置到期。
 */

const SKILL = 'skill.daily-claim';

function makeClock(start = Date.parse('2026-12-09T04:00:00.000Z')) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

test('F-38 Canary：同一 Skill 已有活跃候选时生成新候选', () => {
  const clock = makeClock();
  const registry = new ActiveCandidateRegistry(clock);

  const first = registry.register({
    skillId: SKILL,
    candidateId: 'cand-1',
    traceIds: ['trace-1', 'trace-2', 'trace-3'],
  });
  assert.equal(first.status, 'active');
  assert.equal(first.mayRunCanary, true);
  assert.equal(first.audit.activeCandidateCount, 1);

  const second = registry.register({
    skillId: SKILL,
    candidateId: 'cand-2',
    traceIds: ['trace-2', 'trace-3', 'trace-4'],
  });

  // 排队：不运行 Canary，也不进入审查。
  assert.equal(second.status, 'queued');
  assert.equal(second.mayRunCanary, false);
  assert.equal(second.mayEnterReview, false);
  assert.deepEqual(second.queueReason, {
    kind: 'active_candidate_exists',
    activeCandidateId: 'cand-1',
    activeStatus: 'active',
    position: 1,
  });

  // 审计：排队原因 + 跨候选复用 Trace ID 数（trace-2、trace-3）。
  assert.equal(second.audit.decision, 'queued');
  assert.equal(second.audit.reusedTraceIdCount, 2);
  assert.deepEqual(second.audit.reusedTraceIds, ['trace-2', 'trace-3']);
  assert.equal(second.audit.activeCandidateCount, 1);

  // 活跃候选数 ≤ 1。
  const snapshot = registry.snapshot(SKILL);
  assert.equal(snapshot.activeCandidateId, 'cand-1');
  assert.deepEqual(snapshot.queuedCandidateIds, ['cand-2']);
  assert.equal(registry.activeCandidateId(SKILL), 'cand-1');
});

test('F-38 活跃候选进入审查后仍占槽位，新候选继续排队', () => {
  const clock = makeClock();
  const registry = new ActiveCandidateRegistry(clock);
  registry.register({ skillId: SKILL, candidateId: 'cand-1', traceIds: [] });
  registry.markReadyForReview(SKILL, 'cand-1');

  const second = registry.register({ skillId: SKILL, candidateId: 'cand-2', traceIds: [] });
  assert.equal(second.status, 'queued');
  assert.equal(second.queueReason?.activeStatus, 'ready_for_review');
  assert.equal(registry.snapshot(SKILL).activeStatus, 'ready_for_review');
});

test('F-38 活跃候选数恒 ≤ 1：连续登记多个候选后只有队首能运行', () => {
  const clock = makeClock();
  const registry = new ActiveCandidateRegistry(clock);
  const outcomes = ['cand-1', 'cand-2', 'cand-3', 'cand-4'].map((candidateId) =>
    registry.register({ skillId: SKILL, candidateId, traceIds: [] }),
  );

  assert.deepEqual(
    outcomes.map((outcome) => outcome.status),
    ['active', 'queued', 'queued', 'queued'],
  );
  assert.deepEqual(
    outcomes.map((outcome) => outcome.mayRunCanary),
    [true, false, false, false],
  );
  assert.deepEqual(
    outcomes.slice(1).map((outcome) => outcome.queueReason?.position),
    [1, 2, 3],
  );
  for (const audit of registry.auditTrail()) {
    assert.ok(audit.activeCandidateCount <= 1, 'active candidate count must stay at most 1');
  }
});

test('释放条件一：活跃候选被拒 → 队列头部提升为活跃', () => {
  const clock = makeClock();
  const registry = new ActiveCandidateRegistry(clock);
  registry.register({ skillId: SKILL, candidateId: 'cand-1', traceIds: ['trace-1'] });
  registry.register({ skillId: SKILL, candidateId: 'cand-2', traceIds: ['trace-1', 'trace-2'] });

  const released = registry.release({
    skillId: SKILL,
    candidateId: 'cand-1',
    status: 'rejected',
  });

  assert.deepEqual(released.released, { candidateId: 'cand-1', status: 'rejected' });
  assert.equal(released.promoted?.candidateId, 'cand-2');
  assert.equal(released.promoted?.status, 'active');
  assert.equal(released.promoted?.mayRunCanary, true);
  assert.equal(released.promoted?.audit.decision, 'promoted');
  assert.equal(released.promoted?.audit.reusedTraceIdCount, 1);
  assert.equal(registry.snapshot(SKILL).activeCandidateId, 'cand-2');
  assert.deepEqual(registry.snapshot(SKILL).queuedCandidateIds, []);
});

test('释放条件二：活跃候选已发布 → 队列头部提升为活跃', () => {
  const clock = makeClock();
  const registry = new ActiveCandidateRegistry(clock);
  registry.register({ skillId: SKILL, candidateId: 'cand-1', traceIds: [] });
  registry.register({ skillId: SKILL, candidateId: 'cand-2', traceIds: [] });

  const released = registry.release({ skillId: SKILL, candidateId: 'cand-1', status: 'published' });
  assert.equal(released.promoted?.candidateId, 'cand-2');
  assert.equal(registry.snapshot(SKILL).activeCandidateId, 'cand-2');
});

test('释放条件三：搁置到期 → 到期前仍占槽位，到期后释放并提升队列', () => {
  const clock = makeClock();
  const registry = new ActiveCandidateRegistry(clock);
  registry.register({ skillId: SKILL, candidateId: 'cand-1', traceIds: [] });
  const deadline = clock.now() + 60_000;
  const shelvedAudit = registry.shelve({
    skillId: SKILL,
    candidateId: 'cand-1',
    untilMs: deadline,
  });
  assert.equal(shelvedAudit.decision, 'shelved');
  assert.equal(registry.snapshot(SKILL).activeStatus, 'shelved');

  const queued = registry.register({ skillId: SKILL, candidateId: 'cand-2', traceIds: [] });
  assert.equal(queued.status, 'queued', 'shelved candidate still holds the slot');

  clock.advance(59_999);
  assert.equal(registry.releaseExpiredShelves(SKILL), undefined);
  assert.equal(registry.snapshot(SKILL).activeCandidateId, 'cand-1');

  clock.advance(1);
  const promoted = registry.releaseExpiredShelves(SKILL);
  assert.equal(promoted?.candidateId, 'cand-2');
  assert.equal(promoted?.mayRunCanary, true);
  assert.equal(registry.snapshot(SKILL).activeCandidateId, 'cand-2');
  assert.equal(registry.snapshot(SKILL).activeStatus, 'active');
});

test('搁置必须给未来时刻；释放只能作用于活跃候选', () => {
  const clock = makeClock();
  const registry = new ActiveCandidateRegistry(clock);
  registry.register({ skillId: SKILL, candidateId: 'cand-1', traceIds: [] });
  registry.register({ skillId: SKILL, candidateId: 'cand-2', traceIds: [] });

  assert.throws(
    () => registry.shelve({ skillId: SKILL, candidateId: 'cand-1', untilMs: clock.now() }),
    /not in the future/,
  );
  assert.throws(
    () => registry.release({ skillId: SKILL, candidateId: 'cand-2', status: 'rejected' }),
    /not the active candidate/,
  );
  assert.throws(
    () => registry.register({ skillId: SKILL, candidateId: 'cand-1', traceIds: [] }),
    /already registered/,
  );
  assert.throws(
    () => registry.release({ skillId: 'skill.other', candidateId: 'x', status: 'rejected' }),
    /no active candidate/,
  );
});

test('释放后队列为空则不留活跃候选；不同 Skill 的槽位互不影响', () => {
  const clock = makeClock();
  const registry = new ActiveCandidateRegistry(clock);
  registry.register({ skillId: SKILL, candidateId: 'cand-1', traceIds: [] });
  registry.register({ skillId: 'skill.other', candidateId: 'cand-9', traceIds: [] });

  const released = registry.release({ skillId: SKILL, candidateId: 'cand-1', status: 'rejected' });
  assert.equal(released.promoted, undefined);
  assert.equal(registry.snapshot(SKILL).activeCandidateId, null);
  assert.equal(registry.snapshot('skill.other').activeCandidateId, 'cand-9');
});
