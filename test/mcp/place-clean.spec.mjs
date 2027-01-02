// Plans and removals against real folders and real repositories below a folder of the test's own.
// The register is a small one in memory that keeps the two rules the real one keeps: one live
// record for a location, and a change only from the version it was read at.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keysIn, means } from '../../src/mcp/place-refs.mjs';
import { after, test } from 'node:test';
import { evened, names } from '../../src/mcp/place-check.mjs';
import { startCleaner } from '../../src/mcp/place-clean.mjs';
import { inventory } from '../../src/mcp/place-disk.mjs';
import { committed } from '../../src/mcp/place-git.mjs';
import { localKey } from '../../src/mcp/place-paths.mjs';

const top = realpathSync.native(mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-place-clean-')));
after(async () => { await fs.rm(top, { recursive: true, force: true, maxRetries: 5 }); });
const put = (path, text = 'x', age = 0) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); if (age > 0) { const at = new Date(Date.now() - age * 3_600_000); utimesSync(path, at, at); } return path; };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const key = (path) => localKey(path).key;

let worlds = 0;
/** A register, a cleaner and the facts the checks ask for, each replaceable. */
function world({ policy = {}, ...given } = {}) {
  const records = new Map();
  const vouches = [];
  const base = join(top, `w${(worlds += 1)}`);
  mkdirSync(base, { recursive: true });
  const facts = { processes: [], jobs: [], hard: [], soft: [], fault: undefined, ...given };
  const conflict = (code) => Object.assign(new Error(code), { code });
  const leaning = (at) => vouches.filter((each) => each.state !== 'dropped' && (each.by_key === at || each.by_key.startsWith(`${at}/`)));
  const register = {
    get: async (id) => structuredClone(records.get(id)),
    find: async (at) => structuredClone([...records.values()].find((each) => each.key === at && each.state !== 'removed')),
    add: async (fields) => { if (await register.find(fields.key)) throw conflict('PLACE_TAKEN'); const place = { id: `plc_${String(records.size + 1).padStart(10, '0')}`, version: 1, log: [], ...fields }; records.set(place.id, place); return structuredClone(place); },
    change: async (id, version, action, set, detail) => { const place = records.get(id); if (place.version !== version) throw conflict('VERSION_CONFLICT'); if (set.state === 'cleaning' && leaning(place.key).length > 0) throw conflict('COPY_RELIED_ON'); Object.assign(place, set, { version: version + 1 }); place.log.push({ action, detail }); return structuredClone(place); },
    vouch: async (entry) => {
      if (entry.state === 'planned' && [...records.values()].some((each) => each.state === 'cleaning' && (entry.by_key === each.key || entry.by_key.startsWith(`${each.key}/`) || each.key.startsWith(`${entry.by_key}/`)))) throw conflict('COPY_GOES');
      if (entry.state === 'planned' && vouches.some((each) => each.state !== 'dropped' && each.by_key === entry.for_key)) throw conflict('COPY_RELIED_ON');
      const held = vouches.find((each) => each.for_key === entry.for_key && each.by_key === entry.by_key && each.plan_id === entry.plan_id);
      if (held) Object.assign(held, entry); else vouches.push({ ...entry });
    },
  };
  const compiledPolicy = { protected: [], work_roots: [key(join(base, '_work'))], projects: [{ name: 'P', key: key(join(base, 'project')) }], temp: [], quiet_hours: 24, rules: {}, ...policy };
  const cleaner = startCleaner({
    dir: join(base, 'data'), register, big: () => facts.big ?? { bytes: 1e12, files: 1e9 },
    fault: (at, what) => facts.fault?.(at, what), guarded: () => facts.guarded,
    facts: async (who) => ({
      marked: (at) => (facts.marked ?? []).filter((each) => key(each) === at || key(each).startsWith(`${at}/`) || at.startsWith(`${key(each)}/`)),
      policy: compiledPolicy, places: [...records.values()].filter((each) => each.state !== 'removed').map((each) => structuredClone(each)), caller: who === 'operator' ? 'operator' : who.name,
      answers: (place) => place.owner === who.name,
      processes: async () => { await facts.looking?.(); return facts.processes; }, jobs: async () => facts.jobs,
      references: async () => ({ hard: facts.hard, soft: facts.soft, pending: facts.pending }),
      relied: async (at) => vouches.filter((each) => each.state !== 'dropped' && (each.by_key === at || each.by_key.startsWith(`${at}/`))).map((each) => ({ removed: each.for_key, copy: each.by_key })),
      cloud: async () => ({ same: new Map(), key: 'b2:x', fault: 'not in this test' }),
    }),
  });
  /** A place as `place open` makes one, closed unless said otherwise. */
  const place = async (name, fields = {}) => {
    const root = fields.root ?? join(base, '_work', 'P', name);
    mkdirSync(root, { recursive: true });
    return { root, ...(await register.add({ key: key(root), location: root, owner: 'me', kind: 'work', state: 'closed', created_here: true, ...fields, root })) };
  };
  const me = { name: 'me' };
  const plan = async (given, who = me, extra = {}) => cleaner.plan([{ root: given.root, key: key(given.root), place: given.id === undefined ? undefined : await register.get(given.id), ...extra }], who);
  return { base, records, vouches, facts, register, cleaner, place, plan, me };
}
const verdict = (plan) => plan.targets[0].verdict;
const holds = (plan) => plan.targets[0].checks.filter((check) => !check.ok).map((check) => check.n);
const result = (done) => done.targets[0].result;

test('temporary files and caches of one’s own, ended, go without a question', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'tmp', 'run.log')); put(join(p.root, 'code', '__pycache__', 'a.pyc')); put(join(p.root, 'PLACE.json'), '{}');
  const plan = await w.plan(p);
  assert.equal(verdict(plan), 'auto', JSON.stringify(plan.targets[0].checks));
  assert.equal(result(await w.cleaner.clean(plan.plan_id, w.me)).state, 'removed');
  assert.equal(existsSync(p.root), false);
  assert.equal(w.records.get(p.id).state, 'removed');
  assert.deepEqual(readdirSync(join(w.base, 'data', 'journal')), []);
});

