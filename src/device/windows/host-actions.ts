import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { type Dirent, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import {
  CLIPBOARD_WRITE_LIMIT,
  DESTRUCTIVE_PATTERNS,
  type DirEntry,
  type FileReadResult,
  type HostPolicy,
  type HostPort,
  type LaunchResult,
  LIST_DIR_MAX_ENTRIES,
  type ListDirResult,
  READ_FILE_DEFAULT_BYTES,
  READ_FILE_MAX_BYTES,
  SHELL_OUTPUT_LIMIT_BYTES,
  SHELL_TIMEOUT_CEILING_MS,
  type ShellResult,
} from '../../contracts/host.js';

/**
 * Windows 通用执行层（TRD §5.13、PRD §5.2）。
 *
 * 「手和脚」：启动程序、跑命令、读写文件、系统级输入、剪贴板。游戏动作层只作用于
 * 一个已绑定窗口；这一层作用于整台电脑。
 *
 * 三条硬约束在本文件内部执行，即使护栏漏了也不越界：
 *   1. 路径围栏 —— 目标 `realpath` 后必须落在 `policy.allowedRoots` 之内；不存在时
 *      先解析最近的已存在祖先，再把剩余路径拼回去。拒绝 `..`、root 外绝对路径、
 *      符号链接逃逸与 `\\.\` 设备路径。
 *   2. 命令约束 —— 超时上限 120s、stdout/stderr 各 16 KB、破坏性模式直接拒绝。
 *   3. 前台输入 —— `osClick` / `osKey` 必须有构造时注入的显式授权回调，否则拒绝。
 *
 * 不使用 shell 拼接启动参数；`launch` 的参数数组原样交给 `spawn`。
 */

export type PowerShellResult = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export type WindowsHostOptions = {
  readonly policy: HostPolicy;
  /**
   * 前台输入授权。返回 true 才允许 `osClick` / `osKey`；没有回调视为未授权。
   * 由组合根在用户明确同意前台操作时注入。
   */
  readonly foregroundConsent?: () => boolean | Promise<boolean>;
  /** 测试接缝：替身 PowerShell 执行器；不传则真的启动 `powershell.exe`。 */
  readonly runPowerShell?: (script: string, stdin?: string) => Promise<PowerShellResult>;
};

const DEVICE_PATH_PREFIX = /^[\\/]{2}[.?][\\/]/;
const WINDOWS = process.platform === 'win32';
const POWER_SHELL_TIMEOUT_MS = 15_000;

function isRecordNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function foldPath(value: string): string {
  return WINDOWS ? value.toLowerCase() : value;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const child = foldPath(candidate);
  const parent = foldPath(root);
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child.startsWith(prefix);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return max;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function pathEscape(target: string, why: string): LingyiError {
  return new LingyiError(ERROR.DEVICE_PATH_ESCAPE, `${why}: ${target}`, {
    detail: 'out_of_root',
  });
}

function commandRefused(command: string, why: string): LingyiError {
  return new LingyiError(ERROR.DEVICE_COMMAND_REFUSED, `${why}: ${command}`, {
    detail: 'destructive_pattern',
  });
}

function executableRefused(executable: string): LingyiError {
  return new LingyiError(
    ERROR.DEVICE_COMMAND_REFUSED,
    `executable is not in the allow list: ${executable}`,
    { detail: 'executable_not_allowed' },
  );
}

function inputUnavailable(message: string, cause?: unknown): LingyiError {
  return new LingyiError(ERROR.DEVICE_INPUT_UNAVAILABLE, message, { cause });
}

/**
 * 解析最近一个已存在的祖先，再把不存在的尾段拼回去。
 * 这样 `root/new/deep/file.txt` 在文件尚未创建时也能得到稳定的真实路径。
 */
async function resolveThroughExistingPrefix(target: string): Promise<string> {
  let current = target;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await fsp.realpath(current);
      return missing.length === 0 ? real : join(real, ...missing);
    } catch (error) {
      if (!isRecordNotFound(error)) throw error;
      const parent = dirname(current);
      if (parent === current) return target;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

class ByteCollector {
  private readonly chunks: Buffer[] = [];
  private stored = 0;
  private overflowed = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    const room = this.limit - this.stored;
    if (room <= 0) {
      this.overflowed = true;
      return;
    }
    if (chunk.length > room) {
      this.overflowed = true;
      this.chunks.push(chunk.subarray(0, room));
      this.stored += room;
      return;
    }
    this.chunks.push(chunk);
    this.stored += chunk.length;
  }

  get truncated(): boolean {
    return this.overflowed;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (WINDOWS) {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => undefined);
    killer.unref();
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // The process is already gone.
    }
  }
}

const SEND_KEYS_MODIFIERS: Record<string, string> = {
  ctrl: '^',
  control: '^',
  alt: '%',
  shift: '+',
};

const SEND_KEYS_NAMED: Record<string, string> = {
  enter: 'ENTER',
  return: 'ENTER',
  tab: 'TAB',
  esc: 'ESC',
  escape: 'ESC',
  space: ' ',
  backspace: 'BACKSPACE',
  delete: 'DELETE',
  insert: 'INSERT',
  home: 'HOME',
  end: 'END',
  pageup: 'PGUP',
  pagedown: 'PGDN',
  up: 'UP',
  down: 'DOWN',
  left: 'LEFT',
  right: 'RIGHT',
};

function escapeSendKeysToken(token: string): string {
  const lower = token.toLowerCase();
  const modifier = SEND_KEYS_MODIFIERS[lower];
  if (modifier !== undefined) return modifier;
  const named = SEND_KEYS_NAMED[lower];
  if (named !== undefined) return `{${named}}`;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return `{${lower.toUpperCase()}}`;
  if (token.length === 1) {
    return '+^%~(){}[]'.includes(token) ? `{${token}}` : token;
  }
  throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `unsupported key token: ${token}`);
}

