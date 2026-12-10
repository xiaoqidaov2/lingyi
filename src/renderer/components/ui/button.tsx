import { Slot } from '@radix-ui/react-slot';
import { cva } from 'class-variance-authority';
import type { ReactNode } from 'react';
import { cn } from './cn.js';

/**
 * shadcn/ui Button（Radix Slot + CVA + Tailwind）。
 *
 * 保留项目原有 props（variant/title/ariaLabel/autoFocus）与 `data-variant`，
 * 视觉值继续取自 tokens.css；壳与卡片布局仍由 app.css 负责。
 */
export type ButtonVariant = 'default' | 'primary' | 'danger' | 'stop' | 'quiet';

const buttonVariants = cva(
  'inline-flex items-center gap-1 rounded-[var(--r-button)] border px-2.5 py-1 text-[11px] leading-[1.45] cursor-pointer transition-colors disabled:cursor-not-allowed disabled:border-[var(--disabled-bg)] disabled:bg-[var(--disabled-bg)] disabled:text-[var(--disabled-fg)]',
  {
    variants: {
      variant: {
        default:
          'border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text-1)] hover:border-[var(--text-3)]',
        primary: 'border-[var(--accent)] bg-[var(--accent)] text-[var(--surface)]',
        danger: 'border-[var(--red)] bg-[var(--red)] text-[var(--surface)]',
        stop: 'border-[var(--red-border)] bg-[var(--surface)] text-[var(--red)]',
        quiet: 'border-transparent bg-transparent text-[var(--text-2)]',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export type ButtonProps = {
  children: ReactNode;
  onClick?: () => void;
  variant?: ButtonVariant;
  type?: 'button' | 'submit';
  disabled?: boolean;
  title?: string | undefined;
  ariaLabel?: string | undefined;
  autoFocus?: boolean;
  asChild?: boolean;
  className?: string;
};

export function Button(props: ButtonProps): ReactNode {
  const Comp = props.asChild === true ? Slot : 'button';
  const variant = props.variant ?? 'default';
  return (
    <Comp
      {...(props.asChild === true ? {} : { type: props.type ?? 'button' })}
      className={cn(buttonVariants({ variant }), props.className)}
      data-variant={variant}
      onClick={props.onClick}
      disabled={props.disabled ?? false}
      title={props.title}
      aria-label={props.ariaLabel}
      autoFocus={props.autoFocus ?? false}
    >
      {props.children}
    </Comp>
  );
}