test('a folder that is gone is struck off without a question, but not one in use, a result, or one whose drive is away', async () => {
  const w = world();
  const gone = async (name, fields) => { const place = await w.place(name, fields); rmSync(place.root, { recursive: true }); return place; };
  const before = await gone('before', { owner: undefined, state: 'open', transition: true });
  const first = await w.plan(before);
  assert.deepEqual([verdict(first), holds(first)], ['owner', []]);
  assert.deepEqual(result(await w.cleaner.clean(first.plan_id, w.me)), { state: 'removed', note: 'nothing was there any more' });
  assert.equal(w.records.get(before.id).state, 'removed');
  assert.deepEqual([verdict(await w.plan(await gone('busy', { owner: 'you', state: 'open', session_id: 's9' }))), verdict(await w.plan(await gone('paper', { kind: 'final' })))], ['nobody', 'operator']);
  const letter = [...'zyxwvutsrqponm'].find((each) => !existsSync(`${each}:/`));
  if (process.platform === 'win32' && letter !== undefined) {
    const away = await w.register.add({ key: `${letter}:/work/x`, location: `${letter}:\\work\\x`, root: `${letter}:\\work\\x`, owner: 'me', kind: 'work', state: 'closed' });
    assert.deepEqual([verdict(await w.plan(away)), w.records.get(away.id).state], ['nobody', 'closed']);
  }
});

test('A1: another window’s place, and one still in use, are not removed', async () => {
  const w = world();
  const theirs = await w.place('theirs', { owner: 'them' });
  put(join(theirs.root, 'tmp', 'a'), 'x', 40);
  const first = await w.plan(theirs);
  assert.deepEqual([verdict(first), holds(first)], ['operator', [1]]);
  const stays = result(await w.cleaner.clean(first.plan_id, w.me));
  assert.deepEqual([stays.state, stays.code, existsSync(theirs.root)], ['stays', 'OPERATOR_DECIDES', true]);
  const open = await w.place('open', { state: 'open' });
  put(join(open.root, 'tmp', 'a'));
  const second = await w.plan(open);
  assert.equal(verdict(second), 'nobody');
  assert.equal(result(await w.cleaner.clean(second.plan_id, 'operator')).code, 'HELD', 'not by the operator either: it has to be closed');
  // Somebody else's place inside one's own.
  const mine = await w.place('mine');
  put(join(mine.root, 'tmp', 'a'));
  await w.place('inner', { root: join(mine.root, 'sub', 'x'), owner: 'them', state: 'open' });
  assert.ok(holds(await w.plan(mine)).includes(3));
});

test('A2: an empty lock file, and a fresh write, hold a folder', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'tmp', 'x', '.lock'), '');
  const plan = await w.plan(p);
  assert.deepEqual([verdict(plan), holds(plan)], ['nobody', [3]]);
  const old = join(w.base, 'plain');
  put(join(old, 'a.txt'), 'x', 2);
  const fresh = await w.cleaner.plan([{ root: old, key: key(old) }], 'operator');
  assert.ok(holds(fresh).includes(4) && verdict(fresh) === 'nobody');
  put(join(old, 'a.txt'), 'x', 30);
  const quiet = await w.cleaner.plan([{ root: old, key: key(old) }], 'operator');
  assert.deepEqual(holds(quiet), [1, 7]);
  assert.equal(verdict(quiet), 'operator');
});

test('A3, C7: what finished work reads stays, and an only copy is asked about', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'out', 'gpu_table.csv'), '1,2,3');
  const alone = await w.plan(p);
  assert.deepEqual([verdict(alone), holds(alone)], ['operator', [7]]);
  assert.match(alone.targets[0].checks.find((check) => check.n === 7).note, /gpu_table\.csv/);
  w.facts.hard = ['f:/paper/analysis/build.py'];
  const read = await w.plan(p);
  assert.ok(holds(read).includes(5) && verdict(read) === 'nobody');
  assert.equal(result(await w.cleaner.clean(alone.plan_id, 'operator')).code, 'HELD', 'found again at the moment of the removal');
  assert.ok(existsSync(join(p.root, 'out', 'gpu_table.csv')));
});

test('A4: what came into use after the plan is found when it is carried out', async () => {
  const w = world();
  const p = await w.place('env');
  put(join(p.root, 'tmp', 'python.exe'));
  const plan = await w.plan(p);
  w.facts.processes = [{ pid: 7, name: 'python.exe', text: evened(`"${p.root}\\tmp\\python.exe" -m x`) }];
  const done = result(await w.cleaner.clean(plan.plan_id, w.me));
  assert.deepEqual([done.state, done.code], ['stays', 'HELD']);
  assert.match(done.holds[0], /in use by python\.exe \(7\)/);
  w.facts.processes = [];
  w.facts.jobs = ['job x on hpc'];
  assert.equal(result(await w.cleaner.clean(plan.plan_id, w.me)).code, 'HELD');
  w.facts.jobs = [];
  assert.equal(result(await w.cleaner.clean(plan.plan_id, w.me)).state, 'removed', 'the same plan, once it is free');
});

test('a command line names a folder only when it names that one', () => {
  for (const text of ['x "F:\\W\\A"', 'x F:/w/a/b', '/f/w/a', '--dir=/mnt/f/w/a', "cd 'f:\\\\w\\\\a\\\\'", 'F:\\W\\A.']) assert.ok(names(evened(text), 'f:/w/a'), text);
  for (const text of ['F:\\W\\AB', 'f:/w/a-1', 'f:/w', 'x/f/w/a', 'F:/w/a.b']) assert.ok(!names(evened(text), 'f:/w/a'), text);
});

test('a folder open in a program is not moved, so nothing of it goes', { skip: process.platform !== 'win32' }, async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'tmp', 'one')); put(join(p.root, 'tmp', 'deep', 'two'));
  const plan = await w.plan(p);
  // A shell that stands in it: no command line says so.
  const shell = spawn('cmd.exe', ['/d', '/k', 'echo in'], { cwd: join(p.root, 'tmp', 'deep'), stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise((done) => shell.stdout.once('data', done));
  const done = result(await w.cleaner.clean(plan.plan_id, w.me));
  assert.deepEqual([done.state, done.code], ['stays', 'IN_USE'], JSON.stringify(done));
  assert.ok(existsSync(join(p.root, 'tmp', 'one')) && existsSync(join(p.root, 'tmp', 'deep', 'two')));
  assert.equal(w.records.get(p.id).state, 'closed');
  shell.stdin.end('exit\r\n');
  await new Promise((over) => shell.once('exit', over));
  assert.equal(result(await w.cleaner.clean(plan.plan_id, w.me)).state, 'removed');
});

