import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `will-navigate` 的 file:// 围栏：只允许应用自己的 renderer 目录内的页面。
 *
 * - 协议必须是 `file:`；带 host 的 file URL（UNC/远程共享）一律拒绝。
 * - `fileURLToPath` 解析失败的 URL（畸形转义、编码分隔符等）拒绝。
 * - 解析结果必须落在 `rendererRoot` 之内；rendererRoot 是目录，不是可导航页面。
 * - 大小写与分隔符交给 path 模块处理，不做额外放宽。
 */
export function isAllowedRendererNavigation(url: string, rendererRoot: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'file:' || parsed.host !== '') return false;

  let target: string;
  try {
    target = fileURLToPath(parsed);
  } catch {
    return false;
  }

  const relative = path.relative(path.resolve(rendererRoot), target);
  if (relative === '') return false;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}
