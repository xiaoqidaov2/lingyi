import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test, { after, before } from 'node:test';
import type { ErrorCode } from '../../src/contracts/errors.js';
import { ERROR, LingyiError } from '../../src/contracts/errors.js';
import type { HostPolicy } from '../../src/contracts/host.js';
import { WindowsHost, type WindowsHostOptions } from '../../src/device/windows/host-actions.js';

let root = '';
let outside = '';
let host: WindowsHost;

async function expectCode(
  promise: Promise<unknown>,
  code: ErrorCode,
  detail?: string,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof LingyiError, 'expected a LingyiError');
    assert.equal(error.code, code);
    if (detail !== undefined) assert.equal(error.detail, detail);
    return true;
  });
}

function policy(overrides: Partial<HostPolicy> = {}): HostPolicy {
  return {
    allowedRoots: [root],
    allowedExecutables: [],
    ...overrides,
  };
}

function makeHost(overrides: Partial<HostPolicy> = {}, options: Partial<WindowsHostOptions> = {}) {
  return new WindowsHost({ policy: policy(overrides), ...options });
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'lingyi-host-root-'));
  outside = await mkdtemp(join(tmpdir(), 'lingyi-host-outside-'));
  await writeFile(join(root, 'inside.txt'), 'inside-payload', 'utf8');
  await writeFile(join(outside, 'secret.txt'), 'outside-payload', 'utf8');
  host = makeHost();
});

