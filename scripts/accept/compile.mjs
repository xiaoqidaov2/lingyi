#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
/**
 * G2 编译验收：GOLDEN-SYN 夹具上的五项等价判定（TRD §8.4、§8.9、§8.10 LY-05 / LY-22）。
 *
 * 只消费 `dist/` 里的编译产物（先 `npm run build`），不 import `src/`。
 * 五项检查各打印一行 `PASS <name>` 或 `FAIL <name> — 原因`；任一失败退出码 1。
 *
 *   1. compile-equivalence  同一 Trace 两次编译的 executableHash 与 candidateId 相同
 *   2. assist-hash-neutral  assist=off 与 assist=annotations_only 的可执行哈希相同
 *   3. tamper-detection     改坐标 / 删步骤 / 改断言 各自「哈希变化」或「返回拒绝码」
 *   4. migration-read-only  origin=migration 的候选带 migration_read_only 徽标且不可发布
 *   5. expected-hash        实际 executableHash 等于 manifest 的 expectedExecutableHash
 *
 * 期望哈希只读：本脚本绝不写 manifest.json（§8.4 更新流程第 4 步由人完成）。
 *
 * 报告 `artifacts/accept/g2/report.json` 符合 `src/contracts/reports.ts` 的
 * `acceptanceReportSchema`（TRD §3.13），写盘前自校验；`verdict` 由用例推出。
 *
 * 用法：node scripts/accept/compile.mjs [--root <repo-root>]
 * 退出码：0 全部通过，1 有失败用例，2 用法或 IO 错误。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

const GOLDEN = path.join(ROOT, 'test', 'fixtures', 'golden', 'v1');
const DIST = path.join(ROOT, 'dist', 'src');
const REPORT_DIR = path.join(ROOT, 'artifacts', 'accept', 'g2');

const CREATED_AT = '2026-12-08T08:00:00.000Z';
const STARTED_AT = new Date().toISOString();
const PROGRESS_FIELDS = ['quest.stage', 'screen'];
const EVIDENCE = 'artifacts/accept/g2/summary.md';

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function die(message) {
  console.error(`[accept:compile] ${message}`);
  process.exit(2);
}

function readJson(file) {
  if (!existsSync(file)) die(`missing file: ${file}`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    die(`cannot parse ${file}: ${error.message}`);
  }
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/* ------------------------------------------------------------ compiled modules */

if (!existsSync(path.join(DIST, 'core', 'compiler', 'compile.js'))) {
  die('dist is missing; run `npm run build` first');
}
const load = (relative) => import(pathToFileURL(path.join(DIST, relative)).href);
const { compile, COMPILER_VERSION } = await load('core/compiler/compile.js');
const { traceSchema } = await load('contracts/trace.js');
const { workflowCandidateSchema } = await load('contracts/candidate.js');
const { decodePng } = await load('core/verify/png.js');
const { acceptanceReportSchema, verdictOf } = await load('contracts/reports.js');

/* ------------------------------------------------------------------- fixtures */

const traceText = existsSync(path.join(GOLDEN, 'trace.json'))
  ? readFileSync(path.join(GOLDEN, 'trace.json'), 'utf8')
  : die(`missing golden trace: ${path.join(GOLDEN, 'trace.json')}`);
const traceRaw = JSON.parse(traceText);
const manifest = readJson(path.join(GOLDEN, 'manifest.json'));
const env = readJson(path.join(GOLDEN, 'env.json'));

/** 用例是 §3.13 报告的唯一定论来源：`verdict` 由它们推出，不能手写。 */
const cases = [];
function record(name, ok, detail) {
  cases.push({
    id: name,
    name,
    status: ok ? 'pass' : 'fail',
    detail,
    evidence: EVIDENCE,
  });
  console.log(ok ? `PASS ${name}` : `FAIL ${name} — ${detail}`);
}

/**
 * 夹具完整性是五项判定的前提：清单里的哈希、帧文件、env、编译器版本必须自洽。
 * 任何一条不成立都说明夹具被改过或损坏，此时哈希比对没有意义 → 直接失败。
 */
