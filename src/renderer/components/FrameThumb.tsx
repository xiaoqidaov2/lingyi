import type { ReactNode } from 'react';
import { frameUrl } from '../frame.js';

/**
 * 证据帧缩略图：只接受内容哈希，由主进程的 `lingyi-frame://` 协议提供字节。
 * 哈希缺失或格式不对时不渲染 `<img>`，避免把空 URL 交给加载器。
 */
export type FrameThumbProps = {
  readonly sha256: string | undefined;
  readonly alt: string;
};

export function FrameThumb(props: FrameThumbProps): ReactNode {
  const url = frameUrl(props.sha256);
  if (url === undefined) return null;
  return <img className="frame-thumb" src={url} alt={props.alt} loading="lazy" />;
}
