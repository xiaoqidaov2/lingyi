import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { RuntimeConfigGetResponse, RuntimeConfigSaveResponse } from '../../contracts/ipc.js';
import { fill, T } from '../i18n/zh-CN.js';
import { formatDateTime } from '../format.js';
import {
  HOST_INTEGRITY_LEVELS,
  RECOGNIZER_CHOICES,
  runtimeConfigDraft,
  validateRuntimeConfigDraft,
  type RuntimeConfigDraft,
  type RuntimeConfigErrors,
} from '../state/runtime-config.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog.js';
import { Button } from './ui.js';

/**
 * 首启运行配置（gui-runtime.json）：标题栏/右栏/空态都可打开。
 *
 * 纯展示 + 本地表单状态：读取结果、保存回执与错误都由 App 经 IPC 传入；取消不发任何
 * 请求，保存前逐字段校验，服务端仍是唯一权威。密钥只编辑文件路径，不读取内容。
 */
export type RuntimeConfigDialogProps = {
  load: RuntimeConfigGetResponse | undefined;
  loadError: string | undefined;
  busy: boolean;
  saveError: string | undefined;
  saved: RuntimeConfigSaveResponse | undefined;
  onReload: () => void;
  onClose: () => void;
  onSave: (config: Record<string, unknown>) => void;
};

function FieldError(props: { message: string | undefined }): ReactNode {
  if (props.message === undefined) return null;
  return (
    <span className="field-error" role="alert">
      {props.message}
    </span>
  );
}