function verifyFixture() {
  const problems = [];
  if (manifest.goldenVersion !== 1)
    problems.push(`goldenVersion must be 1, got ${manifest.goldenVersion}`);
  if (manifest.source !== 'synthetic')
    problems.push(`source must be synthetic, got ${manifest.source}`);
  if (manifest.sanitization !== 'none')
    problems.push(`sanitization must be none, got ${manifest.sanitization}`);
  if (manifest.schemaVersion !== 1)
    problems.push(`schemaVersion must be 1, got ${manifest.schemaVersion}`);
  if (manifest.compilerVersion !== COMPILER_VERSION) {
    problems.push(
      `compilerVersion ${manifest.compilerVersion} != COMPILER_VERSION ${COMPILER_VERSION}`,
    );
  }
  if (manifest.traceId !== traceRaw.traceId) {
    problems.push(`manifest.traceId ${manifest.traceId} != trace.traceId ${traceRaw.traceId}`);
  }
  const actualTraceSha = sha256(Buffer.from(traceText, 'utf8'));
  if (manifest.traceSha256 !== actualTraceSha) {
    problems.push(`traceSha256 mismatch: manifest ${manifest.traceSha256}, file ${actualTraceSha}`);
  }
  if (!sameJson(manifest.envFingerprint, env)) problems.push('manifest.envFingerprint != env.json');
  if (!sameJson(traceRaw.env, env)) problems.push('trace.env != env.json');

  const listed = Array.isArray(manifest.frameSha256) ? manifest.frameSha256 : [];
  if (listed.length === 0) problems.push('manifest.frameSha256 is empty');
  for (const hash of listed) {
    const file = path.join(GOLDEN, 'frames', `${hash}.png`);
    if (!existsSync(file)) {
      problems.push(`frame missing: frames/${hash}.png`);
      continue;
    }
    const bytes = readFileSync(file);
    const actual = sha256(bytes);
    if (actual !== hash) {
      problems.push(`frame content hash mismatch: frames/${hash}.png -> ${actual}`);
      continue;
    }
    // 内容寻址还不够：帧必须是真 PNG，尺寸与 trace 的截图空间一致。
    const space = traceRaw.env?.screenshotSpace;
    try {
      const image = decodePng(new Uint8Array(bytes));
      if (image.width !== space?.width || image.height !== space?.height) {
        problems.push(
          `frame ${hash.slice(0, 12)} is ${image.width}x${image.height}, screenshotSpace is ${space?.width}x${space?.height}`,
        );
      }
    } catch (error) {
      problems.push(`frame ${hash.slice(0, 12)} is not a decodable PNG: ${error.message}`);
    }
  }
  // trace 里引用的每一帧都必须登记在清单中（内容寻址：文件名即内容哈希）。
  const referenced = new Set();
  for (const step of traceRaw.steps ?? []) {
    for (const ref of [step.beforeFrame, step.afterFrame]) {
      if (!ref?.sha256) continue;
      referenced.add(ref.sha256);
      if (`frames/${ref.sha256}.png` !== ref.relPath) {
        problems.push(`step ${step.seq} frame relPath ${ref.relPath} != frames/${ref.sha256}.png`);
      }
    }
  }
  for (const hash of referenced) {
    if (!listed.includes(hash)) problems.push(`trace references frame not in manifest: ${hash}`);
  }
  return problems;
}

const fixtureProblems = verifyFixture();
if (fixtureProblems.length > 0) {
  for (const problem of fixtureProblems) console.error(`[accept:compile] fixture: ${problem}`);
  record(
    'fixture-integrity',
    false,
    `${fixtureProblems.length} problem(s): ${fixtureProblems.slice(0, 3).join('; ')}`,
  );
  writeReport();
  process.exit(1);
}

const parsedTrace = traceSchema.safeParse(traceRaw);
if (!parsedTrace.success) {
  for (const issue of parsedTrace.error.issues) {
    console.error(`[accept:compile] traceSchema: ${issue.path.join('.')} — ${issue.message}`);
  }
  record(
    'trace-schema',
    false,
    `${parsedTrace.error.issues.length} issue(s): trace.json does not satisfy traceSchema`,
  );
  writeReport();
  process.exit(1);
}
const trace = parsedTrace.data;

/* --------------------------------------------------------------- compile helpers */

function options(overrides = {}) {
  return {
    workflowId: 'wf.golden_syn.open_inventory',
    workflowName: 'Open inventory',
    createdAt: CREATED_AT,
    confirmedProgressFields: PROGRESS_FIELDS,
    ...overrides,
  };
}

/**
 * 复刻 trace 的步骤序号（`seq` 必须从 1 连续，删步骤后要重编号才能过 schema）。
 */
function renumber(steps) {
  return steps.map((step, index) => ({ ...step, seq: index + 1 }));
}

function reparse(traceValue, label) {
  const result = traceSchema.safeParse(traceValue);
  if (!result.success) {
    const first = result.error.issues[0];
    throw new Error(`${label} is not a valid trace: ${first.path.join('.')} — ${first.message}`);
  }
  return result.data;
}

