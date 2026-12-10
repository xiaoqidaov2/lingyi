#!/usr/bin/env node
/**
 * 校验验收报告（TRD §3.13 / §8.5）。
 *
 * 扫描 `artifacts/accept/<gate>/report.json` 与 `artifacts/pilot/report.json`：
 * - `artifacts/accept/g0..g3/report.json` → `acceptanceReportSchema`
 * - `artifacts/accept/g4/report.json` 与 `artifacts/pilot/report.json` → `pilotReportSchema`
 * - 目录名里的门（`g2` → `G2`）必须与报告的 `gate` 一致
 *
 * 报告是生成物（`artifacts/` 不入库）：没有报告时打印 `no reports` 并以 0 退出，
 * 有报告但不合法时逐条打印 issue 并以 1 退出。
 *
 * 用法：node scripts/check/accept-reports.mjs [--root <repo-root>]
 * 退出码：0 全部合法或没有报告，1 有报告不合法，2 用法或环境错误。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = (() => {
  const index = process.argv.indexOf('--root');
  if (index >= 0 && process.argv[index + 1] !== undefined)
    return path.resolve(process.argv[index + 1]);
  return path.resolve(HERE, '..', '..');
})();

const CONTRACTS = path.join(ROOT, 'dist', 'src', 'contracts', 'reports.js');

function die(message) {
  console.error(`[check:reports] ${message}`);
  process.exit(2);
}

if (!existsSync(CONTRACTS)) die('dist is missing; run `npm run build` first');
const { acceptanceReportSchema, pilotReportSchema } = await import(pathToFileURL(CONTRACTS).href);

const ACCEPT_DIR = path.join(ROOT, 'artifacts', 'accept');
const PILOT_FILE = path.join(ROOT, 'artifacts', 'pilot', 'report.json');

function findReports(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...findReports(full));
    else if (entry.isFile() && entry.name === 'report.json') files.push(full);
  }
  return files;
}

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const files = findReports(ACCEPT_DIR);
if (existsSync(PILOT_FILE)) files.push(PILOT_FILE);
files.sort();

if (files.length === 0) {
  console.log('no reports');
  process.exit(0);
}

const PILOT_PATHS = new Set(['artifacts/accept/g4/report.json', 'artifacts/pilot/report.json']);

function gateFromPath(name) {
  const accept = /^artifacts\/accept\/(g[0-4])\/report\.json$/.exec(name);
  if (accept !== null) return accept[1].toUpperCase();
  return name === 'artifacts/pilot/report.json' ? 'G4' : undefined;
}

let invalid = 0;
for (const file of files) {
  const name = rel(file);
  const pilot = PILOT_PATHS.has(name);
  const schema = pilot ? pilotReportSchema : acceptanceReportSchema;

  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`FAIL ${name} — cannot parse JSON: ${error.message}`);
    invalid += 1;
    continue;
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      console.error(`[check:reports] ${name}: ${issue.path.join('.')} — ${issue.message}`);
    }
    console.error(`FAIL ${name} — ${pilot ? 'pilotReportSchema' : 'acceptanceReportSchema'}`);
    invalid += 1;
    continue;
  }

  const expected = gateFromPath(name);
  if (expected !== undefined && parsed.data.gate !== expected) {
    console.error(`FAIL ${name} — gate ${parsed.data.gate} does not match path (${expected})`);
    invalid += 1;
    continue;
  }

  console.log(
    `OK   ${name} — ${pilot ? 'PilotReport' : 'AcceptanceReport'} gate=${parsed.data.gate} verdict=${parsed.data.verdict} cases=${parsed.data.cases.length}`,
  );
}

if (invalid > 0) {
  console.error(`[check:reports] ${invalid} of ${files.length} report(s) invalid`);
  process.exit(1);
}
console.log(`[check:reports] ${files.length} report(s) valid`);
