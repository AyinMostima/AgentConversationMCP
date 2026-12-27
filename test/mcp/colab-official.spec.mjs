// The second way to a Colab runtime, Google's own service: when it is asked, what becomes of its
// answers, and that nothing it started runs on unwatched. Google, the Colab CLI and the app are stand-ins.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { startColab } from '../../src/mcp/colab.mjs';
import { officialAnswer, officialCommand, officialEnv, startOfficial } from '../../src/mcp/colab-official.mjs';

const base = mkdtempSync(join(tmpdir(), 'acm-official-'));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
const stand = join(base, 'official.mjs');
writeFileSync(stand, `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [dir, what, project, ...rest] = process.argv.slice(2);
appendFileSync(dir + '/asked.log', [what, project, ...rest].join(' ') + '\\n');
const free = existsSync(dir + '/free') ? readFileSync(dir + '/free', 'utf8').trim().split(',') : [];
const said = (answer) => { console.log('OFFICIAL=' + JSON.stringify(answer)); process.exitCode = answer.ok ? 0 : 1; };
if (what === 'check') said(project === 'no-such-project' ? { ok: false, code: 'api_disabled' } : { ok: true, hardware: ['CPU', 'T4'] });
else if (what === 'stop') said({ ok: true });
else if (free.includes('cut')) console.log('no answer at all');
else said(free.includes(rest[0]) ? { ok: true, endpoint: 'gpu-' + rest[2] } : { ok: false, code: 'no_capacity', message: 'none' });
`);
let count = 0;
const place = () => mkdtempSync(join(base, `d${++count}-`));
const asked = (dir) => (existsSync(join(dir, 'asked.log')) ? readFileSync(join(dir, 'asked.log'), 'utf8').trim().split('\n') : []);
const command = (dir) => [process.execPath, stand, dir];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The app: starts what \`has\` names, lists what it started and what \`more\` adds, refuses at \`most\` runtimes. */
function fakeApp({ has = [], more = () => [], most = 2 } = {}) {
  const calls = [];
  const runtimes = [];
  const all = () => [...runtimes, ...more()];
  return {
    calls,
    createApp: () => ({
      status: async () => ({ installed: true, running: true, control: 'on', changes: 'on', next_step: 'Ready.' }),
      tools: async () => ['list_runtimes', 'start_runtime', 'extend_auto_stop', 'stop_runtime', 'refresh'],
      open: async () => ({}),
      close: async () => undefined,
      call: async (tool, args = {}) => {
        calls.push(`${tool}${args.yes ? '!' : ''}${args.hardware ? ` ${args.hardware}` : ''}`);
        if (tool === 'list_runtimes') return { ok: true, data: { runtimes: all() } };
        if (tool === 'list_accounts') return { ok: true, data: { active: 'acc1', accounts: [{ id: 'acc1' }] } };
        if (tool === 'start_runtime') {
          if (all().length >= most) return { ok: false, error: { code: 'session_limit_reached', message: 'too many' } };
          if (!args.yes) return { ok: true, data: {} };
          if (!has.includes(args.hardware)) return { ok: false, error: { code: 'unavailable', message: 'none free' } };
          runtimes.push({ id: { account: 'acc1', name: args.name, endpoint: 'e1' }, hardware: args.hardware });
          return { ok: true, data: { operation: { id: 'o1' } } };
        }
        if (tool === 'get_operation') return { ok: true, data: { operation: { id: 'o1', state: 'succeeded' } } };
        return { ok: true, data: {} };
      },
    }),
  };
}
async function colab(t, { via, free = '', app = fakeApp(), project = 'my-project-1' }) {
  const dir = place();
  writeFileSync(join(dir, 'free'), free);
  writeFileSync(join(dir, 'colab-official.json'), JSON.stringify({ via, project, runtimes: [] }));
  const colab = startColab({ dataDir: dir, tickMs: 40, minSeconds: 0.05, connector: app, callCore: async () => ({ ok: true, result: { session_id: 's1' } }), env: { ACM_COLAB_OFFICIAL_COMMAND: JSON.stringify(command(dir)) } });
  t.after(() => colab.stop());
  const grab = async (hardware) => {
    const { result } = await colab.handle('s1', 'colab_grab', { hardware, name: 'work', for_minutes: 0.05, every_seconds: 1 });
    for (const until = Date.now() + 9000; Date.now() < until; await sleep(40)) {
      const job = colab.jobs().find((one) => one.id === (result.job?.id ?? colab.jobs()[0].id));
      if (!['waiting', 'trying'].includes(job.state)) return job;
    }
    return assert.fail('the search did not end');
  };
  return { colab, dir, app, grab };
}

describe('the official Colab service', { concurrency: false }, () => {
  it('is asked first and the app after it, or the one that was chosen alone', async (t) => {
    const first = await colab(t, { via: 'both', free: 'A100', app: fakeApp({ has: ['A100'] }) });
    const got = await first.grab(['A100']);
    assert.equal(got.state, 'got', JSON.stringify(got));
    assert.ok(Date.parse(got.got.auto_stop_at) > Date.now() + 14 * 3600_000);
    assert.ok(!first.app.calls.includes('start_runtime! A100'));
    assert.match(asked(first.dir)[0], /^start my-project-1 A100 work agora-work-[0-9a-f]{6} [0-9a-f-]{36} acc1$/);

    const second = await colab(t, { via: 'both', free: '', app: fakeApp({ has: ['A100'] }) });
    assert.equal((await second.grab(['A100'])).state, 'got');
    assert.ok(asked(second.dir).length === 1 && second.app.calls.includes('start_runtime! A100'));

    // All that is wanted is asked of the quick one before the slow one is tried.
    const several = await colab(t, { via: 'both', free: 'T4', app: fakeApp({ has: ['A100'] }) });
    assert.equal((await several.grab(['A100', 'T4'])).got.hardware, 'T4');
    assert.ok(!several.app.calls.includes('start_runtime! A100'));

    const alone = await colab(t, { via: 'official', free: '', app: fakeApp({ has: ['A100'] }) });
    const none = await alone.grab(['A100']);
    assert.deepEqual([none.state, none.last.code, alone.app.calls.includes('start_runtime! A100')], ['gave_up', 'official_no_capacity', false]);

    for (const [via, project] of [['playground', 'my-project-1'], ['both', null]]) {
      const plain = await colab(t, { via, project, free: 'A100', app: fakeApp({ has: ['A100'] }) });
      assert.equal((await plain.grab(['A100'])).state, 'got');
      assert.deepEqual(asked(plain.dir), []);
    }
  });

  it('starts none where the app would not: its limits hold for both ways', async (t) => {
    const full = await colab(t, { via: 'official', free: 'T4', app: fakeApp({ most: 0 }) });
    const answer = await full.colab.handle('s1', 'colab_grab', { hardware: ['T4'], name: 'work' });
    assert.equal(answer.error.details.code, 'session_limit_reached');
    assert.deepEqual(asked(full.dir), []);
  });

  it('lets a search go on while the app is still busy with the start of another', async (t) => {
    const app = fakeApp({ has: ['L4'] });
    const create = app.createApp;
    app.createApp = () => {
      const made = create();
      return { ...made, call: async (tool, args) => (tool === 'get_operation' ? (await sleep(60), { ok: true, data: { operation: { id: 'o1', state: 'running' } } }) : made.call(tool, args)) };
    };
    const two = await colab(t, { via: 'both', free: 'T4', app });
    await two.colab.handle('s1', 'colab_grab', { hardware: ['L4'], name: 'slow', for_minutes: 1 });
    for (let n = 0; n < 100 && !app.calls.includes('start_runtime! L4'); n += 1) await sleep(30);
    await two.colab.handle('s1', 'colab_grab', { hardware: ['T4'], name: 'quick', for_minutes: 1 });
    const state = (name) => two.colab.jobs().find((job) => job.name === name).state;
    for (let n = 0; n < 100 && state('quick') !== 'got'; n += 1) await sleep(40);
    assert.deepEqual([state('quick'), state('slow')], ['got', 'trying']);
  });

  it('answers a single start with a search when it is the only way', async (t) => {
    const one = await colab(t, { via: 'official', free: 'T4' });
    const answer = await one.colab.handle('s1', 'colab_call', { tool: 'start_runtime', args: { hardware: 'T4', name: 'single', yes: true } });
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.match(answer.result.note, /written to when it runs/);
    for (let n = 0; n < 100 && one.colab.jobs()[0].state !== 'got'; n += 1) await sleep(40);
    assert.equal(one.colab.jobs()[0].got.name, 'single');
  });

  it('stops each runtime at its time, lets it be extended, and forgets one that is gone', async () => {
    const dir = place();
    writeFileSync(join(dir, 'free'), 'T4');
    writeFileSync(join(dir, 'colab-official.json'), JSON.stringify({ via: 'both', project: 'my-project-1' }));
    const one = startOfficial({ dataDir: dir, command: command(dir) });
    const { runtime } = await one.start({ hardware: 'T4', name: 'Long Work!', account: 'acc1', owner: { session_id: 's1' } });
    assert.match(runtime.id, /^agora-long-work-[0-9a-f]{6}$/);
    const listed = [{ id: { name: 'Long Work!', endpoint: runtime.endpoint } }, { id: { name: 'other', endpoint: 'x' } }];
    const [shown, other] = one.timed(listed);
    assert.deepEqual([shown.via, shown.auto_stop_at * 1000, other.via], ['official', runtime.stop_at, undefined]);
    const before = runtime.stop_at;
    assert.equal(one.extend(listed[0]), before + 2 * 3600_000);
    assert.equal(one.extend(listed[1]), undefined);
    runtime.stop_at = Date.now() - 1;
    const told = [];
    // Also while the app is closed and lists nothing.
    await one.round(undefined, (entry, text) => told.push(text));
    assert.match(asked(dir).at(-1), new RegExp(`^stop my-project-1 ${runtime.id}$`));
    assert.match(told[0], /was stopped/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'colab-official.json'), 'utf8')).runtimes, []);

    const next = await one.start({ hardware: 'T4', name: 'short', account: 'acc1' });
    await one.round([{ id: { endpoint: next.runtime.endpoint } }]);
    await one.round([]);
    await one.round([]);
    assert.equal(one.timed([{ id: { endpoint: next.runtime.endpoint } }])[0].via, 'official', 'a short list once or twice is not the end');
    await one.round([]);
    assert.equal(one.timed([{ id: { endpoint: next.runtime.endpoint } }])[0].via, undefined);
  });

  it('takes back a start that gave no answer, or that a stop of the service cut off', async () => {
    const dir = place();
    writeFileSync(join(dir, 'free'), 'cut');
    writeFileSync(join(dir, 'colab-official.json'), JSON.stringify({ via: 'both', project: 'my-project-1', runtimes: [{ id: 'agora-left-1', name: 'left', pending: true, started_at: Date.now() - 3600_000, stop_at: Date.now() + 1e9 }] }));
    const one = startOfficial({ dataDir: dir, command: command(dir) });
    await one.round(undefined);
    assert.deepEqual(asked(dir), ['stop my-project-1 agora-left-1']);
    assert.equal((await one.start({ hardware: 'T4', name: 'x', account: 'acc1' })).ok, false);
    assert.match(asked(dir).at(-1), /^stop my-project-1 agora-x-/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'colab-official.json'), 'utf8')).runtimes, []);
  });

  it('keeps what the operator chose and refuses what is no choice', async () => {
    const dir = place();
    const one = startOfficial({ dataDir: dir, command: command(dir) });
    assert.deepEqual([one.via(), one.view().ready], ['playground', false], 'without a project the app is the only way');
    await one.set({ via: 'official', project: 'my-project-1' });
    assert.deepEqual([one.via(), (await one.check()).ok], ['official', true]);
    await assert.rejects(one.set({ via: 'elsewhere' }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(one.set({ project: 'x; rm' }), { code: 'INVALID_ARGUMENT' });
    await one.set({ project: 'no-such-project' });
    assert.equal((await one.check()).code, 'api_disabled');
    assert.equal(startOfficial({ dataDir: dir, command: command(dir) }).view().project, 'no-such-project');
    assert.equal(startOfficial({ dataDir: dir, command: null }).via(), 'playground');
    assert.equal(officialCommand({ COLAB_PLAYGROUND_EXE: 'fake' }), null);
    assert.equal(officialAnswer({ out: 'x\nOFFICIAL={"ok":tr', timedOut: true }).code, 'timeout');
    const fwd = officialEnv({ HTTPS_PROXY: 'http://127.0.0.1:18080', WSLENV: 'EXISTING/u' });
    assert.deepEqual([fwd.ACM_COLAB_PROXY, fwd.WSLENV], ['http://127.0.0.1:18080', 'EXISTING/u:ACM_COLAB_PROXY']);
    assert.equal(officialEnv({ ACM_WAKE_PROXY: 'off' }).ACM_COLAB_PROXY, undefined);
  });
});
