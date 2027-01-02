// The list of what the projects' scripts and reports name: complete, and short to make again.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { collect, keepSeen, keysIn, means, namesUnder, naming, seenBefore, tasksIn } from '../../src/mcp/place-refs.mjs';

const program = fileURLToPath(new URL('../../src/mcp/place-refs.mjs', import.meta.url));
const base = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-refs-'));
after(() => rmSync(base, { recursive: true, force: true }));
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const git = (at, ...args) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
const key = (path) => resolve(path).replaceAll('\\', '/').toLowerCase();
const who = (index, name) => naming({ tasks: [], ...index }, name).files.map((each) => each.slice(key(base).length + 1)).sort();

/** What was read, as the next time finds it on the disk. */
const reread = (seen) => { const file = join(base, 'seen'); keepSeen(file, 'x', seen); return seenBefore(file, () => 'x'); };

const project = join(base, 'repo');
put(join(project, 'analysis', 'fig.py'), 'read("F:/data_a/x.csv")');
put(join(project, 'analysis', 'plain.py'), 'print(1)');
put(join(project, '.gitignore'), 'out/\n');
git(base, 'init', '-q', project);
git(project, 'add', '-A');
git(project, 'commit', '-q', '-m', 'one');
for (const name of ['one', 'two', 'three']) git(project, 'worktree', 'add', '-q', '-b', name, join(project, 'wt', name));
put(join(project, 'wt', 'two', 'analysis', 'fig.py'), 'read("F:/data_b/y.csv")');
put(join(project, 'wt', 'three', 'out', 'manifest.json'), '{"source":"F:/data_c/z.nc"}');
put(join(project, 'wt', 'three', 'new.py'), `read("${key(project)}/wt/one/result.nc")`);

test('the same content in many worktrees is read once and found in each; what differs is read where it is', async () => {
  const made = await collect({ roots: [project] });
  assert.equal(made.index.trees.length, 4);
  // fig.py, plain.py (one content each, whatever number of trees), the changed fig.py, the manifest, new.py.
  assert.equal(made.read, 5);
  assert.deepEqual(who(made.index, 'f:/data_a'), ['repo/analysis/fig.py', 'repo/wt/one/analysis/fig.py', 'repo/wt/three/analysis/fig.py']);
  assert.deepEqual(who(made.index, 'f:/data_b'), ['repo/wt/two/analysis/fig.py'], 'changed and not committed');
  assert.deepEqual(who(made.index, 'f:/data_c/z.nc'), ['repo/wt/three/out/manifest.json'], 'ignored by git, not by this');
  // What lies in the folder asked about does not hold it.
  assert.deepEqual(who(made.index, `${key(project)}/wt/one`), ['repo/wt/three/new.py']);
  assert.deepEqual(who(made.index, `${key(project)}/wt/three`), []);
  const again = await collect({ roots: [project] }, reread(made.seen));
  assert.equal(again.read, 0);
  assert.deepEqual(again.index, made.index);
  put(join(project, 'wt', 'one', 'analysis', 'fig.py'), 'read("F:/data_d/longer/y.csv")');
  const later = await collect({ roots: [project] }, again.seen);
  assert.equal(later.read, 1);
  assert.deepEqual(who(later.index, 'f:/data_d'), ['repo/wt/one/analysis/fig.py']);
  assert.deepEqual(who(later.index, 'f:/data_a'), ['repo/analysis/fig.py', 'repo/wt/three/analysis/fig.py']);
  git(join(project, 'wt', 'one'), 'checkout', '-q', '--', '.');
});

test('a file git was told not to look at is read from the disk', async () => {
  const at = join(project, 'wt', 'one');
  git(at, 'update-index', '--assume-unchanged', 'analysis/fig.py');
  put(join(at, 'analysis', 'fig.py'), 'read("F:/data_e/hidden.csv")');
  assert.deepEqual(who((await collect({ roots: [project] })).index, 'f:/data_e'), ['repo/wt/one/analysis/fig.py']);
  git(at, 'update-index', '--no-assume-unchanged', 'analysis/fig.py');
  git(at, 'checkout', '-q', '--', '.');
});

