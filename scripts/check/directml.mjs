#!/usr/bin/env node
/**
 * Fails when DirectML.dll is present in the packaged output.
 *
 * TRD §8.7 forbids shipping DirectML.dll; §8.8 only permits an explicitly recorded
 * exception. This check is part of the release gate, so a missing scan directory is
 * an error rather than a silent pass.
 *
 * Usage:
 *   node scripts/check/directml.mjs [dir] [--dir <dir>] [--allow-directml]
 * Exit codes: 0 clean or explicitly allowed, 1 DirectML.dll found, 2 usage or IO error.
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const TARGET = 'directml.dll';
const DEFAULT_DIR = path.resolve(import.meta.dirname, '..', '..', 'dist');

function parseArgs(argv) {
  const options = { dir: DEFAULT_DIR, allowDirectMl: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--allow-directml') {
      options.allowDirectMl = true;
    } else if (arg === '--dir') {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined) return { error: '--dir needs a directory' };
      options.dir = path.resolve(value);
    } else if (arg.startsWith('--')) {
      return { error: `unknown argument: ${arg}` };
    } else {
      options.dir = path.resolve(arg);
    }
  }
  return options;
}

function walk(dir, hits) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, hits);
    } else if (entry.isFile() && entry.name.toLowerCase() === TARGET) {
      hits.push(full);
    }
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log('usage: node scripts/check/directml.mjs [dir] [--dir <dir>] [--allow-directml]');
    return 0;
  }
  if (parsed.error !== undefined) {
    console.error(`[directml] ${parsed.error}`);
    return 2;
  }

  if (!existsSync(parsed.dir)) {
    console.error(`[directml] error: scan directory not found: ${parsed.dir}`);
    return 2;
  }

  const hits = [];
  walk(parsed.dir, hits);

  if (hits.length === 0) {
    console.log(`[directml] OK — no DirectML.dll under ${parsed.dir}`);
    return 0;
  }

  const relative = hits.map((hit) => path.relative(parsed.dir, hit).split(path.sep).join('/'));

  if (parsed.allowDirectMl) {
    console.warn('[directml] WARNING — DirectML.dll is present but --allow-directml was passed:');
    for (const file of relative) console.warn(`  ${file}`);
    console.warn(
      '[directml] Record the exception per TRD §8.8 (source, version, unmodified status, ' +
        'redistribution basis, removal test) before release.',
    );
    return 0;
  }

  console.error(`[directml] FAIL — DirectML.dll must not ship (TRD §8.7), found ${hits.length}:`);
  for (const file of relative) console.error(`  ${file}`);
  return 1;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`[directml] error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
