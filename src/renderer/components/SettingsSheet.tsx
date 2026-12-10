import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { SettingsUpdate, SettingsView } from '../../contracts/ipc.js';
import type { BudgetPolicy } from '../../contracts/run.js';
import { fill, T } from '../i18n/zh-CN.js';
import { Button } from './ui.js';
import { Sheet } from './Sheet.js';

/**
 * 设置 Sheet（Issue #42）：只读写 `SettingsView` 的三个非敏感字段。
 *
 * 不显示密钥、也不接受密钥字段；写请求与 CLI 共用 `settings:set`，服务端原子写
 * `settings.json` 并把实际变更追加到 `settings-audit.jsonl`。读取失败不预填默认值冒充
 * 真实设置，取消不发写请求。
 */

export type SettingsSheetProps = {
  readonly load: SettingsView | undefined;
  readonly loadError: string | undefined;
  readonly busy: boolean;
  readonly saveError: string | undefined;
  readonly saved: boolean;
  readonly onReload: () => void;
  readonly onSave: (update: SettingsUpdate) => void;
  readonly onClose: () => void;
};

type Draft = {
  readonly modelProfileName: string;
  readonly maxSteps: string;
  readonly maxDurationMs: string;
  readonly maxTokens: string;
  readonly maxCost: BudgetPolicy['maxCost'];
};

type FieldErrors = Partial<Record<'maxSteps' | 'maxDurationMs' | 'maxTokens', string>>;

function draftOf(view: SettingsView | undefined): Draft {
  return {
    modelProfileName: view?.modelProfileName ?? '',
    maxSteps: String(view?.defaultBudget.maxSteps ?? ''),
    maxDurationMs: String(view?.defaultBudget.maxDurationMs ?? ''),
    maxTokens: String(view?.defaultBudget.maxTokens ?? ''),
    maxCost: view?.defaultBudget.maxCost,
  };
}

function positiveInteger(value: string): number | undefined {
  if (!/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function SettingsSheet(props: SettingsSheetProps): ReactNode {
  const [draft, setDraft] = useState<Draft>(() => draftOf(props.load));
  const [errors, setErrors] = useState<FieldErrors>({});

  useEffect(() => {
    setDraft(draftOf(props.load));
    setErrors({});
  }, [props.load]);

  function update<K extends keyof Draft>(key: K, value: Draft[K]): void {
    setDraft((previous) => ({ ...previous, [key]: value }));
  }

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (props.busy || props.load === undefined) return;
    const maxSteps = positiveInteger(draft.maxSteps);
    const maxDurationMs = positiveInteger(draft.maxDurationMs);
    const maxTokens = positiveInteger(draft.maxTokens);
    const nextErrors: FieldErrors = {
      ...(maxSteps === undefined ? { maxSteps: T.settingsSheet.fieldInvalid } : {}),
      ...(maxDurationMs === undefined
        ? { maxDurationMs: T.settingsSheet.fieldInvalid }
        : {}),
      ...(maxTokens === undefined ? { maxTokens: T.settingsSheet.fieldInvalid } : {}),
    };
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    const name = draft.modelProfileName.trim();
    props.onSave({
      ...(name.length === 0 ? {} : { modelProfileName: name }),
      defaultBudget: {
        maxSteps: maxSteps as number,
        maxDurationMs: maxDurationMs as number,
        maxTokens: maxTokens as number,
        ...(draft.maxCost === undefined ? {} : { maxCost: draft.maxCost }),
      },
    });
  };

  return (
    <Sheet
      titleId="settings-sheet-title"
      title={T.settingsSheet.title}
      subtitle={T.settingsSheet.subtitle}
      closeLabel={T.settingsSheet.close}
      onClose={props.onClose}
    >
      {props.load === undefined && props.loadError === undefined ? (
        <div className="sheet-note" role="status">
          {T.settingsSheet.loading}
        </div>
      ) : null}
      {props.loadError === undefined ? null : (
        <div className="banner" data-severity="error" role="alert">
          <span>{props.loadError}</span>
          <Button onClick={props.onReload}>{T.settingsSheet.retry}</Button>
        </div>
      )}
      {props.saved ? (
        <div className="banner" data-severity="info" role="status">
          {T.settingsSheet.saved}
        </div>
      ) : null}
      {props.saveError === undefined ? null : (
        <div className="banner" data-severity="error" role="alert">
          {props.saveError}
        </div>
      )}
      {props.load === undefined ? null : (
        <form className="field-list settings-form" onSubmit={submit}>
          <label className="field">
            <span>{T.settingsSheet.modelProfile}</span>
            <input
              value={draft.modelProfileName}
              placeholder={T.settingsSheet.modelProfilePlaceholder}
              maxLength={120}
              onChange={(event) => update('modelProfileName', event.currentTarget.value)}
            />
          </label>

          <fieldset className="settings-budget">
            <legend>{T.settingsSheet.budget}</legend>
            <div className="field-grid">
              <label className="field">
                <span>{T.settingsSheet.maxSteps}</span>
                <input
                  inputMode="numeric"
                  value={draft.maxSteps}
                  onChange={(event) => update('maxSteps', event.currentTarget.value)}
                />
                {errors.maxSteps === undefined ? null : (
                  <span className="field-error" role="alert">
                    {errors.maxSteps}
                  </span>
                )}
              </label>
              <label className="field">
                <span>{T.settingsSheet.maxDuration}</span>
                <input
                  inputMode="numeric"
                  value={draft.maxDurationMs}
                  onChange={(event) => update('maxDurationMs', event.currentTarget.value)}
                />
                {errors.maxDurationMs === undefined ? null : (
                  <span className="field-error" role="alert">
                    {errors.maxDurationMs}
                  </span>
                )}
              </label>
              <label className="field">
                <span>{T.settingsSheet.maxTokens}</span>
                <input
                  inputMode="numeric"
                  value={draft.maxTokens}
                  onChange={(event) => update('maxTokens', event.currentTarget.value)}
                />
                {errors.maxTokens === undefined ? null : (
                  <span className="field-error" role="alert">
                    {errors.maxTokens}
                  </span>
                )}
              </label>
              <div className="field">
                <span>{T.settingsSheet.language}</span>
                <code>{T.settingsSheet.languageValue}</code>
              </div>
            </div>
          </fieldset>

          <p className="field-hint">{T.settingsSheet.keyNotice}</p>
          <p className="field-hint">{T.settingsSheet.audit}</p>

          <div className="button-row" style={{ justifyContent: 'flex-end' }}>
            <span className="field-hint" style={{ marginRight: 'auto' }}>
              {T.settingsSheet.discardHint}
            </span>
            <Button onClick={props.onClose} disabled={props.busy}>
              {T.settingsSheet.cancel}
            </Button>
            <Button variant="primary" type="submit" disabled={props.busy}>
              {props.busy ? T.settingsSheet.saving : T.settingsSheet.save}
            </Button>
          </div>
        </form>
      )}
      {props.load === undefined && props.loadError !== undefined ? (
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={props.onClose}>{T.settingsSheet.cancel}</Button>
        </div>
      ) : null}
    </Sheet>
  );
}
