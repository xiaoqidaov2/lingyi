import type {
  AuthorizationDecision,
  AuthorizationGate,
  AuthorizationRequest,
} from '../core/loop/ports.js';

/**
 * 授权门（TRD §4.10A、PRD §8.2）。
 *
 * 三种策略，按副作用级别选择：
 *   1. `auto_grant` —— `readOnly` / `reversible` 不停顿：观察与可逆动作不需要人。
 *   2. `always_deny` —— 无人值守运行里的 `irreversible` / `dangerous` 一律拒绝；
 *      调度器不能替人点头（PRD §11.2）。
 *   3. `ask` —— 有人值守时由注入的回调决定；没有回调就等于没有人可问，按拒绝处理。
 *
 * 回调抛错按拒绝处理：授权门失败必须落在“不执行”一侧，不能因为异常把危险动作放过去。
 */

export type PolicyAuthorizationOptions = {
  /** 无人值守：危险/不可逆动作直接拒绝，不调用回调。 */
  readonly unattended?: boolean;
  /** 值守时的确认回调；返回 true 才授权。 */
  readonly confirm?: (request: AuthorizationRequest) => Promise<boolean>;
};

/** 不需要人点头的副作用级别。 */
const AUTO_GRANTED: Record<string, true> = { readOnly: true, reversible: true };

export class PolicyAuthorizationGate implements AuthorizationGate {
  private readonly unattended: boolean;
  private readonly confirm: ((request: AuthorizationRequest) => Promise<boolean>) | undefined;
  private sequence = 0;

  constructor(options: PolicyAuthorizationOptions = {}) {
    this.unattended = options.unattended ?? false;
    this.confirm = options.confirm;
  }

  async request(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    this.sequence += 1;
    const authId = `auth-${request.runId}-${request.stepId}-${this.sequence}`;

    if (AUTO_GRANTED[request.sideEffect] === true) {
      return { authId, granted: true, reason: 'auto_grant' };
    }
    if (this.unattended) {
      return { authId, granted: false, reason: 'unattended_dangerous' };
    }
    const confirm = this.confirm;
    if (confirm === undefined) {
      return { authId, granted: false, reason: 'no_confirmation_channel' };
    }
    let granted: boolean;
    try {
      granted = await confirm(request);
    } catch {
      return { authId, granted: false, reason: 'confirmation_failed' };
    }
    return { authId, granted, reason: granted ? 'confirmed' : 'refused' };
  }
}
