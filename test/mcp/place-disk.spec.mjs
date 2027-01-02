// Counting and removing folders, on a real disk below a folder of the test's own: the cases a
// remover gets wrong, each with something next to it that must not lose a byte.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, closeSync, promises as fs, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cachesIn, inventory, isLock, kindOf, long, measure, partsWithout, removeTree, sumOf } from '../../src/mcp/place-disk.mjs';

const top = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-place-disk-'));
after(async () => { await fs.rm(top, { recursive: true, force: true, maxRetries: 5 }); });
const put = (path, text = 'x') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(long(path), text); return path; };

test('a junction to a main repository is taken away, the repository stays whole', async () => {
  const main = join(top, 'main');
  put(join(main, '.git', 'HEAD'), 'ref: refs/heads/main');
  put(join(main, 'src', 'a.py'), 'print(1)');
  const before = await inventory(main);
  const work = join(top, 'work1');
  put(join(work, 'own.txt'));
  symlinkSync(main, join(work, 'repo'), 'junction');
  symlinkSync(main, join(work, 'deep'), 'junction');
  const seen = await inventory(work);
  assert.deepEqual([seen.files, seen.links, seen.repos], [1, ['deep', 'repo'], []]);
  const done = await removeTree(work);
  assert.deepEqual(done.left, []);
  assert.equal(existsSync(work), false);
  assert.equal((await inventory(main)).fingerprint, before.fingerprint);
  // A link given as the thing to remove is removed as a link.
  symlinkSync(main, join(top, 'alias'), 'junction');
  assert.equal(await kindOf(join(top, 'alias')), 'link');
  assert.equal((await inventory(join(top, 'alias'))).link, true);
  await removeTree(join(top, 'alias'));
  assert.equal(existsSync(join(top, 'alias')), false);
  assert.equal((await inventory(main)).fingerprint, before.fingerprint);
});

test('a hard link counts apart, and its other name keeps its content and its marks', async () => {
  const other = put(join(top, 'kept', 'data.bin'), 'y'.repeat(1000));
  chmodSync(other, 0o444);
  mkdirSync(join(top, 'work2'));
  linkSync(other, join(top, 'work2', 'same.bin'));
  put(join(top, 'work2', 'own.bin'), 'z'.repeat(10));
  const seen = await inventory(join(top, 'work2'));
  assert.deepEqual([seen.files, seen.bytes, seen.hard], [2, 10, { files: 1, bytes: 1000 }]);
  assert.deepEqual((await removeTree(join(top, 'work2'))).left, []);
  assert.equal(readFileSync(other, 'utf8').length, 1000);
  assert.equal(statSync(other).mode & 0o200, 0, 'still read-only');
  chmodSync(other, 0o666);
});

test('an empty lock file is a file, and is named', async () => {
  const work = join(top, 'work3');
  put(join(work, 'a', '.lock'), '');
  put(join(work, 'run.pid'), '');
  put(join(work, 'blocks.csv'), 'not a lock');
  const seen = await inventory(work);
  assert.deepEqual([seen.files, seen.bytes, seen.locks.sort()], [3, 10, ['a/.lock', 'run.pid']]);
  for (const name of ['index.lock', '.lock', 'job.pid', '~$paper.docx', 'lock', 'x.lock.json', '.~lock.a.odt#']) assert.ok(isLock(name), name);
  for (const name of ['package-lock.json', 'block', 'clock.py', 'unlock.md', 'rapid']) assert.ok(!isLock(name), name);
});

test('read-only files, long paths, Chinese names, NUL and a dot at the end all go', async () => {
  const work = join(top, 'work4');
  chmodSync(put(join(work, 'ro.txt')), 0o444);
  let deep = work;
  for (let level = 0; level < 9; level += 1) deep = join(deep, `level_${level}_${'n'.repeat(30)}`);
  mkdirSync(long(deep), { recursive: true });
  writeFileSync(long(join(deep, 'far.txt')), 'far');
  put(join(work, '中文目录', '结果 表.csv'), '1');
  if (process.platform === 'win32') {
    writeFileSync(`\\\\?\\${join(work, 'NUL')}`, 'n');
    writeFileSync(`\\\\?\\${join(work, 'dot.')}`, 'd');
  }
  const seen = await inventory(work);
  assert.equal(seen.files, process.platform === 'win32' ? 5 : 3);
  const done = await removeTree(work);
  assert.deepEqual(done.left, []);
  assert.equal(existsSync(work), false);
});

test('two looks at the same content agree, and any change shows', async () => {
  const work = join(top, 'work5');
  put(join(work, 'a.txt'), 'one');
  put(join(work, 'b', 'c.txt'), 'two');
  const first = (await inventory(work)).fingerprint;
  assert.equal((await inventory(work)).fingerprint, first);
  put(join(work, 'b', 'empty'), '');
  const second = (await inventory(work)).fingerprint;
  assert.notEqual(second, first);
  mkdirSync(join(work, 'folder'));
  assert.notEqual((await inventory(work)).fingerprint, second, 'an empty folder too');
  assert.equal((await measure(work)).files, 3);
  assert.equal(await sumOf(join(work, 'a.txt')), '7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed');
});

test('what stays is left out of the parts that go', async () => {
  const work = join(top, 'work6');
  for (const path of ['out/final.csv', 'out/tmp1.csv', 'out/sub/x', 'code/a.py', 'tmp/t']) put(join(work, path));
  assert.deepEqual((await partsWithout(work, ['out/final.csv', 'out\\sub\\'])).sort(), ['code', 'out/tmp1.csv', 'tmp']);
  assert.deepEqual(await partsWithout(work, []), ['']);
});

test('caches are known by their own names, not by how a name begins', async () => {
  const work = join(top, 'work7');
  for (const path of ['a/__pycache__/x.pyc', '.pytest_cache/v', 'tests/pytest_plugins/real.py', 'pytest_cases/a.py', '.git/__pycache__/x']) put(join(work, path));
  assert.deepEqual((await cachesIn(work)).sort(), ['.pytest_cache', 'a/__pycache__']);
});

test('a file in use stays, is named, and the rest can be finished later', { skip: process.platform !== 'win32' }, async () => {
  const work = join(top, 'work8');
  put(join(work, 'a', 'one.txt'));
  put(join(work, 'b', 'two.txt'));
  // Held without leave to delete, as most programs do.
  const holder = join(top, 'hold.ps1');
  writeFileSync(holder, `$f=[IO.File]::Open('${join(work, 'b', 'two.txt')}','Open','Read','None'); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Close()`);
  const { spawn } = await import('node:child_process');
  const held = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', holder], { stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise((done) => held.stdout.once('data', done));
  const first = await removeTree(work);
  assert.equal(first.left.length, 1);
  assert.match(first.left[0].path, /two\.txt$/);
  assert.equal(existsSync(join(work, 'a')), false);
  held.stdin.end('\n');
  await new Promise((done) => held.once('exit', done));
  assert.deepEqual((await removeTree(work)).left, []);
  assert.equal(existsSync(work), false);
});
