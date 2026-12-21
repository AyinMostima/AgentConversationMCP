// Test for Colab through the service, against the real service and the real bridge, with a
// stand-in for the Colab Playground program (test/support/fake-colab-app.mjs): sessions see
// accounts, compute units and runtimes, run the app's own operations, and leave grabbing
// scarce hardware and keeping a runtime alive to the service. Nothing here asks a real copy
// of the app or Google.
//
// Run: node --test test/mcp/colab.spec.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { bounded, shapeColab, startColab } from '../../src/mcp/colab.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const base = mkdtempSync(join(tmpdir(), `acm-colab-${randomBytes(4).toString('hex')}-`));
const dataDir = join(base, 'data');
const fake = join(base, 'fake');
mkdirSync(fake, { recursive: true });
const stateFile = join(fake, 'state.json');
const FIRST = 'firstperson@example.com';
const SECOND = 'second@example.org';
const initial = () => ({
  running: true,
  control: true,
  changes: true,
  active: 'acc1',
  accounts: [
    { id: 'acc1', email: FIRST, balance: 100.123, rate: 2.5 },
    { id: 'acc2', email: SECOND, balance: 50, rate: 0 },
  ],
  // One runtime that was started elsewhere (the Colab CLI): no session name, no auto-stop.
  runtimes: [{ account: 'acc1', endpoint: 'gpu-t4-s-abc', label: 'cli-made', hardware: 'T4', managed: false }],
  available: { acc1: ['T4', 'CPU'], acc2: [] },
  operations: {},
});
const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
function writeState(change) {
  const next = typeof change === 'function' ? change(readState()) : change;
  writeFileSync(`${stateFile}.test.part`, JSON.stringify(next, null, 1));
  renameSync(`${stateFile}.test.part`, stateFile);
}
writeState(initial());
const calls = () => (existsSync(join(fake, 'calls.log')) ? readFileSync(join(fake, 'calls.log'), 'utf8').trim().split('\n') : []);

process.env.ACM_COLAB = 'on';
process.env.ACM_COLAB_INTERVAL_MS = '600';
process.env.ACM_COLAB_TICK_MS = '200';
process.env.ACM_COLAB_MIN_SECONDS = '1';
process.env.ACM_COLAB_OPERATION_WAIT = '1';
process.env.COLAB_PLAYGROUND_EXE = join(repoRoot, 'test', 'support', 'fake-colab-app.mjs');
process.env.COLAB_PLAYGROUND_PROXY = 'off';
process.env.FAKE_COLAB_DIR = fake;

