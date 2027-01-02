// What the sessions' programs take of the computer: which belong together, which is heavy or left
// behind, what is done about it by itself, and what only the operator or its owner does.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { availableParallelism, constants, setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { policyOf } from '../../src/mcp/place-policy.mjs';
import { grouped, judged, startPrograms, watchPrograms } from '../../src/mcp/programs.mjs';

const base = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-programs-'));
after(() => rmSync(base, { recursive: true, force: true }));
const GB = 1024 ** 3;
const session = 'aaaa1111-talk';
const one = (pid, parent, name, more = {}) => ({ pid, parent, start: pid * 10, name, cpu: 0, cpu_ms: 100, memory: 50e6, moved: 0, gpu: 0, gpu_memory: 0, ...more });
const ai = (more = {}) => ({ app: 'claude', role: 'session', session, pid: 10, self: false, ...more });
/** Claude with a helper of its own and a command line that runs a fit; a program whose conversation is over; the operator's game. */
const scene = ({ fit = {}, left = {}, extra = [] } = {}) => [
  one(10, 1, 'claude.exe', { ai: ai({ self: true }) }), one(11, 10, 'node.exe', { does: 'index.js', ai: ai() }),
  one(20, 10, 'bash.exe', { ai: ai() }), one(21, 20, 'python.exe', { does: 'fit.py', cwd: 'F:\\work\\a', ai: ai(), ...fit }), one(22, 20, 'conhost.exe', { ai: ai() }),
  one(30, 0, 'python.exe', { does: 'old.py', cwd: 'F:\\work\\b', memory: 2e9, ai: ai({ role: 'gone', session: 'bbbb2222-over', pid: 0 }), ...left }), one(40, 2, 'game.exe', { cpu: 3, window: true }), ...extra,
];
const limits = policyOf({}).programs;

describe('the programs of the sessions', () => {
  it('belong together by what started them, and a helper is told from a command', () => {
    const { groups, others } = grouped(scene());
    assert.deepEqual(groups.map((each) => [each.id, each.does, each.members, each.helper, each.gone]), [['11:110', 'index.js', 1, true, false], ['20:200', 'fit.py', 3, false, false], ['30:300', 'old.py', 1, false, true]]);
    assert.deepEqual(others.map((each) => each.name), ['game.exe']);
    // Started apart from a conversation that still runs: nobody left it behind.
    assert.equal(grouped(scene({ left: { ai: ai({ role: 'gone', pid: 0 }) } })).groups[2].gone, false);
    // The desktop application starts a conversation without saying which: what it started says it.
    const unsaid = scene({ left: { ai: ai({ role: 'gone', pid: 0 }) } });
    unsaid[0].ai.session = '';
    assert.equal(grouped(unsaid).groups[2].gone, false);
    // Two graphics cards half at work are not one at its limit.
    const cards = scene({ fit: { gpu: 40, gpu_on: '0:3d' }, extra: [one(23, 20, 'node.exe', { gpu: 40, gpu_on: '1:3d', ai: ai() }), one(24, 20, 'node.exe', { gpu: 15, gpu_on: '0:3d', ai: ai() })] });
    assert.equal(grouped(cards).groups[1].gpu, 55);
  });
  it('are heavy only after some minutes, sooner on a computer that is full', () => {
    const [, fit, old] = grouped(scene()).groups;
    const computer = { cpu: 50, memory: { total: 64 * GB } };
    const say = (group, more) => judged(group, { computer, use: { cpu: 0, gpu: 0 }, span: 30, still: 0, ...more }, limits).state;
    assert.equal(say(fit, { use: { cpu: 60, gpu: 0 }, span: 2 }), 'works');
    assert.equal(say(fit, { use: { cpu: 60, gpu: 0 } }), 'heavy');
    assert.equal(say(fit, { use: { cpu: 0, gpu: 90 } }), 'heavy');
    assert.equal(say(fit, { use: { cpu: 15, gpu: 0 } }), 'works');
    assert.equal(say(fit, { use: { cpu: 15, gpu: 0 }, computer: { ...computer, cpu: 97 } }), 'heavy');
    assert.equal(say({ ...fit, memory: 30 * GB }, {}), 'heavy');
    assert.equal(say(fit, { still: 500 }), 'idle');
    assert.deepEqual(judged(old, { computer, use: { cpu: 0, gpu: 0 }, span: 30, still: 500 }, limits), { state: 'left', sure: true });
    for (const doubt of [{ listens: [8080] }, { called: true }, { window: true }, { waits: true }, { scripted: false }, { heard: true }, { memory: 90e6 }]) assert.equal(judged({ ...old, ...doubt }, { computer, use: { cpu: 0, gpu: 0 }, span: 30, still: 500 }, limits).sure, false, JSON.stringify(doubt));
    assert.equal(judged(old, { computer: { ...computer, ports_known: false }, use: { cpu: 0, gpu: 0 }, span: 30, still: 500 }, limits).sure, false, 'who is called could not be read');
    // A part of the application is never heavy by itself: what it takes is only shown.
    assert.deepEqual(judged({ ...fit, helper: true }, { computer, use: { cpu: 80, gpu: 0 }, span: 30, still: 0 }, limits), { state: 'helper', why: 'cpu' });
    assert.equal(judged({ ...old, gone: false, helper: true }, { computer, use: { cpu: 0, gpu: 0 }, span: 30, still: 9999 }, limits).state, 'helper');
  });
});

