import assert from 'node:assert/strict';
import test from 'node:test';
import { Win32Query } from '../../src/device/windows/win32-query.js';

/**
 * 宿主输出编码（中文标题乱码）回归。
 *
 * 真宿主（`HOST_SCRIPT`）声明 UTF-8 输出并把非 ASCII 转成 `\uXXXX`；这里用
 * 假 PowerShell 脚本走同一条 spawn/stdout/解码路径，覆盖：
 * 1. 声明 UTF-8 后中文标题按 UTF-8 解码；
 * 2. 输出纯 ASCII 的 `\uXXXX` 时，控制台是 GBK 也能还原真实字符；
 * 3. 非法字节只记诊断，不抛异常、不影响后续行；
 * 4. 红检：宿主不声明编码（GBK 字节）时中文标题必然解成替换字符。
 */

const WINDOWS = process.platform === 'win32';

const RESULT_JSON =
  '{"exists":true,"pid":4242,"title":"中文标题 - Notepad","className":"Notepad"' +
  ',"clientWidth":800,"clientHeight":600,"dpi":96,"minimized":false,"visible":true' +
  ',"toolWindow":false,"topmost":false,"layered":false,"hasCaption":true' +
  ',"opacity":null,"foregroundHwndHex":"0x00000000","prevHwndHex":null' +
  ',"nextHwndHex":null,"cursorX":10,"cursorY":20,"processName":"notepad.exe"' +
  ',"processStartedAt":null,"exePath":null,"exeVersion":null,"integrity":"medium"' +
  ',"monitor":null}';

const UTF8_PREAMBLE = `
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
$OutputEncoding = $utf8
`;

/** 假宿主：输出一行 `{ready:true}`，之后每读一个请求就执行 `respond`。 */
function fakeHost(respond: string, preamble = ''): string {
  return `
$ErrorActionPreference = 'Stop'
${preamble}
$out = [Console]::Out
$out.WriteLine('{"ready":true}')
$out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  $req = $line | ConvertFrom-Json
${respond}
  $out.Flush()
}
`;
}

/** 用 `$out` 输出一条结果行（编码随宿主当前的 OutputEncoding）。 */
function respondWith(result: string): string {
  return `  $result = '${result}'
  $out.WriteLine('{"id":"' + $req.id + '","result":' + $result + '}')`;
}

/** 用原始 stdout 写 UTF-8 字节，绕开控制台代码页。 */
function respondRawUtf8(result: string): string {
  return `  $json = '{"id":"' + $req.id + '","result":' + '${result}' + '}' + [char]10
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()`;
}

/** 写一行非法 UTF-8 字节（`{"<0xFF>":"<0xFE>"}`），JSON 形状合法但与请求无关。 */
function writeGarbageLine(): string {
  return `  $bad = [byte[]](0x7b,0x22,0xFF,0x22,0x3A,0x22,0xFE,0x22,0x7D,0x0A)
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($bad, 0, $bad.Length)
  $stdout.Flush()`;
}

function makeQuery(script: string): { query: Win32Query; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const query = new Win32Query({
    hostScript: script,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  return { query, diagnostics };
}

test('宿主声明 UTF-8 后中文标题按 UTF-8 解码', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const { query, diagnostics } = makeQuery(fakeHost(respondWith(RESULT_JSON), UTF8_PREAMBLE));
  try {
    const facts = await query.query('0x0000000000001234');
    assert.equal(facts?.title, '中文标题 - Notepad');
    assert.equal(facts?.className, 'Notepad');
    assert.deepEqual(diagnostics, []);
  } finally {
    await query.close();
  }
});

test('非 ASCII 转 \\uXXXX 后，GBK 控制台也能还原真实字符', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const escaped = RESULT_JSON.replace(
    '中文标题 - Notepad',
    '\\u4e2d\\u6587\\u6807\\u9898 - Notepad',
  );
  // 故意把控制台设成 GBK：输出只剩 ASCII，代码页不再影响结果。
  const gbk = '[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(936)';
  const { query, diagnostics } = makeQuery(fakeHost(respondWith(escaped), gbk));
  try {
    const facts = await query.query('0x0000000000001234');
    assert.equal(facts?.title, '中文标题 - Notepad');
    assert.deepEqual(diagnostics, []);
  } finally {
    await query.close();
  }
});

test('非法 UTF-8 字节只记诊断，不抛异常且后续行照常解析', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const gbk = '[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(936)';
  const respond = [writeGarbageLine(), respondRawUtf8(RESULT_JSON)].join('\n');
  const { query, diagnostics } = makeQuery(fakeHost(respond, gbk));
  try {
    const facts = await query.query('0x0000000000001234');
    assert.equal(facts?.title, '中文标题 - Notepad');
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0] ?? '', /UTF-8/);

    // 第二次请求仍走同一宿主，说明第一行的非法字节没有破坏控制流。
    const again = await query.query('0x0000000000001234');
    assert.equal(again?.title, '中文标题 - Notepad');
    assert.equal(diagnostics.length, 2);
  } finally {
    await query.close();
  }
});

test('红检：宿主不声明编码时中文标题必然解成替换字符', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  const gbk = '[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(936)';
  const { query, diagnostics } = makeQuery(fakeHost(respondWith(RESULT_JSON), gbk));
  try {
    const facts = await query.query('0x0000000000001234');
    assert.notEqual(facts?.title, '中文标题 - Notepad');
    assert.match(facts?.title ?? '', /\uFFFD/);
    assert.equal(diagnostics.length, 1);
  } finally {
    await query.close();
  }
});

test('真宿主脚本能在 Windows 命令行上限内启动并响应', {
  skip: WINDOWS ? false : '需要 Windows PowerShell 5.1',
}, async () => {
  // 回归：脚本 base64 直传曾达 33.5 KB，超过 32767 上限，spawn 直接失败。
  const query = new Win32Query({ timeoutMs: 15_000 });
  try {
    const facts = await query.query('0x0000000000000001');
    assert.notEqual(facts, null, '宿主未就绪或未响应');
    assert.equal(facts?.exists, false);
  } finally {
    await query.close();
  }
});