test('what the operator marked to stay at the console holds the folder around it, for the operator as well, until the mark is gone', async () => {
  const w = world();
  const p = await w.place('a', { kind: 'trial' });
  put(join(p.root, 'sub', 'only.csv'), '12345');
  const before = await w.plan(p, 'operator');
  w.facts.marked = [join(p.root, 'sub')];
  assert.equal(result(await w.cleaner.clean(before.plan_id, 'operator')).state, 'stays', 'marked after the plan was made');
  assert.deepEqual([verdict(await w.plan(p, 'operator')), verdict(await w.plan(p))], ['nobody', 'nobody']);
  assert.ok(existsSync(join(p.root, 'sub', 'only.csv')));
  w.facts.marked = [];
  assert.equal(result(await w.cleaner.clean((await w.plan(p, 'operator')).plan_id, 'operator')).state, 'removed');
});

test('a yes is for what the plan said: a copy that is gone since then makes it a new question, for the operator too', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'out', 'r.csv'), '12345');
  const to = join(w.base, 'results'); put(join(to, 'r.csv'), '12345');
  const plan = await w.plan(p, 'operator', { copies: [{ from: 'out', to }] });
  assert.ok(!holds(plan).includes(7));
  unlinkSync(join(to, 'r.csv'));
  const done = result(await w.cleaner.clean(plan.plan_id, 'operator'));
  assert.deepEqual([done.state, existsSync(join(p.root, 'out', 'r.csv'))], ['stays', true], JSON.stringify(done));
});

test('a copy counts when its content is the same, read on both sides', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'out', 'r.csv'), '12345'); put(join(p.root, 'out', 's.csv'), 'abcde');
  const to = join(w.base, 'results');
  put(join(to, 'r.csv'), '12345'); put(join(to, 's.csv'), 'abcdX');
  const wrong = await w.plan(p, w.me, { copies: [{ from: 'out', to }] });
  assert.deepEqual(holds(wrong), [6, 7], 'same name and size is not enough');
  put(join(to, 's.csv'), 'abcde');
  const right = await w.plan(p, w.me, { copies: [{ from: 'out', to }] });
  assert.equal(verdict(right), 'owner', JSON.stringify(right.targets[0].checks));
  assert.equal(result(await w.cleaner.clean(right.plan_id, w.me)).state, 'removed');
  assert.equal(readFileSync(join(to, 'r.csv'), 'utf8'), '12345');
  // A copy that is the folder itself, or a hard link to the same file, is none.
  const q = await w.place('b');
  put(join(q.root, 'out', 'r.csv'), '12345');
  mkdirSync(join(w.base, 'linked'));
  await fs.link(join(q.root, 'out', 'r.csv'), join(w.base, 'linked', 'r.csv'));
  assert.ok(holds(await w.plan(q, w.me, { copies: [{ from: 'out', to: join(w.base, 'linked') }] })).includes(6));
  assert.ok(holds(await w.plan(q, w.me, { copies: [{ from: 'out', to: join(q.root, 'out') }] })).includes(6));
});

test('two copies are not each other’s reason to go', async () => {
  const w = world();
  const one = await w.place('one');
  const two = await w.place('two');
  put(join(one.root, 'out', 'r.csv'), 'same'); put(join(two.root, 'out', 'r.csv'), 'same');
  const first = await w.plan(one, w.me, { copies: [{ from: 'out', to: join(two.root, 'out') }] });
  const second = await w.plan(two, w.me, { copies: [{ from: 'out', to: join(one.root, 'out') }] });
  const both = await Promise.all([w.cleaner.clean(first.plan_id, w.me), w.cleaner.clean(second.plan_id, w.me)]);
  assert.equal(both.filter((each) => result(each).state === 'removed').length, 1, JSON.stringify(both));
  assert.equal([one, two].filter((each) => existsSync(join(each.root, 'out', 'r.csv'))).length, 1);
  const left = existsSync(one.root) ? one : two;
  assert.ok(holds(await w.plan(left, 'operator')).includes(8), 'nor later, nor by the operator');
});

test('what makes it again has to exist', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'out', 'big.nc'), 'data');
  const nothing = await w.plan(p, w.me, { rebuild: [{ path: 'out', by: join(w.base, 'nowhere.py') }] });
  assert.deepEqual(holds(nothing), [6, 7]);
  assert.deepEqual(holds(await w.plan(p, w.me, { rebuild: [{ path: 'out', by: join(p.root, 'out', 'big.nc') }] })), [6, 7], 'not by something in it');
  const script = put(join(w.base, 'project', 'make.py'));
  const plan = await w.plan(p, w.me, { rebuild: [{ path: 'out', by: script }] });
  assert.equal(verdict(plan), 'owner');
  // What was said of files that went since holds nothing back; of files that are there it does, also beside such a one.
  const gone = { path: 'sub/helper/out/sum.txt', by: 'the card of the helper' };
  const since = await w.plan(p, w.me, { rebuild: [{ path: 'out', by: script }, gone] });
  assert.deepEqual([verdict(since), holds(since)], ['owner', holds(plan)]);
  assert.deepEqual(holds(await w.plan(p, w.me, { rebuild: [gone] })), [7], 'and says nothing of the files that are there');
  assert.deepEqual(holds(await w.plan(p, w.me, { rebuild: [{ path: 'out', by: 'the card of the helper' }, gone] })), [6, 7]);
  assert.deepEqual(holds(await w.plan(p, w.me, { rebuild: [{ path: '', by: 'the card of the helper' }] })), [6, 7]);
  // A folder that is there and empty is no such thing: what was said of it is wrong, and nothing goes, tmp neither.
  const r = await w.place('helper-gone', { created_here: true, state: 'closed' });
  put(join(r.root, 'tmp', 'x.log')); mkdirSync(join(r.root, 'out'));
  for (const path of ['out', './OUT/', 'Out\\']) assert.deepEqual(holds(await w.plan(r, w.me, { rebuild: [{ path, by: 'the card of the helper' }] })), [6], path);
  const last = await w.plan(r, w.me, { rebuild: [gone] });
  assert.equal(result(await w.cleaner.clean(last.plan_id, w.me)).state, 'removed');
  // One that came back after the plan was made stays, with all around it.
  const s = await w.place('helper-back', { created_here: true, state: 'closed' });
  put(join(s.root, 'tmp', 'x.log'));
  const before = await w.plan(s, w.me, { rebuild: [gone] });
  put(join(s.root, 'sub', 'helper', 'out', 'sum.txt'), '5050');
  assert.equal(result(await w.cleaner.clean(before.plan_id, w.me)).state, 'stays');
  assert.ok(existsSync(join(s.root, 'sub', 'helper', 'out', 'sum.txt')) && existsSync(join(s.root, 'tmp', 'x.log')));
  // A result a newer one took the place of is its owner's to let go.
  const next = await w.place('b2', { state: 'open' });
  const q = await w.place('b', { superseded_by: next.id });
  put(join(q.root, 'out', 'old.nc'), 'data');
  assert.equal(verdict(await w.plan(q)), 'owner');
  // Not once the newer one is gone itself, and never what a paper rests on.
  const text = await w.place('b3', { superseded_by: next.id, kind: 'support' });
  put(join(text.root, 'table.csv'), 'data');
  assert.equal(verdict(await w.plan(text)), 'operator');
  await fs.rm(next.root, { recursive: true });
  assert.equal(verdict(await w.plan(q)), 'operator', 'its folder is not there');
  w.records.get(next.id).state = 'removed';
  assert.equal(verdict(await w.plan(q)), 'operator', 'its record says removed');
});

