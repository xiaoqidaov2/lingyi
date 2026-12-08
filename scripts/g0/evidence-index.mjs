#!/usr/bin/env node
/**
 * G0 证据索引（Issue #9、TRD §6.9、§8.9）。
 *
 * 证据目录只允许两类文件：
 * - `G0-0.json` … `G0-9.json`：逐项证据，内容为 JSON；
 * - `index.json`：由本脚本生成。
 *
 * 索引条目记录相对路径、sha256、项号、结论、时间与模式。生成与校验都不接受
 * PNG/JPG/视频等真实画面，也不接受在 JSON 中内嵌 base64 图片；证据只存哈希与结论
 * （TRD §6.9 证据留存、§8.11-4）。
 *
 * 用法：
 *   node scripts/g0/evidence-index.mjs                 # 生成 artifacts/g0/index.json
 *   node scripts/g0/evidence-index.mjs --check         # 校验索引与文件一致
 *   node scripts/g0/evidence-index.mjs --check --require-complete
 *   node scripts/g0/evidence-index.mjs --root <dir> --index <file> [--check]
 *
 * 退出码：0 通过；1 不一致或证据不可索引；2 参数错误。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SCHEMA_VERSION = 1;
export const ISSUE_NUMBER = 9;
export const G0_ITEMS = Object.freeze(Array.from({ length: 10 }, (_, index) => `G0-${index}`));

const ITEM_PATTERN = /^G0-(\d{1,2})\.json$/;
const STATUSES = new Set(['passed', 'blocked', 'failed']);
const MEDIA_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.bmp',
  '.gif',
  '.webp',
  '.tif',
  '.tiff',
  '.mp4',
  '.mkv',
  '.webm',
  '.avi',
  '.mov',
]);
const EMBEDDED_MEDIA_MARKERS = ['data:image/', 'iVBORw0KGgo'];

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_ROOT = path.join(REPO_ROOT, 'artifacts', 'g0');
const DEFAULT_INDEX = 'index.json';

export class EvidenceIndexError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.name = 'EvidenceIndexError';
    this.code = code;
    this.details = details;
  }
}

function itemNumber(item) {
  return Number(item.slice('G0-'.length));
}

function errorEntry(code, filePath, message) {
  return { code, path: filePath, message };
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function validateEvidence(parsed, itemId, fileName) {
  const errors = [];
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return [errorEntry('invalid_evidence', fileName, `${fileName} must contain a JSON object`)];
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    errors.push(
      errorEntry(
        'invalid_evidence',
        fileName,
        `${fileName} schemaVersion must be ${SCHEMA_VERSION}`,
      ),
    );
  }
  if (parsed.item !== itemId) {
    errors.push(
      errorEntry('item_mismatch', fileName, `${fileName} declares item ${String(parsed.item)}`),
    );
  }
  if (typeof parsed.status !== 'string' || !STATUSES.has(parsed.status)) {
    errors.push(
      errorEntry(
        'invalid_evidence',
        fileName,
        `${fileName} status must be passed, blocked or failed`,
      ),
    );
  }
  if (typeof parsed.recordedAt !== 'string' || parsed.recordedAt.length === 0) {
    errors.push(
      errorEntry('invalid_evidence', fileName, `${fileName} recordedAt must be an ISO timestamp`),
    );
  }
  if (typeof parsed.mode !== 'string' || parsed.mode.length === 0) {
    errors.push(errorEntry('invalid_evidence', fileName, `${fileName} mode must be a string`));
  }
  if (
    parsed.status === 'blocked' &&
    (typeof parsed.blockedReason !== 'string' || parsed.blockedReason.length === 0)
  ) {
    errors.push(
      errorEntry(
        'invalid_evidence',
        fileName,
        `${fileName} blocked evidence needs a blockedReason`,
      ),
    );
  }
  if (
    parsed.status === 'failed' &&
    (typeof parsed.error !== 'string' || parsed.error.length === 0)
  ) {
    errors.push(
      errorEntry('invalid_evidence', fileName, `${fileName} failed evidence needs error`),
    );
  }
  return errors;
}

/**
 * 扫描证据目录，不写盘、不抛错。调用方把 `mediaFiles` / `unexpectedFiles`
 * 转成失败项，从而同时覆盖“多余文件”和“真实画面入库”。
 */
