import type { ReactNode } from 'react';

/** 设计规范 §4 的基础皮肤：按钮、徽标、卡片分区。组件只用 tokens.css 的变量。 */

export type Tone = 'neutral' | 'accent' | 'warning' | 'danger' | 'info';

export function Badge(props: { children: ReactNode; tone?: Tone; title?: string | undefined }): ReactNode {
  return (
    <span className="badge" data-tone={props.tone ?? 'neutral'} title={props.title}>
      {props.children}
    </span>
  );
}

export function Button(props: {
  children: ReactNode;
  onClick?: () => void;
  variant?: 'default' | 'primary' | 'danger' | 'stop' | 'quiet';
  type?: 'button' | 'submit';
  disabled?: boolean;
  title?: string | undefined;
  ariaLabel?: string | undefined;
  autoFocus?: boolean;
}): ReactNode {
  return (
    <button
      type={props.type ?? 'button'}
      className="button"
      data-variant={props.variant ?? 'default'}
      onClick={props.onClick}
      disabled={props.disabled ?? false}
      title={props.title}
      aria-label={props.ariaLabel}
      autoFocus={props.autoFocus ?? false}
    >
      {props.children}
    </button>
  );
}

/** 状态点：颜色之外必须有文字（设计规范 §8「图标 + 文字 + 颜色」）。 */
export function StatusDot(props: { tone: Tone }): ReactNode {
  const color =
    props.tone === 'accent'
      ? 'var(--accent)'
      : props.tone === 'warning'
        ? 'var(--amber)'
        : props.tone === 'danger'
          ? 'var(--red)'
          : 'var(--text-3)';
  return (
    <span
      aria-hidden="true"
      style={{
        width: 6,
        height: 6,
        borderRadius: 3,
        background: color,
        display: 'inline-block',
        flex: 'none',
      }}
    />
  );
}
