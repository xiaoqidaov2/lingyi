import * as ToggleGroupPrimitive from '@radix-ui/react-toggle-group';
import type { ReactNode } from 'react';

/**
 * shadcn/ui ToggleGroup（Radix）用于模式切换：单值、运行中/录制中整体禁用。
 * 视觉仍由 `.segmented` 规则提供，Radix 负责 roving focus 与 aria-pressed。
 */
export type ToggleGroupProps = {
  value: string;
  onValueChange: (value: string) => void;
  label: string;
  disabled?: boolean;
  locked?: boolean;
  children: ReactNode;
};

export function ToggleGroup(props: ToggleGroupProps): ReactNode {
  return (
    <ToggleGroupPrimitive.Root
      type="single"
      value={props.value}
      onValueChange={(next) => {
        if (next !== '') props.onValueChange(next);
      }}
      disabled={props.disabled ?? false}
      aria-label={props.label}
      className="segmented"
      data-locked={props.locked === true ? 'true' : undefined}
    >
      {props.children}
    </ToggleGroupPrimitive.Root>
  );
}

export function ToggleGroupItem(props: {
  value: string;
  title?: string | undefined;
  disabled?: boolean;
  children: ReactNode;
}): ReactNode {
  return (
    <ToggleGroupPrimitive.Item
      value={props.value}
      title={props.title}
      disabled={props.disabled ?? false}
    >
      {props.children}
    </ToggleGroupPrimitive.Item>
  );
}
