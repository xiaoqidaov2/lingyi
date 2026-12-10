import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { ERROR, LingyiError } from '../../contracts/errors.js';
import type {
  LogArea,
  LogFileSummary,
  LogReadRequest,
  LogReadResponse,
} from '../../contracts/ipc.js';

/**
 * 只读日志/审计读取（Issue #42、TRD §7.10A、NFR-06）。
 *
 * 围栏：只认下面登记的相对路径模式；请求里的 `fileId` 不能是绝对路径、不能含 `..`
 * 或反斜杠；`realpath` 后再校验一次仍在数据根内，符号链接不能把读取带出根。
 * 只读：本类没有写、删、清空方法；文件超过 1 MiB 直接拒绝，不假装截断成功。
 */

/** 单个日志文件上限；超过即拒绝（`LOG_FILE_TOO_LARGE`）。 */
export const MAX_LOG_FILE_BYTES = 1024 * 1024;
export const DEFAULT_LOG_LINES = 200;
export const MAX_LOG_LINES = 1000;
/** 响应字符预算，防止 1000 行 × 2048 字符撑爆 IPC。 */
export const MAX_LOG_RESPONSE_CHARS = 256 * 1024;
export const MAX_LOG_LINE_CHARS = 2000;
export const MAX_LOG_LISTED_FILES = 200;

const SEGMENT = '[A-Za-z0-9][A-Za-z0-9._+-]*';

type LogPattern = { readonly pattern: RegExp; readonly area: LogArea };

/** 固定审计文件：登记过的路径才算日志。 */
const FIXED_FILES: ReadonlyArray<{ fileId: string; area: LogArea }> = [
  { fileId: 'settings-audit.jsonl', area: 'settings' },
  { fileId: 'skill-selection.jsonl', area: 'skill' },
  { fileId: 'schedule-history.jsonl', area: 'schedule' },
];

/** 分目录日志：目录名只允许一段安全字符，文件名同理。 */
const PATTERNS: ReadonlyArray<LogPattern> = [
  { pattern: /^settings-audit\.jsonl$/, area: 'settings' },
  { pattern: /^skill-selection\.jsonl$/, area: 'skill' },
  { pattern: /^schedule-history\.jsonl$/, area: 'schedule' },
  { pattern: new RegExp(`^traces/${SEGMENT}/trace\\.jsonl$`), area: 'trace' },
  { pattern: new RegExp(`^candidates/${SEGMENT}/audit\\.jsonl$`), area: 'candidate' },
  { pattern: new RegExp(`^publish-audits/${SEGMENT}/${SEGMENT}\\.json$`), area: 'publish' },
];

const SCAN_DIRS: ReadonlyArray<{ dir: string; file: string; area: LogArea }> = [
  { dir: 'traces', file: 'trace.jsonl', area: 'trace' },
  { dir: 'candidates', file: 'audit.jsonl', area: 'candidate' },
  { dir: 'publish-audits', file: '', area: 'publish' },
];

function deny(fileId: string): never {
  throw new LingyiError(ERROR.LOG_PATH_DENIED, `日志路径不在只读围栏内：${fileId}`);
}

function areaOf(fileId: string): LogArea {
  for (const entry of PATTERNS) {
    if (entry.pattern.test(fileId)) return entry.area;
  }
  deny(fileId);
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function summaryOf(
  fileId: string,
  area: LogArea,
  info: {
    size: number;
    mtimeMs: number;
  },
): LogFileSummary {
  return {
    fileId,
    area,
    bytes: info.size,
    modifiedAt: new Date(info.mtimeMs).toISOString(),
  };
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

export class LocalLogReader {
  private readonly root: string;

  constructor(dataRoot: string) {
    this.root = path.resolve(dataRoot);
  }

  async list(options: { area?: LogArea } = {}): Promise<LogFileSummary[]> {
    const candidates: Array<{ relative: string; area: LogArea }> = [];
    for (const entry of FIXED_FILES) {
      if (options.area === undefined || options.area === entry.area) {
        candidates.push({ relative: entry.fileId, area: entry.area });
      }
    }

    for (const scan of SCAN_DIRS) {
      if (options.area !== undefined && options.area !== scan.area) continue;
      const dir = path.join(this.root, scan.dir);
      let names: string[];
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        names = entries
          .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
          .map((entry) => entry.name)
          .sort();
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      for (const name of names.slice(0, MAX_LOG_LISTED_FILES)) {
        if (scan.area !== 'publish') {
          candidates.push({ relative: `${scan.dir}/${name}/${scan.file}`, area: scan.area });
          continue;
        }
        try {
          const entries = await readdir(path.join(dir, name), { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) {
              continue;
            }
            candidates.push({ relative: `${scan.dir}/${name}/${entry.name}`, area: scan.area });
          }
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
    }

    const rows: LogFileSummary[] = [];
    for (const candidate of candidates) {
      try {
        const info = await lstat(path.join(this.root, candidate.relative));
        if (!info.isFile() || info.isSymbolicLink()) continue;
        rows.push(summaryOf(candidate.relative, candidate.area, info));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }

    return rows
      .sort(
        (left, right) =>
          right.modifiedAt.localeCompare(left.modifiedAt) ||
          left.fileId.localeCompare(right.fileId),
      )
      .slice(0, MAX_LOG_LISTED_FILES);
  }

  async read(request: LogReadRequest): Promise<LogReadResponse> {
    const fileId = request.fileId;
    if (
      fileId.includes('\\') ||
      fileId.includes('\0') ||
      fileId.includes('..') ||
      path.isAbsolute(fileId)
    ) {
      deny(fileId);
    }
    const area = areaOf(fileId);
    const root = await realpath(this.root);
    const target = path.resolve(root, ...fileId.split('/'));
    if (!inside(root, target)) deny(fileId);

    const link = await lstat(target).catch((error: unknown) => {
      if (isMissing(error)) {
        throw new LingyiError(ERROR.LOG_FILE_NOT_FOUND, `日志文件不存在：${fileId}`);
      }
      throw error;
    });
    if (!link.isFile() || link.isSymbolicLink()) deny(fileId);

    // realpath 后再围栏一次：目录符号链接不能把读取带出数据根。
    const actual = await realpath(target);
    if (!inside(root, actual)) deny(fileId);
    const info = await stat(actual);
    if (!info.isFile()) deny(fileId);
    if (info.size > MAX_LOG_FILE_BYTES) {
      throw new LingyiError(
        ERROR.LOG_FILE_TOO_LARGE,
        `日志文件超过 ${MAX_LOG_FILE_BYTES} 字节上限：${fileId}`,
      );
    }

    const raw = await readFile(actual, 'utf8');
    const all = raw.split(/\r?\n/);
    if (all.at(-1) === '') all.pop();

    const maxLines = Math.min(request.maxLines ?? DEFAULT_LOG_LINES, MAX_LOG_LINES);
    const start = Math.max(0, all.length - maxLines);
    const tail = all
      .slice(start)
      .map((line) => (line.length > MAX_LOG_LINE_CHARS ? line.slice(0, MAX_LOG_LINE_CHARS) : line));

    const kept: string[] = [];
    let chars = 0;
    for (let index = tail.length - 1; index >= 0; index -= 1) {
      const line = tail[index] ?? '';
      if (chars + line.length + 1 > MAX_LOG_RESPONSE_CHARS) break;
      kept.unshift(line);
      chars += line.length + 1;
    }

    return {
      fileId,
      area,
      lines: kept,
      truncated: start > 0 || kept.length < tail.length,
      bytes: info.size,
      modifiedAt: new Date(info.mtimeMs).toISOString(),
    };
  }
}
