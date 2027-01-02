// When AGORA does heavy work of its own: one piece at a time, later on a full computer, and never not at all.
import assert from 'node:assert/strict';
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { turnLog } from '../../src/mcp/log-file.mjs';
import { KINDS, levelsOf, noPace, startPace } from '../../src/mcp/pace.mjs';

const GB = 1024 ** 3;
const MINUTE = 60_000;
const calm = { cpu: 20, free: 30 * GB, total: 64 * GB };
function made(first = calm, limits = {}) {
  const at = { now: 1_800_000_000_000, is: first };
  const pace = startPace({ everyMs: 0, now: () => at.now, look: () => at.is, limits: () => limits });
  /** Lets time pass, looked at every ten seconds as in the service. */
  const pass = (ms, is = at.is) => { at.is = is; for (let left = ms; left > 0; left -= 10_000) { at.now += Math.min(10_000, left); pace.sample(); } };
  return { pace, pass, at };
}
const held = () => { let over; const done = new Promise((go) => { over = go; }); return { work: () => done, over }; };
const soon = () => new Promise((done) => { setImmediate(done); });

test('how full it is: by the processor and by the free memory, and by what the operator set', () => {
  assert.deepEqual(levelsOf(calm), { cpu: 0, memory: 0 });
  assert.deepEqual([69, 70, 85, 95].map((cpu) => levelsOf({ ...calm, cpu }).cpu), [0, 1, 2, 3]);
  assert.deepEqual([13, 11, 7, 3].map((free) => levelsOf({ ...calm, free: free * GB }).memory), [0, 1, 2, 3]);
  assert.equal(levelsOf({ ...calm, cpu: 88 }, { full_cpu: 97 }).cpu, 1);
  // Much is free, and yet little is left that programs may ask for.
  assert.deepEqual([50, 10, 7, 3].map((left) => levelsOf({ ...calm, promised_free: left, promised_total: 100 }).memory), [0, 1, 2, 3]);
  const empty = startPace({ everyMs: 0, look: () => ({ ...calm }) });
  empty.note({ promised_free: 50, promised_total: 100 }); empty.sample();
  assert.equal(empty.level().memory, 0);
  // Nothing at all is left: the worst of it counts as well.
  empty.note({ promised_free: 0, promised_total: 100 }); empty.sample();
  assert.equal(empty.level().memory, 3);
  empty.stop();
  assert.equal(levelsOf({ ...calm, free: 18 * GB }, { full_free_gb: 20 }).memory, 0, 'never more than a part of what is built in');
  assert.equal(levelsOf({ cpu: 0, free: 4 * GB, total: 16 * GB }).memory, 0, 'a small computer is not full all the time');
});

test('fuller counts at once, emptier after half a minute; a short burst of the processor is no full computer', () => {
  const { pace, pass } = made();
  pass(30_000);
  pass(10_000, { ...calm, cpu: 100 });
  assert.equal(pace.view().level, 'free', 'the mean of half a minute');
  pass(40_000);
  assert.deepEqual([pace.view().level, pace.view().why], ['limit', 'cpu']);
  pass(10_000, { ...calm, free: 5 * GB, cpu: 20 });
  assert.equal(pace.view().why, 'cpu');
  pass(60_000);
  assert.deepEqual([pace.view().level, pace.view().why], ['full', 'memory']);
  pass(10_000, calm);
  assert.equal(pace.view().level, 'full');
  pass(40_000);
  assert.equal(pace.view().level, 'free');
});

test('one heavy piece at a time, the one that waits longest first; what somebody waits for goes beside it', async () => {
  const { pace, pass } = made();
  const one = held();
  const first = pace.begin('survey', 'upkeep', one.work);
  assert.ok(first instanceof Promise);
  assert.equal(pace.begin('survey', 'upkeep', () => assert.fail('it is under way')), undefined);
  const order = [];
  const old = held();
  const later = (name, work = async () => undefined) => pace.begin(name, 'upkeep', () => { order.push(name); return work(); });
  assert.equal(later('old', old.work), undefined);
  pass(MINUTE);
  assert.equal(later('follow'), undefined);
  const asked = [];
  await pace.run('count', 'asked', async () => { asked.push('count'); });
  assert.deepEqual(asked, ['count']);
  one.over();
  await first;
  // The one that waited longest began by itself, and only that one.
  assert.deepEqual([order, pace.view().running.map((each) => each.name)], [['old'], ['old']]);
  old.over();
  await soon();
  assert.deepEqual(order, ['old', 'follow']);
  // What does not ask again needs it no longer, and is in nobody's way.
  const two = held();
  const second = pace.begin('a', 'upkeep', two.work);
  pace.begin('gone', 'upkeep', () => assert.fail('never'));
  pass(4 * MINUTE);
  two.over();
  await second;
  assert.equal(await pace.begin('b', 'upkeep', async () => 'b'), 'b');
  assert.deepEqual(pace.view().waiting, []);
});