function sendKeysSequence(keys: readonly string[]): string {
  const normalized = keys.map(escapeSendKeysToken);
  const modifiers = normalized.filter((value) => ['^', '%', '+'].includes(value)).join('');
  const rest = normalized.filter((value) => !['^', '%', '+'].includes(value)).join('');
  return `${modifiers}${rest}`;
}

function powershellPrelude(): string {
  return `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8`;
}

function mouseClickScript(x: number, y: number, button: 'left' | 'right' | 'middle'): string {
  const down = button === 'left' ? '0x0002' : button === 'right' ? '0x0008' : '0x0020';
  const up = button === 'left' ? '0x0004' : button === 'right' ? '0x0010' : '0x0040';
  return `${powershellPrelude()}
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class LingyiMouse {
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public MOUSEINPUT mi;
  }
  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  public static void Click(int x, int y) {
    var screen = System.Windows.Forms.SystemInformation.VirtualScreen;
    if (x < screen.Left || y < screen.Top || x >= screen.Left + screen.Width || y >= screen.Top + screen.Height) {
      Environment.Exit(3);
    }
    double nx = (x - screen.Left) * 65535.0 / Math.Max(1, screen.Width - 1);
    double ny = (y - screen.Top) * 65535.0 / Math.Max(1, screen.Height - 1);
    var inputs = new INPUT[4];
    inputs[0].type = 0;
    inputs[0].mi.dx = (int)Math.Round(nx);
    inputs[0].mi.dy = (int)Math.Round(ny);
    inputs[0].mi.dwFlags = 0x0001 | 0x8000 | 0x4000;
    inputs[1] = inputs[0];
    inputs[1].mi.dwFlags = ${down}u;
    inputs[2] = inputs[0];
    inputs[2].mi.dwFlags = ${up}u;
    inputs[3] = inputs[0];
    inputs[3].mi.dwFlags = 0x0001 | 0x8000 | 0x4000;
    if (SendInput(3, inputs, Marshal.SizeOf(typeof(INPUT))) != 3) {
      Environment.Exit(4);
    }
  }
}
"@
[LingyiMouse]::Click(${x}, ${y})
`;
}