test('a folder that leads back to the original is no second copy', { skip: process.platform !== 'win32' }, async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'out', 'result.nc'), 'the only one');
  const mirror = join(w.base, 'mirror');
  symlinkSync(join(p.root, 'out'), mirror, 'junction');
  const plan = await w.plan(p, w.me, { copies: [{ from: 'out', to: mirror }] });
  assert.equal(verdict(plan), 'nobody');
  assert.equal(result(await w.cleaner.clean(plan.plan_id, 'operator')).state, 'stays');
  assert.ok(plan.targets[0].checks.some((check) => /leads back into the folder itself/.test(check.note)), JSON.stringify(plan.targets[0].checks));
  // One level further down, beside real folders.
  const wide = join(w.base, 'wide'); mkdirSync(wide);
  symlinkSync(join(p.root, 'out'), join(wide, 'out'), 'junction');
  assert.equal(verdict(await w.plan(p, w.me, { copies: [{ from: '', to: wide }] })), 'nobody');
  assert.ok(existsSync(join(p.root, 'out', 'result.nc')));
});

test('a folder behind a link is not removed by that name', { skip: process.platform !== 'win32' }, async () => {
  const w = world({ policy: {} });
  const final = join(w.base, 'Paper', 'Final'); put(join(final, 'tmp', 'fig.png'), 'final');
  const p = await w.place('a');
  symlinkSync(final, join(p.root, 'link'), 'junction');
  const inner = { root: join(p.root, 'link', 'tmp') };
  const plan = await w.plan(inner, 'operator');
  assert.equal(verdict(plan), 'nobody');
  assert.match(plan.targets[0].checks[0].note, /behind a link/);
  assert.equal(result(await w.cleaner.clean(plan.plan_id, 'operator')).state, 'stays');
  assert.equal(readFileSync(join(final, 'tmp', 'fig.png'), 'utf8'), 'final');
});

test('a copy is reserved before the last look: of two that hold the same data one stays', async () => {
  const w = world();
  const a = await w.place('a'); const b = await w.place('b');
  put(join(a.root, 'out', 'result.nc'), 'data'); put(join(b.root, 'tmp', 'result.nc'), 'data');
  const first = await w.plan(a, w.me, { copies: [{ from: 'out', to: join(b.root, 'tmp') }] });
  assert.equal(verdict(first), 'owner');
  const second = await w.plan(b);
  assert.equal(verdict(second), 'auto');
  // While A is looked at for the last time, somebody cleans B.
  let other;
  w.facts.looking = async () => { w.facts.looking = undefined; other = result(await w.cleaner.clean(second.plan_id, w.me)); };
  assert.equal(result(await w.cleaner.clean(first.plan_id, w.me)).state, 'removed');
  assert.equal(other.state, 'stays', JSON.stringify(other));
  assert.equal(readFileSync(join(b.root, 'tmp', 'result.nc'), 'utf8'), 'data');
  // And when B is going already, it is no copy any more.
  const c = await w.place('c'); const d = await w.place('d');
  put(join(c.root, 'out', 'result.nc'), 'data2'); put(join(d.root, 'tmp', 'result.nc'), 'data2');
  const third = await w.plan(c, w.me, { copies: [{ from: 'out', to: join(d.root, 'tmp') }] });
  w.records.get(d.id).state = 'cleaning';
  assert.equal(result(await w.cleaner.clean(third.plan_id, w.me)).code, 'COPY_GOES');
  assert.ok(existsSync(join(c.root, 'out', 'result.nc')));
  assert.ok(!w.vouches.some((each) => each.plan_id === third.plan_id && each.state !== 'dropped'), 'nothing stays reserved for what did not go');
});

test('the copy something went for is settled before the first file goes, also when the service stops there', async () => {
  const w = world();
  const a = await w.place('a');
  put(join(a.root, 'out', 'result.nc'), 'data');
  const copy = join(w.base, 'kept'); put(join(copy, 'result.nc'), 'data');
  const plan = await w.plan(a, w.me, { copies: [{ from: 'out', to: copy }] });
  w.facts.fault = (at) => { if (at === 'deleting') throw Object.assign(new Error('the process was ended'), { killed: true }); };
  await assert.rejects(w.cleaner.clean(plan.plan_id, w.me), /was ended/);
  assert.deepEqual(w.vouches.map((each) => each.state), ['done']);
  w.facts.fault = undefined;
  // Written down as removed already, and the journal is still there: it is settled all the same.
  w.records.get(a.id).state = 'removed'; w.vouches[0].state = 'planned';
  await w.cleaner.resume();
  assert.deepEqual(w.vouches.map((each) => each.state), ['done']);
});