test('the projects’ own folders crowd out nothing else, and are found as well', async () => {
  const own = join(base, 'own');
  put(join(own, 'run.py'), `${Array.from({ length: 900 }, (_, n) => `"${key(own)}/a/b/c/d${n}/e.csv"`).join('\n')}\n"F:/elsewhere/a/b/c/d/e/only.csv"`);
  const { index } = await collect({ roots: [own], own: [key(own)] });
  assert.deepEqual(who(index, 'f:/elsewhere/a/b/c/d/e/only.csv'), ['own/run.py']);
  assert.deepEqual(who(index, 'f:/elsewhere/a/b/other'), [], 'not cut short by the others');
  assert.deepEqual(naming({ tasks: [], ...index }, `${key(own)}/a/b/c/d7`).files, [`${key(own)}/run.py`], "the projects’ own folders are in the list too");
});

test('of very many names those that lie together are kept as their folder, and one that lies alone stays as it is', () => {
  const crowd = (path, count, more = '') => Array.from({ length: count }, (_, n) => `${path}/n${n}${more}`);
  const all = [...crowd('cloud/10_raw/12_satellite_rs', 300, '/v1'), ...crowd('cloud/40_runs/a/b/c', 200), 'cloud/90_archive/backup/olddirs', 'f:/work/one/alone.csv'];
  const names = keysIn(all.map((each) => each.replace(/^cloud\//, '')).join('\n'));
  assert.ok(names.length <= 400, `${names.length}`);
  for (const key of all) assert.ok(names.some((each) => means(each, key)), key);
  assert.ok(names.includes('cloud/90_archive/backup/olddirs') && names.includes('f:/work/one/alone.csv'), names.filter((each) => /90|work/.test(each)).join());
  assert.ok(!names.some((each) => means(each, 'cloud/90_archive/backup/acm/new')), 'a folder beside it is not meant');
  // Whatever the shape: none is lost.
  let seed = 7; const any = (most) => { seed = (seed * 48271) % 2147483647; return seed % most; };
  for (let turn = 0; turn < 20; turn += 1) {
    const some = Array.from({ length: 300 + any(3000) }, () => `f:/${Array.from({ length: 2 + any(14) }, () => `p${any(3 + turn)}`).join('/')}`);
    const kept = keysIn(some.join('\n'));
    for (const key of some) assert.ok(kept.some((each) => means(each, key)), key);
  }
});

test('texts whose names were cut short by an older way are read again, and no others', async () => {
  const at = join(base, 'cut'); const file = join(base, 'cut.seen');
  put(join(at, 'many.csv'), Array.from({ length: 900 }, (_, n) => `F:/data_m/x/y${n}/z.nc`).join('\n')); put(join(at, 'one.py'), 'read("F:/data_o/a.csv")');
  const made = await collect({ roots: [at] });
  keepSeen(file, 'x', made.seen);
  assert.equal((await collect({ roots: [at] }, seenBefore(file, () => 'x'))).read, 0);
  writeFileSync(file, readFileSync(file, 'utf8').replace('"cut":2,', ''));
  const again = await collect({ roots: [at] }, seenBefore(file, () => 'x'));
  assert.equal(again.read, 1);
  assert.deepEqual([who(again.index, 'f:/data_m/x/y5'), who(again.index, 'f:/data_o')], [['cut/many.csv'], ['cut/one.py']]);
});

test('the program: one that was stopped goes on, and answers what it is asked', async () => {
  const out = join(base, 'refs.json');
  writeFileSync(join(base, 'config.json'), JSON.stringify({ at: '2027-01-01T00:00:00.000Z', roots: [project], skip: [], own: [], tasks: false }));
  const made = () => JSON.parse(spawnSync(process.execPath, [program, '--config', join(base, 'config.json'), '--out', out], { encoding: 'utf8', windowsHide: true }).stdout);
  assert.ok(made().read > 0);
  rmSync(out);
  assert.equal(made().read, 0, 'what was read before is known though the list itself was never finished');
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).at, '2027-01-01T00:00:00.000Z', 'dated by who asked for it');
  const told = spawnSync(process.execPath, [program, '--ask', '--out', out], { input: '{"id":1,"key":"f:/data_c"}\n{"id":2,"key":"f:/nobody"}\n', encoding: 'utf8', windowsHide: true }).stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(told.map((each) => [each.id, each.files.length, each.tasks]), [[1, 1, []], [2, 0, []]]);
});

test('what was read is kept in lines: as it was written before it is still read, and one that was broken off counts as nothing', () => {
  const file = join(base, 'kept');
  const by = (form) => `${form} x`;
  const files = { '说明 1.md': [1_790_000_000_000, 12, 1], 'b.py': [-5, 0, 0] };
  writeFileSync(file, JSON.stringify({ by: by(5), folders: { 'F:\\a\\数据': files }, blobs: { ab12: 1 }, sets: [0, [0]], keys: ['f:/x'] }));
  const old = seenBefore(file, by);
  assert.equal(old.blobs.get('ab12'), 1);
  keepSeen(file, by(6), old);
  const { by: _by, ...same } = old;
  assert.deepEqual(seenBefore(file, by), same, 'the same, in the form of now');
  assert.equal([...old.folders][0][1].split('/').length, 8);
  const whole = readFileSync(file, 'utf8');
  writeFileSync(file, whole.slice(0, whole.lastIndexOf('\n', whole.length - 2)));
  assert.deepEqual(seenBefore(file, by), {}, 'its last line is missing');
  writeFileSync(file, whole);
  assert.deepEqual(seenBefore(file, (form) => `${form} other`), {}, 'made for other projects');
});

test('a text is read as it was written: UTF-16, a Chinese code page, and long tables to their end', async () => {
  const at = join(base, 'written');
  put(join(at, 'fig.ps1'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('$in = "F:\\data_u\\x.csv"', 'utf16le')]));
  put(join(at, 'bare.ps1'), Buffer.from('$in = "F:\\data_u\\y.csv"', 'utf16le'));
  // No mark, and nothing but Chinese for pages; and a log that Windows PowerShell went on writing in UTF-16.
  put(join(at, 'notes.ps1'), Buffer.from(`#${'说'.repeat(9000)}\n$in = "F:\\data_n\\z.csv"`, 'utf16le'));
  put(join(at, 'log.txt'), Buffer.concat([Buffer.from('odd\n'), Buffer.from('saved F:\\data_n\\y.csv', 'utf16le')]));
  put(join(at, 'log3.txt'), Buffer.concat([Buffer.from('x\r\n'), Buffer.from('数据。F:\\data_n\\y.csv', 'utf16le')]));
  put(join(at, 'run.bat'), Buffer.concat([Buffer.from('cd F:\\data_g\\'), Buffer.from([0xd4, 0xd3, 0xcf, 0xee]), Buffer.from('\\x\r\n')]));
  // 40 MB of numbers, and the one name in the last line.
  const long = openSync(join(at, 'table.csv'), 'w');
  const numbers = Buffer.alloc(1024 * 1024, '0.12345,6789.01\n');
  for (let n = 0; n < 40; n += 1) writeSync(long, numbers);
  writeSync(long, '1,F:/data_l/source.nc\n');
  closeSync(long);
  const { index } = await collect({ roots: [at] });
  assert.deepEqual(who(index, 'f:/data_u'), ['written/bare.ps1', 'written/fig.ps1']);
  assert.deepEqual(who(index, 'f:/data_n'), ['written/log.txt', 'written/log3.txt', 'written/notes.ps1']);
  assert.deepEqual(who(index, 'f:/data_g/杂项'), ['written/run.bat']);
  assert.deepEqual(who(index, 'f:/data_l'), ['written/table.csv']);
  rmSync(join(at, 'table.csv'));
});

