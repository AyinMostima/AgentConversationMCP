// Test for what runs on this computer: the operator's view (a command line at
// work with where it works, under which account and who started it; each
// session with its windows), the count a dispatching session asks for before
// it starts more (running_load, against the operator's limits), and what the
// sessions decide and write down about single accounts (set_account_pool).
// Stand-in programs are started for this; whatever else runs on the machine is
// not asserted on, only counted around.
//
// Run: node --test test/mcp/running.spec.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const base = mkdtempSync(join(tmpdir(), `acm-running-${randomBytes(4).toString('hex')}-`));
const dataDir = join(base, 'data');
const CONVERSATION = 'a11ce5e5-0000-4000-8000-00000000c0de';
const INSTANCE = `cli-${randomBytes(6).toString('hex')}`;
let service;
let instance;
const workers = [];

async function cli(client, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...args]);
  return JSON.parse(stdout).result;
}
const call = (client, tool, args = {}) => cli(client, 'call', tool, '--json', JSON.stringify(args));
/** The code a call is refused with. */
async function refusal(client, tool, args) {
  try {
    await call(client, tool, args);
  } catch (failure) {
    return JSON.parse(failure.stdout).error.code;
  }
  return 'NO_ERROR';
}
const HOME = join(base, '.cockpit_tools', 'instances', 'codex', INSTANCE);
const account = (load, app = 'codex', pool = INSTANCE) => load.applications.find((entry) => entry.app === app)?.pools.find((entry) => entry.pool === pool);

