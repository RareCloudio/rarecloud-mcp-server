// The files the stdio server saves credentials to: safe names, a private
// directory, and a refusal when that directory is not really ours.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile, chmod } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { prepareSecretDir, writeSecretFile } from './secretFiles.js';

const WINDOWS = process.platform === 'win32';
const NAME_RE = /^[A-Za-z0-9_-]{1,40}-[A-Za-z0-9_-]{1,40}-\d{14}-[0-9a-f]{8}\.[A-Za-z0-9_-]{1,40}$/;

let home: string;
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rc-secret-files-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  assert.equal(homedir(), home, 'the tests must never write to the real home directory');
});

afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(home, { recursive: true, force: true });
});

test('prepareSecretDir creates ~/.rarecloud/secrets and returns its path', async () => {
  const dir = await prepareSecretDir();
  assert.equal(dir, join(home, '.rarecloud', 'secrets'));
  assert.ok((await stat(dir)).isDirectory());
  assert.equal(await prepareSecretDir(), dir, 'a second call finds the same directory');
});

test('the directories are 0700 and the file 0600', { skip: WINDOWS && 'Windows has no POSIX modes' }, async () => {
  const path = await writeSecretFile('kubeconfig', 'k8s-1', 'yaml', 'x');
  assert.equal((await stat(join(home, '.rarecloud'))).mode & 0o777, 0o700);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('a directory that is already there is set back to 0700', { skip: WINDOWS && 'Windows has no POSIX modes' }, async () => {
  const dir = join(home, '.rarecloud', 'secrets');
  await mkdir(dir, { recursive: true });
  await chmod(join(home, '.rarecloud'), 0o755);
  await chmod(dir, 0o777);
  await prepareSecretDir();
  assert.equal((await stat(join(home, '.rarecloud'))).mode & 0o777, 0o700);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
});

// A Windows junction needs no special rights and lstat reports it as a symlink,
// so these two run on every platform.
for (const part of ['.rarecloud', 'secrets'] as const) {
  test(`a ${part} that is a symlink is refused and nothing is written through it`, async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'rc-elsewhere-'));
    try {
      if (part === '.rarecloud') {
        await symlink(elsewhere, join(home, '.rarecloud'), 'junction');
      } else {
        await mkdir(join(home, '.rarecloud'));
        await symlink(elsewhere, join(home, '.rarecloud', 'secrets'), 'junction');
      }
      await assert.rejects(prepareSecretDir(), /symlink/);
      await assert.rejects(writeSecretFile('kubeconfig', 'k8s-1', 'yaml', 'x'), /symlink/);
      assert.deepEqual(await readdir(elsewhere), []);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });
}

test('a relative home directory is refused: the files would land in whatever folder the server runs in', async () => {
  process.env.HOME = 'rel';
  process.env.USERPROFILE = 'rel';
  await assert.rejects(prepareSecretDir(), /home directory/);
});

test('a file where the directory should be is refused', async () => {
  await writeFile(join(home, '.rarecloud'), 'not a directory');
  await assert.rejects(prepareSecretDir(), /not a directory/);
});

test('writeSecretFile saves the content as it is, under <kind>-<resource>-<time>-<random>.<ext>', async () => {
  const content = 'line one\nline two \u00e9\n';
  const path = await writeSecretFile('kubeconfig', 'k8s-1', 'yaml', content);
  assert.equal(dirname(path), join(home, '.rarecloud', 'secrets'));
  assert.match(basename(path), /^kubeconfig-k8s-1-\d{14}-[0-9a-f]{8}\.yaml$/);
  assert.equal(await readFile(path, 'utf8'), content);
});

test('the time in the name is the current UTC time', async () => {
  const before = Date.now();
  const path = await writeSecretFile('kubeconfig', 'k8s-1', 'yaml', 'x');
  const m = /-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-[0-9a-f]{8}\.yaml$/.exec(basename(path));
  assert.ok(m, path);
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const at = Date.UTC(y, mo - 1, d, h, mi, s);
  assert.ok(at >= before - 1000 && at <= Date.now(), `${path} is not dated now`);
});

const HOSTILE: Array<[string, string]> = [
  ['a path that climbs out', '../../x'],
  ['a Windows path that climbs out', '..\\..\\x'],
  ['an absolute path', '/etc/passwd'],
  ['a drive path', 'C:\\Windows\\x'],
  ['a reserved Windows name', 'CON'],
  ['an empty string', ''],
  ['dots only', '..'],
  ['300 characters', 'a'.repeat(300)],
  ['a NUL byte and a newline', 'a\0b\nc'],
  ['non-ASCII letters', 'cl\u00fa\u0219ter'],
];

for (const [what, value] of HOSTILE) {
  test(`${what} as resource, kind or extension stays one safe file name in the directory`, async () => {
    for (const path of [
      await writeSecretFile('kubeconfig', value, 'yaml', 'x'),
      await writeSecretFile(value, 'k8s-1', 'yaml', 'x'),
      await writeSecretFile('kubeconfig', 'k8s-1', value, 'x'),
    ]) {
      assert.equal(dirname(path), join(home, '.rarecloud', 'secrets'), path);
      assert.match(basename(path), NAME_RE);
      assert.equal(await readFile(path, 'utf8'), 'x');
    }
    assert.equal((await readdir(join(home, '.rarecloud', 'secrets'))).length, 3);
    assert.deepEqual(await readdir(home), ['.rarecloud']);
  });
}

test('many files in the same second get different names', async () => {
  const paths = await Promise.all(
    Array.from({ length: 20 }, (_, i) => writeSecretFile('kubeconfig', 'k8s-1', 'yaml', `value ${i}`)),
  );
  assert.equal(new Set(paths).size, 20);
  for (const [i, p] of paths.entries()) assert.equal(await readFile(p, 'utf8'), `value ${i}`);
});

test('a file that is already there is never written over', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2030, 0, 2, 3, 4, 5) });
  t.mock.method(crypto, 'randomBytes', () => Buffer.from('0a0b0c0d', 'hex'));
  syncBuiltinESMExports();
  try {
    const path = await writeSecretFile('kubeconfig', 'k8s-1', 'yaml', 'first');
    assert.equal(basename(path), 'kubeconfig-k8s-1-20300102030405-0a0b0c0d.yaml');
    await assert.rejects(writeSecretFile('kubeconfig', 'k8s-1', 'yaml', 'second'), { code: 'EEXIST' });
    assert.equal(await readFile(path, 'utf8'), 'first');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('the error of a failed write never holds the content', async () => {
  await writeFile(join(home, '.rarecloud'), 'not a directory');
  await assert.rejects(writeSecretFile('kubeconfig', 'k8s-1', 'yaml', 'PLANTED-CONTENT'), (e: Error) => {
    assert.ok(!e.message.includes('PLANTED-CONTENT'));
    return true;
  });
});