test('each has its turn, however often what goes first asks again; and two never have one place', async () => {
  const { pace, pass } = made();
  const ran = [];
  const open = [];
  const work = (name) => () => { ran.push(name); const one = held(); open.push(one.over); return one.work(); };
  // Every round: what goes before the rest asks first, and is at work while the others ask.
  for (let round = 0; round < 12; round += 1) {
    for (const [name, kind] of [['results', 'due'], ['sizes', 'upkeep'], ['survey', 'upkeep'], ['follow', 'upkeep']]) pace.begin(name, kind, work(name));
    assert.ok(pace.view().running.length <= 1);
    open.splice(0).forEach((over) => over());
    await soon();
    assert.ok(pace.view().running.length <= 1, 'the next took the place at once');
    pass(MINUTE);
  }
  for (const name of ['results', 'sizes', 'survey', 'follow']) assert.ok(ran.filter((each) => each === name).length >= 2, `${name}: ${ran.join()}`);
  // Two that wait for the same place, let go at the same moment.
  const other = made({ ...calm, cpu: 90 });
  const both = [held(), held()];
  const at = [];
  const runs = both.map((one, n) => other.pace.run(`w${n}`, 'upkeep', () => { at.push(n); return one.work(); }));
  other.pass(2 * MINUTE, calm);
  await soon();
  assert.deepEqual([at, other.pace.view().running.length], [[0], 1]);
  both[0].over(); await runs[0]; await soon();
  assert.deepEqual(at, [0, 1]);
  both[1].over(); await runs[1];
  // One that fails when it begins by itself is said, and ends nothing.
  const said = [];
  const third = startPace({ everyMs: 0, look: () => calm, say: (line) => said.push(line) });
  const one = held();
  void third.begin('a', 'upkeep', one.work);
  third.begin('b', 'upkeep', async () => { throw new Error('no room on the disk'); });
  one.over(); await soon(); await soon();
  assert.deepEqual([said.length, /b: no room on the disk/.test(said[0]), third.view().running], [1, true, []]);
});

test('on a full computer it is put off, and never for ever: longer when memory is short', async () => {
  for (const [is, wait] of [[{ ...calm, cpu: 90 }, KINDS.upkeep.cpu], [{ ...calm, free: 6 * GB }, KINDS.upkeep.memory]]) {
    const { pace, pass } = made(is);
    let done = 0;
    const work = async () => { done += 1; };
    assert.equal(pace.begin('survey', 'upkeep', work), undefined);
    assert.equal(pace.view().waiting[0].for, 'computer');
    for (let gone = 0; gone < wait - 2 * MINUTE; gone += MINUTE) { pass(MINUTE); await pace.begin('survey', 'upkeep', work); }
    assert.equal(done, 0);
    for (let gone = 0; gone < 3 * MINUTE; gone += MINUTE) { pass(MINUTE); await pace.begin('survey', 'upkeep', work); }
    assert.equal(done, 1, 'once it has waited as long as it may');
  }
  // What somebody asked for goes on while it is full, and waits a few minutes at the limit.
  const { pace, pass } = made({ ...calm, cpu: 90 });
  let count = 0;
  await pace.run('count', 'asked', async () => { count += 1; });
  assert.equal(count, 1);
  pass(MINUTE, { ...calm, cpu: 100 });
  const later = pace.run('count', 'asked', async () => { count += 1; });
  await soon();
  assert.equal(count, 1);
  pass(70_000);
  await later;
  assert.equal(count, 2);
});

test('what was put off goes at once when somebody waits for it, and what has its time goes before the rest', async () => {
  const { pace, pass } = made({ ...calm, cpu: 90 });
  const order = [];
  const names = pace.run('names', 'upkeep', async () => { order.push('names'); });
  await soon();
  assert.deepEqual(order, []);
  pace.raise('names', 'asked');
  await names;
  assert.deepEqual(order, ['names']);
  const late = [pace.run('sizes', 'upkeep', async () => { order.push('sizes'); }), pace.run('results', 'due', async () => { order.push('results'); })];
  pass(MINUTE, calm);
  await Promise.all(late);
  assert.deepEqual(order, ['names', 'results', 'sizes']);
});

test('what comes back each round does not take the place of what somebody waits for under the same name', { timeout: 10_000 }, async () => {
  const { pace, pass } = made({ ...calm, cpu: 90 });
  const order = [];
  const asked = pace.run('follow', 'upkeep', async () => { order.push('asked'); return 'an answer'; });
  await soon();
  assert.equal(pace.begin('follow', 'upkeep', async () => { order.push('round'); }), undefined);
  pass(MINUTE, calm);
  assert.equal(await asked, 'an answer');
  assert.deepEqual(order, ['asked']);
});

test('a conversation started by its command line waits two minutes at the limit, a quarter of an hour without memory', () => {
  const { pace, pass } = made();
  assert.equal(pace.patience(), 0);
  pass(MINUTE, { ...calm, cpu: 100 });
  assert.equal(pace.patience(), 120);
  pass(10_000, { ...calm, free: 2 * GB });
  assert.equal(pace.patience(), 900);
});

test('one that fails gives its turn on, and a stop lets nobody wait', async () => {
  const { pace } = made();
  await assert.rejects(pace.begin('a', 'upkeep', async () => { throw new Error('no'); }), /no/);
  assert.equal(await pace.begin('b', 'upkeep', async () => 'b'), 'b');
  const one = held();
  void pace.run('c', 'upkeep', one.work);
  const waits = pace.run('d', 'upkeep', async () => 'd');
  pace.stop();
  await assert.rejects(waits, /stopping/);
  one.over();
  assert.equal(await noPace.run('x', 'upkeep', async () => 1), 1);
});

test('the log of the service is begun anew at a start when it is large, also while the one before still writes', () => {
  const base = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-log-'));
  const file = join(base, 'service.log');
  assert.equal(turnLog(file, 10), file);
  writeFileSync(file, 'short');
  turnLog(file, 10);
  assert.equal(readFileSync(file, 'utf8'), 'short');
  const held = openSync(file, 'a');
  writeSync(held, ' and then long');
  turnLog(file, 10);
  writeSync(held, '!');
  closeSync(held);
  appendFileSync(file, 'new');
  assert.deepEqual([readFileSync(file, 'utf8'), readFileSync(`${file}.1`, 'utf8')], ['new', 'short and then long!']);
  rmSync(base, { recursive: true, force: true });
});
