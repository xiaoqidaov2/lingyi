import * as DialogPrimitive from '@radix-ui/react-dialog';
import { useRef, type ReactNode } from 'react';
import { cn } from './cn.js';

/**
 * shadcn/ui Dialog（Radix Dialog）。
 *
 * Portaled 内容挂在 document.body：遮罩与面板沿用 tokens.css / app.css 的 `.modal-backdrop`
 * 与 `.modal`，像素不变。Radix 负责焦点陷阱、Esc 关闭与关闭后焦点归还；外部点击默认
 * 不关闭（危险确认不能靠误触离开），由调用方的 onOpenChange 决定。
 */
export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export type DialogContentProps = DialogPrimitive.DialogContentProps & {
  /** 面板类名，例如 `modal-wide`；基础 `.modal` 始终保留。 */
  readonly className?: string | undefined;
};

export function DialogContent(props: DialogContentProps): ReactNode {
  const { className, children, ...rest } = props;
  // 打开弹窗的控件在提交前就是焦点；Radix 卸载时的还原在 jsdom/重渲染下会丢，这里自己记住。
  const returnFocus = useRef<HTMLElement | null>(null);
  const captured = useRef(false);
  if (!captured.current) {
    captured.current = true;
    if (typeof document !== 'undefined') {
      const active = document.activeElement;
      returnFocus.current = active instanceof HTMLElement ? active : null;
    }
  }
  return (
    <DialogPrimitive.Portal
      container={typeof document === 'undefined' ? undefined : document.body}
    >
      <DialogPrimitive.Overlay className="modal-backdrop" />
      <DialogPrimitive.Content
        className={cn('modal', className)}
        aria-modal="true"
        {...rest}
        onPointerDownOutside={(event) => {
          event.preventDefault();
          rest.onPointerDownOutside?.(event);
        }}
        onInteractOutside={(event) => {
          event.preventDefault();
          rest.onInteractOutside?.(event);
        }}
        onCloseAutoFocus={(event) => {
          rest.onCloseAutoFocus?.(event);
          if (event.defaultPrevented) return;
          event.preventDefault();
          returnFocus.current?.focus();
        }}
      >
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogTitle(props: DialogPrimitive.DialogTitleProps): ReactNode {
  return <DialogPrimitive.Title {...props} />;
}

export function DialogDescription(props: DialogPrimitive.DialogDescriptionProps): ReactNode {
  return <DialogPrimitive.Description {...props} />;
}