describe('the watch over them', () => {
  let now = Date.parse('2027-01-01T08:00:00Z');
  const known = { policy: true };
  function begin(programs, policy = {}, again = undefined, refuses = false) {
    let seen = programs;
    let lookedAt;
    const orders = [];
    const told = [];
    const places = { policy: () => policyOf({ programs: policy }), known_policy: () => known.policy, readPolicy: async () => undefined, places: () => [], core: async (what, { client_session: of }) => (of === session ? { window: 'desk', session_id: 'ses_1', window_id: 'win_1', seen_at: new Date(now).toISOString() } : {}) };
    const run = async (args) => {
      // A second look within the same minute sees `again`.
      if (args[1] === '--ms' && again !== undefined && lookedAt === now) seen = again;
      if (args[1] === '--ms') lookedAt = now;
      if (args[1] === '--ms') return { at: 'x', cores: 8, cpu: 40, memory: { total: 64 * GB, free: 30 * GB }, gpu: { percent: 5, used: 1, total: 2 }, programs: seen };
      orders.push(args.slice(1));
      if (args[1] === '--end' && refuses) return { error: { code: 'NOT_ALLOWED', message: 'another program came in since' } };
      if (args[1] === '--end') { const pid = Number(args[2].split(':')[0]); if (!seen.some((each) => each.pid === pid)) return { error: { code: 'NOT_THERE', message: 'gone' } }; seen = seen.filter((each) => each.pid !== pid && each.parent !== pid); }
      return { done: 1, left: [] };
    };
    const watch = startPrograms({ dataDir: mkdtempSync(join(base, 'watch-')), run, places, spare: () => [77], now: () => now, tell: async (owner, text) => { told.push([owner.window, text]); return true; } });
    return { watch, orders, told, set: (next) => { seen = next; } };
  }
  const pass = async (watch, minutes, each = 1) => { for (let at = 0; at < minutes; at += each) { await watch.round(); now += each * 60_000; } };

  it('lets a heavy one give way once, and tells its window once that the cloud is the place for it', async () => {
    const { watch, orders, told } = begin(scene({ fit: { cpu: 70 } }));
    await pass(watch, 5);
    assert.deepEqual(orders, []);
    await pass(watch, 15);
    assert.deepEqual(orders, [['--ease', '20:200', '--spare', '77']]);
    assert.equal(told.length, 1);
    assert.match(told[0][1], /fit\.py in F:\\work\\a of yours has taken 70 % of the processor.*compute_exec/);
    assert.equal(watch.view().groups[0].state, 'heavy');
  });
  it('ends what was left behind and did nothing for hours, and nothing in doubt', async () => {
    const { watch, orders } = begin(scene({ extra: [one(50, 0, 'node.exe', { does: 'serve.mjs', listens: [18765], ai: ai({ role: 'gone', session: 'cccc3333-over', pid: 0 }) })] }));
    await pass(watch, 110, 5);
    assert.deepEqual(orders, []);
    await pass(watch, 30, 5);
    assert.deepEqual(orders.map((each) => each.slice(0, 2)), [['--end', '30:300']]);
    // By itself it ends what it looked at, and nothing that came in since.
    const only = orders[0].flatMap((each, at) => (orders[0][at - 1] === '--only' ? [each] : []));
    assert.ok(only.includes('30:300') && only.length >= 1, orders[0].join(' '));
    assert.equal(watch.view().groups.find((each) => each.does === 'serve.mjs').state, 'left');
    assert.equal(watch.view().log[0].what, 'ended');
    assert.equal(watch.view().log[0].by, 'AGORA');
  });
  it('tells of one that has too many processes to be ended by itself', async () => {
    const many = Array.from({ length: 300 }, (_, n) => one(1000 + n, 30, 'python.exe', { ai: ai({ role: 'gone', session: 'bbbb2222-over', pid: 0 }) }));
    const { watch, orders } = begin(scene({ extra: many }));
    await pass(watch, 300, 10);
    assert.deepEqual(orders.filter((each) => each[0] === '--end'), []);
    assert.ok(watch.view().groups.some((each) => each.id === '30:300'));
  });
  it('leaves one alone from then on when the core found another program in it', async () => {
    const { watch, orders } = begin(scene(), {}, undefined, true);
    await pass(watch, 300, 5);
    assert.equal(orders.filter((each) => each[0] === '--end').length, 1, 'asked once, not every minute');
    assert.equal(watch.view().log[0].what, 'stays');
    assert.match(watch.view().log[0].why, /another program came in/);
  });
  it('leaves alone what holds little, what may be somebody’s program, and everything while the settings are unread', async () => {
    for (const left of [{ memory: 60e6 }, { name: 'AutoHotkey64.exe', does: undefined }]) {
      const { watch, orders } = begin(scene({ left }));
      await pass(watch, 300, 10);
      assert.deepEqual(orders, [], JSON.stringify(left));
      assert.equal(watch.view().groups.find((each) => each.id === '30:300').state, 'left');
    }
    known.policy = false;
    const { watch, orders } = begin(scene());
    await pass(watch, 300, 10);
    known.policy = true;
    assert.deepEqual(orders, []);
  });
  it('looks again right before it ends one', async () => {
    // It begins to work, or to do something new, between the look that found it idle and the order.
    for (const again of [scene({ left: { cpu_ms: 90_000 } }), scene({ extra: [one(31, 30, 'python.exe', { ai: ai({ role: 'gone', session: 'bbbb2222-over', pid: 0 }) })] })]) {
      const { watch, orders } = begin(scene(), {}, again);
      await pass(watch, 125, 5);
      assert.deepEqual(orders, []);
    }
  });
  it('does not take the hours the computer slept for idleness', async () => {
    const { watch, orders } = begin(scene());
    await pass(watch, 100, 5);
    now += 9 * 3_600_000;
    await pass(watch, 15, 5);
    assert.deepEqual(orders, []);
    assert.equal(watch.view().groups.find((each) => each.does === 'old.py').state, 'works');
    await pass(watch, 15, 5);
    assert.equal(orders.length, 1);
  });
  it('takes any work for work, however little', async () => {
    const { watch, orders, set } = begin(scene());
    for (let at = 0; at < 200; at += 5) { set(scene({ left: { moved: at * 20_000 } })); await watch.round(); now += 5 * 60_000; }
    assert.deepEqual(orders, []);
  });
  it('only tells where the operator wants that, and leaves alone what they said to', async () => {
    const quiet = begin(scene({ fit: { memory: 1e9 } }), { idle: 'tell' });
    await pass(quiet.watch, 200, 10);
    assert.deepEqual(quiet.orders, []);
    assert.deepEqual(quiet.told.map(([window, text]) => [window, /has done nothing for/.test(text)]), [['desk', true]]);
    // One that holds next to nothing is on the page, and costs no window a message.
    const small = begin(scene(), { idle: 'tell' });
    await pass(small.watch, 200, 10);
    assert.deepEqual([small.told, small.watch.view().groups.find((each) => each.id === '20:200').state], [[], 'idle']);
    const spared = begin(scene());
    await spared.watch.look();
    spared.watch.act({ act: 'keep', ids: ['30:300'] });
    await pass(spared.watch, 200, 10);
    assert.deepEqual(spared.orders, []);
  });
  it('the operator ends those of the sessions, and others are only asked to close', async () => {
    const { watch, orders } = begin(scene());
    await watch.look();
    assert.throws(() => watch.act({ act: 'end', ids: ['40:400'] }), (error) => error.code === 'NOT_ALLOWED');
    assert.throws(() => watch.act({ act: 'burn', ids: ['30:300'] }), (error) => error.code === 'INVALID_ARGUMENT');
    assert.equal(watch.act({ act: 'end', ids: ['30:300', '20:200'] }).acting.total, 2);
    await watch.settled();
    assert.deepEqual(watch.view().acting.results.map((each) => each.state), ['ended', 'ended']);
    watch.act({ act: 'close', ids: ['40:400'] });
    await watch.settled();
    assert.ok(orders.at(-1).includes('--gentle'));
  });
  it('a session ends its own and no other’s; a scheduler ends any of the sessions’', async () => {
    const { watch } = begin(scene());
    const who = { session_id: 'ses_1', label: 'Claude', window: 'desk', window_id: 'win_1', conversation: session };
    // Called the same, and still another: by name or by what it says of itself nobody owns anything.
    await watch.look();
    await assert.rejects(watch.use({ end: '20:200' }, { ...who, session_id: 'ses_2', window_id: 'win_2' }), (error) => error.code === 'NOT_YOURS');
    await assert.rejects(watch.use({ end: '20:200' }, { ...who, window_id: 'win_2' }), (error) => error.code === 'NOT_YOURS');
    // A part of the application is not ended by a session, and what the operator keeps is kept.
    await assert.rejects(watch.use({ end: '11:110' }, who), (error) => error.code === 'NOT_ALLOWED');
    watch.act({ act: 'keep', ids: ['20:200'] });
    await assert.rejects(watch.use({ end: '20:200' }, who), (error) => error.code === 'KEPT');
    watch.act({ act: 'unkeep', ids: ['20:200'] });
    const mine = await watch.use({}, who);
    assert.deepEqual(mine.programs.map((each) => each.id), ['20:200']);
    assert.ok(mine.computer.free_memory_gb > 0);
    await assert.rejects(watch.use({ end: '30:300' }, who), (error) => error.code === 'NOT_YOURS');
    await assert.rejects(watch.use({ end: '40:400' }, who, true), (error) => error.code === 'NOT_THERE');
    assert.equal((await watch.use({ end: '20:200' }, who)).state, 'ended');
    assert.equal((await watch.use({ end: '30:300' }, who, true)).state, 'ended');
  });
});

