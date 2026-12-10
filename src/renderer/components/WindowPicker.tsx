import type { ReactNode } from 'react';
import type { WindowSummary } from '../../contracts/device.js';
import type { ErrorCode } from '../../contracts/errors.js';
import type { CapabilitySnapshot } from '../../contracts/ipc.js';
import { errorText, fill, T } from '../i18n/zh-CN.js';
import { isCurrentBinding, type WindowPickerError } from '../state/window-picker.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog.js';
import { Badge, Button } from './ui.js';

/**
 * 窗口选择器（TRD §7.10）：从标题栏或右栏打开，列出可见窗口，选中即绑定。
 *
 * 纯展示组件：窗口列表、绑定结果与探测状态都由 App 通过 IPC 取好后传入，因此四种
 * 界面状态（列表 / 空态 / 失败 / 已绑定）可以脱离浏览器静态渲染测试。失败时不伪造
 * 演示数据，只显示服务返回的错误码与中文说明。
 */

export type WindowPickerProps = {
  windows: readonly WindowSummary[];
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: WindowPickerError | undefined;
  binding: CapabilitySnapshot['binding'];
  /** 本地选中的窗口事实（PID/句柄）；快照里的 binding 不带 PID。 */
  bound: { readonly pid: number; readonly hwndHex: string } | undefined;
  probe: CapabilitySnapshot['probe'];
  lastError: CapabilitySnapshot['lastError'];
  probing: boolean;
  busyHwnd: string | undefined;
  onRefresh: () => void;
  onBind: (window: WindowSummary) => void;
  onReprobe: () => void;
  onMarkAnomaly: () => void;
  onClose: () => void;
};

function errorTitle(kind: WindowPickerError['kind']): string {
  switch (kind) {
    case 'list':
      return T.windowPicker.listFailed;
    case 'bind':
      return T.windowPicker.bindFailed;
    case 'reprobe':
      return T.windowPicker.reprobeFailed;
    case 'lost':
      return T.windowPicker.windowLost;
  }
}

function windowLost(error: WindowPickerError | undefined): boolean {
  return (
    error !== undefined &&
    (error.kind === 'lost' ||
      error.code === 'DEVICE_WINDOW_NOT_FOUND' ||
      error.code === 'DEVICE_WINDOW_LOST')
  );
}

