import { isAbsolute, posix, win32 } from 'node:path';
import { ERROR, type ErrorCode } from '../../contracts/errors.js';
import { DESTRUCTIVE_PATTERNS } from '../../contracts/host.js';

/**
 * 通用执行层的护栏检查（TRD §4.4、§5.13）。
 *
 * 只做**词法**判断：不读文件系统、不启动进程、不跟随符号链接。真正的路径围栏在
 * 执行器里（`realpath` 后必须落在允许根内，见 `device/windows/host-actions.ts`）；
 * 这里挡的是「明显越界」——`..` 逃逸、root 外绝对路径、设备路径——让拒绝发生在
 * 授权卡之前，并留下 `guard.rejected` 证据。
 *
 * 词法解析与执行器一致：都用 `path.resolve` 把相对路径按进程工作目录展开。
 */

const DEVICE_PATH_PREFIX = /^[\\/]{2}[.?][\\/]/;
const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]|^\\\\/;

export type HostGuardRejection = {
  readonly check: 'path_fence' | 'command_policy';
  readonly code: ErrorCode;
  readonly detail: string;
};

function flavorFor(root: string): typeof posix {
  return WINDOWS_ABSOLUTE.test(root) ? win32 : posix;
}

function insideRoot(candidate: string, root: string): boolean {
  const flavor = flavorFor(root);
  const relative = flavor.relative(flavor.resolve(root), flavor.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !isAbsolute(relative));
}

/** 路径是否落在任一允许根内（纯词法）。空根列表一律拒绝。 */
export function isInsideAllowedRoots(
  target: string,
  allowedRoots: readonly string[],
  cwd?: string,
): boolean {
  if (target.trim() === '') return false;
  if (DEVICE_PATH_PREFIX.test(target)) return false;
  return allowedRoots.some((root) => {
    const candidate = cwd === undefined ? target : flavorFor(root).resolve(cwd, target);
    return insideRoot(candidate, root);
  });
}

/** 路径围栏预检。未声明允许根时 fail-closed：任何文件动作都拒绝。 */
export function checkPathFence(
  path: string,
  allowedRoots: readonly string[] | undefined,
  cwd?: string,
): HostGuardRejection | undefined {
  if (isInsideAllowedRoots(path, allowedRoots ?? [], cwd)) return undefined;
  return { check: 'path_fence', code: ERROR.DEVICE_PATH_ESCAPE, detail: 'out_of_root' };
}

/** 命令约束预检：命中拒绝模式清单即拒绝，不执行。 */
export function checkShellCommand(command: string): HostGuardRejection | undefined {
  const haystack = command.toLowerCase();
  const hit = DESTRUCTIVE_PATTERNS.find((entry) => haystack.includes(entry.pattern));
  if (hit === undefined) return undefined;
  return {
    check: 'command_policy',
    code: ERROR.DEVICE_COMMAND_REFUSED,
    detail: 'destructive_pattern',
  };
}