describe('a computer that is busy', () => {
  let now = Date.parse('2027-01-01T08:00:00Z');
  function busy(programs, { policy = {}, cpu = 90, level = 1, known = true } = {}) {
    const state = { programs, cpu, level, policy, known };
    const gave = [];
    const told = [];
    const noted = [];
    const places = { policy: () => policyOf({ programs: state.policy }), known_policy: () => state.known, readPolicy: async () => undefined, places: () => [], core: async (what, { client_session: of }) => (of === session ? { window: 'desk', session_id: 'ses_1', window_id: 'win_1' } : {}) };
    const watch = { look: async () => ({ at: 'x', cores: 8, cpu: state.cpu, memory: { total: 64 * GB, free: 30 * GB, promised_total: 100 * GB, promised_free: 50 * GB }, gpu: null, programs: state.programs }), giveWay: async (ids, share) => { gave.push([ids, share]); if (state.broken === true) throw new Error('gone'); return state.out_of_reach === true ? [] : ids.map((id) => ({ id, done: 2, missed: state.missed ?? 0 })); }, stop: () => undefined };
    const pace = { level: () => ({ cpu: state.level, memory: 0 }), note: (memory) => noted.push(memory.promised_free), view: () => ({ level: 'free', why: null }) };
    const programs_ = startPrograms({ dataDir: mkdtempSync(join(base, 'busy-')), run: async () => ({ done: 1, left: [] }), watch, pace, places, now: () => now, tell: async (owner, text) => { told.push([owner.window, text]); return true; } });
    return { it: programs_, state, gave, told, noted };
  }
  const builds = (more = {}) => scene({ fit: { cpu: 20, ...more } });

  it('puts what the sessions run behind the operator at once, within the share they may take, and says nothing of it', async () => {
    const { it: watch, gave, told, noted } = busy(builds());
    await watch.round();
    assert.deepEqual(gave, [[['20:200'], 85]]);
    assert.equal(watch.view().groups.find((each) => each.id === '20:200').low, true);
    now += 60_000;
    await watch.round();
    assert.equal(gave.length, 1, 'once is enough: what it starts from then on gives way by itself');
    assert.deepEqual([told, watch.view().log], [[], []]);
    assert.deepEqual(noted, [50 * GB, 50 * GB]);
  });
  it('leaves everything as it is on a free computer, without the operator’s will, and while that is unread', async () => {
    for (const set of [{ cpu: 30 }, { policy: { heavy: 'tell' } }, { policy: { heavy: 'off' } }, { known: false }]) {
      const { it: watch, gave } = busy(builds(), set);
      await watch.round();
      assert.deepEqual(gave, [], JSON.stringify(set));
    }
  });
  it('spares helpers, what has a window, what takes little, and what was to be left alone', async () => {
    const helper = scene({ fit: { cpu: 3 } });
    helper[1].cpu = 50;
    for (const programs of [helper, builds({ window: true })]) { const { it: watch, gave } = busy(programs); await watch.round(); assert.deepEqual(gave, []); }
    const { it: watch, gave } = busy(builds(), { cpu: 20 });
    await watch.round();
    watch.act({ act: 'keep', ids: ['20:200'] });
    assert.deepEqual(gave, []);
    const other = busy(builds());
    await other.it.look();
    other.it.act({ act: 'keep', ids: ['20:200'] });
    await other.it.round();
    assert.deepEqual(other.gave, []);
  });
  it('looks between two rounds only while it is busy, and that look is none of its minutes', async () => {
    const { it: watch, state, gave } = busy(builds({ cpu: 1 }));
    await watch.round();
    state.programs = builds();
    await watch.between();
    assert.deepEqual(gave, [], 'just looked');
    now += 20_000;
    state.level = 0;
    await watch.between();
    assert.deepEqual(gave, []);
    state.level = 1;
    await Promise.all([watch.between(), watch.between()]);
    assert.deepEqual(gave, [[['20:200'], 85]]);
    assert.equal(watch.view().meter.length, 1);
  });
  it('is asked again when the operator sets another share', async () => {
    const { it: watch, state, gave } = busy(builds());
    await watch.round();
    state.policy = { cap_cpu: 50 };
    now += 60_000;
    await watch.round();
    assert.deepEqual(gave.map((each) => each[1]), [85, 50]);
  });
  it('asks once about one that kept a processor busy for hours without a pause', async () => {
    const { it: watch, state, told } = busy(scene({ fit: { cpu: 12, does: undefined } }), { cpu: 30, level: 0 });
    for (let minute = 0; minute < 199; minute += 1) {
      // One look without it is no pause yet.
      state.programs = scene({ fit: { cpu: minute % 50 === 49 ? 1 : 12, cpu_ms: 100 + minute * 60_000, moved: minute * 300e6 } });
      await watch.round();
      now += 60_000;
    }
    assert.equal(told.length, 1);
    assert.match(told[0][1], /fit\.py in F:\\work\\a of yours has kept 1 processor core\(s\) busy for 3 hours without a pause and read or written \d\d\.\d GB\. Is it still wanted.*\{end: "20:200"\}/);
    const row = watch.view().groups.find((each) => each.id === '20:200');
    assert.deepEqual([row.state, row.why, row.steady_hours >= 3], ['heavy', 'steady', true]);
    for (let minute = 0; minute < 3; minute += 1) { state.programs = scene({ fit: { cpu: 1, cpu_ms: 2e7 + minute * 1000, moved: 6e10 } }); await watch.round(); now += 60_000; }
    assert.equal(watch.view().groups.find((each) => each.id === '20:200').state, 'works');
  });
  it('counts three whole hours, and none across a pause; one with a window is only asked about', async () => {
    const { it: watch, state, told } = busy(scene({ fit: { cpu: 12 } }), { cpu: 30, level: 0 });
    const eased = () => watch.view().groups.find((each) => each.id === '20:200').low === true;
    const minute = async (at, cpu) => { state.programs = scene({ fit: { cpu, window: true, cpu_ms: 100 + at * 60_000 } }); await watch.round(); now += 60_000; };
    // Two looks in a row without it, and then it goes on: that is another run.
    for (let at = 0; at < 100; at += 1) await minute(at, at === 60 || at === 61 ? 0 : 12);
    assert.equal(watch.view().groups.find((each) => each.id === '20:200').steady_hours, 0.6);
    for (let at = 100; at < 242; at += 1) await minute(at, 12);
    assert.equal(told.length, 0, 'not at 2.98 hours');
    for (let at = 242; at < 245; at += 1) await minute(at, 12);
    assert.deepEqual([told.length, eased()], [1, false]);
  });
  it('a pause just now is no work, however long it went on before; and where only a part could be reached, or nobody answers, it is tried again', async () => {
    const { it: watch, state, told } = busy(scene({ fit: { cpu: 12 } }), { cpu: 30, level: 0 });
    for (let at = 0; at < 181; at += 1) { state.programs = scene({ fit: { cpu: at < 178 ? 12 : 0, cpu_ms: 100 + at * 60_000 } }); await watch.round(); now += 30_000 + (at < 178 ? 30_000 : 0); }
    assert.deepEqual([told.length, watch.view().groups.find((each) => each.id === '20:200').why === 'steady'], [0, false]);
    const other = busy(builds());
    other.state.broken = true;
    await other.it.round();
    other.state.broken = false; other.state.missed = 1;
    for (let at = 0; at < 24; at += 1) { now += 60_000; await other.it.round(); }
    assert.deepEqual([other.gave.length, other.it.view().log.filter((each) => each.what === 'gave way').length <= 1], [3, true]);
    other.state.missed = 0;
    for (let at = 0; at < 24; at += 1) { now += 60_000; await other.it.round(); }
    assert.equal(other.gave.length, 4, 'and not again once all of it gives way');
  });
  it('tries one that could not be reached again after a while, and does not say that it gave way', async () => {
    const { it: watch, state, gave } = busy(builds());
    state.out_of_reach = true;
    for (let minute = 0; minute < 12; minute += 1) { await watch.round(); now += 60_000; }
    assert.equal(gave.length, 2);
    assert.notEqual(watch.view().groups.find((each) => each.id === '20:200').low, true);
    state.out_of_reach = false;
    while (gave.length < 3) { await watch.round(); now += 60_000; }
    assert.equal(watch.view().groups.find((each) => each.id === '20:200').low, true);
    for (let minute = 0; minute < 12; minute += 1) { await watch.round(); now += 60_000; }
    assert.equal(gave.length, 3);
  });
  it('says how many processors are free to whoever is about to start something', async () => {
    const { it: watch } = busy(builds(), { cpu: 50 });
    await watch.round();
    assert.deepEqual([watch.brief().cpu_percent, watch.brief().cores_free], [50, 4]);
  });
});

