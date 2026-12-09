import { useState, type ReactNode } from 'react';
import type { JsonPatchOp } from '../../contracts/common.js';
import { fill, T } from '../i18n/zh-CN.js';
import { Badge, Button } from './ui.js';

/**
 * 发布确认与中断确认（设计规范 §5.2「发布确认」、§6.4「立即中断」）。
 *
 * 两者都是危险确认：焦点进入弹窗，Esc 由 App 的全局键盘处理关闭，关闭后焦点归还触发器
 * （浏览器原生行为 + 卡片按钮保持在 Tab 序列里）。
 */
export type PublishDialogProps = {
  candidateId: string;
  badges: readonly string[];
  versionFrom: string | undefined;
  versionTo: string | undefined;
  dangerSteps: number;
  uncertainty: number;
  blockers: readonly string[];
  onCancel: () => void;
  onConfirm: () => void;
};

export function PublishDialog(props: PublishDialogProps): ReactNode {
  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="publish-title"
        data-dialog="publish"
      >
        <h2 id="publish-title">
          {fill(T.dialogs.publishTitle, {
            type: T.candidateCard.workflow,
            version: props.versionTo ?? '—',
          })}
        </h2>
        <div className="button-row">
          {props.badges.map((badge) => (
            <Badge key={badge} tone="warning">
              {T.candidateCard.badges[badge as keyof typeof T.candidateCard.badges] ?? badge}
            </Badge>
          ))}
        </div>
        <p>
          {fill(T.dialogs.publishVersion, {
            from: props.versionFrom ?? '—',
            to: props.versionTo ?? '—',
          })}
        </p>
        <p>
          {fill(T.dialogs.publishDanger, { n: props.dangerSteps })} ·{' '}
          {fill(T.dialogs.publishUncertainty, { n: props.uncertainty })}
        </p>
        {props.blockers.length === 0 ? null : (
          <div className="blocker" role="alert">
            {props.blockers.join('；')}
          </div>
        )}
        <p>{T.dialogs.publishAudit}</p>
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={props.onCancel}>{T.dialogs.cancel}</Button>
          <Button
            variant="primary"
            onClick={props.onConfirm}
            disabled={props.blockers.length > 0}
            autoFocus
          >
            {T.dialogs.confirmPublish}
          </Button>
        </div>
      </div>
    </div>
  );
}

export type InterruptDialogProps = {
  stepId: string;
  attempt: number;
  onCancel: () => void;
  onConfirm: () => void;
};

export function InterruptDialog(props: InterruptDialogProps): ReactNode {
  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="interrupt-title"
        data-dialog="interrupt"
      >
        <h2 id="interrupt-title">{T.dialogs.interruptTitle}</h2>
        <p>
          {fill(T.dialogs.interruptSubtitle, { step: props.stepId, n: props.attempt })}
        </p>
        <div className="diff-line" data-op="add">
          <span>A</span>
          <span>{T.dialogs.interruptA}</span>
        </div>
        <div className="diff-line" data-op="replace">
          <span>B</span>
          <span>{T.dialogs.interruptB}</span>
        </div>
        <div className="diff-line" data-op="remove">
          <span>C</span>
          <span>{T.dialogs.interruptC}</span>
        </div>
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={props.onCancel}>{T.dialogs.cancel}</Button>
          <Button variant="danger" onClick={props.onConfirm}>
            {T.dialogs.confirmInterrupt}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 只接受 JSON Patch 数组；渲染层先做形状检查，路径白名单由审查库判定。 */
function parseEdits(text: string): readonly JsonPatchOp[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const edits: JsonPatchOp[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const op = (entry as Record<string, unknown>).op;
    const pointer = (entry as Record<string, unknown>).path;
    if (op !== 'add' && op !== 'remove' && op !== 'replace') return undefined;
    if (typeof pointer !== 'string' || !pointer.startsWith('/') || pointer.length < 2) {
      return undefined;
    }
    const value = (entry as Record<string, unknown>).value;
    edits.push({
      op,
      path: pointer,
      ...(value === undefined ? {} : { value }),
    });
  }
  return edits;
}

export type EditCandidateDialogProps = {
  candidateId: string;
  onCancel: () => void;
  onConfirm: (edits: readonly JsonPatchOp[]) => void;
};

/** 候选参数编辑（TRD §7.5.2）：生成新候选并回到草稿，父候选保留。 */
export function EditCandidateDialog(props: EditCandidateDialogProps): ReactNode {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);

  const submit = (): void => {
    const edits = parseEdits(text);
    if (edits === undefined) {
      setError(T.dialogs.editInvalid);
      return;
    }
    props.onConfirm(edits);
  };

  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-candidate-title"
        data-dialog="edit-candidate"
        data-candidate-id={props.candidateId}
      >
        <h2 id="edit-candidate-title">{T.dialogs.editTitle}</h2>
        <p>{T.dialogs.editHint}</p>
        <textarea
          className="edit-input"
          aria-label={T.dialogs.editTitle}
          placeholder={T.dialogs.editPlaceholder}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError(undefined);
          }}
          rows={8}
          autoFocus
        />
        {error === undefined ? null : (
          <div className="blocker" role="alert">
            {error}
          </div>
        )}
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={props.onCancel}>{T.dialogs.cancel}</Button>
          <Button variant="primary" onClick={submit}>
            {T.dialogs.confirmEdit}
          </Button>
        </div>
      </div>
    </div>
  );
}
