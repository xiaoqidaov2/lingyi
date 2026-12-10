import {
  useEffect,
  useRef,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

/**
 * 次级入口 Sheet（docs/ui/DESIGN.md §4）：从右侧滑出，不销毁对话流。
 *
 * 键盘：打开时焦点进入面板，Tab/Shift+Tab 在面板内循环，Esc 关闭；关闭后焦点回到
 * 打开它的按钮（effect 清理时恢复）。背景不做点击关闭，避免误触丢掉未保存的表单。
 */

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export type SheetProps = {
  readonly titleId: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly closeLabel: string;
  readonly wide?: boolean;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
};

export function Sheet(props: SheetProps): ReactNode {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? panel)?.focus();
    return () => {
      previous?.focus();
    };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      props.onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const panel = panelRef.current;
    if (panel === null) return;
    const nodes = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (node) => node.getClientRects().length > 0,
    );
    const first = nodes[0];
    const last = nodes.at(-1);
    if (first === undefined || last === undefined) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const active = document.activeElement;
    if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault();
      last.focus();
    }
  };

  return (
    <div className="sheet-backdrop" role="presentation">
      <div
        ref={panelRef}
        className={props.wide === true ? 'sheet sheet-wide' : 'sheet'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={props.titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <header className="sheet-head">
          <div className="sheet-heading">
            <h2 id={props.titleId}>{props.title}</h2>
            {props.subtitle === undefined ? null : <p>{props.subtitle}</p>}
          </div>
          <button
            type="button"
            className="sheet-close"
            aria-label={props.closeLabel}
            title={props.closeLabel}
            onClick={props.onClose}
          >
            ×
          </button>
        </header>
        <div className="sheet-body">{props.children}</div>
        {props.footer === undefined ? null : <footer className="sheet-footer">{props.footer}</footer>}
      </div>
    </div>
  );
}