/* ------------------------------------------------------------- check 1: equivalence */

const first = compile(trace, options());
const second = compile(trace, options());
{
  const problems = [];
  if (!first.ok) problems.push(`first compile rejected: ${first.code}/${first.detail}`);
  if (!second.ok) problems.push(`second compile rejected: ${second.code}/${second.detail}`);
  if (first.ok && second.ok) {
    if (first.report.executableHash !== second.report.executableHash) {
      problems.push(
        `executableHash differs: ${first.report.executableHash} vs ${second.report.executableHash}`,
      );
    }
    if (first.candidate.candidateId !== second.candidate.candidateId) {
      problems.push(
        `candidateId differs: ${first.candidate.candidateId} vs ${second.candidate.candidateId}`,
      );
    }
  }
  record(
    'compile-equivalence',
    problems.length === 0,
    problems.join('; ') ||
      `${first.ok ? first.report.executableHash : ''} / ${first.ok ? first.candidate.candidateId : ''}` +
        ` / golden v${manifest.goldenVersion} ${manifest.traceId} / compiler ${manifest.compilerVersion}`,
  );
}

if (!first.ok) {
  // 没有基线就没有后续比对的意义，但仍把已跑完的用例写入报告。
  writeReport();
  process.exit(1);
}

const baselineHash = first.report.executableHash;
if (workflowCandidateSchema.safeParse(first.candidate).success !== true) {
  // 编译器内部已 parse 一次；这里再验一遍是为了证明验收拿到的确实是合法 Candidate。
  record('candidate-schema', false, 'compiled candidate does not satisfy workflowCandidateSchema');
  writeReport();
  process.exit(1);
}

/* ------------------------------------------------------- check 2: assist is neutral */

{
  const off = compile(trace, options({ assist: 'off' }));
  const annotated = compile(trace, options({ assist: 'annotations_only' }));
  const problems = [];
  if (!off.ok) problems.push(`assist=off rejected: ${off.code}/${off.detail}`);
  if (!annotated.ok)
    problems.push(`assist=annotations_only rejected: ${annotated.code}/${annotated.detail}`);
  if (off.ok && annotated.ok) {
    if (off.report.executableHash !== annotated.report.executableHash) {
      problems.push(
        `hash differs: off ${off.report.executableHash} vs annotations_only ${annotated.report.executableHash}`,
      );
    }
    if (off.report.executableHash !== baselineHash) {
      problems.push(`assist=off hash ${off.report.executableHash} != baseline ${baselineHash}`);
    }
  }
  record(
    'assist-hash-neutral',
    problems.length === 0,
    problems.join('; ') || 'annotations excluded from the payload',
  );
}

/* ------------------------------------------------------- check 3: tamper detection */

{
  const variants = [];

  // 3a 改一个坐标：起始按钮右移 0.12（相对当前值，夹具被改过也仍然成立）。
  {
    const steps = structuredClone(traceRaw.steps);
    const target = steps[0].action.target;
    target.x = Number((target.x + 0.12).toFixed(4));
    variants.push({
      label: 'coordinate',
      trace: reparse({ ...traceRaw, steps }, 'moved coordinate'),
    });
  }

  // 3b 删一个步骤：去掉第 3 步（打开背包），后面的 seq 重编号。
  {
    const steps = renumber(structuredClone(traceRaw.steps).filter((step) => step.seq !== 3));
    variants.push({
      label: 'dropped-step',
      trace: reparse({ ...traceRaw, steps }, 'dropped step'),
    });
  }

  // 3c 改一条断言：目标断言里的 OCR 文本换掉（保留前缀，保证与当前夹具不同）。
  {
    const goal = structuredClone(traceRaw.goal);
    const original = goal.goalAssertions[0].text;
    goal.goalAssertions[0].text = `${original} equipped`;
    variants.push({
      label: 'goal-assertion',
      trace: reparse({ ...traceRaw, goal }, 'changed assertion'),
    });
  }

  const problems = [];
  for (const variant of variants) {
    const result = compile(variant.trace, options());
    if (!result.ok) {
      cases.push({
        id: `tamper/${variant.label}`,
        name: `tamper/${variant.label}`,
        status: 'pass',
        detail: `rejected ${result.code}/${result.detail}`,
        evidence: EVIDENCE,
      });
      continue;
    }
    if (result.report.executableHash === baselineHash) {
      problems.push(`${variant.label}: silently produced the baseline hash ${baselineHash}`);
      cases.push({
        id: `tamper/${variant.label}`,
        name: `tamper/${variant.label}`,
        status: 'fail',
        detail: 'hash unchanged',
        evidence: EVIDENCE,
      });
      continue;
    }
    cases.push({
      id: `tamper/${variant.label}`,
      name: `tamper/${variant.label}`,
      status: 'pass',
      detail: `hash changed to ${result.report.executableHash}`,
      evidence: EVIDENCE,
    });
  }
  record(
    'tamper-detection',
    problems.length === 0,
    problems.join('; ') || `${variants.length} variants changed the hash or were rejected`,
  );
}

