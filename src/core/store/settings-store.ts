import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import {
  type SettingsUpdate,
  type SettingsView,
  type StoredSettings,
  settingsUpdateSchema,
  storedSettingsSchema,
} from '../../contracts/ipc.js';
import type { BudgetPolicy } from '../../contracts/run.js';
import type { Clock } from '../loop/ports.js';
import { appendLineDurable, isErrnoCode, writeFileAtomic } from '../trace/fs-utils.js';

/**
 * 非敏感设置存储（TRD §3.12 设置写入口、§9.3 原子写、§9.4 配置与密钥）。
 *
 * 布局：
 *
 *   <dataRoot>/settings.json         非敏感设置（schemaVersion 1，原子写）
 *   <dataRoot>/settings-audit.jsonl  审计：每次实际变更追加一行（who/at/changed）
 *
 * 边界：
 *  - 只接受 `settingsUpdateSchema` 的三个字段；密钥、baseUrl、任意路径都不进入本文件。
 *  - 读坏文件、非法字段都不静默回退默认值，也不覆盖原文件（TRD §9.4）。
 *  - 写顺序：先原子写 settings.json，再追加审计；审计失败会报错但文件已是新值。
 *    单进程内用 Promise 链串行化读改写；跨进程并发写由原子 rename 保证文件完整。
 */

export const SETTINGS_FILE = 'settings.json';
export const SETTINGS_AUDIT_FILE = 'settings-audit.jsonl';

/** 缺省值：与 GUI 运行配置的预算缺省一致（12 步 / 600 秒 / 200k token）。 */
export const DEFAULT_SETTINGS: SettingsView = Object.freeze({
  defaultBudget: Object.freeze({ maxSteps: 12, maxDurationMs: 600_000, maxTokens: 200_000 }),
  language: 'zh-CN',
});

export type SettingsStoreOptions = {
  readonly clock?: Clock;
  /** 审计里的操作者：`gui` 或 `cli`；不接受来自 IPC 载荷的自报身份。 */
  readonly actor?: string;
};

type SettingsField = 'modelProfileName' | 'defaultBudget' | 'language';

type SettingsAuditLine = {
  readonly schemaVersion: 1;
  readonly at: string;
  readonly who: string;
  /** 实际改变的字段名，顺序与请求字段一致。 */
  readonly changed: readonly SettingsField[];
  readonly before: Partial<SettingsView>;
  readonly after: Partial<SettingsView>;
};

function sliceOf(view: SettingsView, fields: readonly SettingsField[]): Partial<SettingsView> {
  const slice: Partial<SettingsView> = {};
  if (fields.includes('modelProfileName') && view.modelProfileName !== undefined) {
    slice.modelProfileName = view.modelProfileName;
  }
  if (fields.includes('defaultBudget')) slice.defaultBudget = view.defaultBudget;
  if (fields.includes('language')) slice.language = view.language;
  return slice;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export class SettingsStore {
  private readonly root: string;
  private readonly file: string;
  private readonly auditFile: string;
  private readonly clock: Clock;
  private readonly actor: string;
  private mutation: Promise<void> = Promise.resolve();

  constructor(root: string, options: SettingsStoreOptions = {}) {
    this.root = path.resolve(root);
    this.file = path.join(this.root, SETTINGS_FILE);
    this.auditFile = path.join(this.root, SETTINGS_AUDIT_FILE);
    this.clock = options.clock ?? { now: () => Date.now() };
    this.actor = options.actor ?? 'local';
  }

  async get(): Promise<SettingsView> {
    const stored = await this.readStored();
    return stored === null ? this.defaultView() : this.viewOf(stored);
  }

  /**
   * 合并写入并追加审计。无实际变化的请求是 no-op：不写文件、不追加审计。
   * 非法字段先被 Zod 拒绝，保证 `settings.json` 与审计永远不含未登记字段。
   */
  async set(input: SettingsUpdate): Promise<SettingsView> {
    const parsed = settingsUpdateSchema.safeParse(input);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `设置不合法：${detail}`);
    }
    const patch = parsed.data;

    const release = await this.acquire();
    try {
      const stored = await this.readStored();
      const current = stored === null ? this.defaultView() : this.viewOf(stored);
      const fields = Object.keys(patch) as SettingsField[];
      const changed = fields.filter((field) => !sameJson(patch[field], current[field]));
      if (changed.length === 0) return current;

      const next: StoredSettings = {
        schemaVersion: 1,
        ...(patch.modelProfileName === undefined
          ? current.modelProfileName === undefined
            ? {}
            : { modelProfileName: current.modelProfileName }
          : { modelProfileName: patch.modelProfileName }),
        defaultBudget: patch.defaultBudget ?? current.defaultBudget,
        language: patch.language ?? current.language,
        updatedAt: this.nowIso(),
      };
      const nextView = this.viewOf(next);
      await writeFileAtomic(this.file, `${JSON.stringify(next, null, 2)}\n`);
      const audit: SettingsAuditLine = {
        schemaVersion: 1,
        at: next.updatedAt,
        who: this.actor,
        changed,
        before: sliceOf(current, changed),
        after: sliceOf(nextView, changed),
      };
      await appendLineDurable(this.auditFile, `${JSON.stringify(audit)}\n`);
      return nextView;
    } finally {
      release();
    }
  }

  /** 串行化同一 store 实例的读改写；跨进程并发由原子 rename 保证文件完整。 */
  private async acquire(): Promise<() => void> {
    const previous = this.mutation;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.mutation = promise;
    await previous;
    return resolve;
  }

  /** 读坏文件不静默回退：字段级错误让用户修正或删除文件。 */
  private async readStored(): Promise<StoredSettings | null> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return null;
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, 'settings.json 无法读取', {
        cause: error,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, 'settings.json 不是合法 JSON', {
        cause,
      });
    }
    const result = storedSettingsSchema.safeParse(parsed);
    if (!result.success) {
      const detail = result.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `settings.json 不合法：${detail}`);
    }
    return result.data;
  }

  private viewOf(stored: StoredSettings): SettingsView {
    return {
      ...(stored.modelProfileName === undefined
        ? {}
        : { modelProfileName: stored.modelProfileName }),
      defaultBudget: { ...stored.defaultBudget },
      language: stored.language,
    };
  }

  private defaultView(): SettingsView {
    const budget: BudgetPolicy = { ...DEFAULT_SETTINGS.defaultBudget };
    return { defaultBudget: budget, language: DEFAULT_SETTINGS.language };
  }

  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }
}