export function scanEvidence(root) {
  const errors = [];
  const mediaFiles = [];
  const unexpectedFiles = [];
  const items = [];
  const seen = new Set();

  if (!existsSync(root)) {
    return {
      root,
      items,
      mediaFiles,
      unexpectedFiles,
      errors: [errorEntry('root_missing', root, `evidence root does not exist: ${root}`)],
    };
  }

  const entries = readdirSync(root, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  for (const entry of entries) {
    const fileName = entry.name;
    if (entry.isDirectory()) {
      unexpectedFiles.push(fileName);
      continue;
    }
    if (fileName === DEFAULT_INDEX) continue;

    const extension = path.extname(fileName).toLowerCase();
    if (MEDIA_EXTENSIONS.has(extension)) {
      mediaFiles.push(fileName);
      continue;
    }

    const match = ITEM_PATTERN.exec(fileName);
    if (match === null || extension !== '.json') {
      unexpectedFiles.push(fileName);
      continue;
    }

    const itemId = `G0-${Number(match[1])}`;
    if (!G0_ITEMS.includes(itemId)) {
      unexpectedFiles.push(fileName);
      errors.push(errorEntry('unexpected_item', fileName, `${fileName} is outside G0-0..G0-9`));
      continue;
    }
    if (seen.has(itemId)) {
      errors.push(errorEntry('duplicate_item', fileName, `duplicate evidence for ${itemId}`));
      continue;
    }
    seen.add(itemId);

    const fullPath = path.join(root, fileName);
    const bytes = readFileSync(fullPath);
    const text = bytes.toString('utf8');
    const marker = EMBEDDED_MEDIA_MARKERS.find((candidate) => text.includes(candidate));
    if (marker !== undefined) {
      errors.push(
        errorEntry(
          'embedded_media',
          fileName,
          `${fileName} embeds image data (${marker}); store only hashes and conclusions`,
        ),
      );
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      errors.push(
        errorEntry(
          'invalid_json',
          fileName,
          `${fileName} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      continue;
    }

    const validation = validateEvidence(parsed, itemId, fileName);
    if (validation.length > 0) {
      errors.push(...validation);
      continue;
    }

    items.push({
      item: itemId,
      path: fileName,
      sha256: sha256Bytes(bytes),
      bytes: bytes.byteLength,
      conclusion: parsed.status,
      recordedAt: parsed.recordedAt,
      mode: parsed.mode,
    });
  }

  items.sort((left, right) => itemNumber(left.item) - itemNumber(right.item));
  return { root, items, mediaFiles, unexpectedFiles, errors };
}

function scanProblems(scan) {
  const problems = [...scan.errors];
  for (const fileName of scan.mediaFiles) {
    problems.push(
      errorEntry(
        'forbidden_media',
        fileName,
        `media evidence is not allowed: ${fileName}; commit hashes and conclusions only`,
      ),
    );
  }
  for (const fileName of scan.unexpectedFiles) {
    problems.push(
      errorEntry('unexpected_file', fileName, `unexpected file in evidence root: ${fileName}`),
    );
  }
  return problems;
}

function summarize(items) {
  return {
    total: items.length,
    passed: items.filter((item) => item.conclusion === 'passed').length,
    blocked: items.filter((item) => item.conclusion === 'blocked').length,
    failed: items.filter((item) => item.conclusion === 'failed').length,
  };
}

function missingItems(items) {
  const present = new Set(items.map((item) => item.item));
  return G0_ITEMS.filter((item) => !present.has(item));
}

/** 从磁盘重建索引；任何不可索引文件都抛 `EvidenceIndexError`。 */
export function buildIndex(root) {
  const scan = scanEvidence(root);
  const problems = scanProblems(scan);
  if (problems.length > 0) {
    throw new EvidenceIndexError(
      'evidence_scan_failed',
      'evidence directory is not indexable',
      problems,
    );
  }

  const missing = missingItems(scan.items);
  return {
    schemaVersion: SCHEMA_VERSION,
    issue: ISSUE_NUMBER,
    items: scan.items,
    complete: missing.length === 0,
    missingItems: missing,
    summary: summarize(scan.items),
  };
}

/** 生成并原子感地覆盖索引文件（同目录直接写；索引可随时重建）。 */
export function writeIndex(root, indexPath) {
  const index = buildIndex(root);
  mkdirSync(path.dirname(indexPath), { recursive: true });
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  return index;
}

function readStoredIndex(indexPath) {
  if (!existsSync(indexPath)) {
    return {
      index: null,
      errors: [errorEntry('index_missing', indexPath, `index does not exist: ${indexPath}`)],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
  } catch (error) {
    return {
      index: null,
      errors: [
        errorEntry(
          'invalid_index',
          indexPath,
          `index is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ],
    };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      index: null,
      errors: [errorEntry('invalid_index', indexPath, 'index must be a JSON object')],
    };
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    return {
      index: null,
      errors: [
        errorEntry('invalid_index', indexPath, `index schemaVersion must be ${SCHEMA_VERSION}`),
      ],
    };
  }
  if (!Array.isArray(parsed.items)) {
    return {
      index: null,
      errors: [errorEntry('invalid_index', indexPath, 'index.items must be an array')],
    };
  }
  return { index: parsed, errors: [] };
}

/**
 * 校验索引：索引引用的文件必须存在且 sha256/字节数/结论一致；磁盘上的证据文件
 * 必须全部出现在索引中；媒体文件与内嵌图片直接失败。
 */
export function checkIndex(root, indexPath) {
  const errors = [];
  const stored = readStoredIndex(indexPath);
  errors.push(...stored.errors);
  if (stored.index === null) {
    return { ok: false, errors, index: null, disk: null };
  }

  const scan = scanEvidence(root);
  errors.push(...scanProblems(scan));

  const diskByPath = new Map(scan.items.map((item) => [item.path, item]));
  const indexPaths = new Set();
  const indexItems = [];

  for (const entry of stored.index.items) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof entry.item !== 'string' ||
      typeof entry.path !== 'string' ||
      typeof entry.sha256 !== 'string'
    ) {
      errors.push(
        errorEntry('invalid_index_entry', indexPath, 'index item needs item, path and sha256'),
      );
      continue;
    }
    if (indexPaths.has(entry.path)) {
      errors.push(
        errorEntry('duplicate_index_entry', entry.path, `duplicate index entry for ${entry.path}`),
      );
      continue;
    }
    indexPaths.add(entry.path);
    indexItems.push(entry);

    const disk = diskByPath.get(entry.path);
    if (disk === undefined) {
      errors.push(
        errorEntry(
          'missing_file',
          entry.path,
          `index references a missing evidence file: ${entry.path}`,
        ),
      );
      continue;
    }
    if (disk.sha256 !== entry.sha256) {
      errors.push(
        errorEntry(
          'sha256_mismatch',
          entry.path,
          `sha256 mismatch for ${entry.path}: index ${entry.sha256}, file ${disk.sha256}`,
        ),
      );
    }
    if (disk.bytes !== entry.bytes) {
      errors.push(
        errorEntry(
          'bytes_mismatch',
          entry.path,
          `byte size mismatch for ${entry.path}: index ${String(entry.bytes)}, file ${disk.bytes}`,
        ),
      );
    }
    if (disk.item !== entry.item) {
      errors.push(
        errorEntry(
          'item_mismatch',
          entry.path,
          `item mismatch for ${entry.path}: index ${entry.item}, file ${disk.item}`,
        ),
      );
    }
    if (disk.conclusion !== entry.conclusion) {
      errors.push(
        errorEntry(
          'conclusion_mismatch',
          entry.path,
          `conclusion mismatch for ${entry.path}: index ${String(entry.conclusion)}, file ${disk.conclusion}`,
        ),
      );
    }
    if (disk.recordedAt !== entry.recordedAt || disk.mode !== entry.mode) {
      errors.push(
        errorEntry('metadata_mismatch', entry.path, `metadata mismatch for ${entry.path}`),
      );
    }
  }

  for (const disk of scan.items) {
    if (!indexPaths.has(disk.path)) {
      errors.push(
        errorEntry('extra_file', disk.path, `evidence file is not in the index: ${disk.path}`),
      );
    }
  }

  const expectedMissing = missingItems(scan.items);
  if (
    !Array.isArray(stored.index.missingItems) ||
    JSON.stringify(stored.index.missingItems) !== JSON.stringify(expectedMissing)
  ) {
    errors.push(
      errorEntry(
        'index_stale',
        indexPath,
        `index missingItems is stale; expected [${expectedMissing.join(', ')}]`,
      ),
    );
  }
  if (stored.index.complete !== (expectedMissing.length === 0)) {
    errors.push(errorEntry('index_stale', indexPath, 'index complete flag is stale'));
  }
  const expectedSummary = summarize(scan.items);
  if (JSON.stringify(stored.index.summary) !== JSON.stringify(expectedSummary)) {
    errors.push(errorEntry('index_stale', indexPath, 'index summary is stale'));
  }

  return {
    ok: errors.length === 0,
    errors,
    index: stored.index,
    disk: scan,
    indexItems,
  };
}