function sendKeysScript(keys: readonly string[]): string {
  const sequence = sendKeysSequence(keys).replace(/'/g, "''");
  return `${powershellPrelude()}
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${sequence}')
`;
}

function clipboardReadScript(): string {
  return `${powershellPrelude()}
$text = Get-Clipboard -Raw
if ($null -eq $text) { $text = '' }
[Console]::Out.Write($text)
`;
}

function clipboardWriteScript(): string {
  return `${powershellPrelude()}
$text = [Console]::In.ReadToEnd()
Set-Clipboard -Value $text
`;
}

export class WindowsHost implements HostPort {
  private readonly policy: HostPolicy;
  private readonly roots: readonly string[];
  private readonly timeoutCeilingMs: number;
  private readonly outputLimitBytes: number;
  private readonly foregroundConsent: (() => boolean | Promise<boolean>) | undefined;
  private readonly powerShellRunner:
    | ((script: string, stdin?: string) => Promise<PowerShellResult>)
    | undefined;

  constructor(options: WindowsHostOptions) {
    this.policy = options.policy;
    this.roots = options.policy.allowedRoots.map((root) => {
      const absolute = resolve(root);
      try {
        return realpathSync.native(absolute);
      } catch {
        return absolute;
      }
    });
    this.timeoutCeilingMs = clamp(
      options.policy.shellTimeoutCeilingMs ?? SHELL_TIMEOUT_CEILING_MS,
      1,
      SHELL_TIMEOUT_CEILING_MS,
    );
    this.outputLimitBytes = clamp(
      options.policy.outputLimitBytes ?? SHELL_OUTPUT_LIMIT_BYTES,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    this.foregroundConsent = options.foregroundConsent;
    this.powerShellRunner = options.runPowerShell;
  }

  /* ------------------------------------------------------------- fence */

  /**
   * 路径围栏：返回可安全使用的真实路径。设备路径、root 外路径、符号链接逃逸
   * 一律 `DEVICE_PATH_ESCAPE` / `out_of_root`。
   */
  async fencePath(target: string): Promise<string> {
    if (target.trim() === '') throw pathEscape(target, 'empty path');
    if (DEVICE_PATH_PREFIX.test(target)) {
      throw pathEscape(target, 'device paths are not allowed');
    }
    const absolute = resolve(target);
    const real = await resolveThroughExistingPrefix(absolute);
    for (const root of this.roots) {
      if (isWithinRoot(real, root)) return real;
    }
    throw pathEscape(target, 'path is outside every allowed root');
  }

  private async assertNotSymlink(target: string): Promise<void> {
    try {
      const stats = await fsp.lstat(target);
      if (stats.isSymbolicLink()) throw pathEscape(target, 'write does not follow symlinks');
    } catch (error) {
      if (isRecordNotFound(error)) return;
      throw error;
    }
  }

  /* ------------------------------------------------------------- launch */

  private executableAllowed(executable: string): boolean {
    const allowed = this.policy.allowedExecutables;
    if (allowed.length === 0) return false;
    if (executable.includes('\0')) return false;
    const hasSeparator = executable.includes('/') || executable.includes('\\');
    if (!hasSeparator) {
      const wanted = foldPath(executable);
      return allowed.some((entry) => {
        if (entry.includes('/') || entry.includes('\\')) {
          return foldPath(basename(entry)) === wanted;
        }
        return foldPath(entry) === wanted;
      });
    }
    const absolute = resolve(executable);
    return allowed.some((entry) => {
      if (!entry.includes('/') && !entry.includes('\\')) return false;
      return foldPath(resolve(entry)) === foldPath(absolute);
    });
  }

  async launch(args: {
    executable: string;
    args?: readonly string[];
    cwd?: string;
  }): Promise<LaunchResult> {
    if (!this.executableAllowed(args.executable)) {
      throw executableRefused(args.executable);
    }
    const childArgs = args.args === undefined ? [] : [...args.args];
    const options = {
      detached: true,
      stdio: 'ignore' as const,
      windowsHide: false,
      ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
    };
    let child: ChildProcess;
    try {
      child = spawn(args.executable, childArgs, options);
    } catch (error) {
      throw inputUnavailable(`failed to launch ${args.executable}`, error);
    }
    const {
      promise: spawned,
      resolve: onSpawned,
      reject: onLaunchError,
    } = Promise.withResolvers<void>();
    child.once('spawn', () => onSpawned());
    child.once('error', (error) => {
      onLaunchError(inputUnavailable(`failed to launch ${args.executable}`, error));
    });
    await spawned;
    child.unref();
    return { pid: child.pid, executable: args.executable };
  }

  /* -------------------------------------------------------------- shell */

  private assertCommandAllowed(command: string): void {
    if (command.trim() === '') throw commandRefused(command, 'empty command');
    const haystack = command.toLowerCase();
    for (const entry of DESTRUCTIVE_PATTERNS) {
      if (haystack.includes(entry.pattern)) throw commandRefused(command, entry.why);
    }
  }

  async runShell(args: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
  }): Promise<ShellResult> {
    this.assertCommandAllowed(args.command);
    const timeoutMs = clamp(args.timeoutMs ?? this.timeoutCeilingMs, 1, this.timeoutCeilingMs);
    const started = Date.now();
    const stdout = new ByteCollector(this.outputLimitBytes);
    const stderr = new ByteCollector(this.outputLimitBytes);
    const options: SpawnOptions = {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // cmd parses the command line itself; Node's default quoting would escape
      // the inner quotes of e.g. `node -e "..."` and change the command.
      windowsVerbatimArguments: WINDOWS,
      ...(WINDOWS ? {} : { detached: true }),
      ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
    };
    const command = WINDOWS
      ? {
          file: process.env.ComSpec ?? 'cmd.exe',
          // Extra outer quotes: cmd strips exactly one pair, keeping the command's
          // own quoting intact (otherwise `"C:\Program Files\..."` is split).
          argv: ['/d', '/s', '/c', `"${args.command}"`],
        }
      : { file: '/bin/sh', argv: ['-c', args.command] };

    let child: ChildProcess;
    try {
      child = spawn(command.file, command.argv, options);
    } catch (error) {
      throw inputUnavailable(`failed to start shell: ${args.command}`, error);
    }
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    let timedOut = false;
    let spawnError: Error | undefined;
    const { promise: closed, resolve: onClosed } = Promise.withResolvers<void>();
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      onClosed();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // A grandchild can keep the pipes open after the shell dies; do not wait
      // forever for `close` once the timeout already fired.
      graceTimer = setTimeout(finish, 2_000);
      graceTimer.unref();
    }, timeoutMs);
    child.on('error', (error) => {
      spawnError = error;
      finish();
    });
    child.on('close', finish);
    await closed;

    if (spawnError !== undefined && !timedOut) {
      throw inputUnavailable(`failed to run shell: ${args.command}`, spawnError);
    }
    return {
      exitCode: child.exitCode ?? null,
      stdout: stdout.text(),
      stderr: stderr.text(),
      truncated: stdout.truncated || stderr.truncated,
      durationMs: Math.max(0, Date.now() - started),
      timedOut,
    };
  }

  /* --------------------------------------------------------------- files */

  async readFile(args: { path: string; maxBytes?: number }): Promise<FileReadResult> {
    const real = await this.fencePath(args.path);
    const limit = clamp(args.maxBytes ?? READ_FILE_DEFAULT_BYTES, 1, READ_FILE_MAX_BYTES);
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(real, 'r');
    } catch (error) {
      if (isRecordNotFound(error)) {
        throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `file does not exist: ${args.path}`, {
          cause: error,
        });
      }
      throw error;
    }
    try {
      const buffer = Buffer.alloc(limit + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const truncated = bytesRead > limit;
      const data = buffer.subarray(0, Math.min(bytesRead, limit));
      return { content: data.toString('utf8'), bytes: data.length, truncated };
    } finally {
      await handle.close();
    }
  }

  async writeFile(args: {
    path: string;
    content: string;
    encoding?: 'utf8' | 'base64';
  }): Promise<void> {
    const requested = resolve(args.path);
    if (DEVICE_PATH_PREFIX.test(args.path)) {
      throw pathEscape(args.path, 'device paths are not allowed');
    }
    await this.assertNotSymlink(requested);
    const real = await this.fencePath(args.path);
    const data =
      args.encoding === 'base64'
        ? Buffer.from(args.content, 'base64')
        : Buffer.from(args.content, 'utf8');
    await fsp.writeFile(real, data, { flag: 'w' });
  }

  async listDir(args: { path: string; maxEntries?: number }): Promise<ListDirResult> {
    const real = await this.fencePath(args.path);
    const limit = clamp(args.maxEntries ?? LIST_DIR_MAX_ENTRIES, 1, LIST_DIR_MAX_ENTRIES);
    let dirents: Dirent[];
    try {
      dirents = await fsp.readdir(real, { withFileTypes: true });
    } catch (error) {
      if (isRecordNotFound(error)) {
        throw new LingyiError(
          ERROR.CONTRACT_PARAM_INVALID,
          `directory does not exist: ${args.path}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
    const sorted = [...dirents].sort((left, right) => left.name.localeCompare(right.name));
    const page = sorted.slice(0, limit);
    const entries: DirEntry[] = [];
    for (const dirent of page) {
      const full = join(real, dirent.name);
      let bytes = 0;
      let modifiedAt = new Date(0).toISOString();
      try {
        const stats = await fsp.lstat(full);
        bytes = stats.isFile() ? stats.size : 0;
        modifiedAt = stats.mtime.toISOString();
      } catch {
        // A racing delete keeps the entry visible with zeroed metadata.
      }
      entries.push({
        name: dirent.name,
        kind: dirent.isFile() ? 'file' : dirent.isDirectory() ? 'directory' : 'other',
        bytes,
        modifiedAt,
      });
    }
    return { entries, truncated: sorted.length > limit };
  }

  /* ------------------------------------------------------- system input */

  private async requireForeground(action: string): Promise<void> {
    const consent = this.foregroundConsent;
    let granted = false;
    if (consent !== undefined) {
      try {
        granted = await consent();
      } catch {
        granted = false;
      }
    }
    if (!granted) {
      throw new LingyiError(
        ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
        `${action} needs explicit foreground consent`,
      );
    }
  }

  async osClick(args: {
    x: number;
    y: number;
    button?: 'left' | 'right' | 'middle';
  }): Promise<void> {
    await this.requireForeground('osClick');
    if (!Number.isInteger(args.x) || !Number.isInteger(args.y) || args.x < 0 || args.y < 0) {
      throw new LingyiError(
        ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS,
        `bad screen point: ${args.x},${args.y}`,
      );
    }
    const result = await this.runPowerShellScript(
      mouseClickScript(args.x, args.y, args.button ?? 'left'),
    );
    if (result.exitCode === 3) {
      throw new LingyiError(
        ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS,
        `point is outside every display: ${args.x},${args.y}`,
      );
    }
    if (result.exitCode !== 0) {
      throw inputUnavailable(`osClick failed: ${result.stderr.trim()}`);
    }
  }

  async osKey(args: { keys: readonly string[] }): Promise<void> {
    await this.requireForeground('osKey');
    if (args.keys.length === 0) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, 'osKey needs at least one key');
    }
    const result = await this.runPowerShellScript(sendKeysScript(args.keys));
    if (result.exitCode !== 0) {
      throw inputUnavailable(`osKey failed: ${result.stderr.trim()}`);
    }
  }

  async clipboardRead(): Promise<string> {
    const result = await this.runPowerShellScript(clipboardReadScript());
    if (result.exitCode !== 0) {
      throw inputUnavailable(`clipboard read failed: ${result.stderr.trim()}`);
    }
    return result.stdout;
  }

  async clipboardWrite(args: { text: string }): Promise<void> {
    if (args.text.length > CLIPBOARD_WRITE_LIMIT) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        `clipboard text exceeds ${CLIPBOARD_WRITE_LIMIT} characters`,
      );
    }
    const result = await this.runPowerShellScript(clipboardWriteScript(), args.text);
    if (result.exitCode !== 0) {
      throw inputUnavailable(`clipboard write failed: ${result.stderr.trim()}`);
    }
  }

  /* ---------------------------------------------------------- powershell */

  private async runPowerShellScript(script: string, stdin?: string): Promise<PowerShellResult> {
    if (this.powerShellRunner !== undefined) {
      return stdin === undefined
        ? this.powerShellRunner(script)
        : this.powerShellRunner(script, stdin);
    }
    return defaultPowerShell(script, stdin);
  }
}

async function defaultPowerShell(script: string, stdin?: string): Promise<PowerShellResult> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const stdout = new ByteCollector(SHELL_OUTPUT_LIMIT_BYTES);
  const stderr = new ByteCollector(SHELL_OUTPUT_LIMIT_BYTES);
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  if (stdin !== undefined) {
    child.stdin.write(stdin, 'utf8');
  }
  child.stdin.end();

  let timedOut = false;
  let spawnError: Error | undefined;
  const { promise: closed, resolve: onClosed } = Promise.withResolvers<void>();
  let settled = false;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    onClosed();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, POWER_SHELL_TIMEOUT_MS);
  child.on('error', (error) => {
    spawnError = error;
    finish();
  });
  child.on('close', finish);
  await closed;
  if (spawnError !== undefined) throw inputUnavailable('failed to start powershell', spawnError);
  if (timedOut) throw inputUnavailable('powershell timed out');
  return { exitCode: child.exitCode ?? null, stdout: stdout.text(), stderr: stderr.text() };
}
