import { useState, type FormEvent, type ReactNode } from 'react';
import type { ScheduleCreateRequest, ScheduleSummary } from '../../contracts/ipc.js';
import { fill, T } from '../i18n/zh-CN.js';
import { formatClock } from '../format.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog.js';
import { Badge, Button } from './ui.js';

/**
 * 定时任务管理（LY-13）：右栏「管理」打开。
 *
 * 只发 `lingyi:schedule:create` / `lingyi:schedule:cancel`；列表永远来自主进程，
 * 不在渲染层伪造成功。空列表就是真实的空列表。
 */
export type ScheduleDraft = Pick<ScheduleCreateRequest, 'name' | 'cron' | 'timeZone' | 'goalText'>;

export type ScheduleDialogProps = {
  readonly schedules: readonly ScheduleSummary[];
  readonly busy: boolean;
  readonly error: string | undefined;
  readonly onCreate: (draft: ScheduleDraft) => void;
  readonly onCancel: (scheduleId: string) => void;
  readonly onClose: () => void;
};

const DEFAULT_CRON = '0 9 * * *';
const DEFAULT_TIME_ZONE = 'Asia/Hong_Kong';

export function ScheduleDialog(props: ScheduleDialogProps): ReactNode {
  const [name, setName] = useState('');
  const [cron, setCron] = useState(DEFAULT_CRON);
  const [timeZone, setTimeZone] = useState(DEFAULT_TIME_ZONE);
  const [goalText, setGoalText] = useState('');
  const canSubmit =
    !props.busy &&
    name.trim().length > 0 &&
    cron.trim().length > 0 &&
    timeZone.trim().length > 0 &&
    goalText.trim().length > 0;

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!canSubmit) return;
    props.onCreate({
      name: name.trim(),
      cron: cron.trim(),
      timeZone: timeZone.trim(),
      goalText: goalText.trim(),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogContent className="modal-wide" data-dialog="schedule">
        <DialogTitle>{T.scheduleDialog.title}</DialogTitle>
        <DialogDescription>{T.scheduleDialog.subtitle}</DialogDescription>
        {props.error === undefined ? null : (
          <div className="blocker" role="alert">
            {props.error}
          </div>
        )}

        <form className="field-list" onSubmit={submit}>
          <label className="field">
            <span>{T.scheduleDialog.name}</span>
            <input
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
              placeholder={T.scheduleDialog.namePlaceholder}
              maxLength={80}
            />
          </label>
          <label className="field">
            <span>{T.scheduleDialog.cron}</span>
            <input
              value={cron}
              onChange={(event) => setCron(event.currentTarget.value)}
              placeholder={T.scheduleDialog.cronPlaceholder}
              maxLength={120}
            />
          </label>
          <label className="field">
            <span>{T.scheduleDialog.timeZone}</span>
            <input
              value={timeZone}
              onChange={(event) => setTimeZone(event.currentTarget.value)}
              placeholder={T.scheduleDialog.timeZonePlaceholder}
              maxLength={80}
            />
          </label>
          <label className="field">
            <span>{T.scheduleDialog.goalText}</span>
            <input
              value={goalText}
              onChange={(event) => setGoalText(event.currentTarget.value)}
              placeholder={T.scheduleDialog.goalTextPlaceholder}
              maxLength={2000}
            />
          </label>
          <div className="button-row" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={props.onClose}>{T.scheduleDialog.close}</Button>
            <Button type="submit" variant="primary" disabled={!canSubmit}>
              {props.busy ? T.scheduleDialog.creating : T.scheduleDialog.create}
            </Button>
          </div>
        </form>

        <p>{T.scheduleDialog.note}</p>

        <div className="schedule-list">
          {props.schedules.length === 0 ? (
            <span>{T.scheduleDialog.empty}</span>
          ) : (
            props.schedules.map((schedule) => (
              <div className="kv" key={schedule.scheduleId}>
                <span>
                  {schedule.name}
                  <br />
                  <span style={{ color: 'var(--text-3)' }}>
                    {schedule.nextRunAt === undefined
                      ? '—'
                      : fill(T.scheduleDialog.nextRun, {
                          time: formatClock(schedule.nextRunAt),
                        })}
                    {schedule.lastResult === undefined
                      ? ''
                      : ` · ${fill(T.scheduleDialog.lastResult, {
                          result: T.scheduleResults[schedule.lastResult],
                        })}`}
                  </span>
                </span>
                <span className="button-row">
                  <Badge tone={schedule.enabled ? 'accent' : 'neutral'}>
                    {schedule.enabled ? T.rightRail.enabled : T.rightRail.disabled}
                  </Badge>
                  <Button
                    variant="danger"
                    onClick={() => props.onCancel(schedule.scheduleId)}
                    disabled={props.busy}
                  >
                    {T.scheduleDialog.cancelTask}
                  </Button>
                </span>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