after(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

/* ------------------------------------------------------------ path fence */

test('path fence: a file inside the allowed root is readable', async () => {
  const result = await host.readFile({ path: join(root, 'inside.txt') });
  assert.equal(result.content, 'inside-payload');
  assert.equal(result.bytes, 14);
  assert.equal(result.truncated, false);
});

test('path fence: a `..` escape is rejected', async () => {
  const escaped = join(root, '..', 'lingyi-host-outside-file.txt');
  await writeFile(escaped, 'escaped', 'utf8');
  await expectCode(
    host.readFile({ path: join(root, '..', '..', 'etc', 'passwd') }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(host.readFile({ path: escaped }), ERROR.DEVICE_PATH_ESCAPE, 'out_of_root');
  await rm(escaped, { force: true });
});

test('path fence: an absolute path outside every root is rejected', async () => {
  await expectCode(
    host.readFile({ path: join(outside, 'secret.txt') }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(
    host.writeFile({ path: join(outside, 'new.txt'), content: 'x' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(host.listDir({ path: outside }), ERROR.DEVICE_PATH_ESCAPE, 'out_of_root');
});

test('path fence: a directory link pointing outside the root is rejected', async (t) => {
  const link = join(root, 'escape-link');
  try {
    // A junction needs no privilege on Windows; a POSIX directory symlink is the
    // closest equivalent.
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
      t.skip(`directory links unavailable: ${code}`);
      return;
    }
    throw error;
  }
  await expectCode(
    host.readFile({ path: join(link, 'secret.txt') }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(host.listDir({ path: link }), ERROR.DEVICE_PATH_ESCAPE, 'out_of_root');
  await rm(link, { recursive: true, force: true });
});

test('path fence: a device path is rejected before touching the filesystem', async () => {
  await expectCode(
    host.readFile({ path: '\\\\.\\PhysicalDrive0' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  await expectCode(
    host.readFile({ path: '\\\\?\\C:\\Windows\\win.ini' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
});

test('path fence: write through a link that points outside is rejected and untouched', async (t) => {
  const target = join(outside, 'write-target.txt');
  await writeFile(target, 'before', 'utf8');
  const link = join(root, 'write-link');
  try {
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') {
      t.skip(`directory links unavailable: ${code}`);
      return;
    }
    throw error;
  }
  await expectCode(
    host.writeFile({ path: join(link, 'write-target.txt'), content: 'after' }),
    ERROR.DEVICE_PATH_ESCAPE,
    'out_of_root',
  );
  assert.equal(await readFile(target, 'utf8'), 'before');
  await rm(link, { recursive: true, force: true });
  await rm(target, { force: true });
});

/* ------------------------------------------------------------------ shell */

test('runShell returns exit code and stdout', async () => {
  const result = await host.runShell({
    command: `"${process.execPath}" -e "process.stdout.write('hello')"`,
    timeoutMs: 20_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'hello');
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
});

test('runShell reports a non-zero exit code', async () => {
  const result = await host.runShell({
    command: `"${process.execPath}" -e "process.exit(7)"`,
    timeoutMs: 20_000,
  });
  assert.equal(result.exitCode, 7);
  assert.equal(result.timedOut, false);
});

test('runShell kills a command at the timeout and flags timedOut', async () => {
  const started = Date.now();
  const result = await host.runShell({
    command: `"${process.execPath}" -e "setTimeout(() => {}, 60000)"`,
    timeoutMs: 300,
  });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 10_000, 'timeout must not wait for the full command');
});

test('runShell truncates output at the policy limit and flags truncated', async () => {
  const tiny = makeHost({ outputLimitBytes: 32 });
  const result = await tiny.runShell({
    command: `"${process.execPath}" -e "process.stdout.write('x'.repeat(200))"`,
    timeoutMs: 20_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.length, 32);
  assert.equal(result.truncated, true);
});

test('runShell clamps a timeout above the ceiling instead of rejecting', async () => {
  const result = await host.runShell({
    command: `"${process.execPath}" -e "process.stdout.write('ok')"`,
    timeoutMs: 10_000_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'ok');
});

test('runShell refuses destructive patterns without executing them', async () => {
  for (const command of [
    'rm -rf /',
    'shutdown /s /t 0',
    'reg add HKCU\\Software\\Lingyi /v Boot /d evil',
  ]) {
    await expectCode(
      host.runShell({ command, timeoutMs: 5_000 }),
      ERROR.DEVICE_COMMAND_REFUSED,
      'destructive_pattern',
    );
  }
});

/* ----------------------------------------------------------------- launch */

test('launch starts an allow-listed executable and returns its pid', async () => {
  const launcher = makeHost({ allowedExecutables: [process.execPath] });
  const result = await launcher.launch({
    executable: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 30000)'],
  });
  assert.equal(result.executable, process.execPath);
  assert.equal(typeof result.pid, 'number');
  if (result.pid !== undefined) process.kill(result.pid);
});

test('launch refuses an executable outside the allow list', async () => {
  const launcher = makeHost({ allowedExecutables: [process.execPath] });
  await expectCode(
    launcher.launch({ executable: 'definitely-not-allowed.exe' }),
    ERROR.DEVICE_COMMAND_REFUSED,
    'executable_not_allowed',
  );
});

test('launch refuses everything when the allow list is empty', async () => {
  await expectCode(
    host.launch({ executable: process.execPath }),
    ERROR.DEVICE_COMMAND_REFUSED,
    'executable_not_allowed',
  );
});

/* ------------------------------------------------------------------ files */

test('readFile applies the byte limit and flags truncation', async () => {
  const file = join(root, 'bytes.txt');
  await writeFile(file, '0123456789', 'utf8');
  const result = await host.readFile({ path: file, maxBytes: 4 });
  assert.equal(result.content, '0123');
  assert.equal(result.bytes, 4);
  assert.equal(result.truncated, true);
});

test('readFile clamps maxBytes to the contract ceiling', async () => {
  const file = join(root, 'clamped.txt');
  await writeFile(file, 'short', 'utf8');
  const result = await host.readFile({ path: file, maxBytes: 100 * 1024 * 1024 });
  assert.equal(result.content, 'short');
  assert.equal(result.truncated, false);
});

test('writeFile and readFile round-trip utf8 and base64', async () => {
  const text = join(root, 'round-trip.txt');
  await host.writeFile({ path: text, content: '灵弈 host' });
  assert.equal((await host.readFile({ path: text })).content, '灵弈 host');

  const binary = join(root, 'bytes.bin');
  await host.writeFile({
    path: binary,
    content: Buffer.from([0, 1, 2, 255]).toString('base64'),
    encoding: 'base64',
  });
  assert.equal((await host.readFile({ path: binary })).bytes, 4);
});

test('listDir caps entries, sorts them and flags truncation', async () => {
  const dir = join(root, 'listing');
  await mkdir(dir, { recursive: true });
  for (const name of ['e.txt', 'c.txt', 'a.txt', 'd.txt', 'b.txt']) {
    await writeFile(join(dir, name), name, 'utf8');
  }
  const page = await host.listDir({ path: dir, maxEntries: 3 });
  assert.deepEqual(
    page.entries.map((entry) => entry.name),
    ['a.txt', 'b.txt', 'c.txt'],
  );
  assert.equal(page.truncated, true);
  assert.ok(page.entries.every((entry) => entry.kind === 'file' && entry.bytes > 0));

  const all = await host.listDir({ path: dir });
  assert.equal(all.entries.length, 5);
  assert.equal(all.truncated, false);
});

/* ------------------------------------------------------- foreground input */

test('osClick and osKey refuse without explicit foreground consent', async () => {
  let ran = 0;
  const noConsent = makeHost(
    {},
    {
      runPowerShell: async () => {
        ran += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  await expectCode(noConsent.osClick({ x: 10, y: 10 }), ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);
  await expectCode(noConsent.osKey({ keys: ['enter'] }), ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);

  const denied = makeHost({}, { foregroundConsent: () => false });
  await expectCode(denied.osClick({ x: 10, y: 10 }), ERROR.DEVICE_FOREGROUND_NOT_ALLOWED);
  assert.equal(ran, 0, 'no script may run without consent');
});

test('osClick rejects a negative screen point before running any script', async () => {
  let ran = 0;
  const consenting = makeHost(
    {},
    {
      foregroundConsent: () => true,
      runPowerShell: async () => {
        ran += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  await expectCode(consenting.osClick({ x: -1, y: 4 }), ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS);
  assert.equal(ran, 0);
});

test('osClick and osKey run the script once foreground consent is granted', async () => {
  const scripts: string[] = [];
  const consenting = makeHost(
    {},
    {
      foregroundConsent: async () => true,
      runPowerShell: async (script) => {
        scripts.push(script);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  );
  await consenting.osClick({ x: 10, y: 20 });
  await consenting.osKey({ keys: ['enter'] });
  assert.equal(scripts.length, 2, 'one script per granted input action');
});

test('clipboardWrite rejects text above the contract limit', async () => {
  await expectCode(
    host.clipboardWrite({ text: 'x'.repeat(64 * 1024 + 1) }),
    ERROR.CONTRACT_PARAM_INVALID,
  );
});