for (const said of ['protected', 'kept']) test(`what was ${said} while a removal was interrupted goes back`, async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'tmp', 'a')); put(join(p.root, 'tmp', 'b'));
  const plan = await w.plan(p);
  w.facts.fault = (at) => { if (at === 'deleting') throw Object.assign(new Error('the process was ended'), { killed: true }); };
  await assert.rejects(w.cleaner.clean(plan.plan_id, w.me), /was ended/);
  w.facts.fault = undefined;
  if (said === 'kept') w.records.get(p.id).state = 'kept'; else w.facts.guarded = 'protected: again';
  assert.ok(!existsSync(join(p.root, 'tmp', 'a')));
  const [held] = await w.cleaner.resume();
  assert.deepEqual([held.state, held.holds[0]], ['stays', said === 'kept' ? 'something else was said of it while it was looked at' : 'protected: again'], JSON.stringify(held));
  assert.ok(existsSync(join(p.root, 'tmp', 'a')) && existsSync(join(p.root, 'tmp', 'b')));
  assert.equal(w.records.get(p.id).state, said === 'kept' ? 'kept' : 'closed');
  assert.deepEqual(await w.cleaner.resume(), []);
});

test('a removal taken up again takes only what was looked at then', async () => {
  for (const how of ['added', 'replaced']) {
    const w = world();
    const p = await w.place('a');
    put(join(p.root, 'tmp', 'a')); put(join(p.root, 'tmp', 'b'));
    const plan = await w.plan(p);
    w.facts.fault = (at) => { if (at === 'deleting') throw Object.assign(new Error('the process was ended'), { killed: true }); };
    await assert.rejects(w.cleaner.clean(plan.plan_id, w.me), /was ended/);
    w.facts.fault = undefined;
    const aside = JSON.parse(readFileSync(join(w.base, 'data', 'journal', `${plan.plan_id}-0.json`), 'utf8')).parts[0].to;
    if (how === 'replaced') { await fs.rename(aside, `${aside}-elsewhere`); mkdirSync(aside); }
    put(join(aside, 'restored.nc'), 'somebody’s');
    const [held] = await w.cleaner.resume();
    assert.deepEqual([held.state, held.code], ['cleaning', 'STRANGE'], JSON.stringify(held));
    assert.equal(readFileSync(join(aside, 'restored.nc'), 'utf8'), 'somebody’s');
    // Moved out again, the rest goes by itself.
    await fs.rename(join(aside, 'restored.nc'), join(w.base, 'restored.nc'));
    if (how === 'replaced') { await fs.rmdir(aside); await fs.rename(`${aside}-elsewhere`, aside); }
    assert.deepEqual((await w.cleaner.resume()).map((each) => each.state), ['removed']);
    assert.ok(!existsSync(aside) && existsSync(join(w.base, 'restored.nc')));
  }
});

test('what was moved aside and cannot go back is not forgotten', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'tmp', 'a'), 'mine');
  const plan = await w.plan(p);
  // Broken off while it was moving, and somebody made the folder anew meanwhile.
  await fs.writeFile(join(w.base, 'data', 'journal', `${plan.plan_id}-0.json`), JSON.stringify({ plan_id: plan.plan_id, index: 0, place_id: p.id, phase: 'moving', parts: [{ from: p.root, to: `${p.root}-aside` }], key: key(p.root), root: p.root, keep: [], copies: [], size: {} }));
  await fs.rename(p.root, `${p.root}-aside`); put(join(p.root, 'new'), 'new');
  w.records.get(p.id).state = 'cleaning';
  const [held] = await w.cleaner.resume();
  assert.equal(held.code, 'NOT_BACK');
  assert.match(held.holds[0], /-aside/);
  await fs.rm(p.root, { recursive: true });
  await w.cleaner.resume();
  assert.equal(readFileSync(join(p.root, 'tmp', 'a'), 'utf8'), 'mine');
});

test('finished results in a folder hold it, whoever asks', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'tmp', 'paper', 'table.csv'), 'the result');
  for (const kind of ['final', 'support']) {
    const inner = await w.place('x', { root: join(p.root, 'tmp', 'paper'), kind, state: 'closed' });
    for (const who of [w.me, 'operator']) {
      const plan = await w.plan(p, who);
      assert.equal(verdict(plan), 'nobody', kind);
      assert.equal(result(await w.cleaner.clean(plan.plan_id, who)).state, 'stays');
    }
    w.records.get(inner.id).state = 'removed';
  }
  assert.ok(existsSync(join(p.root, 'tmp', 'paper', 'table.csv')));
});

test('when the running programs, or the register, cannot be read, nothing goes', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'tmp', 'a'));
  w.facts.processes = [{ pid: 0, name: 'not read', text: '', unknown: true }];
  assert.deepEqual([verdict(await w.plan(p)), holds(await w.plan(p))], ['nobody', [4]]);
});

test('a repository on a branch without a first commit still holds its other branches and its stash', async () => {
  const w = world();
  const p = await w.place('a');
  const away = join(w.base, 'away.git'); git(w.base, 'init', '-q', '--bare', away);
  const code = join(p.root, 'code'); mkdirSync(code);
  git(code, 'init', '-q'); git(code, 'remote', 'add', 'origin', away);
  put(join(code, 'a.py'), '1'); git(code, 'add', '.'); git(code, 'commit', '-qm', 'one'); git(code, 'push', '-q', 'origin', 'main');
  assert.equal(verdict(await w.plan(p)), 'auto', 'all of it is on the remote');
  git(code, 'switch', '-q', '-c', 'mine'); put(join(code, 'a.py'), '2'); git(code, 'commit', '-qam', 'only here');
  git(code, 'switch', '-q', '--orphan', 'empty');
  const plan = await w.plan(p);
  assert.ok(holds(plan).includes(6), JSON.stringify(plan.targets[0].checks));
  assert.equal(verdict(plan), 'nobody');
});