export function WindowPicker(props: WindowPickerProps): ReactNode {
  const lost = windowLost(props.error);
  const pending = props.status === 'idle' || props.status === 'loading';
  const empty = props.windows.length === 0 && !pending;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogContent className="modal-wide" data-dialog="window-picker">
        <DialogTitle>{T.windowPicker.title}</DialogTitle>
        <DialogDescription>{T.windowPicker.subtitle}</DialogDescription>

        <div className="button-row">
          <Button
            onClick={props.onRefresh}
            disabled={props.status === 'loading'}
            autoFocus
          >
            {T.windowPicker.refresh}
          </Button>
          <span className="titlebar-spacer" />
          <span className="titlebar-meta">
            {pending
              ? T.windowPicker.loading
              : fill(T.windowPicker.count, { n: props.windows.length })}
          </span>
        </div>

        {props.error === undefined ? null : (
          <div className="picker-error" role="alert">
            <div className="picker-error-head">
              <strong>{errorTitle(props.error.kind)}</strong>
              <span className="picker-error-code">
                {fill(T.windowPicker.errorCode, { code: props.error.code })}
              </span>
            </div>
            <p>{errorText(props.error.code as ErrorCode)}</p>
            {lost ? <p>{T.windowPicker.windowLostHint}</p> : null}
          </div>
        )}

        {empty ? <p className="picker-empty">{T.windowPicker.empty}</p> : null}

        {props.windows.length === 0 ? null : (
          <ul className="window-list">
            {props.windows.map((window) => {
              const current = isCurrentBinding(window, props.binding, props.bound?.hwndHex);
              const busy = props.busyHwnd === window.hwndHex;
              const title =
                window.title.length === 0 ? T.windowPicker.untitled : window.title;
              return (
                <li key={window.hwndHex}>
                  <button
                    type="button"
                    className="window-row"
                    data-current={current}
                    disabled={props.busyHwnd !== undefined}
                    aria-label={fill(T.windowPicker.bindRowLabel, { title })}
                    onClick={() => props.onBind(window)}
                  >
                    <span className="window-row-main">
                      <span className="window-title">{title}</span>
                      <span className="window-meta">
                        {window.processName} · {window.hwndHex} ·{' '}
                        {window.clientArea.width}×{window.clientArea.height} ·{' '}
                        {T.windowPicker.dpi} {window.dpi}
                      </span>
                    </span>
                    <span className="window-badges">
                      {busy ? <Badge>{T.windowPicker.binding}</Badge> : null}
                      {window.matchesProfile === true ? (
                        <Badge tone="accent">{T.windowPicker.matchesProfile}</Badge>
                      ) : null}
                      {current ? <Badge tone="info">{T.windowPicker.currentBinding}</Badge> : null}
                      {window.minimized ? (
                        <Badge tone="warning">{T.windowPicker.minimized}</Badge>
                      ) : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {props.binding === undefined ? null : (
          <section className="window-bound" aria-label={T.windowPicker.boundTitle}>
            <h3>{T.windowPicker.boundTitle}</h3>
            <div className="kv">
              <span>{T.windowPicker.windowTitle}</span>
              <span>{props.binding.windowTitle}</span>
            </div>
            {props.bound === undefined ? null : (
              <div className="kv">
                <span>{T.windowPicker.pidLabel}</span>
                <span>{props.bound.pid}</span>
              </div>
            )}
            {props.bound === undefined ? null : (
              <div className="kv">
                <span>{T.windowPicker.hwndLabel}</span>
                <span>{props.bound.hwndHex}</span>
              </div>
            )}
            <div className="kv">
              <span>{T.windowPicker.classLabel}</span>
              <span>{props.binding.windowClass}</span>
            </div>
            <div className="kv">
              <span>{T.windowPicker.clientArea}</span>
              <span>
                {props.binding.clientArea.width}×{props.binding.clientArea.height}
              </span>
            </div>
            <div className="kv">
              <span>{T.windowPicker.dpi}</span>
              <span>{props.binding.dpi}</span>
            </div>
            <div className="kv">
              <span>{T.windowPicker.windowMode}</span>
              <span>{T.windowPicker.windowModes[props.binding.windowMode]}</span>
            </div>

            <h3>{T.windowPicker.probeTitle}</h3>
            <div className="kv">
              <span>{T.windowPicker.probeStatusLabel}</span>
              <span>
                {props.probing
                  ? T.windowPicker.probing
                  : props.probe === undefined
                    ? T.windowPicker.probeStatus.unverified
                    : T.windowPicker.probeStatus[props.probe.status]}
              </span>
            </div>
            {props.probe === undefined ? null : (
              <>
                <div className="kv">
                  <span>{T.windowPicker.probeInput}</span>
                  <span>{props.probe.inputMode}</span>
                </div>
                <div className="kv">
                  <span>{T.windowPicker.probeKeys}</span>
                  <span>{props.probe.keyMode}</span>
                </div>
                <div className="kv">
                  <span>{T.windowPicker.probeCapture}</span>
                  <span>{props.probe.captureMode}</span>
                </div>
                <div className="kv">
                  <span>{T.windowPicker.probeCache}</span>
                  <span>
                    {props.probe.cacheHit
                      ? T.windowPicker.cacheHit
                      : T.windowPicker.cacheMiss}{' '}
                    · {props.probe.cacheKeyHash.slice(0, 8)}
                  </span>
                </div>
              </>
            )}
            {props.lastError === undefined ? null : (
              <div className="picker-error" role="alert">
                <div className="picker-error-head">
                  <strong>{T.windowPicker.lastErrorTitle}</strong>
                  <span className="picker-error-code">{props.lastError.code}</span>
                </div>
                <p>{errorText(props.lastError.code as ErrorCode)}</p>
                <p className="picker-error-detail">{props.lastError.message}</p>
              </div>
            )}
            <div className="button-row">
              <Button onClick={props.onReprobe} disabled={props.probing}>
                {T.windowPicker.reprobe}
              </Button>
              <Button variant="quiet" onClick={props.onMarkAnomaly} disabled={props.probing}>
                {T.windowPicker.markAnomaly}
              </Button>
            </div>
          </section>
        )}

        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={props.onClose}>{T.windowPicker.close}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