test('a file that changed since git looked is not taken for what git has in all the other trees', async () => {
  const other = join(base, 'filtered');
  put(join(other, '.gitattributes'), '*.py filter=swap\n');
  put(join(other, 'fig.py'), 'read("F:/data_m/git.csv")');
  git(base, 'init', '-q', other);
  git(other, 'add', '-A'); git(other, 'commit', '-q', '-m', 'one');
  // What lies on the disk is not what git keeps, and git calls it unchanged: as with files a filter writes.
  git(other, 'config', 'filter.swap.clean', "sed 's/disk/git/'");
  put(join(other, 'fig.py'), 'read("F:/data_m/disk.csv")');
  git(other, 'add', '-A');
  const made = await collect({ roots: [other] });
  assert.deepEqual(who(made.index, 'f:/data_m/disk.csv'), ['filtered/fig.py']);
  assert.deepEqual([...made.seen.blobs.values()].filter((each) => each !== 0), [], 'nothing is said of the content git has');
  // Another file with that very content, read first: the one that is filtered is read all the same.
  put(join(other, '.gitattributes'), 'fig.py filter=swap\n');
  put(join(other, 'a.py'), 'read("F:/data_m/git.csv")');
  git(other, 'add', '-A'); git(other, 'commit', '-q', '-m', 'two');
  assert.equal(git(other, 'rev-parse', 'HEAD:a.py').toString(), git(other, 'rev-parse', 'HEAD:fig.py').toString());
  const both = await collect({ roots: [other] });
  assert.deepEqual([who(both.index, 'f:/data_m/git.csv'), who(both.index, 'f:/data_m/disk.csv')], [['filtered/a.py'], ['filtered/fig.py']]);
});