test('C3: a merged, clean worktree goes by itself; its branch stays', async () => {
  const w = world();
  const main = join(w.base, 'repo');
  mkdirSync(main);
  git(main, 'init', '-q');
  put(join(main, 'a.py'), '1'); put(join(main, '.gitignore'), 'data/\n'); put(join(main, 'pytest_cases', 'real.py'), 'kept');
  git(main, 'add', '.'); git(main, 'commit', '-qm', 'one');
  const before = await inventory(join(main, 'pytest_cases'));
  const tree = async (name) => { const root = join(w.base, '_work', 'P', name); mkdirSync(join(root, '..'), { recursive: true }); git(main, 'worktree', 'add', '-q', '-b', name, root); return w.place(name, { root, kind: 'worktree' }); };
  const a = await tree('merged');
  const plan = await w.plan(a);
  assert.equal(verdict(plan), 'auto', JSON.stringify(plan.targets[0].checks));
  assert.equal(result(await w.cleaner.clean(plan.plan_id, w.me)).state, 'removed');
  assert.ok(!existsSync(a.root) && git(main, 'branch', '--list', 'merged') !== '' && !git(main, 'worktree', 'list').includes('merged'));
  // One with files of its own in it goes too, once its owner says so.
  const noted = await tree('merged-own');
  put(join(noted.root, 'notes', 'n.txt'), 'mine');
  // Written to right before it goes: it was not looked at like that, and all of it stays.
  const early = await w.plan(noted);
  let asked = 0;
  const halted = result(await w.cleaner.clean(early.plan_id, 'operator', undefined, () => { asked += 1; if (asked === 1) put(join(noted.root, 'notes', 'n.txt'), 'mine, and more'); return true; }));
  assert.deepEqual([halted.state, readFileSync(join(noted.root, 'notes', 'n.txt'), 'utf8')], ['stays', 'mine, and more'], JSON.stringify(halted));
  // One that git takes no notice of and that was made while the rest was looked at: git would take it along.
  w.facts.fault = (at) => { if (at === 'worktree') put(join(noted.root, 'data', 'new.nc'), 'made just now'); };
  const late = result(await w.cleaner.clean((await w.plan(noted)).plan_id, 'operator'));
  w.facts.fault = undefined;
  assert.deepEqual([late.state, late.code, readFileSync(join(noted.root, 'data', 'new.nc'), 'utf8')], ['stays', 'CHANGED', 'made just now'], JSON.stringify(late));
  assert.ok(late.holds.includes('a part of it was removed before that'), JSON.stringify(late));
  await fs.rm(join(noted.root, 'data'), { recursive: true }); put(join(noted.root, 'notes', 'n.txt'), 'mine');
  // The same where it looks like the one that went, by name, size and time.
  const twin = { at: join(noted.root, 'notes', 'n.txt') }; utimesSync(twin.at, 1_700_000_000, 1_700_000_000);
  const again_ = await w.plan(noted);
  w.facts.fault = (at) => { if (at === 'worktree') { put(twin.at, 'MINE'); utimesSync(twin.at, 1_700_000_000, 1_700_000_000); } };
  const same = result(await w.cleaner.clean(again_.plan_id, 'operator'));
  w.facts.fault = undefined;
  assert.deepEqual([same.state, readFileSync(twin.at, 'utf8')], ['stays', 'MINE'], JSON.stringify(same));
  // Stopped after its first own file went: the record says that a part is gone.
  const journal = join(w.base, 'data', 'journal', 'pln_0000000001-0.json');
  Object.assign(w.records.get(noted.id), { state: 'cleaning' });
  writeFileSync(journal, JSON.stringify({ plan_id: 'pln_0000000001', index: 0, place_id: noted.id, phase: 'moving', begun: true, parts: [], copies: [], keep: [], root: noted.root, key: w.records.get(noted.id).key, size: { files: 1, bytes: 1 } }));
  const [broken] = await w.cleaner.resume();
  assert.deepEqual([broken.state, broken.holds, w.records.get(noted.id).state, existsSync(journal)], ['stays', ['a part of it may be gone already'], 'closed', false]);
  assert.match(JSON.stringify(w.records.get(noted.id).log.at(-1)), /removed in part/);
  const withOwn = await w.plan(noted);
  const went = result(await w.cleaner.clean(withOwn.plan_id, 'operator'));
  assert.deepEqual([went.state, existsSync(noted.root)], ['removed', false], JSON.stringify([went, withOwn.targets[0].checks.filter((check) => !check.ok)]));
  // Commits on a branch that is not merged: safe, but its owner says so.
  const b = await tree('ahead');
  put(join(b.root, 'b.py'), '2'); git(b.root, 'add', '.'); git(b.root, 'commit', '-qm', 'two');
  assert.equal(verdict(await w.plan(b)), 'owner');
  // Changed, new and ignored files are not lost with it.
  put(join(b.root, 'a.py'), 'changed');
  assert.deepEqual([verdict(await w.plan(b)), holds(await w.plan(b))], ['nobody', [6, 7]]);
  git(b.root, 'checkout', '-q', '--', 'a.py');
  put(join(b.root, 'data', 'only.nc'), 'ignored by git, and the only one');
  const ignored = await w.plan(b);
  assert.deepEqual([verdict(ignored), holds(ignored)], ['operator', [7]]);
  await fs.rm(join(b.root, 'data'), { recursive: true });
  // A file git was told not to look at.
  git(b.root, 'update-index', '--assume-unchanged', 'a.py');
  put(join(b.root, 'a.py'), 'hidden change');
  assert.equal(verdict(await w.plan(b)), 'nobody');
  git(b.root, 'update-index', '--no-assume-unchanged', 'a.py'); git(b.root, 'checkout', '-q', '--', 'a.py');
  // A commit on no branch.
  git(b.root, 'checkout', '-q', '--detach'); put(join(b.root, 'c.py'), '3'); git(b.root, 'add', '.'); git(b.root, 'commit', '-qm', 'loose');
  const loose = await w.plan(b);
  assert.match(loose.targets[0].checks.find((check) => check.n === 6).note, /on no branch/);
  git(b.root, 'checkout', '-q', 'ahead');
  const done = await w.plan(b);
  assert.equal(result(await w.cleaner.clean(done.plan_id, w.me)).state, 'removed');
  assert.match(git(main, 'log', 'ahead', '-1', '--format=%s'), /two/);
  assert.equal((await inventory(join(main, 'pytest_cases'))).fingerprint, before.fingerprint, 'a committed pytest_… folder is no cache');
  // A repository without a remote holds its commits alone.
  const own = await w.place('clone');
  git(own.root, 'init', '-q'); put(join(own.root, 'x'), '1'); git(own.root, 'add', '.'); git(own.root, 'commit', '-qm', 'only here');
  assert.ok(holds(await w.plan(own)).includes(6));
  // And one that others' worktrees hang on is not taken from under them.
  git(own.root, 'worktree', 'add', '-q', '-b', 'side', join(w.base, 'side'));
  assert.ok(holds(await w.plan(own)).includes(3));
});