/** One hook of Claude's, so that the conversation is a window the service knows by name. */
function hook(event, input) {
  return new Promise((done, fail) => {
    const hookArgs = instance.filter((value, index, all) => value !== '--mcp-port' && all[index - 1] !== '--mcp-port');
    const child = spawn(process.execPath, [join(repoRoot, 'src', 'mcp', 'hook.mjs'), '--client', 'claude', '--event', event, ...hookArgs], { stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '' } });
    child.stdout.resume();
    child.stderr.resume();
    child.once('error', fail);
    child.once('exit', done);
    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * A program that stands for a Codex worker, started as a conversation of Claude's starts
 * one: a task, in a folder, with the conversation's id handed down, under an account of a
 * multi-account tool (its own settings folder).
 */
function startWorker(folder) {
  const worker = spawn(join(base, 'codex.exe'), [join(base, 'wait.mjs'), 'exec', '-m', 'test-model-1', 'a task whose words are nobody else\'s business'], {
    cwd: folder,
    stdio: 'ignore',
    env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', CLAUDE_CODE_SESSION_ID: CONVERSATION, CODEX_HOME: HOME, SOME_SECRET: 'not-to-be-shown' },
  });
  workers.push(worker);
  return worker;
}

const running = () => service.admin('GET', '/api/v1/running');
const ours = (view) => view.processes.filter((entry) => entry.pool === INSTANCE);

describe('what runs on this computer', { concurrency: false, skip: process.platform !== 'win32' }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    // What the sessions of this computer have running meanwhile is not counted.
    service = await startService({ dataDir, ...ports, env: { ACM_SCAN_UNDER: base } });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    await cli('claude', 'call', 'get_session');
    await cli('codex', 'call', 'get_session');
    await hook('prompt', { session_id: CONVERSATION, cwd: 'C:\\work\\coordination' });
    mkdirSync(join(base, 'task folder'), { recursive: true });
    copyFileSync(process.execPath, join(base, 'codex.exe'));
    writeFileSync(join(base, 'wait.mjs'), 'setInterval(() => undefined, 1000);\n');
    startWorker(join(base, 'task folder'));
    await new Promise((done) => setTimeout(done, 800));
  });

  after(async () => {
    for (const worker of workers) {
      worker.kill();
    }
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
  });

  it('is for the operator only', async () => {
    const refused = await fetch(`${service.coreUrl}/api/v1/running`);
    assert.equal(refused.status, 401);
  });

  it('lists a command line at work with its folder, its model, its account and the conversation that started it', async () => {
    const view = await running();
    assert.equal(view.supported, true);
    const own = view.processes.find((entry) => entry.pid === workers[0].pid);
    assert.ok(own, 'the stand-in is listed');
    assert.deepEqual([own.app, own.role, own.program.toLowerCase(), own.model], ['codex', 'job', 'codex.exe', 'test-model-1']);
    assert.equal(own.cwd.toLowerCase(), join(base, 'task folder').toLowerCase());
    assert.ok(Date.now() - Date.parse(own.started_at) < 120000);
    // Under the account its settings folder names: an instance of a multi-account tool.
    assert.equal(own.pool, INSTANCE);
    // Started by the conversation whose id it inherited, named as the service names that window.
    assert.equal(own.opener.type, 'window');
    assert.equal(own.opener.app, 'claude');
    assert.match(own.opener.window.name, /^claude-/);
    assert.deepEqual([own.opener.window.display_name, own.opener.window.state], ['Claude', 'busy']);
    // Seen for the first time: too early to say how it is doing.
    assert.equal(own.activity.state, 'new');
    assert.ok(own.activity.processes >= 1);
    // Neither the task's words nor anything of its environment leaves the service.
    const sent = JSON.stringify(view);
    assert.ok(!sent.includes('nobody else'), 'no prompt');
    assert.ok(!sent.includes('not-to-be-shown') && !sent.includes('SOME_SECRET'), 'no environment');
    assert.ok(!sent.includes(CONVERSATION), 'no conversation id of a client');
    // With the process only the name of its account; where the account's settings are is on its record.
    assert.ok(!JSON.stringify(view.processes).includes('.cockpit_tools'), 'of the account folder only its name');
    assert.equal(account(view.load).home, HOME);
  });

  it('says how each session stands: its windows, and nothing wrong where nothing is', async () => {
    const view = await running();
    const claude = view.sessions.find((entry) => entry.agent_id === 'agt_claude');
    assert.deepEqual(claude.windows, { total: 1, busy: 1, watching: 0, idle: 0 });
    assert.deepEqual([claude.display_name, claude.provider, claude.linked, claude.out_of_quota, claude.recent_failure], ['Claude', 'anthropic', true, null, null]);
    assert.ok(Date.now() - Date.parse(claude.last_seen_at) < 120000);
    const codex = view.sessions.find((entry) => entry.agent_id === 'agt_codex');
    assert.deepEqual(codex.windows, { total: 0, busy: 0, watching: 0, idle: 0 });
    // Out of quota is said with the session whose client it is.
    const until = new Date(Date.now() + 3600_000).toISOString();
    await service.admin('POST', '/api/v1/delivery/limit', { client: 'claude', until, detail: 'usage limit reached' });
    assert.equal((await running()).sessions.find((entry) => entry.agent_id === 'agt_claude').out_of_quota.until, until);
    await service.admin('POST', '/api/v1/delivery/limit', { client: 'claude' });
  });

  it('counts the tasks for a session that is about to start more, per application and per account', async () => {
    startWorker(join(base, 'task folder'));
    await new Promise((done) => setTimeout(done, 12000));
    const load = await call('claude', 'running_load');
    const codex = load.applications.find((entry) => entry.app === 'codex');
    const own = account(load);
    // Two tasks under that account; the limits are the defaults. The account was remembered
    // with the folder of its settings: what the next task under it is started with.
    assert.deepEqual([own.tasks, own.limit, own.room, load.per_account_limit, load.tasks.limit], [2, 6, 4, 6, 12]);
    assert.equal(own.home, HOME);
    assert.deepEqual([load.accounts_adjustable, load.accounts_adjusted], [true, false]);
    assert.ok(codex.tasks >= 2 && load.tasks.running >= codex.tasks, JSON.stringify(load.tasks));
    assert.equal(load.tasks.room, Math.max(0, 12 - load.tasks.running));
    // Who started them, by the name of the window; counts only, no folder and no id.
    assert.ok(load.started_by.some((entry) => /^claude-/.test(entry.window) && entry.tasks === 2), JSON.stringify(load.started_by));
    const sent = JSON.stringify(load);
    assert.ok(!sent.includes('task folder') && !sent.includes(CONVERSATION), 'no folder and no conversation id');
    assert.ok(Buffer.byteLength(sent) < 6000, `the summary is ${Buffer.byteLength(sent)} bytes`);
    // Another application asks the same; a session that is not active may not.
    assert.equal((await call('codex', 'running_load')).per_account_limit, 6);
  });

  it('follows the operator\'s limits, and says in check_in when they are reached', async () => {
    assert.deepEqual([(await service.admin('GET', '/api/v1/bootstrap')).settings.parallel_limit_total, (await service.admin('GET', '/api/v1/bootstrap')).settings.parallel_limit_per_pool], [12, 6]);
    // One task per account, and as many in all as run right now: the limit is reached and passed.
    const before = await running();
    const settings = await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 1, parallel_limit_total: Math.max(1, before.load.tasks.running) });
    assert.equal(settings.parallel_limit_per_pool, 1);
    const load = await call('claude', 'running_load');
    assert.equal(load.over_limit, true);
    assert.deepEqual([account(load).tasks, account(load).limit, account(load).room], [2, 1, 0]);
    assert.equal(load.tasks.room, 0);
    // The limit in all is reached, not passed; the account is passed, and is named.
    assert.match(load.advice, /The limit is reached\. Start a task only after one has finished\./);
    assert.match(load.advice, /accounts_over_limit/);
    assert.deepEqual(load.accounts_over_limit.find((entry) => entry.pool === account(load).pool), { app: 'codex', pool: account(load).pool, tasks: 2, limit: 1 });
    const told = (await call('claude', 'check_in')).load_warning;
    assert.match(told, /command-line task\(s\) run on this computer; the operator allows \d+ in all and 1 per account\. Start no further/);
    // One more than runs is allowed in all: that is passed too, and nothing more is started at all.
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_total: Math.max(1, before.load.tasks.running - 1) });
    assert.match((await call('claude', 'running_load')).advice, /More tasks run than the operator allows\. Start none until enough have finished\./);
    // Room in all, and one account over its own limit: the account is named, and where the next task goes
    // instead. "Start nothing" is not said: with room in sight it would not be believed.
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_total: 0 });
    const roomy = await call('claude', 'running_load');
    assert.equal(roomy.over_limit, true);
    assert.match(roomy.advice, /^There is room\./);
    assert.match(roomy.advice, /start nothing more under those\. A task started without an account's folder \(home\) runs under the default account\./);
    const named = (await call('claude', 'check_in')).load_warning;
    assert.ok(named.includes(`codex account "${account(roomy).pool}" runs 2 (the operator allows 1)`), named);
    assert.match(named, /Start nothing more under an account that is over its limit\./);
    assert.match(named, /Start the next codex task under account "[^"]+"\.|No codex account takes a task now/);
    assert.ok(!/Start no further/.test(named), named);
    assert.ok(Buffer.byteLength(named) < 1500, `the warning is ${Buffer.byteLength(named)} bytes`);
    // No limit at all: nothing is over, and no limit warning is shown (unrelated host pile-up warnings may still appear).
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 0, parallel_limit_total: 0 });
    const free = await call('claude', 'running_load');
    assert.deepEqual([free.over_limit, free.tasks.limit, free.tasks.room, free.per_account_limit], [false, null, null, null]);
    const freeWarning = (await call('claude', 'check_in')).load_warning;
    assert.ok(freeWarning === null || /tasks pile up under account/.test(freeWarning), String(freeWarning));
    await assert.rejects(service.admin('PUT', '/api/v1/settings', { parallel_limit_total: -1 }), { code: 'INVALID_ARGUMENT' });
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 6, parallel_limit_total: 12 });
  });

  it('lets a session give an account its own limit, rest it, and write down how it is started', async () => {
    const launcher = 'cockpit tools > Codex > this instance; or set CODEX_HOME to home and run codex exec';
    const set = await call('claude', 'set_account_pool', { app: 'codex', pool: INSTANCE, limit: 3, label: 'Plus A', launcher, workdir: 'F:\\work\\project' });
    // The account as it is on record now, and the load with it.
    assert.deepEqual([set.account.limit, set.account.label, set.account.launcher, set.account.workdir, set.account.home], [3, 'Plus A', launcher, 'F:\\work\\project', HOME]);
    assert.ok(set.account.changed_by.length > 0 && Date.now() - Date.parse(set.account.changed_at) < 60000);
    assert.deepEqual([account(set).tasks, account(set).limit, account(set).own_limit, account(set).room, account(set).label], [2, 3, true, 1, 'Plus A']);
    assert.equal(set.accounts_adjusted, true);
    // Another session that is about to dispatch reads the same, and corrects what it knows better.
    const read = account(await call('codex', 'running_load'));
    assert.deepEqual([read.limit, read.label, read.launcher, read.workdir, read.home], [3, 'Plus A', launcher, 'F:\\work\\project', HOME]);
    assert.ok(!('changed_by' in read), 'who changed it is the operator\'s to see');
    const corrected = await call('codex', 'set_account_pool', { app: 'codex', pool: INSTANCE, workdir: 'F:\\work\\other', note: 'weekly quota resets on Monday' });
    assert.deepEqual([corrected.account.workdir, corrected.account.note, corrected.account.limit, corrected.account.launcher], ['F:\\work\\other', 'weekly quota resets on Monday', 3, launcher]);
    assert.notEqual(corrected.account.changed_by, set.account.changed_by);
    // It ran into its vendor's limit: no task under it until then, whatever its limit.
    const until = new Date(Date.now() + 3600_000).toISOString();
    const resting = await call('claude', 'set_account_pool', { app: 'codex', pool: INSTANCE, rest_until: until });
    assert.deepEqual([account(resting).room, account(resting).resting_until, account(resting).limit], [0, until, 3]);
    assert.equal(account((await running()).load).changed_by, resting.account.changed_by);
    // One account in full, on request; and one that nobody wrote anything about.
    const asked = await call('codex', 'running_load', { app: 'codex', pool: INSTANCE });
    assert.deepEqual([asked.account.resting_until, asked.account.workdir, asked.account.home], [until, 'F:\\work\\other', HOME]);
    assert.deepEqual((await call('codex', 'running_load', { app: 'antigravity' })).account, { app: 'antigravity', pool: 'default', on_record: false });
    // Within bounds: not more than everything together, not a time that is past, and nothing changes then.
    assert.equal(await refusal('claude', 'set_account_pool', { app: 'codex', pool: INSTANCE, limit: 13 }), 'INVALID_ARGUMENT');
    assert.equal(await refusal('claude', 'set_account_pool', { app: 'codex', pool: INSTANCE, rest_until: '2020-01-01T00:00:00Z' }), 'INVALID_ARGUMENT');
    assert.equal(await refusal('claude', 'set_account_pool', { app: 'codex', pool: INSTANCE }), 'INVALID_ARGUMENT');
    assert.equal(account(await call('claude', 'set_account_pool', { app: 'codex', pool: INSTANCE, rest_until: null })).room, 1);
    // An account nothing runs under yet is put on record, and listed from then on.
    const spare = await call('claude', 'set_account_pool', { app: 'grok-build', pool: 'spare', label: 'Reserve', launcher: 'grok --always-approve' });
    assert.deepEqual(account(spare, 'grok-build', 'spare'), { pool: 'spare', tasks: 0, limit: 6, room: 6, label: 'Reserve', launcher: 'grok --always-approve' });
    assert.equal(account(await call('claude', 'set_account_pool', { app: 'grok-build', pool: 'spare', forget: true }), 'grok-build', 'spare'), undefined);
  });

  it('tells how accounts are started only as far as an answer may grow', async () => {
    const long = (letter) => letter.repeat(200);
    for (let index = 0; index < 8; index += 1) {
      await service.admin('PUT', '/api/v1/running/pools', { app: 'grok-build', pool: `wide-${index}`, home: long('h'), launcher: long('l'), workdir: long('w'), note: 'n'.repeat(120) });
    }
    const load = await call('claude', 'running_load');
    const wide = load.applications.find((entry) => entry.app === 'grok-build').pools;
    assert.equal(wide.length, 8);
    // Some are told in full, the rest say that there is more; one account at a time gives it.
    assert.ok(wide.some((entry) => entry.home === long('h')) && wide.some((entry) => entry.more === true && !('home' in entry)), JSON.stringify(wide.map((entry) => Object.keys(entry))));
    assert.ok(Buffer.byteLength(JSON.stringify(load)) < 9000, `the load is ${Buffer.byteLength(JSON.stringify(load))} bytes`);
    const cut = wide.find((entry) => entry.more === true).pool;
    assert.equal((await call('claude', 'running_load', { app: 'grok-build', pool: cut })).account.launcher, long('l'));
    // The operator sees every one of them.
    assert.ok((await running()).load.applications.find((entry) => entry.app === 'grok-build').pools.every((entry) => entry.workdir === long('w')));
    for (let index = 0; index < 8; index += 1) {
      await service.admin('PUT', '/api/v1/running/pools', { app: 'grok-build', pool: `wide-${index}`, forget: true });
    }
    assert.ok(!JSON.stringify((await running()).load).includes('wide-'));
  });

  it('leaves the last word to the operator: any limit, no changes by sessions, everything back at once', async () => {
    // The operator is not bound by the total.
    const raised = await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: INSTANCE, limit: 40 });
    assert.deepEqual([account(raised).limit, raised.account.changed_by], [40, 'operator']);
    const settings = await service.admin('PUT', '/api/v1/settings', { parallel_agents_adjust: false });
    assert.equal(settings.parallel_agents_adjust, false);
    assert.equal(await refusal('claude', 'set_account_pool', { app: 'codex', pool: INSTANCE, limit: 2 }), 'POOLS_LOCKED');
    assert.equal(await refusal('claude', 'set_account_pool', { app: 'codex', pool: INSTANCE, note: 'x' }), 'POOLS_LOCKED');
    const locked = await call('claude', 'running_load');
    assert.deepEqual([locked.accounts_adjustable, account(locked).limit], [false, 40]);
    // Limits and rests go; what was written down about the account stays.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: INSTANCE, rest_until: new Date(Date.now() + 3600_000).toISOString() });
    const restored = await service.admin('DELETE', '/api/v1/running/pools');
    assert.deepEqual([account(restored).limit, account(restored).room, account(restored).label, account(restored).workdir, restored.accounts_adjusted], [6, 4, 'Plus A', 'F:\\work\\other', false]);
    assert.ok(!('own_limit' in account(restored)) && !('resting_until' in account(restored)));
    assert.equal((await service.admin('PUT', '/api/v1/settings', { parallel_agents_adjust: true })).parallel_agents_adjust, true);
    await assert.rejects(service.admin('PUT', '/api/v1/running/pools', { app: 'notepad', limit: 1 }), { code: 'INVALID_ARGUMENT' });
  });

  it('starts the next task under the account the operator put first, and under a reserve only when nothing else has room', async () => {
    const codex = (load) => load.applications.find((entry) => entry.app === 'codex');
    const rest = new Date(Date.now() + 3600_000).toISOString();
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 0, parallel_limit_total: 0 });
    for (const pool of ['rank-a', 'rank-b']) {
      await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool, label: pool });
    }
    const first = await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'rank-b', priority: 'first' });
    assert.equal(first.account.priority, 'first');
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'rank-a', priority: 'last' });
    // A session is told the order, and the one account to start under.
    let told = codex(await call('claude', 'running_load'));
    assert.equal(told.start_under, 'rank-b');
    assert.deepEqual([told.pools[0].pool, told.pools[0].priority], ['rank-b', 'first']);
    assert.deepEqual([told.pools.at(-1).pool, told.pools.at(-1).priority], ['rank-a', 'last']);
    assert.ok(told.pools.slice(1, -1).every((pool) => !('priority' in pool)));
    assert.match((await call('claude', 'running_load')).advice, /start_under/);
    // The order is the operator's: a session cannot change it, and only the three places exist.
    assert.equal(await refusal('claude', 'set_account_pool', { app: 'codex', pool: 'rank-a', priority: 'first' }), 'INVALID_ARGUMENT');
    await assert.rejects(service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'rank-a', priority: 'top' }), { code: 'INVALID_ARGUMENT' });
    // The first one rests: an account of usual place takes over, not the reserve.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'rank-b', rest_until: rest });
    told = codex(await call('claude', 'running_load'));
    assert.ok(told.start_under !== null && !['rank-a', 'rank-b'].includes(told.start_under), String(told.start_under));
    // Nothing else has room: now the reserve.
    for (const pool of told.pools.filter((entry) => !['rank-a', 'rank-b'].includes(entry.pool))) {
      await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: pool.pool, rest_until: rest });
    }
    assert.equal(codex(await call('claude', 'running_load')).start_under, 'rank-a');
    // Not even that: nothing to start under.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'rank-a', rest_until: rest });
    assert.equal(codex(await call('claude', 'running_load')).start_under, null);
    // Putting limits and rests back leaves the order; "normal" takes an account out of it.
    const restored = await service.admin('DELETE', '/api/v1/running/pools');
    assert.equal(codex(restored).start_under, 'rank-b');
    const usual = await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'rank-b', priority: 'normal' });
    assert.ok(!('priority' in usual.account));
    for (const pool of ['rank-a', 'rank-b']) {
      await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool, forget: true });
    }
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 6, parallel_limit_total: 12 });
  });

  it('spreads the next tasks over the accounts by the quota each has left, written down where no tool reads it', async () => {
    const agy = (load) => load.applications.find((entry) => entry.app === 'antigravity');
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 0, parallel_limit_total: 0 });
    const reset = new Date(Date.now() + 5 * 3600_000).toISOString();
    // Two Antigravity accounts nobody's tool reads: one with 90% left, one with 30%.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'antigravity', pool: 'agy-a', quota_left: 90 });
    const told = await call('claude', 'set_account_pool', { app: 'antigravity', pool: 'agy-b', quota_left: 30, quota_resets_at: reset });
    assert.equal(told.account.quota_left, 30);
    // Put first, so that whatever runs on this computer under the usual account does not come between.
    for (const pool of ['agy-a', 'agy-b']) {
      await service.admin('PUT', '/api/v1/running/pools', { app: 'antigravity', pool, priority: 'first' });
    }
    let load = agy(await call('claude', 'running_load'));
    const b = load.pools.find((entry) => entry.pool === 'agy-b');
    assert.deepEqual([b.quota.left_percent, typeof b.quota.told_at, b.quota.resets_at.slice(0, 16)], [30, 'string', reset.slice(0, 16)]);
    // Not one account until it is used up: three to the fuller one, one to the other.
    assert.equal(load.start_under, 'agy-a');
    assert.deepEqual(load.start_order, ['agy-a', 'agy-a', 'agy-b', 'agy-a']);
    assert.match((await call('claude', 'running_load')).advice, /start_order/);
    // The operator says the other one is three times as big: they take turns.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'antigravity', pool: 'agy-b', weight: 3 });
    load = agy(await call('claude', 'running_load'));
    assert.deepEqual([load.pools.find((entry) => entry.pool === 'agy-b').weight, load.start_order], [3, ['agy-a', 'agy-b', 'agy-a', 'agy-b']]);
    // A share is the operator's to say.
    assert.equal(await refusal('claude', 'set_account_pool', { app: 'antigravity', pool: 'agy-a', weight: 9 }), 'INVALID_ARGUMENT');
    // Used up until its window starts anew: out of quota till then, and the other takes every task.
    await call('claude', 'set_account_pool', { app: 'antigravity', pool: 'agy-b', quota_left: 0 });
    load = agy(await call('claude', 'running_load'));
    const out = load.pools.find((entry) => entry.pool === 'agy-b');
    assert.deepEqual([out.room, out.out_of_quota_until.slice(0, 16), load.start_under, 'start_order' in load], [0, reset.slice(0, 16), 'agy-a', false]);
    // Down to what the operator keeps of it: no task either.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'antigravity', pool: 'agy-a', reserve_percent: 90 });
    assert.equal(agy(await call('claude', 'running_load')).start_under, null);
    for (const pool of ['agy-a', 'agy-b']) {
      await service.admin('PUT', '/api/v1/running/pools', { app: 'antigravity', pool, forget: true });
    }
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 6, parallel_limit_total: 12 });
  });

  it('hands the next task to the application the operator prefers, the next one when it has no room', async () => {
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 0, parallel_limit_total: 0 });
    const rest = new Date(Date.now() + 3600_000).toISOString();
    // Nothing said: nothing told.
    let load = await call('claude', 'running_load');
    assert.ok(!('agent_order' in load) && !('start_with' in load));
    const settings = await service.admin('PUT', '/api/v1/settings', { agent_order: ['grok-build', 'antigravity'] });
    assert.deepEqual(settings.agent_order, ['grok-build', 'antigravity']);
    // An application nothing is known of takes the task under its usual account.
    load = await call('claude', 'running_load');
    assert.deepEqual([load.agent_order, load.start_with], [['grok-build', 'antigravity'], { app: 'grok-build', pool: 'default' }]);
    assert.match(load.advice, /agent_order/);
    // It rests: the next application in the order.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'grok-build', rest_until: rest });
    assert.equal((await call('claude', 'running_load')).start_with.app, 'antigravity');
    // A reserve account of the first comes only after every other application.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'grok-build', pool: 'gb-reserve', priority: 'last' });
    assert.equal((await call('claude', 'running_load')).start_with.app, 'antigravity');
    await service.admin('PUT', '/api/v1/settings', { agent_order: ['grok-build'] });
    assert.deepEqual((await call('claude', 'running_load')).start_with, { app: 'grok-build', pool: 'gb-reserve' });
    // Only applications there are, each once.
    for (const wrong of [['notepad'], ['codex', 'codex'], 'codex']) {
      await assert.rejects(service.admin('PUT', '/api/v1/settings', { agent_order: wrong }), { code: 'INVALID_ARGUMENT' });
    }
    // An empty list says nothing again.
    assert.deepEqual((await service.admin('PUT', '/api/v1/settings', { agent_order: [] })).agent_order, []);
    assert.ok(!('start_with' in (await call('claude', 'running_load'))));
    for (const pool of ['default', 'gb-reserve']) {
      await service.admin('PUT', '/api/v1/running/pools', { app: 'grok-build', pool, forget: true });
    }
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 6, parallel_limit_total: 12 });
  });

  it('says in check_in when tasks pile up under one account while the next should start under another', async () => {
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 0, parallel_limit_total: 0 });
    startWorker(join(base, 'task folder'));
    await new Promise((done) => setTimeout(done, 12000));
    assert.equal(account(await call('claude', 'running_load')).tasks, 3);
    // The operator puts another account first: the next task goes there, and every check_in says so.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'spare-next', priority: 'first' });
    const told = (await call('claude', 'check_in')).load_warning;
    // The account named is the one that runs the most: ours, or one of this computer's own that runs more.
    assert.match(told, /codex tasks pile up under account "[^"]+" \((\d+)\) while "spare-next" runs 0: start the next codex task under "spare-next" with its home\./);
    assert.ok(Number(/pile up under account "[^"]+" \((\d+)\)/.exec(told)[1]) >= 3, told);
    assert.ok(Buffer.byteLength(told) < 800, `the warning is ${Buffer.byteLength(told)} bytes`);
    // Once the next one goes to the account that runs them, nothing is said about them.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'spare-next', forget: true });
    const after = (await call('claude', 'check_in')).load_warning;
    assert.ok(after === null || !after.includes('spare-next'), String(after));
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 6, parallel_limit_total: 12 });
  });

  it('follows a process from look to look, and forgets it once it is gone', async () => {
    const again = (await running()).processes.find((entry) => entry.pid === workers[0].pid);
    assert.ok(again.activity.watched_seconds >= 0);
    assert.ok(['new', 'working', 'quiet'].includes(again.activity.state));
    const pids = workers.map((worker) => worker.pid);
    for (const worker of workers.splice(0)) {
      worker.kill();
      await new Promise((done) => worker.once('exit', done));
    }
    const left = await running();
    assert.ok(!left.processes.some((entry) => pids.includes(entry.pid)));
    assert.deepEqual(ours(left), []);
    // The account stays on record with nothing at work under it: whoever dispatches next knows it is there.
    assert.deepEqual([account(left.load).tasks, account(left.load).room, account(left.load).home], [0, 6, HOME]);
  });
});