export function RuntimeConfigDialog(props: RuntimeConfigDialogProps): ReactNode {
  const [draft, setDraft] = useState<RuntimeConfigDraft>(() =>
    runtimeConfigDraft(props.load?.config ?? null),
  );
  const [errors, setErrors] = useState<RuntimeConfigErrors>({});
  const loadedConfig = props.load?.config;

  useEffect(() => {
    setDraft(runtimeConfigDraft(loadedConfig ?? null));
    setErrors({});
  }, [loadedConfig]);

  function update<K extends keyof RuntimeConfigDraft>(key: K, value: RuntimeConfigDraft[K]): void {
    setDraft((previous) => ({ ...previous, [key]: value }));
  }

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (props.busy) return;
    const result = validateRuntimeConfigDraft(draft);
    setErrors(result.errors);
    if (result.config !== null) props.onSave(result.config);
  };

  const load = props.load;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogContent className="modal-wide" data-dialog="runtime-config">
        <DialogTitle>{T.runtimeConfig.title}</DialogTitle>
        <DialogDescription>{T.runtimeConfig.subtitle}</DialogDescription>

        <div className="runtime-config-path">
          <span>{T.runtimeConfig.pathLabel}</span>
          <code>{load?.path ?? '—'}</code>
        </div>

        {load === undefined && props.loadError === undefined ? (
          <p role="status">{T.runtimeConfig.loading}</p>
        ) : null}
        {props.loadError === undefined ? null : (
          <div className="blocker" role="alert">
            {props.loadError}
          </div>
        )}
        {load !== undefined && !load.exists ? (
          <div className="banner" data-severity="warning" role="status">
            <b>{T.runtimeConfig.missingTitle}</b>
            <span>{T.runtimeConfig.missingBody}</span>
          </div>
        ) : null}
        {load?.error === null || load?.error === undefined ? null : (
          <div className="blocker" role="alert">
            <div>{fill(T.runtimeConfig.parseError, { message: load.error.message })}</div>
            <div>{fill(T.runtimeConfig.errorCode, { code: load.error.code })}</div>
          </div>
        )}
        {props.saved === undefined ? null : (
          <div className="banner" data-severity="info" role="status">
            {fill(T.runtimeConfig.saved, {
              path: props.saved.path,
              time: formatDateTime(props.saved.savedAt),
            })}
          </div>
        )}
        {props.saveError === undefined ? null : (
          <div className="blocker" role="alert">
            {props.saveError}
          </div>
        )}

        <form className="field-list" onSubmit={submit}>
          <h3>{T.runtimeConfig.sections.target}</h3>
          <label className="field">
            <span>{T.runtimeConfig.fields.executable}</span>
            <input
              value={draft.executable}
              onChange={(event) => update('executable', event.currentTarget.value)}
              placeholder={T.runtimeConfig.placeholders.executable}
            />
            <FieldError message={errors.executable} />
          </label>
          <label className="field">
            <span>{T.runtimeConfig.fields.executableArgs}</span>
            <textarea
              rows={2}
              value={draft.executableArgs}
              onChange={(event) => update('executableArgs', event.currentTarget.value)}
              placeholder={T.runtimeConfig.placeholders.executableArgs}
            />
          </label>
          <label className="field">
            <span>{T.runtimeConfig.fields.gameProfilePath}</span>
            <input
              value={draft.gameProfilePath}
              onChange={(event) => update('gameProfilePath', event.currentTarget.value)}
              placeholder={T.runtimeConfig.placeholders.gameProfilePath}
            />
            <FieldError message={errors.gameProfilePath} />
          </label>
          <label className="field">
            <span>{T.runtimeConfig.fields.allowRoots}</span>
            <textarea
              rows={2}
              value={draft.allowRoots}
              onChange={(event) => update('allowRoots', event.currentTarget.value)}
              placeholder={T.runtimeConfig.placeholders.allowRoots}
            />
            <span className="field-hint">{T.runtimeConfig.hints.allowRoots}</span>
          </label>

          <h3>{T.runtimeConfig.sections.recognition}</h3>
          <div className="field-grid">
            <label className="field">
              <span>{T.runtimeConfig.fields.hostIntegrity}</span>
              <select
                value={draft.hostIntegrity}
                onChange={(event) => {
                  const next = HOST_INTEGRITY_LEVELS.find(
                    (level) => level === event.currentTarget.value,
                  );
                  if (next !== undefined) update('hostIntegrity', next);
                }}
              >
                {HOST_INTEGRITY_LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {T.runtimeConfig.hostIntegrity[level]}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>{T.runtimeConfig.fields.recognizer}</span>
              <select
                value={draft.recognizer}
                onChange={(event) => {
                  const next = RECOGNIZER_CHOICES.find(
                    (choice) => choice === event.currentTarget.value,
                  );
                  if (next !== undefined) update('recognizer', next);
                }}
              >
                {RECOGNIZER_CHOICES.map((choice) => (
                  <option key={choice} value={choice}>
                    {T.runtimeConfig.recognizerOptions[choice]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="field">
            <span>{T.runtimeConfig.fields.taskGoalType}</span>
            <input
              value={draft.taskGoalType}
              onChange={(event) => update('taskGoalType', event.currentTarget.value)}
              placeholder={T.runtimeConfig.placeholders.taskGoalType}
            />
          </label>
          <label className="field">
            <span>{T.runtimeConfig.fields.goalAssertions}</span>
            <textarea
              rows={6}
              value={draft.goalAssertions}
              onChange={(event) => update('goalAssertions', event.currentTarget.value)}
              placeholder={T.runtimeConfig.placeholders.goalAssertions}
              spellCheck={false}
            />
            <FieldError message={errors.goalAssertions} />
          </label>

          <h3>{T.runtimeConfig.sections.model}</h3>
          <div className="field-grid">
            <label className="field">
              <span>{T.runtimeConfig.fields.baseUrl}</span>
              <input
                value={draft.modelBaseUrl}
                onChange={(event) => update('modelBaseUrl', event.currentTarget.value)}
                placeholder={T.runtimeConfig.placeholders.baseUrl}
              />
              <FieldError message={errors.modelBaseUrl} />
            </label>
            <label className="field">
              <span>{T.runtimeConfig.fields.endpointId}</span>
              <input
                value={draft.modelEndpointId}
                onChange={(event) => update('modelEndpointId', event.currentTarget.value)}
                placeholder={T.runtimeConfig.placeholders.endpointId}
              />
            </label>
            <label className="field">
              <span>{T.runtimeConfig.fields.modelId}</span>
              <input
                value={draft.modelId}
                onChange={(event) => update('modelId', event.currentTarget.value)}
                placeholder={T.runtimeConfig.placeholders.modelId}
              />
            </label>
            <label className="field">
              <span>{T.runtimeConfig.fields.apiKeyFile}</span>
              <input
                value={draft.apiKeyFile}
                onChange={(event) => update('apiKeyFile', event.currentTarget.value)}
                placeholder={T.runtimeConfig.placeholders.apiKeyFile}
              />
              <span className="field-hint">{T.runtimeConfig.hints.apiKeyFile}</span>
            </label>
            <label className="field">
              <span>{T.runtimeConfig.fields.modelTimeoutMs}</span>
              <input
                inputMode="numeric"
                value={draft.modelTimeoutMs}
                onChange={(event) => update('modelTimeoutMs', event.currentTarget.value)}
              />
              <span className="field-hint">{T.runtimeConfig.hints.modelTimeoutMs}</span>
              <FieldError message={errors.modelTimeoutMs} />
            </label>
          </div>

          <h3>{T.runtimeConfig.sections.budget}</h3>
          <div className="field-grid">
            <label className="field">
              <span>{T.runtimeConfig.fields.maxSteps}</span>
              <input
                inputMode="numeric"
                value={draft.maxSteps}
                onChange={(event) => update('maxSteps', event.currentTarget.value)}
              />
              <FieldError message={errors.maxSteps} />
            </label>
            <label className="field">
              <span>{T.runtimeConfig.fields.maxDurationMs}</span>
              <input
                inputMode="numeric"
                value={draft.maxDurationMs}
                onChange={(event) => update('maxDurationMs', event.currentTarget.value)}
              />
              <FieldError message={errors.maxDurationMs} />
            </label>
            <label className="field">
              <span>{T.runtimeConfig.fields.maxTokens}</span>
              <input
                inputMode="numeric"
                value={draft.maxTokens}
                onChange={(event) => update('maxTokens', event.currentTarget.value)}
              />
              <FieldError message={errors.maxTokens} />
            </label>
            <label className="field">
              <span>{T.runtimeConfig.fields.settleMs}</span>
              <input
                inputMode="numeric"
                value={draft.settleMs}
                onChange={(event) => update('settleMs', event.currentTarget.value)}
              />
              <span className="field-hint">{T.runtimeConfig.hints.settleMs}</span>
              <FieldError message={errors.settleMs} />
            </label>
          </div>
          <label className="field field-check">
            <input
              type="checkbox"
              checked={draft.foreground}
              onChange={(event) => update('foreground', event.currentTarget.checked)}
            />
            <span>
              {T.runtimeConfig.fields.foreground}
              <br />
              <span className="field-hint">{T.runtimeConfig.hints.foreground}</span>
            </span>
          </label>

          <div className="button-row" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={props.onClose}>{T.runtimeConfig.cancel}</Button>
            <Button onClick={props.onReload} disabled={props.busy}>
              {T.runtimeConfig.reload}
            </Button>
            <Button type="submit" variant="primary" disabled={props.busy}>
              {props.busy ? T.runtimeConfig.saving : T.runtimeConfig.save}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