test('a file that is committed as it is needs no backup', async () => {
  const w = world();
  const repo = join(w.base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q'); put(join(repo, '中文.md'), '1'); put(join(repo, 'dir', 'b'), '2'); put(join(repo, '.gitignore'), '*.log\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'one');
  assert.equal((await committed(join(repo, '中文.md'))).commit, git(repo, 'rev-parse', 'HEAD'));
  assert.equal((await committed(join(repo, 'dir'))).path, 'dir');
  put(join(repo, 'dir', 'x.log'), 'ignored');
  assert.equal(await committed(join(repo, 'dir')), undefined);
  put(join(repo, '中文.md'), 'changed');
  assert.equal(await committed(join(repo, '中文.md')), undefined);
  assert.equal(await committed(join(w.base, 'nothing')), undefined);
});

test('10: a plan is for what was there when it was made', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'tmp', 'a'));
  const plan = await w.plan(p);
  put(join(p.root, 'tmp', 'b'), '');
  const done = result(await w.cleaner.clean(plan.plan_id, w.me));
  assert.deepEqual([done.state, done.code], ['stays', 'CHANGED']);
  assert.ok(existsSync(join(p.root, 'tmp', 'a')));
  for (const id of ['', undefined, 'F:\\', '*', p.id, 'pln_../../x', join(p.root)]) await assert.rejects(async () => w.cleaner.clean(id, w.me), /number of a plan/);
  await assert.rejects(async () => w.cleaner.clean('pln_0123456789', w.me), /there is no plan/);
  // A file that comes in while the parts are being moved aside brings all of it back.
  const again = await w.plan(p);
  w.facts.fault = (at) => { if (at === 'moving') put(join(p.root, 'tmp', 'late'), 'late'); };
  const late = result(await w.cleaner.clean(again.plan_id, w.me));
  assert.deepEqual([late.state, late.code], ['stays', 'CHANGED'], JSON.stringify(late));
  assert.equal(readFileSync(join(p.root, 'tmp', 'late'), 'utf8'), 'late');
  assert.ok(existsSync(join(p.root, 'tmp', 'a')));
});

test('a drive, a work area, a project, a pattern and an empty path are never a target', async () => {
  const w = world();
  for (const at of ['f:', 'f:/', '', undefined, 'f:/*', 'f:/a*', key(join(w.base, '_work')), key(join(w.base, 'project')), key(w.base), 'b2:x/y', '../x']) {
    const plan = await w.cleaner.plan([{ root: String(at), key: at }], 'operator');
    assert.equal(plan.targets[0].verdict, 'nobody', String(at));
    assert.equal(result(await w.cleaner.clean(plan.plan_id, 'operator')).state, 'stays', String(at));
  }
  assert.ok(existsSync(join(w.base, '_work')) === false && existsSync(w.base));
});

test('protected: at it, above it, below it, sealed, and by the operator too', async () => {
  const w = world();
  const vault = join(w.base, 'vault');
  put(join(vault, 'deep', 'keys', 'k'), 'k', 50);
  const world2 = world({ policy: { protected: [{ key: key(join(vault, 'deep')), level: 'all', note: 'keys' }] } });
  for (const at of [vault, join(vault, 'deep'), join(vault, 'deep', 'keys')]) {
    const plan = await world2.cleaner.plan([{ root: at, key: key(at) }], 'operator');
    assert.ok(holds(plan).includes(2) && verdict(plan) === 'nobody', at);
  }
  const p = await w.place('a');
  put(join(p.root, 'tmp', '80_SEALED_2020', 'x.nc'));
  assert.deepEqual([verdict(await w.plan(p)), holds(await w.plan(p))], ['nobody', [2]]);
});

test('a removal broken off half-way is finished once, and recorded once', async () => {
  const w = world();
  const main = join(w.base, 'main'); put(join(main, 'precious'), 'p');
  const p = await w.place('a');
  for (let at = 0; at < 40; at += 1) put(join(p.root, 'tmp', `d${at % 5}`, `f${at}`));
  symlinkSync(main, join(p.root, 'tmp', 'link'), 'junction');
  const plan = await w.plan(p);
  w.facts.fault = (at) => { if (at === 'deleting') throw Object.assign(new Error('the process was ended'), { killed: true }); };
  await assert.rejects(w.cleaner.clean(plan.plan_id, w.me), /was ended/);
  assert.equal(w.records.get(p.id).state, 'cleaning');
  assert.deepEqual(readdirSync(join(w.base, 'data', 'journal')).map((name) => name.replace(/^.*\./, '')).sort(), ['json', 'known']);
  w.facts.fault = undefined;
  const done = await w.cleaner.resume();
  assert.deepEqual(done.map((each) => each.state), ['removed']);
  assert.equal(existsSync(p.root), false);
  assert.deepEqual(readdirSync(join(w.base, '_work', 'P')), [], 'nothing moved aside is left');
  assert.deepEqual(w.records.get(p.id).log.map((each) => each.action), ['cleaning', 'removed']);
  assert.deepEqual(await w.cleaner.resume(), []);
  assert.equal(readFileSync(join(main, 'precious'), 'utf8'), 'p');
  // Broken off while it was moving: everything is back, and can be cleaned anew.
  const q = await w.place('b');
  put(join(q.root, 'tmp', 'a'));
  const second = await w.plan(q);
  await fs.writeFile(join(w.base, 'data', 'journal', `${second.plan_id}-0.json`), JSON.stringify({ plan_id: second.plan_id, index: 0, place_id: q.id, phase: 'moving', parts: [{ from: q.root, to: `${q.root}-aside` }], key: key(q.root), root: q.root, keep: [], copies: [], size: {} }));
  await fs.rename(q.root, `${q.root}-aside`);
  w.records.get(q.id).state = 'cleaning';
  await w.cleaner.resume();
  assert.ok(existsSync(join(q.root, 'tmp', 'a')));
  assert.equal(w.records.get(q.id).state, 'closed');
  assert.equal(result(await w.cleaner.clean(second.plan_id, w.me)).state, 'removed');
});

