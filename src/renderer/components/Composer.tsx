import type { ReactNode } from 'react';
import type { RunMode } from '../../contracts/common.js';
import { T } from '../i18n/zh-CN.js';
import { intentForComposerKey } from '../state/keyboard.js';
import { Badge, Button } from './ui.js';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group.js';

/**
 * 输入区（设计规范 §3.2）：模式切换固定在输入框上方；运行中整体禁用并显示锁标记，
 * 输入框语义变为「纠正」，发送按钮改为「发送纠正」，右下角常驻「停止运行」。
 *
 * 录制中同样禁用模式与发送：一个目标没停止前不接受第二个目标。复跑要求先选
 * Workflow（选择器由 `picker` 槽位渲染在模式行下方），未选中时禁用提交并给出原因。
 */
export type ComposerProps = {
  mode: RunMode;
  onModeChange: (mode: RunMode) => void;
  locked: boolean;
  running: boolean;
  recording: boolean;
  unbound: boolean;
  draft: string;
  onDraft: (text: string) => void;
  onSubmit: (text: string) => void;
  onStop: () => void;
  rerunSelected: boolean;
  /** work only: the chosen folder passed the main-process fence check. */
  workReady: boolean;
  blockedHint: string | undefined;
  picker: ReactNode;
  budget: string | undefined;
};

const MODES: readonly { mode: RunMode; label: string; hint: string }[] = [
  { mode: 'explore', label: T.modes.explore, hint: T.modes.exploreHint },
  { mode: 'record', label: T.modes.record, hint: T.modes.recordHint },
  { mode: 'rerun', label: T.modes.rerun, hint: T.modes.rerunHint },
  { mode: 'work', label: T.modes.work, hint: T.modes.workHint },
];

export function Composer(props: ComposerProps): ReactNode {
  const placeholder = props.running
    ? T.composer.correctionPlaceholder
    : props.recording
      ? T.composer.recordingPlaceholder
      : props.mode === 'explore'
        ? T.composer.goalPlaceholder
        : props.mode === 'record'
          ? T.composer.recordPlaceholder
          : props.mode === 'work'
            ? T.composer.workPlaceholder
            : props.rerunSelected
              ? T.composer.rerunNotePlaceholder
              : T.composer.rerunPlaceholder;

  const sendLabel = props.running
    ? T.composer.sendCorrection
    : props.mode === 'record'
      ? T.composer.recordSend
      : props.mode === 'rerun'
        ? T.composer.rerunSend
        : props.mode === 'work'
          ? T.composer.workSend
          : T.composer.send;

  const missingText = props.mode !== 'rerun' && props.draft.trim().length === 0;
  const missingWorkflow = props.mode === 'rerun' && !props.rerunSelected;
  const missingWorkspace = props.mode === 'work' && !props.workReady;
  const disabled =
    props.unbound || props.recording || missingText || missingWorkflow || missingWorkspace;

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) props.onSubmit(props.draft);
      }}
    >
      <div className="composer-row">
        <ToggleGroup
          value={props.mode}
          onValueChange={(next) => props.onModeChange(next as RunMode)}
          label="模式切换"
          locked={props.locked || props.recording}
          disabled={props.locked || props.recording}
        >
          {MODES.map((entry) => (
            <ToggleGroupItem key={entry.mode} value={entry.mode} title={entry.hint}>
              {entry.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {props.locked ? (
          <Badge tone="warning">
            <span aria-hidden="true">🔒</span> {T.composer.modeLocked}
          </Badge>
        ) : props.recording ? (
          <Badge tone="danger">{T.composer.recordingLocked}</Badge>
        ) : null}
        <span className="titlebar-spacer" />
        {props.budget === undefined ? null : <span className="composer-hint">{props.budget}</span>}
      </div>

      {props.picker}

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
          disabled={props.unbound || props.recording}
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
        <Button variant="primary" type="submit" disabled={disabled}>
          {sendLabel}
        </Button>
      </div>

      <div className="composer-foot">
        <span>
          {props.blockedHint ?? (props.mode === 'work' ? T.composer.workHint : T.composer.hint)}
        </span>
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
