import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import type { ReactElement, ReactNode } from 'react';

/**
 * shadcn/ui Tooltip（Radix Tooltip）。
 *
 * 只用于补充说明（图标按钮、徽标解释），不承载唯一信息：触发器本身仍保留
 * `aria-label` 或可见文字。内容 Portaled 到 body，焦点/悬停打开，Esc 关闭。
 */
export type TooltipProps = {
  readonly content: ReactNode;
  readonly children?: ReactElement;
  readonly side?: 'top' | 'right' | 'bottom' | 'left';
  readonly delayDuration?: number;
};

export function Tooltip(props: TooltipProps): ReactNode {
  return (
    <TooltipPrimitive.Provider delayDuration={props.delayDuration ?? 300}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>{props.children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal
          container={typeof document === 'undefined' ? undefined : document.body}
        >
          <TooltipPrimitive.Content
            className="tooltip"
            side={props.side ?? 'top'}
            sideOffset={6}
          >
            {props.content}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
