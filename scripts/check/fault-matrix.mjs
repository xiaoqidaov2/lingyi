#!/usr/bin/env node
/**
 * 校验故障矩阵登记表（docs/fault-matrix.json）与真实测试的对应关系。
 *
 * 规则（TRD §8.3、§8.9A）：
 *   - 43 行必须全部登记，编号连续无缺。
 *   - 每行必须给出 gate 与 rerunGate，且 rerunGate 必须是 G1..G4 之一。
 *   - gate 为 G1 或 G2 的行必须至少绑定一个测试（G1/G2 已收口）。
 *   - 每个绑定的测试文件必须存在，且文件里必须真的有同名 test()。
 *   - gate 不是 G1/G2 的行允许 tests 为空（属后续阶段）。
 *
 * 用法：node scripts/check/fault-matrix.mjs [--root <repo-root>]
 * 退出码：0 通过，1 失败，2 用法或 IO 错误。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ROOT = (() => {
  const index = process.argv.indexOf('--root');
  if (index >= 0 && process.argv[index + 1] !== undefined)
    return path.resolve(process.argv[index + 1]);
  return path.resolve(HERE, '..', '..');
})();

const MATRIX = path.join(ROOT, 'docs', 'fault-matrix.json');
const GATES = new Set(['G1', 'G2', 'G3', 'G4']);
const TOTAL_ROWS = 43;

function fail(errors) {
  for (const error of errors) console.error(`[fault-matrix] ${error}`);
  console.error(`[fault-matrix] FAIL — ${errors.length} problem(s)`);
  process.exit(1);
}

if (!existsSync(MATRIX)) {
  console.error(`[fault-matrix] matrix not found: ${MATRIX}`);
  process.exit(2);
}

const matrix = JSON.parse(readFileSync(MATRIX, 'utf8'));
const errors = [];

if (matrix.schemaVersion !== 1) errors.push(`schemaVersion must be 1, got ${matrix.schemaVersion}`);
if (!Array.isArray(matrix.rows)) {
  console.error('[fault-matrix] rows must be an array');
  process.exit(1);
}

// 1. 43 行、编号连续。
const ids = matrix.rows.map((row) => row.id);
if (matrix.rows.length !== TOTAL_ROWS) {
  errors.push(`expected ${TOTAL_ROWS} rows, found ${matrix.rows.length}`);
}
const expectedIds = Array.from(
  { length: TOTAL_ROWS },
  (_, i) => `F-${String(i + 1).padStart(2, '0')}`,
);
for (const id of expectedIds) {
  if (!ids.includes(id)) errors.push(`missing row ${id}`);
}
for (const id of ids) {
  if (!expectedIds.includes(id)) errors.push(`unexpected row id ${id}`);
}
const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
if (duplicates.length > 0) errors.push(`duplicate row ids: ${duplicates.join(', ')}`);

// 2. 门与复跑门。
for (const row of matrix.rows) {
  if (!GATES.has(row.gate)) errors.push(`${row.id}: unknown gate ${JSON.stringify(row.gate)}`);
  if (!GATES.has(row.rerunGate))
    errors.push(`${row.id}: unknown rerunGate ${JSON.stringify(row.rerunGate)}`);
  if (!Array.isArray(row.tests)) errors.push(`${row.id}: tests must be an array`);
}

// 3. 测试绑定：文件存在，且真的有同名 test()。
const nameCache = new Map();
function testNamesIn(file) {
  if (nameCache.has(file)) return nameCache.get(file);
  const absolute = path.join(ROOT, file);
  if (!existsSync(absolute)) {
    nameCache.set(file, null);
    return null;
  }
  const names = new Set();
  for (const line of readFileSync(absolute, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:test|it)\(\s*(['"`])(.+?)\1/.exec(line);
    if (match) names.add(match[2]);
  }
  nameCache.set(file, names);
  return names;
}

for (const row of matrix.rows) {
  const tests = Array.isArray(row.tests) ? row.tests : [];
  if ((row.gate === 'G1' || row.gate === 'G2') && tests.length === 0) {
    errors.push(`${row.id}: gate ${row.gate} requires at least one bound test`);
  }
  for (const binding of tests) {
    const names = testNamesIn(binding.file);
    if (names === null) {
      errors.push(`${row.id}: test file not found: ${binding.file}`);
      continue;
    }
    if (!names.has(binding.name)) {
      errors.push(`${row.id}: no test named "${binding.name}" in ${binding.file}`);
    }
  }
}

// 4. 绑定的测试文件必须都在 test/ 下（防止误指向 src 或产物）。
const referenced = new Set();
for (const row of matrix.rows) {
  for (const binding of Array.isArray(row.tests) ? row.tests : []) {
    referenced.add(binding.file);
    if (!binding.file.startsWith('test/') || !binding.file.endsWith('.test.ts')) {
      errors.push(`${row.id}: binding must be a test/*.test.ts path, got ${binding.file}`);
    }
  }
}

if (errors.length > 0) fail(errors);

const g1 = matrix.rows.filter((row) => row.gate === 'G1');
const g2 = matrix.rows.filter((row) => row.gate === 'G2');
const boundG1 = g1.filter((row) => row.tests.length > 0);
const boundG2 = g2.filter((row) => row.tests.length > 0);
const totalBindings = matrix.rows.reduce((sum, row) => sum + (row.tests?.length ?? 0), 0);
console.log(
  `[fault-matrix] OK — ${matrix.rows.length} rows, G1 ${boundG1.length}/${g1.length} bound, G2 ${boundG2.length}/${g2.length} bound, ${totalBindings} test bindings, ${referenced.size} files`,
);