test('a worktree goes whole or stays whole: what is to stay in it is moved out first', async () => {
  const w = world();
  const main = join(w.base, 'repo'); mkdirSync(main);
  git(main, 'init', '-q'); put(join(main, 'a.py'), '1'); put(join(main, '.gitignore'), '*.nc\n'); git(main, 'add', '.'); git(main, 'commit', '-qm', 'one');
  const p = await w.place('a');
  git(main, 'worktree', 'add', '-q', '--detach', join(p.root, 'code'));
  put(join(p.root, 'code', 'result.nc'), 'only here'); put(join(p.root, 'tmp', 'log'));
  const plan = await w.plan(p, w.me, { keep: ['code/result.nc'] });
  assert.equal(verdict(plan), 'nobody');
  assert.ok(plan.targets[0].checks.some((check) => /lies in a worktree, which goes whole/.test(check.note)));
  assert.equal(result(await w.cleaner.clean(plan.plan_id, w.me)).state, 'stays');
  assert.ok(existsSync(join(p.root, 'code', 'result.nc')));
  const whole = await w.plan(p, w.me, { keep: ['code'] });
  assert.equal(result(await w.cleaner.clean(whole.plan_id, w.me)).state, 'kept');
  assert.ok(existsSync(join(p.root, 'code', 'result.nc')) && !existsSync(join(p.root, 'tmp')));
  assert.match(git(main, 'worktree', 'list'), /code/);
});

test('of two that clean the same folder at the same time one succeeds', async () => {
  const w = world();
  const p = await w.place('a');
  for (let at = 0; at < 200; at += 1) put(join(p.root, 'tmp', `f${at}`));
  const [one, two] = [await w.plan(p), await w.plan(p)];
  const both = await Promise.all([w.cleaner.clean(one.plan_id, w.me), w.cleaner.clean(two.plan_id, w.me)]);
  const states = both.map((each) => result(each).state).sort();
  assert.equal(w.records.get(p.id).log.filter((each) => each.action === 'removed').length, 1, JSON.stringify(both));
  assert.deepEqual(states, ['removed', 'stays']);
  assert.equal(existsSync(p.root), false);
});

test('what stays is not touched, the rest goes', async () => {
  const w = world();
  const p = await w.place('a');
  put(join(p.root, 'out', 'final.csv'), 'final'); put(join(p.root, 'tmp', 'a')); put(join(p.root, 'code', '__pycache__', 'x'));
  const plan = await w.plan(p, w.me, { keep: ['out/final.csv'] });
  assert.equal(verdict(plan), 'auto', JSON.stringify(plan.targets[0].checks));
  const done = result(await w.cleaner.clean(plan.plan_id, w.me));
  assert.deepEqual([done.state, done.stays], ['kept', ['out/final.csv']]);
  assert.deepEqual([readFileSync(join(p.root, 'out', 'final.csv'), 'utf8'), readdirSync(p.root)], ['final', ['out']]);
});

test('C6: the cleaner leaves nothing of its own: no moved-aside folder, no journal, and its lists go in time', async () => {
  const w = world();
  w.facts.big = { bytes: 1, files: 1 };
  for (const name of ['one', 'two']) {
    const p = await w.place(name);
    put(join(p.root, 'tmp', 'big.bin'), 'x'.repeat(5000)); put(join(p.root, 'code', '__pycache__', 'a.pyc'));
    assert.equal(result(await w.cleaner.clean((await w.plan(p)).plan_id, w.me)).state, 'removed');
  }
  assert.deepEqual(readdirSync(join(w.base, '_work', 'P')), []);
  const own = () => readdirSync(join(w.base, 'data'), { recursive: true, withFileTypes: true }).filter((each) => each.isFile());
  assert.ok(own().length >= 4, 'two plans, each with its lists');
  w.cleaner.sweep();
  assert.ok(own().length >= 4, 'they can be read for a while');
  for (const file of own()) { const at = new Date(Date.now() - 400 * 86_400_000); utimesSync(join(file.parentPath, file.name), at, at); }
  w.cleaner.sweep();
  assert.deepEqual(own().map((each) => each.name), []);
});

test('A8, 3.7: a large folder has a list of every file and one page for people', async () => {
  const w = world({ big: { bytes: 1e12, files: 20 } });
  const p = await w.place('a');
  for (let at = 0; at < 30; at += 1) put(join(p.root, 'tmp', `f, ${at}`));
  put(join(p.root, 'out', 'r.csv'), 'only');
  const plan = await w.plan(p);
  const rows = readFileSync(plan.list, 'utf8').trimEnd().split('\n');
  assert.equal(rows.length, 1 + 31 + 1);
  assert.match(rows[0], /^\uFEFFpath,bytes,files,last_write,class,copy_and_check,named_by,decision,reason$/);
  const page = readFileSync(plan.page, 'utf8');
  assert.ok(page.split('\n').length < 15 && /只此一份/.test(page) && /out/.test(page));
  assert.ok(!plan.list.startsWith(p.root));
});

test('B: finished results are the operator’s to remove, and a kept place is', async () => {
  const w = world();
  const p = await w.place('paper', { kind: 'final' });
  put(join(p.root, 'fig.pdf'));
  assert.ok(['operator', 'nobody'].includes(verdict(await w.plan(p))));
  const k = await w.place('kept', { state: 'kept' });
  put(join(k.root, 'tmp', 'a'));
  assert.equal(verdict(await w.plan(k)), 'operator');
});

test('check 5: a name that was cut, crowded out or ends in running text still counts as named', () => {
  const hit = (text, key) => keysIn(text).some((each) => means(each, key));
  const deep = 'F:/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o.csv';
  assert.ok(hit(`read("${deep}")`, 'f:/a/b/c/d/e/f/g/h/i/j/k/l/m/n'));
  assert.ok(!hit(`read("${deep}")`, 'f:/a/b/x'));
  assert.ok(hit('见 F:\\工作\\数据，然后', 'f:/工作/数据'));
  assert.ok(hit('open("F:/My data/x/y.csv")', 'f:/my data/x'));
  assert.ok(!hit('open("F:/My")', 'f:/myself'));
  const many = Array.from({ length: 3000 }, (_, n) => `F:/work/run/d${n % 50}/s${n}/file.csv`).join('\n');
  assert.ok(hit(many, 'f:/work/run/d49/s2999'));
  assert.ok(keysIn(many).length <= 400);
});
