/**
 * `setWindowOpenHandler` 的外链白名单。
 *
 * renderer 里的任意 `<a target="_blank">` 或 `window.open` 都会到这里；只有精确命中白名单的
 * HTTPS 链接才交给系统浏览器，其余一律拒绝（新窗口本身永远不开）。
 *
 * 规则（TRD §7.1 安全默认值）：
 * - 协议必须是 `https:`；
 * - `hostname` 必须精确等于白名单主机，不做后缀/子域匹配（`evilgithub.com`、`github.com.evil.com`、
 *   `api.github.com` 全部拒绝）；
 * - 末尾点（`github.com.`）不归一化：URL 规范会保留它，因此自然落在白名单之外；
 * - 带用户名/密码的 URL 拒绝（`https://github.com@evil.com` 这类伪装）；
 * - 端口只接受缺省或 443（WHATWG URL 会把 `:443` 归一化成空端口）；
 * - `new URL` 解析失败返回 false。
 */

const ALLOWED_HOSTS: Readonly<Record<string, true>> = {
  'github.com': true,
  'www.github.com': true,
};

/** 允许交给系统浏览器的外链？（纯函数，可单测） */
export function isAllowedExternalUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.port !== '' && parsed.port !== '443') return false;
  // hostname 已由 URL 规范转小写与 punycode；末尾点保留，故必须在精确集合内。
  return Object.hasOwn(ALLOWED_HOSTS, parsed.hostname);
}

/**
 * 拒绝日志里用的主机名：只暴露主机，绝不带查询串、路径或凭据。
 * 解析失败或无主机时给出固定占位符。
 */
export function externalUrlHost(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '(unparseable)';
  }
  return parsed.hostname === '' ? '(no-host)' : parsed.hostname;
}