describe('the program that stays and looks', { skip: process.platform !== 'win32' || process.env.ACM_CORE_EXE === undefined }, () => {
  it('answers each time it is asked, and is started again when it ended', { timeout: 60_000 }, async () => {
    const watch = watchPrograms(process.env.ACM_CORE_EXE, { ms: 300 });
    try {
      const first = await watch.look();
      const own = first.programs.find((each) => each.pid === process.pid);
      assert.equal(own.start > 0 && first.cores > 0 && first.memory.total > GB, true);
      // Two that ask at once get an answer each, the later one the later look.
      const [second, third] = await Promise.all([watch.look(), watch.look()]);
      assert.ok(second.programs.length > 0 && third.programs.length > 0 && third.at >= second.at);
      const before = watch.pid();
      const waits = assert.rejects(watch.look(), /ended/);
      process.kill(before);
      await waits;
      assert.ok((await watch.look()).programs.length > 0);
      assert.notEqual(watch.pid(), before);
      assert.ok(third.own === undefined || third.own.service.memory >= 0);
      assert.ok(third.memory.promised_total >= third.memory.promised_free && third.memory.promised_free > 0);
    } finally { watch.stop(); }
  });
  it('lets a program give way with what it starts afterwards, and leaves one that is lower, or gone', { timeout: 60_000 }, async () => {
    const watch = watchPrograms(process.env.ACM_CORE_EXE, { ms: 200 });
    // It tells its priority and that of a child it starts when asked.
    const script = `const os = require('os'); const { spawnSync } = require('child_process'); process.stdin.on('data', () => { const child = spawnSync(process.execPath, ['-p', 'require("os").getPriority() + " " + require("os").availableParallelism()']); console.log(os.getPriority() + ' ' + String(child.stdout).trim()); });`;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
    const idle = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
    setPriority(idle.pid, constants.priority.PRIORITY_LOW);
    const says = (one) => new Promise((done) => { one.stdout.once('data', (data) => done(String(data).trim().split(' ').map(Number))); one.stdin.write('x'); });
    try {
      const before = await says(child);
      const seen = (await watch.look()).programs;
      const id = (one) => { const found = seen.find((each) => each.pid === one.pid); return `${one.pid}:${found.start}`; };
      const all = availableParallelism();
      const gave = await watch.giveWay([id(child), id(idle), `${child.pid}:1`], 50);
      assert.deepEqual(gave.sort((left, right) => left.done - right.done || left.id.localeCompare(right.id)), [{ id: id(child), done: 1, missed: 0 }, { id: id(idle), done: 1, missed: 0 }].sort((left, right) => left.id.localeCompare(right.id)));
      const { PRIORITY_BELOW_NORMAL: below, PRIORITY_LOW: low } = constants.priority;
      assert.deepEqual([await says(child), (await says(idle)).slice(0, 2)], [[below, below, Math.max(1, Math.floor(all / 2))], [low, low]]);
      assert.equal(before[2], all);
      // This service and what runs it are never touched, whoever started them.
      const spared = await watch.giveWay([id(child)], 25, [child.pid]);
      assert.deepEqual([spared.map((each) => each.done), (await says(child))[2]], [[0], Math.max(1, Math.floor(all / 2))]);
      // None gets more than it had; a smaller share goes on.
      await watch.giveWay([id(child)], 100);
      assert.equal((await says(child))[2], Math.max(1, Math.floor(all / 2)));
      await watch.giveWay([id(child)], 25);
      assert.equal((await says(child))[2], Math.max(1, Math.floor(all / 4)));
      assert.ok((await watch.look()).programs.length > 0, 'it goes on looking');
    } finally { child.kill(); idle.kill(); watch.stop(); }
  });
  it('says so when it cannot be started, each time', { timeout: 20_000 }, async () => {
    const watch = watchPrograms(join(base, 'nothing.exe'));
    await assert.rejects(watch.look());
    await assert.rejects(watch.look());
    watch.stop();
  });
});