function usage() {
  return [
    'Usage: node scripts/g0/evidence-index.mjs [options]',
    '',
    '  --check              verify the existing index instead of rewriting it',
    '  --require-complete   fail when G0-0..G0-9 are not all present',
    '  --root <dir>         evidence root (default: artifacts/g0)',
    '  --index <file>       index path (default: <root>/index.json)',
    '  --help               show this help',
  ].join('\n');
}

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    index: null,
    check: false,
    requireComplete: false,
    help: false,
  };
  for (let position = 0; position < argv.length; position += 1) {
    const arg = argv[position];
    if (arg === '--root') {
      const value = argv[position + 1];
      if (value === undefined) throw new Error('--root requires a directory');
      options.root = path.resolve(value);
      position += 1;
    } else if (arg === '--index') {
      const value = argv[position + 1];
      if (value === undefined) throw new Error('--index requires a file path');
      options.index = path.resolve(value);
      position += 1;
    } else if (arg === '--check') {
      options.check = true;
    } else if (arg === '--require-complete') {
      options.requireComplete = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  options.index ??= path.join(options.root, DEFAULT_INDEX);
  return options;
}

function emit(value, stream = process.stdout) {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    emit(
      {
        ok: false,
        errors: [errorEntry('usage', '', error instanceof Error ? error.message : String(error))],
        usage: usage(),
      },
      process.stderr,
    );
    return 2;
  }

  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  if (options.check) {
    const result = checkIndex(options.root, options.index);
    const errors = [...result.errors];
    if (options.requireComplete && result.index?.complete !== true) {
      errors.push(
        errorEntry(
          'incomplete_evidence',
          options.index,
          `missing G0 evidence: ${(result.index?.missingItems ?? G0_ITEMS).join(', ')}`,
        ),
      );
    }
    if (errors.length > 0) {
      emit(
        {
          ok: false,
          mode: 'check',
          root: options.root,
          indexPath: options.index,
          errors,
        },
        process.stderr,
      );
      return 1;
    }
    emit({
      ok: true,
      mode: 'check',
      root: options.root,
      indexPath: options.index,
      complete: result.index.complete,
      summary: result.index.summary,
    });
    return 0;
  }

  try {
    const index = writeIndex(options.root, options.index);
    emit({
      ok: true,
      mode: 'generate',
      root: options.root,
      indexPath: options.index,
      complete: index.complete,
      missingItems: index.missingItems,
      summary: index.summary,
    });
    return 0;
  } catch (error) {
    const errors =
      error instanceof EvidenceIndexError
        ? error.details
        : [errorEntry('internal_error', options.root, String(error))];
    emit(
      {
        ok: false,
        mode: 'generate',
        root: options.root,
        indexPath: options.index,
        errors,
      },
      process.stderr,
    );
    return 1;
  }
}

const invokedPath = process.argv[1];
const isMain =
  invokedPath !== undefined && pathToFileURL(path.resolve(invokedPath)).href === import.meta.url;

if (isMain) {
  process.exitCode = main();
}