test('what cannot be read is said, and a drive that is not there is no empty project', async () => {
  const at = join(base, 'locked');
  put(join(at, 'open.py'), 'read("F:/data_o/x.csv")');
  const free = 'QPONMLKJ'.split('').find((letter) => { try { return spawnSync('cmd', ['/c', `if exist ${letter}:\\ echo yes`], { encoding: 'utf8', windowsHide: true }).stdout.trim() !== 'yes'; } catch { return false; } });
  const { index } = await collect({ roots: [at, `${free}:\\gone\\project`] });
  assert.deepEqual(naming({ tasks: [], ...index }, 'f:/data_o').unread, [`${free.toLowerCase()}:/gone/project/`]);
});

test('temporary folders are left out, unless something finished lies in one', async () => {
  const at = join(base, 'temps');
  put(join(at, 'tmp', 'try.py'), 'read("F:/data_t/x.csv")');
  put(join(at, 'run', 'tmp', 'final', 'fig.py'), 'read("F:/data_t/y.csv")');
  const { index } = await collect({ roots: [at], within: [`${key(at)}/run/tmp/final`] });
  assert.deepEqual(who(index, 'f:/data_t'), ['temps/run/tmp/final/fig.py']);
});

test('the list of scheduled tasks counts when it is whole', () => {
  const task = '<Tasks>\r\n<!-- \\nightly -->\r\n<Task><Actions><Exec><Command>powershell</Command><Arguments>-File &quot;F:\\jobs\\run.ps1&quot; %SystemDrive%\\keep\\x</Arguments></Exec></Actions></Task>\r\n';
  assert.equal(tasksIn(Buffer.from(task)), undefined);
  assert.deepEqual(tasksIn(Buffer.from(`${task}</Tasks>\r\n`, 'utf16le'))?.length, 1);
  assert.deepEqual(tasksIn(Buffer.from(`${task}</Tasks>\r\n`)), [['\\nightly', ['f:/jobs/run.ps1', 'c:/keep/x']]]);
});

test('scheduled tasks that could not be read are not "none"', async () => {
  const index = { keys: [], sets: [], files: [], trees: [], shared: [] };
  assert.equal(naming({ ...index, tasks: null }, 'f:/x').tasks, null);
  assert.deepEqual(naming({ ...index, tasks: [['\\nightly', ['f:/x/run.ps1']], ['\\other', ['f:/y']]] }, 'f:/x').tasks, ['\\nightly']);
});

test('of a name that is in many files every one is told, and what could not be read is said', () => {
  const key = 'c:/u/.codex/sessions/a.jsonl';
  const files = Array.from({ length: 60 }, (_, n) => [`F:\\tmp\\report${n}.txt`, 0]);
  const index = { at: 'now', scope: 's', keys: [key, 'f:/data/x.nc'], sets: [[0]], files: [...files, ['F:\\paper\\methods.py', 0]], trees: ['F:\\repo'], shared: [['a.py', 0, [0]]], unread: ['F:\\paper\\locked.py'] };
  const found = namesUnder(index, ['c:/u/.codex']);
  assert.equal(found.names.length, 1);
  const has = (path) => found.names[0][1].includes(found.files.indexOf(path));
  assert.deepEqual([found.names[0][1].length, has('f:/paper/methods.py'), has('f:/repo/a.py'), found.names[0][2]], [62, true, true, undefined]);
  assert.deepEqual(found.unread, ['f:/paper/locked.py']);
  const more = namesUnder({ ...index, files: Array.from({ length: 2100 }, (_, n) => [`F:\\tmp\\r${n}.txt`, 0]) }, ['c:/u/.codex']).names[0];
  assert.deepEqual([more[1].length, more[2]], [2000, true], 'that there are more is said');
  // A text with very many names keeps only the folders they are in: those may mean what lies further down.
  const wide = namesUnder({ ...index, keys: [...index.keys, 'c:/u/*', 'd:/u/*'], sets: [[index.keys.length, index.keys.length + 1]], files: [['F:\\paper\\all.py', 0]], shared: [] }, ['c:/u/.codex']);
  assert.deepEqual([wide.names.filter((each) => each[1].length > 0).map((each) => each[0]), wide.files], [['c:/u/*'], ['f:/paper/all.py']]);
});
