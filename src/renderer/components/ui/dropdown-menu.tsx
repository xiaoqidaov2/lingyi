import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import type { ReactNode } from 'react';
import { cn } from './cn.js';

/**
 * shadcn/ui DropdownMenu（Radix DropdownMenu）。
 *
 * 菜单内容 Portaled 到 document.body；键盘导航（↑/↓/Home/End/Enter/Esc）与关闭后
 * 焦点归还触发器由 Radix 负责。视觉沿用 `--surface`、`--border` 与 `--shadow-menu`。
 */
export const DropdownMenu = DropdownMenuPrimitive.Root;
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;
export const DropdownMenuGroup = DropdownMenuPrimitive.Group;

export function DropdownMenuContent(
  props: DropdownMenuPrimitive.DropdownMenuContentProps,
): ReactNode {
  const { className, align = 'end', sideOffset = 6, ...rest } = props;
  return (
    <DropdownMenuPrimitive.Portal
      container={typeof document === 'undefined' ? undefined : document.body}
    >
      <DropdownMenuPrimitive.Content
        className={cn('menu', className)}
        align={align}
        sideOffset={sideOffset}
        {...rest}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export type DropdownMenuItemProps = DropdownMenuPrimitive.DropdownMenuItemProps & {
  readonly variant?: 'default' | 'danger';
};

export function DropdownMenuItem(props: DropdownMenuItemProps): ReactNode {
  const { className, variant = 'default', ...rest } = props;
  return (
    <DropdownMenuPrimitive.Item
      className={cn('menu-item', className)}
      data-variant={variant}
      {...rest}
    />
  );
}

export function DropdownMenuSeparator(
  props: DropdownMenuPrimitive.DropdownMenuSeparatorProps,
): ReactNode {
  return <DropdownMenuPrimitive.Separator className="menu-separator" {...props} />;
}