/* ---------------------------------------------------- check 4: migration read-only */

{
  const result = compile(trace, options({ origin: 'migration' }));
  const problems = [];
  if (!result.ok) {
    problems.push(`migration compile rejected: ${result.code}/${result.detail}`);
  } else {
    const { candidate } = result;
    if (!candidate.badges.includes('migration_read_only')) {
      problems.push(`badges ${JSON.stringify(candidate.badges)} lack migration_read_only`);
    }
    if (candidate.status === 'ready_for_review' || candidate.status === 'published') {
      problems.push(`status ${candidate.status} is publishable`);
    }
    if (workflowCandidateSchema.safeParse(candidate).success !== true) {
      problems.push('migration candidate does not satisfy workflowCandidateSchema');
    }
  }
  record(
    'migration-read-only',
    problems.length === 0,
    problems.join('; ') ||
      (result.ok
        ? `badges ${JSON.stringify(result.candidate.badges)}, status ${result.candidate.status}`
        : ''),
  );
}

/* -------------------------------------------------------- check 5: expected hash */

{
  const expected = manifest.expectedExecutableHash;
  const problems = [];
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) {
    problems.push(
      `manifest.expectedExecutableHash is not a recorded sha256 (${JSON.stringify(expected)}); ` +
        'fill it in by hand per TRD §8.4 step 4 — this script never writes it',
    );
  } else if (expected !== baselineHash) {
    problems.push(`expected ${expected} but compiled ${baselineHash}`);
  }
  record('expected-hash', problems.length === 0, problems.join('; ') || expected);
}

/* ------------------------------------------------------------------ report (§8.5) */

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function writeReport() {
  const commit = gitHead();
  if (commit === null || commit.length === 0) {
    die('cannot resolve git HEAD; an acceptance report needs §3.13 commit provenance');
  }
  const lockfile = path.join(ROOT, 'package-lock.json');
  if (!existsSync(lockfile))
    die('missing package-lock.json; an acceptance report needs its sha256');
  const report = {
    schemaVersion: 1,
    gate: 'G2',
    commit,
    lockfileSha256: sha256(readFileSync(lockfile)),
    nodeVersion: process.version,
    os: `${process.platform}-${process.arch}`,
    startedAt: STARTED_AT,
    endedAt: new Date().toISOString(),
    cases,
    verdict: verdictOf(cases),
  };
  const parsed = acceptanceReportSchema.safeParse(report);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      console.error(`[accept:compile] reportSchema: ${issue.path.join('.')} — ${issue.message}`);
    }
    die('generated report does not satisfy acceptanceReportSchema');
  }
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(path.join(REPORT_DIR, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  const lines = [
    `# G2 编译验收 (${report.verdict === 'pass' ? 'PASS' : 'FAIL'})`,
    '',
    `- commit: ${report.commit}`,
    `- node: ${report.nodeVersion} on ${report.os}`,
    `- golden: v${manifest.goldenVersion} / ${manifest.traceId} / compiler ${manifest.compilerVersion}`,
    `- traceSha256: ${manifest.traceSha256 ?? 'unknown'} / frames ${manifest.frameSha256?.length ?? 0}`,
    `- expectedExecutableHash: ${manifest.expectedExecutableHash}`,
    '',
    '| 用例 | 结果 | 说明 |',
    '| --- | --- | --- |',
    ...cases.map(
      (entry) => `| ${entry.name} | ${entry.status.toUpperCase()} | ${entry.detail ?? ''} |`,
    ),
    '',
  ];
  writeFileSync(path.join(REPORT_DIR, 'summary.md'), lines.join('\n'));
}

writeReport();

const failed = cases.filter((entry) => entry.status === 'fail');
if (failed.length > 0) {
  console.error(
    `[accept:compile] ${failed.length} failing case(s); report: artifacts/accept/g2/report.json`,
  );
  process.exit(1);
}
console.log(
  `[accept:compile] GOLDEN-SYN v${manifest.goldenVersion} · compiler ${manifest.compilerVersion} · hash ${baselineHash}`,
);