let service;
let instance;
let claude;
let codex;
const open = [];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(check, timeoutMs, what) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    if (await check()) {
      return;
    }
    await sleep(150);
  }
  assert.fail(`timed out waiting for ${what}`);
}
async function bridge(client, env = {}) {
  const sdk = new Client({ name: `${client}-stand-in`, version: '0.0.1' });
  await sdk.connect(new StdioClientTransport({ command: process.execPath, args: [join(repoRoot, 'src', 'mcp', 'stdio.mjs'), '--client', client, ...instance, '--no-autostart'], env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', ...env } }));
  open.push(sdk);
  return sdk;
}
async function call(sdk, name, args = {}) {
  const response = await sdk.callTool({ name, arguments: args });
  return response.isError ? { ok: false, error: response.structuredContent.error } : { ok: true, result: response.structuredContent };
}
const grabs = async () => (await call(claude, 'colab_grab', { action: 'list' })).result.jobs;
const keeps = async () => (await call(claude, 'colab_keep_alive', { action: 'list' })).result.jobs;
/** What the service wrote to the session about its standing work, newest last. */
const heard = new Map();
async function told(sdk) {
  const lines = heard.get(sdk) ?? [];
  heard.set(sdk, lines);
  const walk = (value) => {
    if (typeof value === 'string') {
      if (value.startsWith('[Colab]') && !lines.includes(value)) {
        lines.push(value);
      }
    } else if (value !== null && typeof value === 'object') {
      Object.values(value).forEach(walk);
    }
  };
  walk((await call(sdk, 'check_in')).result);
  return lines;
}

// A connector in the same turn makes overlapping requests deterministic.
function localJobs(t, call, folder = mkdtempSync(join(base, 'jobs-'))) {
  const app = { call, status: async () => ({ installed: true, running: true, changes: 'on' }) };
  const jobs = startColab({
    dataDir: folder,
    tickMs: 50,
    connector: { createApp: () => app },
    callCore: async (session_id) => ({ ok: true, result: { session_id } }),
  });
  t.after(() => jobs.stop());
  return jobs;
}

it('checks grab names and capacity after simultaneous previews', async (t) => {
  const jobs = localJobs(t, async (tool) => tool === 'start_runtime' ? { ok: true } : { ok: false, error: { code: 'busy' } });
  const answers = await Promise.all(['a', 'a', 'b', 'c', 'd', 'e'].map((name) =>
    jobs.handle('one', 'colab_grab', { name, hardware: ['T4'] })));
  assert.deepEqual(answers.map((answer) => answer.error?.code ?? 'ok'), ['ok', 'ALREADY_ASKED', 'ok', 'ok', 'ok', 'TOO_MANY_JOBS']);
  assert.equal(jobs.jobs().length, 4);
});

it('does not start on an unknown account when a different one was requested', async (t) => {
  let starts = 0;
  const jobs = localJobs(t, async (tool, args) => {
    if (tool === 'list_accounts') return { ok: false, error: { code: 'busy' } };
    if (tool === 'start_runtime' && args.yes) {
      starts++;
      return { ok: false, error: { code: 'busy' } };
    }
    return { ok: true, data: { runtimes: [] } };
  });
  await jobs.handle('one', 'colab_grab', { name: 'limited', hardware: ['T4'], accounts: ['acc2'] });
  await waitFor(() => jobs.jobs()[0]?.state === 'waiting', 2000, 'the account check');
  assert.equal(starts, 0);
  assert.equal(jobs.jobs()[0].last.code, 'busy');
});

it('ignores a namesake outside the requested accounts and restores the account on stop between tries', async (t) => {
  let active = 'acc1';
  const jobs = localJobs(t, async (tool, args) => {
    if (tool === 'list_runtimes') return { ok: true, data: { runtimes: [{ id: { name: 'shared', account: 'acc1' } }] } };
    if (tool === 'list_accounts') return { ok: true, data: { active } };
    if (tool === 'switch_account') active = args.account;
    if (tool === 'start_runtime' && args.yes) return { ok: false, error: { code: 'busy' } };
    return { ok: true };
  });
  await jobs.handle('one', 'colab_grab', { name: 'shared', accounts: ['acc2'], hardware: ['T4'] });
  await sleep(0);
  assert.equal(active, 'acc2');
  assert.equal(jobs.jobs()[0].state, 'waiting');
  jobs.stopJob(jobs.jobs()[0].id);
  await sleep(0);
  assert.equal(active, 'acc1');
});

it('follows the outstanding start across a lost poll and a restart before trying more hardware', async (t) => {
  const folder = mkdtempSync(join(base, 'resume-'));
  const starts = [];
  const polls = [];
  const call = async (tool, args) => {
    if (tool === 'start_runtime' && args.yes) {
      starts.push(args.hardware);
      return { ok: true, data: { operation: { id: 'op1' } } };
    }
    if (tool === 'get_operation') {
      polls.push(args.id);
      if (polls.length === 1) return { ok: false, error: { code: 'busy' } };
      return { ok: true, data: { operation: { state: 'succeeded' } } };
    }
    return { ok: true, data: { active: 'acc1', runtimes: [] } };
  };
  const first = localJobs(t, call, folder);
  await first.handle('one', 'colab_grab', { name: 'once', hardware: ['T4', 'L4'] });
  await sleep(0);
  assert.deepEqual(starts, ['T4']);
  await first.stop();
  const resumed = localJobs(t, call, folder);
  await waitFor(() => resumed.jobs()[0]?.state === 'got', 5000, 'the original operation');
  assert.deepEqual(polls, ['op1', 'op1']);
  assert.deepEqual(starts, ['T4']);
  assert.equal(resumed.jobs()[0].got.hardware, 'T4');
});

it('cannot revive a stopped grab when a runtime listing arrives late', async (t) => {
  const jobs = localJobs(t, async (tool) => {
    if (tool === 'list_runtimes') {
      jobs.stopJob(jobs.jobs()[0].id);
      return { ok: true, data: { runtimes: [{ id: { name: 'late', account: 'acc1' } }] } };
    }
    return { ok: true };
  });
  await jobs.handle('one', 'colab_grab', { name: 'late', hardware: ['T4'], keep_alive_hours: 2 });
  await sleep(0);
  assert.deepEqual(jobs.jobs().map((job) => job.state), ['stopped']);
});

it('does not extend or ping after a stop during the runtime check', async (t) => {
  const changes = [];
  const jobs = localJobs(t, async (tool) => {
    if (tool === 'list_runtimes' && jobs.jobs().length) jobs.stopJob(jobs.jobs()[0].id);
    if (tool !== 'list_runtimes') changes.push(tool);
    return { ok: true, data: { runtimes: [{ id: { name: 'late', account: 'acc1' }, auto_stop_at: Date.now() / 1000 + 30 }] } };
  });
  await jobs.handle('one', 'colab_keep_alive', { runtime: 'late' });
  await sleep(0);
  assert.deepEqual(changes, []);
  assert.equal(jobs.jobs()[0].last.code, 'stopped');
});

it('keeps same-named runtimes on separate accounts and only lets their owners change them', async (t) => {
  const runtimes = [{ id: { name: 'train', account: 'acc1', endpoint: 'ep-one' }, account_email: FIRST }];
  const jobs = localJobs(t, async () => ({ ok: true, data: { runtimes } }));
  const keep = (session, account) => jobs.handle(session, 'colab_keep_alive', { runtime: 'train', account, ping: false });
  const first = await keep('one');
  runtimes.push({ id: { name: 'train', account: 'acc2' } });
  const second = await keep('two', 'acc2');
  assert.notEqual(first.result.job.id, second.result.job.id);
  assert.equal((await keep('two', FIRST)).error.code, 'NOT_YOURS');
  assert.equal((await keep('one', FIRST)).result.job.id, first.result.job.id);
  const alias = await jobs.handle('one', 'colab_keep_alive', { runtime: 'ep-one', ping: false });
  assert.equal(alias.result.job.id, first.result.job.id);
  assert.equal(jobs.jobs().length, 2);
});

describe('Colab for the sessions that dispatch work', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    claude = await bridge('claude', { CLAUDE_CODE_SESSION_ID: 'conv-lead' });
    codex = await bridge('codex');
    await call(claude, 'check_in');
    await call(claude, 'name_window', { name: 'lead' });
    await call(codex, 'check_in');
  });

  after(async () => {
    for (const sdk of open) {
      await sdk.close().catch(() => undefined);
    }
    await service.stop();
    for (const name of ['ACM_COLAB', 'ACM_COLAB_INTERVAL_MS', 'ACM_COLAB_TICK_MS', 'ACM_COLAB_MIN_SECONDS', 'ACM_COLAB_OPERATION_WAIT', 'COLAB_PLAYGROUND_EXE', 'COLAB_PLAYGROUND_PROXY', 'FAKE_COLAB_DIR']) {
      delete process.env[name];
    }
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('shows accounts, compute units and runtimes, with account names shortened', async () => {
    const seen = await call(claude, 'colab_status');
    assert.ok(seen.ok, JSON.stringify(seen.error));
    const status = seen.result;
    assert.deepEqual([status.app.installed, status.app.running, status.app.control, status.app.changes, status.app.next_step], [true, true, 'on', 'on', undefined]);
    assert.deepEqual(status.units, { balance: 150.12, per_hour: 2.5, hours_left: 60, unknown_accounts: 0, stale: false });
    // What an account has, spends and spent, and a few points of how its balance went.
    assert.deepEqual(status.accounts.map(({ trend, ...rest }) => rest), [
      { id: 'acc1', account: 'fir...@example.com', active: true, balance: 100.12, per_hour: 2.5, hours_left: 40, runtimes: 1, spent: { units: 49, hours: 4.1 } },
      { id: 'acc2', account: 'sec...@example.org', active: false, balance: 50, per_hour: 0, hours_left: null, runtimes: 0, spent: { units: 49, hours: 4.1 } },
    ]);
    assert.deepEqual([status.accounts[0].trend.length, status.accounts[0].trend[0][1], status.accounts[0].trend.at(-1)[1]], [16, 150.1, 101.1]);
    assert.equal(status.runtimes.length, 1);
    const { started_at: startedAt, ...runtime } = status.runtimes[0];
    assert.deepEqual(runtime, { name: 'cli-made', endpoint: 'gpu-t4-s-abc', account: 'acc1', on_active_account: true, hardware: 'T4', region: 'test-region1', auto_stop_at: null, managed: false, per_hour: null, forwards: 0 });
    assert.match(startedAt, /^20\d\d-/);
    assert.deepEqual([status.runtimes_total, status.jobs], [1, []]);
    // No whole address and no history of balances leaves the gateway this way.
    const text = JSON.stringify(status);
    assert.ok(!text.includes('firstperson') && !text.includes('second@') && !text.includes('history'), text);

    // The load carries a short copy for every session, and the whole for the operator.
    await waitFor(async () => (await call(codex, 'running_load')).result.colab !== undefined, 8000, 'the state of Colab to reach the control service');
    const short = (await call(codex, 'running_load')).result.colab;
    assert.deepEqual([short.app.running, short.units.balance, short.runtimes, short.runtimes_by_hardware, short.runtimes_total, short.sessions_may_use], [true, 150.12, undefined, { T4: 1 }, 1, true]);
    assert.deepEqual(short.accounts.map((entry) => entry.account), ['fir...@example.com', 'sec...@example.org']);
    assert.deepEqual([short.accounts[0].hours_left, short.accounts[0].spent, short.accounts[0].trend], [40, { units: 49, hours: 4.1 }, undefined]);
    assert.match(short.note, /colab_status/);
    const whole = (await service.admin('GET', '/api/v1/running')).load.colab;
    assert.deepEqual([whole.runtimes.length, whole.runtimes[0].name, whole.note], [1, 'cli-made', undefined]);
    assert.ok(!JSON.stringify(whole).includes('firstperson'));
    // The line of the balance is the operator's, whole.
    assert.deepEqual([whole.accounts[0].trend.length, whole.accounts[0].trend.at(-1)[1], typeof whole.accounts[0].trend[0][0]], [16, 101.1, 'number']);
  });

  it('runs the app\'s own operations: a preview without yes, a change with it, written down', async () => {
    const before = calls().length;
    const preview = await call(claude, 'colab_call', { tool: 'start_runtime', args: { hardware: 'T4', name: 'unit-work' } });
    assert.deepEqual([preview.result.tool, preview.result.data.preview.accelerator, preview.result.data.preview.name], ['start_runtime', 'T4', 'unit-work']);
    assert.equal((await call(claude, 'colab_status')).result.runtimes_total, 1);
    // A runtime nobody can tell the purpose of is not started here.
    assert.equal((await call(claude, 'colab_call', { tool: 'start_runtime', args: { hardware: 'T4', yes: true } })).error.code, 'NAME_REQUIRED');
    assert.equal((await call(claude, 'colab_call', { tool: 'start_runtime', args: { name: 'untitled', yes: true } })).error.code, 'NAME_REQUIRED');

    const started = await call(claude, 'colab_call', { tool: 'start_runtime', args: { hardware: 'T4', name: 'unit-work', yes: true } });
    assert.deepEqual([started.result.data.operation.kind, started.result.data.operation.state], ['start', 'running']);
    const ended = await call(claude, 'colab_call', { tool: 'get_operation', args: { id: started.result.data.operation.id, wait: 1 } });
    assert.equal(ended.result.data.operation.state, 'succeeded');
    const mine = (await call(claude, 'colab_status')).result.runtimes.find((entry) => entry.name === 'unit-work');
    assert.deepEqual([mine.hardware, mine.managed, mine.account, typeof mine.auto_stop_at], ['T4', true, 'acc1', 'string']);

    // A long list in an answer is cut to its end, and the answer says so.
    const usage = await call(claude, 'colab_call', { tool: 'get_usage' });
    assert.deepEqual([usage.result.cut, usage.result.data.accounts[0].history.length], [true, 6]);
    // The app's own refusal is passed on with its code; a tool it does not have is named with the ones it has.
    const refused = await call(claude, 'colab_call', { tool: 'stop_runtime', args: { runtime: 'nothing-there', yes: true } });
    assert.deepEqual([refused.error.code, refused.error.details.code, refused.error.details.tool], ['COLAB_REFUSED', 'unknown_runtime', 'stop_runtime']);
    const unknown = await call(claude, 'colab_call', { tool: 'format_disk' });
    assert.equal(unknown.error.code, 'UNKNOWN_COLAB_TOOL');
    assert.ok(unknown.error.details.choices.includes('open') && unknown.error.details.choices.includes('run_code'));

    const stopped = await call(claude, 'colab_call', { tool: 'stop_runtime', args: { runtime: 'unit-work', yes: true } });
    assert.equal(stopped.result.data.operation.kind, 'stop');
    assert.equal((await call(claude, 'colab_status')).result.runtimes_total, 1);
    // Only what was asked with yes reached the app as a change.
    assert.deepEqual(calls().slice(before).map((line) => line.split(' ')[0]), ['start_runtime', 'start_runtime', 'stop_runtime', 'stop_runtime']);
    assert.match(calls().slice(before)[0], /"name":"unit-work"\}$/);

    // Every change by a session is in the event log, with who asked; reading and previews are not.
    const events = (await service.admin('GET', '/api/v1/events?limit=200')).events.filter((event) => event.event_type === 'colab.used');
    assert.deepEqual(events.map((event) => [event.payload.tool, event.payload.by]), [['colab_call:start_runtime', 'lead'], ['colab_call:stop_runtime', 'lead'], ['colab_call:stop_runtime', 'lead']]);
    assert.match(events[0].payload.detail, /unit-work T4/);
    // The operator sees the latest of them in the load, also the one the app refused; the short copy of the sessions has none.
    await waitFor(async () => ((await service.admin('GET', '/api/v1/running')).load.colab.recent ?? []).length === 3, 8000, 'the latest operations to reach the control service');
    const recent = (await service.admin('GET', '/api/v1/running')).load.colab.recent;
    assert.deepEqual(recent.map((entry) => [entry.tool, entry.by, entry.ok, entry.code]), [['colab_call:start_runtime', 'lead', true, undefined], ['colab_call:stop_runtime', 'lead', false, 'unknown_runtime'], ['colab_call:stop_runtime', 'lead', true, undefined]]);
    assert.match(recent[0].detail, /unit-work T4/);
    assert.equal((await call(codex, 'running_load')).result.colab.recent, undefined);
  });

  it('keeps asking for scarce hardware until a runtime is got, and tells the one who asked', async () => {
    const before = calls().length;
    assert.equal((await call(claude, 'colab_grab', { hardware: ['A100'], name: 'bad name' })).error.code, 'NAME_REQUIRED');
    const asked = await call(claude, 'colab_grab', { hardware: ['A100', 'L4'], name: 'train-a', every_seconds: 1, for_minutes: 2, keep_alive_hours: 1 });
    assert.ok(asked.ok, JSON.stringify(asked.error));
    assert.deepEqual([asked.result.job.kind, asked.result.job.hardware, asked.result.job.name, asked.result.job.by, asked.result.job.every_seconds], ['grab', ['A100', 'L4'], 'train-a', 'lead', 1]);
    // What a start would be is shown, with the account's name shortened.
    assert.deepEqual([asked.result.preview.accelerator, asked.result.preview.account], ['A100', { id: 'acc1', account: 'fir...@example.com' }]);
    assert.match(asked.result.note, /Do not wait in this turn/);
    assert.equal((await call(claude, 'colab_grab', { hardware: ['A100'], name: 'train-a' })).error.code, 'ALREADY_ASKED');

    // Neither kind is to be had: both are tried, round after round, and it is said why.
    await waitFor(async () => (await grabs())[0].attempts >= 4, 15000, 'several rounds of asking');
    const waiting = (await grabs())[0];
    assert.deepEqual([waiting.state === 'waiting' || waiting.state === 'trying', waiting.last.code], [true, 'hardware_unavailable']);
    assert.deepEqual([...new Set(calls().slice(before).filter((line) => line.startsWith('start_runtime')).map((line) => JSON.parse(line.slice('start_runtime '.length)).hardware))], ['A100', 'L4']);
    // The standing work shows in the load, for every session and the operator.
    await waitFor(async () => (await call(codex, 'running_load')).result.colab?.jobs?.some((job) => job.id === asked.result.job.id), 8000, 'the grab in the load');

    // An L4 comes free: it is taken, although an A100 was wanted more.
    writeState((state) => ({ ...state, available: { ...state.available, acc1: ['T4', 'CPU', 'L4'] } }));
    await waitFor(async () => (await grabs())[0].state === 'got', 15000, 'the runtime to be got');
    const done = (await grabs())[0];
    assert.deepEqual([done.got.hardware, done.got.name, done.got.account], ['L4', 'train-a', 'acc1']);
    assert.ok(readState().runtimes.some((runtime) => runtime.name === 'train-a' && runtime.hardware === 'L4'));
    await waitFor(async () => (await told(claude)).some((line) => /Got a runtime: "train-a" runs on L4/.test(line)), 8000, 'the session to be told');
    // Another session is not written to about it.
    assert.deepEqual(await told(codex), []);

    // As asked, the runtime is kept alive from then on: a no-op is run on it, and its
    // auto-stop (ten minutes away) is moved later.
    await waitFor(async () => (await keeps()).some((job) => job.runtime === 'train-a' && job.attempts >= 1), 10000, 'the runtime to be looked after');
    const kept = (await keeps()).find((job) => job.runtime === 'train-a');
    assert.deepEqual([kept.state === 'waiting' || kept.state === 'trying', kept.ping, kept.extend, kept.by], [true, true, true, 'lead']);
    const after = calls().slice(before);
    assert.ok(after.some((line) => line.startsWith('run_code') && line.includes('"code":"true"') && line.includes('"runtime":"train-a"')), after.join('\n'));
    assert.ok(after.some((line) => line.startsWith('extend_auto_stop') && line.includes('"runtime":"train-a"')));
  });

  it('ends keeping a runtime alive when it is gone, and when it is told to', async () => {
    const mine = (await keeps()).find((job) => job.runtime === 'train-a');
    // Another session cannot end it; the one that asked can.
    assert.equal((await call(codex, 'colab_keep_alive', { action: 'stop', job_id: mine.id })).error.code, 'NOT_YOURS');
    assert.equal((await call(claude, 'colab_keep_alive', { job_id: 'cj_nothing' })).error.code, 'UNKNOWN_JOB');
    // Asked again for the same runtime, the same keeping goes on with the time set anew.
    const again = await call(claude, 'colab_keep_alive', { runtime: 'train-a', for_hours: 3, every_minutes: 0.02, ping: false });
    assert.deepEqual([again.result.job.id, again.result.job.ping], [mine.id, false]);
    assert.equal((await call(claude, 'colab_keep_alive', { runtime: 'not-running' })).error.code, 'UNKNOWN_RUNTIME');

    // The runtime that was started elsewhere is kept alive as well, by its label; the operator ends that at the console.
    const other = await call(claude, 'colab_keep_alive', { runtime: 'cli-made', every_minutes: 0.02 });
    assert.ok(other.ok, JSON.stringify(other.error));
    await waitFor(async () => (await keeps()).find((job) => job.id === other.result.job.id).attempts >= 1, 8000, 'a look at the other runtime');
    // It has no auto-stop: nothing is moved, the no-op is run.
    assert.match((await keeps()).find((job) => job.id === other.result.job.id).last.note, /^in use$/);
    const refused = await fetch(`${service.mcpBase}/connectors/colab-playground/jobs/${other.result.job.id}/stop`, { method: 'POST' });
    assert.equal(refused.status, 401);
    const ended = await (await fetch(`${service.mcpBase}/connectors/colab-playground/jobs/${other.result.job.id}/stop`, { method: 'POST', headers: { 'x-acm-admin-token': service.adminToken } })).json();
    assert.deepEqual([ended.ok, ended.result.state, ended.result.last.note], [true, 'stopped', 'ended by the operator']);

    // Colab takes the runtime back: after two looks it is taken as gone, and the session is told.
    writeState((state) => ({ ...state, runtimes: state.runtimes.filter((runtime) => runtime.name !== 'train-a') }));
    await waitFor(async () => (await keeps()).find((job) => job.id === mine.id).state === 'ended', 12000, 'the keeping to end');
    await waitFor(async () => (await told(claude)).some((line) => /The runtime "train-a" is gone/.test(line)), 8000, 'the session to be told that it is gone');
    assert.deepEqual((await keeps()).filter((job) => job.state === 'waiting' || job.state === 'trying'), []);
  });

  it('looks on other accounts when asked to, gives up when the time is over, and goes back', async () => {
    // An A100 is only to be had on the second account.
    writeState((state) => ({ ...state, available: { acc1: ['T4'], acc2: ['A100'] } }));
    const before = calls().length;
    const asked = await call(claude, 'colab_grab', { hardware: ['A100'], name: 'train-b', accounts: ['acc1', SECOND], every_seconds: 1, for_minutes: 2 });
    assert.equal(asked.result.job.accounts, 2);
    await waitFor(async () => (await grabs()).find((job) => job.id === asked.result.job.id).state === 'got', 15000, 'the runtime on the other account');
    const done = (await grabs()).find((job) => job.id === asked.result.job.id);
    assert.deepEqual([done.got.hardware, done.got.account, readState().active], ['A100', 'acc2', 'acc2']);
    assert.deepEqual(calls().slice(before).map((line) => line.split(' ')[0]), ['start_runtime', 'start_runtime', 'switch_account', 'start_runtime']);
    // The account is named by its id to the app, whatever the session named it by.
    assert.match(calls().slice(before)[2], /"account":"acc2"/);

    // Nothing to be had anywhere: when the time is over the search ends, on the account it began on.
    writeState((state) => ({ ...state, active: 'acc1', available: { acc1: [], acc2: [] } }));
    const hopeless = await call(claude, 'colab_grab', { hardware: ['H100'], name: 'train-c', accounts: ['acc1', 'acc2'], every_seconds: 1, for_minutes: 0.05 });
    await waitFor(async () => (await grabs()).find((job) => job.id === hopeless.result.job.id).state === 'gave_up', 20000, 'the search to be given up');
    await waitFor(async () => readState().active === 'acc1', 5000, 'the app to be back on the account it was on');
    await waitFor(async () => (await told(claude)).some((line) => /No H100 runtime could be had for "train-c"/.test(line)), 8000, 'the session to be told that nothing was got');
    assert.ok(!readState().runtimes.some((runtime) => runtime.name === 'train-c'));

    // A search under way is ended by the one who asked; nothing is started for it afterwards.
    const stoppable = await call(claude, 'colab_grab', { hardware: ['H100'], name: 'train-d', every_seconds: 1, for_minutes: 5 });
    await waitFor(async () => (await grabs()).find((job) => job.id === stoppable.result.job.id).attempts >= 1, 8000, 'a first try');
    const stopped = await call(claude, 'colab_grab', { action: 'stop', job_id: stoppable.result.job.id });
    assert.equal(stopped.result.stopped.state, 'stopped');
    const tried = calls().filter((line) => line.includes('"name":"train-d"') && line.includes('"yes":true')).length;
    await sleep(2500);
    assert.equal(calls().filter((line) => line.includes('"name":"train-d"') && line.includes('"yes":true')).length, tried);
  });

  it('leaves what the user and the operator decide to them', async () => {
    // Changes are off in the app: reading works, a change is refused with what to do, and nothing is left standing.
    writeState((state) => ({ ...state, changes: false }));
    const reading = await call(claude, 'colab_status');
    assert.deepEqual([reading.result.app.changes, reading.result.runtimes_total > 0], ['off', true]);
    assert.match(reading.result.app.next_step, /only the user can allow them/);
    const refused = await call(claude, 'colab_grab', { hardware: ['T4'], name: 'train-e' });
    assert.deepEqual([refused.error.code, refused.error.details.code], ['COLAB_REFUSED', 'changes_off']);
    assert.match(refused.error.message, /Ask the user; do not try to change it yourself/);
    assert.ok(!(await grabs()).some((job) => job.name === 'train-e'));
    writeState((state) => ({ ...state, changes: true }));

    // The app is closed: status says so and how to open it; opening it is one call.
    writeState((state) => ({ ...state, running: false }));
    const closed = await call(claude, 'colab_status');
    assert.deepEqual([closed.result.app.running, closed.result.runtimes], [false, undefined]);
    assert.match(closed.result.app.next_step, /colab_call with tool "open"/);
    const opened = await call(claude, 'colab_call', { tool: 'open' });
    assert.ok(opened.ok, JSON.stringify(opened.error));
    assert.deepEqual([opened.result.data.opened, opened.result.data.running, opened.result.data.was_running], [true, true, false]);
    assert.equal((await call(claude, 'colab_status')).result.app.running, true);

    // The operator does not let sessions operate Colab: nothing of it works for them, and the load says so.
    await service.admin('PUT', '/api/v1/settings', { colab_sessions: false });
    for (const [tool, args] of [['colab_status', {}], ['colab_call', { tool: 'list_runtimes' }], ['colab_grab', { hardware: ['T4'], name: 'train-f' }], ['colab_keep_alive', { runtime: 'cli-made' }]]) {
      assert.equal((await call(claude, tool, args)).error.code, 'COLAB_LOCKED', tool);
    }
    await waitFor(async () => (await call(codex, 'running_load')).result.colab?.sessions_may_use === false, 8000, 'the load to say that sessions may not');
    assert.equal((await service.admin('GET', '/api/v1/bootstrap')).settings.colab_sessions, false);
    await assert.rejects(service.admin('PUT', '/api/v1/settings', { colab_sessions: 'no' }), { code: 'INVALID_ARGUMENT' });
    await service.admin('PUT', '/api/v1/settings', { colab_sessions: true });
    assert.ok((await call(claude, 'colab_status')).ok);
  });

  it('shapes and bounds what it passes on', () => {
    const shaped = shapeColab({ status: { installed: true, running: true, control: 'on', changes: 'off', version: '1.0', next_step: 'Reading works. Call playground_open.' } }, 0);
    assert.deepEqual(shaped, { app: { installed: true, running: true, control: 'on', changes: 'off', version: '1.0', next_step: 'Reading works. Call colab_call with tool "open".' }, read_at: '1970-01-01T00:00:00.000Z' });
    const missing = shapeColab({ status: { installed: false, running: false, next_step: 'not found' } }, 0);
    assert.deepEqual([missing.app.installed, missing.units, missing.runtimes], [false, undefined, undefined]);
    const many = shapeColab({ status: { installed: true, running: true, control: 'on', changes: 'on', next_step: 'Ready.' }, runtimes: { runtimes: Array.from({ length: 60 }, (_, index) => ({ id: { account: 'a', endpoint: `e${index}`, name: null }, label: 'x'.repeat(200), hardware: 'T4' })) } }, 0);
    assert.deepEqual([many.runtimes.length, many.runtimes_total, many.runtimes[0].name.length], [48, 60, 80]);
    const long = bounded({ output: 'a'.repeat(20000) + 'END', list: Array.from({ length: 300 }, (_, index) => index) });
    assert.deepEqual([long.cut, long.value.output.length, long.value.output.endsWith('END'), long.value.list.length, long.value.list.at(-1)], [true, 16000, true, 200, 299]);
    assert.deepEqual(bounded({ a: 1, b: ['x'] }), { value: { a: 1, b: ['x'] }, cut: false });
  });
});
