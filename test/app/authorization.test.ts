import assert from 'node:assert/strict';
import test from 'node:test';
import { PolicyAuthorizationGate } from '../../src/app/authorization.js';
import type { AuthorizationRequest } from '../../src/core/loop/ports.js';

/**
 * 授权门（TRD §4.10A、PRD §8.2）。
 *
 * 覆盖三种策略的正反面：只读/可逆自动放行，无人值守拒绝危险动作，
 * 有人值守时由回调决定；回调缺失或自己出错都落在“不执行”一侧。
 */

function request(overrides: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return {
    runId: 'run-1',
    stepId: 'step-001',
    actionDigest: 'a'.repeat(64),
    sideEffect: 'dangerous',
    ...overrides,
  };
}

test('read-only and reversible actions are granted without asking', async () => {
  let asked = 0;
  const gate = new PolicyAuthorizationGate({
    confirm: async () => {
      asked += 1;
      return false;
    },
  });

  for (const sideEffect of ['readOnly', 'reversible'] as const) {
    const decision = await gate.request(request({ sideEffect }));
    assert.equal(decision.granted, true);
    assert.equal(decision.reason, 'auto_grant');
  }
  assert.equal(asked, 0, 'auto-granted levels must not open a confirmation card');
});

test('a dangerous action in an unattended run is denied without asking', async () => {
  let asked = 0;
  const gate = new PolicyAuthorizationGate({
    unattended: true,
    confirm: async () => {
      asked += 1;
      return true;
    },
  });

  const decision = await gate.request(request({ sideEffect: 'dangerous' }));
  assert.equal(decision.granted, false);
  assert.equal(decision.reason, 'unattended_dangerous');
  assert.equal(asked, 0, 'nobody is there to answer; do not ask');
});

test('an irreversible action is decided by the callback when someone is watching', async () => {
  const asked: AuthorizationRequest[] = [];
  const gate = new PolicyAuthorizationGate({
    confirm: async (incoming) => {
      asked.push(incoming);
      return true;
    },
  });

  const decision = await gate.request(request({ sideEffect: 'irreversible' }));
  assert.equal(decision.granted, true);
  assert.equal(decision.reason, 'confirmed');
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.stepId, 'step-001');
});

test('a refusal from the callback is reported as refused', async () => {
  const gate = new PolicyAuthorizationGate({ confirm: async () => false });
  const decision = await gate.request(request());
  assert.equal(decision.granted, false);
  assert.equal(decision.reason, 'refused');
});

test('without a confirmation channel the dangerous action is denied', async () => {
  const gate = new PolicyAuthorizationGate();
  const decision = await gate.request(request());
  assert.equal(decision.granted, false);
  assert.equal(decision.reason, 'no_confirmation_channel');
});

test('a throwing callback denies instead of letting the action through', async () => {
  const gate = new PolicyAuthorizationGate({
    confirm: async () => {
      throw new Error('card window crashed');
    },
  });
  const decision = await gate.request(request({ sideEffect: 'irreversible' }));
  assert.equal(decision.granted, false);
  assert.equal(decision.reason, 'confirmation_failed');
});

test('every decision carries a unique authId', async () => {
  const gate = new PolicyAuthorizationGate({ confirm: async () => true });
  const seen = new Set<string>();
  for (let index = 0; index < 5; index += 1) {
    const decision = await gate.request(request({ stepId: `step-00${index}` }));
    assert.equal(seen.has(decision.authId), false, `duplicate authId ${decision.authId}`);
    seen.add(decision.authId);
    assert.match(decision.authId, /^auth-run-1-step-00\d-\d+$/);
  }
});
