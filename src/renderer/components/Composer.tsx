import type { ReactNode } from 'react';
import type { RunMode } from '../../contracts/common.js';
import { T } from '../i18n/zh-CN.js';
import { intentForComposerKey } from '../state/keyboard.js';
import { Badge, Button } from './ui.js';

/**
 * 输入区（设计规范 §3.2）：模式切换固定在输入框上方；运行中整体禁用并显示锁标记，
 * 输入框语义变为「纠正」，发送按钮改为「发送纠正」，右下角常驻「停止运行」。
 */
export type ComposerProps = {
  mode: RunMode;
  onModeChange: (mode: RunMode) => void;
  locked: boolean;
  running: boolean;
  unbound: boolean;
  draft: string;
  onDraft: (text: string) => void;
  onSubmit: (text: string) => void;
  onStop: () => void;
  budget: string | undefined;
};

const MODES: readonly { mode: RunMode; label: string; hint: string; available: boolean }[] = [
  { mode: 'explore', label: T.modes.explore, hint: T.modes.exploreHint, available: true },
  { mode: 'record', label: T.modes.record, hint: T.modes.recordHint, available: false },
  { mode: 'rerun', label: T.modes.rerun, hint: T.modes.rerunHint, available: false },
];

export function Composer(props: ComposerProps): ReactNode {
  const placeholder = props.running
    ? T.composer.correctionPlaceholder
    : props.mode === 'explore'
      ? T.composer.goalPlaceholder
      : props.mode === 'record'
        ? T.composer.recordPlaceholder
        : T.composer.rerunPlaceholder;

  const disabled = props.unbound || props.draft.trim().length === 0;

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) props.onSubmit(props.draft);
      }}
    >
      <div className="composer-row">
        <div className="segmented" data-locked={props.locked} role="group" aria-label="模式切换">
          {MODES.map((entry) => {
            const unavailable = !entry.available;
            return (
              <button
                key={entry.mode}
                type="button"
                aria-pressed={props.mode === entry.mode}
                disabled={props.locked || unavailable}
                data-unwired={unavailable ? 'true' : undefined}
                title={unavailable ? T.modes.unwiredHint : entry.hint}
                style={unavailable ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                onClick={() => props.onModeChange(entry.mode)}
              >
                {entry.label}
              </button>
            );
          })}
        </div>
        {props.locked ? (
          <Badge tone="warning">
            <span aria-hidden="true">🔒</span> {T.composer.modeLocked}
          </Badge>
        ) : null}
        <span className="titlebar-spacer" />
        {props.budget === undefined ? null : <span className="composer-hint">{props.budget}</span>}
      </div>

      {props.unbound ? (
        <div className="banner" data-severity="warning" role="status">
          {T.composer.unboundHint}
        </div>
      ) : null}

      <div className="composer-input">
        <textarea
          value={props.draft}
          placeholder={placeholder}
          aria-label={props.running ? T.composer.sendCorrection : T.composer.send}
          disabled={props.unbound}
          onChange={(event) => props.onDraft(event.target.value)}
          onKeyDown={(event) => {
            const intent = intentForComposerKey({
              key: event.key,
              shiftKey: event.shiftKey,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
            });
            if (intent.kind === 'send') {
              event.preventDefault();
              if (!disabled) props.onSubmit(props.draft);
            }
          }}
        />
        <Button variant="primary" disabled={disabled}>
          {props.running ? T.composer.sendCorrection : T.composer.send}
        </Button>
      </div>

      <div className="composer-foot">
        <span>{T.composer.hint}</span>
        {props.running ? (
          <button
            type="button"
            className="evidence-toggle"
            onClick={props.onStop}
            title={T.composer.stopHint}
            style={{ color: 'var(--red)' }}
          >
            ◼ {T.composer.stopHint} Ctrl+Shift+S
          </button>
        ) : null}
      </div>
    </form>
  );
}
