// Test for accounts told apart, against the real service, the real bridge, the
// real hook program and the real link to Cockpit Tools (with a stand-in for its
// command line and a register of instances made for the test): one application
// runs under several accounts, each with a quota of its own. The quota of one
// being used up stops the conversations of that account and no other; who is
// behind an account folder and how much it has left is read from the
// multi-account tool, with names shortened before they leave the gateway.
//
// Run: node --test test/mcp/accounts.spec.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { findCli, instancesOf, lacksAgora, poolOf, quotaOf, quotaProblem, readAccounts, renewalLog, shortName, signInOf, startCockpitLink, steadyReset, wantsRefresh } from '../../src/mcp/cockpit.mjs';
import { openCockpitMcp } from '../../src/mcp/cockpit-mcp.mjs';
import { findSignInProblems } from '../../src/mcp/alerts.mjs';
import { accountOf } from '../../src/mcp/hook.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-accounts-${runId}-`));
const dataDir = join(base, 'data');
const queuedFile = join(base, 'queued.jsonl');
const standIn = join(base, 'codex-stand-in.mjs');
// Stands in for "codex queue": the conversation it was asked to continue, and the account folder it was pointed at.
writeFileSync(standIn, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(queuedFile)}, JSON.stringify({ thread: process.argv[2], home: process.env.CODEX_HOME ?? null }) + '\\n');\n`);

// What Cockpit Tools has on this computer, as far as the link reads it.
const cockpit = join(base, 'cockpit');
const folder = (name) => join(cockpit, 'instances', 'codex', name);
const INSTANCES = [
  { platform: 'codex', instance: 'i-1', folder: folder('cli-aaa'), account_id: 'codex_a' },
  { platform: 'codex', instance: 'i-2', folder: folder('cli-bbb'), account_id: 'codex_b' },
  { platform: 'codex', instance: 'i-3', folder: folder('inst-ccc'), account_id: 'codex_b' },
  { platform: 'codex', instance: 'i-4', folder: folder('cli-key'), account_id: 'codex_key' },
  // The application's usual account, and a platform that is no application here: not the link's to speak for.
  { platform: 'codex', instance: '__default__', folder: join(base, 'home', '.codex'), account_id: 'codex_a' },
  { platform: 'windsurf', instance: 'i-9', folder: join(cockpit, 'instances', 'windsurf', 'w-1'), account_id: 'ws_1' },
];
const resetAt = Math.floor(Date.now() / 1000) + 2 * 86400;
const state = join(base, 'cockpit-state');
mkdirSync(state, { recursive: true });
// Each Codex folder carries AGORA's MCP entry, as the installed ones do.
const withAgora = "[mcp_servers.acm]\ncommand = 'node'\nargs = ['stdio.mjs', '--client', 'codex']\n";
for (const name of ['cli-aaa', 'cli-bbb', 'inst-ccc', 'cli-key']) {
  mkdirSync(folder(name), { recursive: true });
  writeFileSync(join(folder(name), 'config.toml'), withAgora);
}
mkdirSync(cockpit, { recursive: true });
// Stands in for cockpit-cli: answers "account list" and "account quota" as the real one does, and writes down what it was asked.
const fakeCli = join(base, 'cockpit-cli.mjs');
writeFileSync(fakeCli, `import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const [state, ...asked] = process.argv.slice(2);
appendFileSync(join(state, 'calls.log'), asked.join(' ') + '\\n');
const now = Math.floor(Date.now() / 1000);
const [group, verb, platform, id] = asked;
if (group === 'account' && verb === 'codex-status') {
  // Which account the tool itself has selected for the application: not thereby the usual one.
  console.log(JSON.stringify({ boundAccountId: 'codex_a', instanceId: '__default__', launchMode: 'app', running: false }));
  process.exit(0);
}
if (group !== 'account' || platform !== 'codex' || asked.at(-1) !== '--json') {
  console.error('Error: unknown');
  process.exit(2);
}
if (verb === 'list') {
  console.log(JSON.stringify([
    { id: 'codex_a', email: 'firstperson@example.com', name: null, plan: 'promax', tags: [] },
    { id: 'codex_b', email: 'second@example.org', name: null, plan: 'plus', tags: [] },
    { id: 'codex_key', email: 'api-key', name: 'api.reseller.example', plan: 'API_KEY', tags: [] },
    // Added in the tool a moment ago: no instance folder runs under it yet.
    { id: 'codex_new', email: 'newcomer@example.net', name: null, plan: 'plus', tags: [] },
  ]));
} else if (verb === 'quota') {
  const data = id === 'codex_a' ? { hourly: { remainingPercent: existsSync(join(state, 'refilled')) ? 80 : 0, resetAt: ${resetAt}, windowMinutes: 10080 }, resetCreditsAvailable: 0 }
    : id === 'codex_b' ? { hourly: { remainingPercent: 97, resetAt: now + 3600, windowMinutes: 300 }, weekly: { remainingPercent: 95, resetAt: ${resetAt + 5 * 86400}, windowMinutes: 10080 } }
    : id === 'codex_new' ? { hourly: { remainingPercent: 60, resetAt: now + 7200, windowMinutes: 300 } }
    : { providerUsage: existsSync(join(state, 'spent')) ? { balance: 0, remaining: 0, todayCost: 12.5 } : { balance: 12.5, remaining: 12.5, todayCost: 1 } };
  const status = id === 'codex_b' && existsSync(join(state, 'stale')) ? 'stale' : 'available';
  console.log(JSON.stringify({ accountId: id, platform, quota: { data, status, updatedAt: now - 60 } }));
} else {
  process.exit(2);
}
`);
/** Writes Cockpit's register of instances: the SQLite file where this Node can, and the list beside it. */
async function register(dir, rows) {
  writeFileSync(join(dir, 'codex_instances.json'), JSON.stringify({ instances: rows.filter((row) => row.platform === 'codex' && row.instance !== '__default__').map((row) => ({ id: row.instance, userDataDir: row.folder, bindAccountId: row.account_id })) }));
  const emit = process.emitWarning;
  try {
    process.emitWarning = () => undefined;
    const { DatabaseSync } = await import('node:sqlite');
    const database = new DatabaseSync(join(dir, 'instance_registry.sqlite'));
    database.exec('CREATE TABLE instance_profiles (registry TEXT NOT NULL, position INTEGER NOT NULL, instance_id TEXT NOT NULL, user_data_dir TEXT NOT NULL, account_id TEXT, profile TEXT NOT NULL, PRIMARY KEY(registry, position))');
    const insert = database.prepare('INSERT INTO instance_profiles VALUES (?, ?, ?, ?, ?, ?)');
    rows.forEach((row, position) => insert.run(`${row.platform}_instances.json`, position, row.instance, row.folder, row.account_id, '{}'));
    database.close();
    return true;
  } catch {
    return false;
  } finally {
    process.emitWarning = emit;
  }
}

process.env.ACM_DISPATCH_INTERVAL_MS = '250';
process.env.ACM_DISPATCH_COMMANDS = JSON.stringify({ codex: [process.execPath, standIn] });
process.env.ACM_COCKPIT = 'on';
process.env.ACM_COCKPIT_INTERVAL_MS = '700';
process.env.ACM_COCKPIT_CLI = JSON.stringify([process.execPath, fakeCli, state]);
process.env.COCKPIT_TOOLS_DATA_DIR = cockpit;

let service;
let instance;
let codex;
let claude;
let lobby;
let key = 0;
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
async function call(sdk, name, args = {}, meta = undefined) {
  const response = await sdk.callTool({ name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) });
  return response.isError ? { ok: false, error: response.structuredContent.error } : { ok: true, result: response.structuredContent };
}
const alpha = { threadId: 'thread-alpha', 'x-codex-turn-metadata': { thread_id: 'thread-alpha', thread_source: 'user' } };
const beta = { threadId: 'thread-beta', 'x-codex-turn-metadata': { thread_id: 'thread-beta', thread_source: 'user' } };
/** Runs the hook program as the client would for one conversation, with the environment its application gives it. */
function hook(client, event, input, env = {}) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(repoRoot, 'src', 'mcp', 'hook.mjs'), '--client', client, '--event', event, '--data-dir', dataDir, '--core-port', instance[3]], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.once('error', fail);
    child.once('exit', () => done(stdout === '' ? '' : JSON.parse(stdout).hookSpecificOutput.additionalContext));
    child.stdin.end(JSON.stringify(input));
  });
}
// The second conversation runs in an instance of the multi-account tool.
const SECOND = { CODEX_HOME: folder('cli-bbb') };
const queued = () => (existsSync(queuedFile) ? readFileSync(queuedFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
const say = (body, extra = {}) => call(claude, 'send_message', { conversation_id: lobby, body, idempotency_key: `k${++key}`, ...extra });
const rosterOf = async (sdk, name, meta) => (await call(sdk, 'check_in', {}, meta)).result.project_sessions.find((entry) => entry.display_name === name);
const windowOf = (entry, name) => entry.windows.find((window) => window.name === name);
const limit = (body) => service.admin('POST', '/api/v1/delivery/limit', body);
const pools = async () => (await call(claude, 'running_load')).result.applications.find((entry) => entry.app === 'codex')?.pools ?? [];
const pool = async (name) => (await pools()).find((entry) => entry.pool === name);
const soon = () => new Date(Date.now() + 3600_000).toISOString();

describe('accounts of one application, told apart', { concurrency: false }, () => {
  before(async () => {
    await register(cockpit, INSTANCES);
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    // Keep parallel ceilings high so ambient CLI tasks on the host do not zero out pool room during quota tests.
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 200, parallel_limit_total: 500 });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    codex = await bridge('codex');
    claude = await bridge('claude', { CLAUDE_CODE_SESSION_ID: 'conv-lead' });
    lobby = (await call(claude, 'check_in')).result.conversations.find((entry) => entry.kind === 'lobby').conversation_id;
    await call(codex, 'check_in', {}, alpha);
    await call(codex, 'check_in', {}, beta);
    await call(codex, 'name_window', { name: 'alpha' }, alpha);
    await call(codex, 'name_window', { name: 'beta' }, beta);
  });

  after(async () => {
    for (const sdk of open) {
      await sdk.close().catch(() => undefined);
    }
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('knows which account a conversation runs under, from where its application is pointed', async () => {
    assert.equal(accountOf('codex', {}), 'default');
    assert.equal(accountOf('codex', { CODEX_HOME: 'C:\\Users\\someone\\.codex\\' }), 'default');
    assert.equal(accountOf('codex', SECOND), 'cli-bbb');
    assert.equal(accountOf('claude', { CLAUDE_CONFIG_DIR: '/home/someone/.cockpit_tools/instances/claude/cli-1/' }), 'cli-1');
    assert.equal(accountOf('antigravity', { CODEX_HOME: 'x' }), 'default');
    await hook('codex', 'start', { session_id: 'thread-alpha' });
    await hook('codex', 'start', { session_id: 'thread-beta' }, SECOND);
    const entry = await rosterOf(claude, 'Codex');
    assert.deepEqual([windowOf(entry, 'alpha').account, windowOf(entry, 'beta').account], [undefined, 'cli-bbb']);
    // Back under the usual account: said as plainly.
    await hook('codex', 'prompt', { session_id: 'thread-beta' });
    assert.equal(windowOf(await rosterOf(claude, 'Codex'), 'beta').account, undefined);
    await hook('codex', 'prompt', { session_id: 'thread-beta' }, SECOND);
    assert.equal(windowOf(await rosterOf(claude, 'Codex'), 'beta').account, 'cli-bbb');
  });

  it('reads who is behind each account folder and how much it has left from the multi-account tool', async () => {
    await waitFor(async () => (await pool('cli-key')) !== undefined, 20000, 'the link to tell the accounts');
    const first = await pool('cli-aaa');
    // Nothing left: out of quota until its window starts anew, and no room whatever its limit.
    assert.deepEqual([first.account, first.plan, first.quota.left_percent, first.room], ['fir...@example.com', 'promax', 0, 0]);
    assert.equal(first.out_of_quota_until, new Date(resetAt * 1000).toISOString());
    assert.equal(first.quota.resets_at, first.out_of_quota_until);
    // The tightest of its windows is told; two folders of one account are said to share it.
    const second = await pool('cli-bbb');
    assert.deepEqual([second.account, second.plan, second.quota.left_percent, second.shares_account_with, second.account_tasks], ['sec...@example.org', 'plus', 95, ['inst-ccc'], 0]);
    assert.equal(second.out_of_quota_until, undefined);
    assert.ok(second.room > 0 && second.home.endsWith('cli-bbb'));
    assert.deepEqual((await pool('inst-ccc')).shares_account_with, ['cli-bbb']);
    // A prepaid key: what is left on it, and a name that is no address.
    const keyed = await pool('cli-key');
    assert.match(keyed.account, /^API key [0-9a-f]{6}$/);
    assert.deepEqual([keyed.plan, keyed.balance, keyed.quota], ['api_key', '12.50', undefined]);
    // The usual account is listed, and is nobody's until the operator says whose: not what the tool
    // has selected, nor a platform that is no application here.
    // (Tasks that really run on this computer may add accounts of their own to the list.)
    const listed = (await pools()).map((entry) => entry.pool);
    assert.ok(['default', 'cli-aaa', 'cli-bbb', 'cli-key', 'inst-ccc'].every((name) => listed.includes(name)), listed.join(' '));
    const usual = await pool('default');
    assert.ok(!listed.includes('.codex') && !listed.includes('w-1') && usual.account === undefined && usual.account_key === undefined, listed.join(' '));
    // Folders of one account carry the same key, which says nothing about the account.
    assert.match(second.account_key, /^[0-9a-f]{6}$/);
    assert.equal((await pool('inst-ccc')).account_key, second.account_key);
    assert.notEqual(first.account_key, second.account_key);
    // The operator is told where this comes from; nobody is told an address in full, or a key's provider.
    const view = await service.admin('GET', '/api/v1/running');
    // The kind of window is for the operator's page, not for whoever hands out work.
    const shown = view.load.applications.find((entry) => entry.app === 'codex').pools.find((entry) => entry.pool === 'cli-aaa');
    assert.equal(shown.quota.window_minutes, 10080);
    assert.equal('reset_credits' in shown.quota, false);
    assert.deepEqual([view.load.link.source, view.load.link.accounts, view.load.link.folders, view.load.link.fresh, view.load.link.problem], ['cockpit', 4, 4, true, null]);
    const application = view.load.applications.find((entry) => entry.app === 'codex');
    // What the operator can choose the usual account from: the three accounts the tool manages.
    assert.deepEqual(application.tool_accounts.map((entry) => entry.account.replace(/[0-9a-f]{6}$/, '#')).sort(), ['API key #', 'fir...@example.com', 'new...@example.net', 'sec...@example.org']);
    assert.deepEqual(application.tool_accounts.filter((entry) => entry.current).map((entry) => entry.account), ['fir...@example.com']);
    assert.equal(application.main_account, null);
    const shared = (await call(claude, 'running_load')).result;
    assert.ok(shared.link === undefined && shared.applications.every((entry) => entry.tool_accounts === undefined && entry.main_account === undefined), 'which accounts there are to choose from is the operator\'s to see');
    assert.deepEqual([application.out_of_quota_until, application.accounts_out_of_quota], [null, 1]);
    assert.deepEqual(application.pools.filter((entry) => entry.out_of_quota_until !== undefined).map((entry) => entry.pool), ['cli-aaa']);
    const everything = JSON.stringify(view) + JSON.stringify((await call(claude, 'running_load')).result) + JSON.stringify(await service.admin('GET', '/api/v1/bootstrap'));
    for (const secret of ['firstperson', 'second@', 'reseller', 'newcomer', 'codex_a', 'codex_b', 'codex_key', 'codex_new']) {
      assert.ok(!everything.includes(secret), `${secret} stays with the gateway`);
    }
    // The tool was only asked to list, to tell quotas and to say which account it has selected.
    const asked = new Set(readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n'));
    assert.deepEqual([...asked].sort(), ['account codex-status --json', 'account list claude_manager --json', 'account list codex --json', 'account quota codex codex_a --json', 'account quota codex codex_b --json', 'account quota codex codex_key --json', 'account quota codex codex_new --json', 'mcp']);
    // An account the tool reads as empty is marked like one whose client said so.
    const marks = (await service.admin('GET', '/api/v1/bootstrap')).client_limits;
    assert.deepEqual([marks['codex/cli-aaa'].until, marks['codex/cli-aaa'].source], [first.out_of_quota_until, 'cockpit']);
    assert.equal(marks.codex, undefined);
  });

  it('stops the conversations of the account whose quota is used up, and no others', async () => {
    const until = soon();
    await limit({ client: 'codex', until, detail: 'You have hit your usage limit.' });
    // The session is not out: one of its conversations runs under another account.
    const entry = await rosterOf(claude, 'Codex');
    assert.equal(entry.out_of_quota, undefined);
    assert.deepEqual(entry.accounts_out_of_quota, [{ account: 'default', until }]);
    assert.deepEqual([windowOf(entry, 'alpha').out_of_quota, windowOf(entry, 'beta').out_of_quota], [true, undefined]);
    // Naming the conversation that is out is refused, with the account; naming the other, or both, is not.
    const refused = await say('alpha: take the review', { to_windows: ['alpha'], urgent: true });
    assert.equal(refused.error.code, 'CLIENT_OUT_OF_QUOTA');
    assert.deepEqual([refused.error.details.account, refused.error.details.until], ['default', until]);
    // Both sit idle; a message for both wakes the one that has quota, pointed at its account's folder.
    await hook('codex', 'stop', { session_id: 'thread-alpha' });
    await hook('codex', 'stop', { session_id: 'thread-beta' }, SECOND);
    assert.equal((await say('alpha and beta: report status', { to_windows: ['alpha', 'beta'], urgent: true })).ok, true);
    await waitFor(() => queued().length === 1, 15000, 'the conversation with quota to be handed its message');
    assert.deepEqual(queued()[0], { thread: 'thread-beta', home: folder('cli-bbb') });
    await sleep(1500);
    assert.equal(queued().length, 1, 'the conversation without quota is left alone');
    // The load says which account is out; the application is not.
    await waitFor(async () => (await pool('default'))?.out_of_quota_until === until, 15000, 'the load to list the usual account as out');
    assert.equal((await pool('default')).room, 0);
    const load = (await call(claude, 'running_load')).result;
    assert.equal(load.applications.find((application) => application.app === 'codex').out_of_quota_until, null);
    assert.match(load.advice, /out_of_quota_until/);

    // The other account runs out as well: now the session is out, and is told who still takes tasks.
    await limit({ client: 'codex', pool: 'cli-bbb', until, detail: 'usage_limit_exceeded' });
    await waitFor(async () => (await pool('inst-ccc'))?.out_of_quota_until === until, 15000, 'the folder of the same account to be out too');
    const out = (await rosterOf(claude, 'Codex')).out_of_quota;
    assert.deepEqual([out.until, out.account, out.client], [until, 'default', 'codex']);
    // (Accounts of tasks that really run on this computer may be named as well.)
    // At most four are named, so real ones may leave no place for cli-key; those out never are.
    assert.ok((out.accounts_with_room.includes('cli-key') || out.accounts_with_room.length === 4) && !['default', 'cli-aaa', 'cli-bbb', 'inst-ccc'].some((name) => out.accounts_with_room.includes(name)), JSON.stringify(out.accounts_with_room));
    assert.equal((await say('beta: one more', { to_windows: ['beta'] })).error.code, 'CLIENT_OUT_OF_QUOTA');
    assert.equal((await service.admin('GET', '/api/v1/running')).sessions.find((session) => session.display_name === 'Codex').out_of_quota.until, until);

    // The usual account has quota again: its conversation takes messages, the other still does not.
    await limit({ client: 'codex' });
    const back = await rosterOf(claude, 'Codex');
    assert.equal(back.out_of_quota, undefined);
    assert.deepEqual(back.accounts_out_of_quota, [{ account: 'cli-bbb', until }]);
    assert.equal((await say('alpha: welcome back', { to_windows: ['alpha'] })).ok, true);
    await limit({ client: 'codex', pool: 'cli-bbb' });
    assert.equal((await rosterOf(claude, 'Codex')).accounts_out_of_quota, undefined);
  });

  it('lets the operator say which of the tool\'s accounts the usual one is', async () => {
    const application = async () => (await service.admin('GET', '/api/v1/running')).load.applications.find((entry) => entry.app === 'codex');
    const keyOf = async (name) => (await application()).tool_accounts.find((entry) => entry.account === name).key;
    const marks = async () => (await service.admin('GET', '/api/v1/bootstrap')).client_limits;
    const secondKey = await keyOf('sec...@example.org');
    // A session writes down what it knows about the usual account, not whose it is.
    await call(claude, 'set_account_pool', { app: 'codex', note: 'the desktop program itself', main_account: secondKey });
    assert.equal((await application()).main_account, null);
    assert.equal((await pool('default')).account, undefined);
    // Nor is it said of a folder: whose that is, the tool says.
    await assert.rejects(service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'cli-bbb', main_account: secondKey }), { code: 'INVALID_ARGUMENT' });
    // Said: the usual account carries that account's name and quota, and shares it with the folders.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', main_account: secondKey });
    const usual = await pool('default');
    assert.deepEqual([usual.account, usual.plan, usual.quota.left_percent, usual.account_key, [...usual.shares_account_with].sort()], ['sec...@example.org', 'plus', 95, secondKey, ['cli-bbb', 'inst-ccc']]);
    assert.equal(usual.out_of_quota_until, undefined);
    assert.equal(usual.note, 'the desktop program itself');
    assert.deepEqual([...(await pool('cli-bbb')).shares_account_with].sort(), ['default', 'inst-ccc']);
    assert.equal((await application()).main_account, secondKey);
    assert.equal((await marks()).codex, undefined);
    // Said to be the one that has nothing left: out at once in the load, marked on the tool's next round,
    // and its conversation is left alone like one whose client said so.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', main_account: await keyOf('fir...@example.com') });
    const until = new Date(resetAt * 1000).toISOString();
    assert.deepEqual([(await pool('default')).out_of_quota_until, (await pool('default')).room], [until, 0]);
    await waitFor(async () => (await marks()).codex?.source === 'cockpit', 15000, 'the usual account to be marked');
    assert.equal((await marks()).codex.until, until);
    const entry = await rosterOf(claude, 'Codex');
    assert.deepEqual(entry.accounts_out_of_quota, [{ account: 'default', until }]);
    assert.deepEqual([windowOf(entry, 'alpha').out_of_quota, windowOf(entry, 'beta').out_of_quota], [true, undefined]);
    assert.equal((await say('alpha: anything left?', { to_windows: ['alpha'] })).error.code, 'CLIENT_OUT_OF_QUOTA');
  });

  it('takes the mark away once the multi-account tool reads quota again', async () => {
    const marks = async () => (await service.admin('GET', '/api/v1/bootstrap')).client_limits;
    writeFileSync(join(state, 'refilled'), '');
    await waitFor(async () => (await marks())['codex/cli-aaa'] === undefined && (await marks()).codex === undefined, 15000, 'the marks to be taken away');
    await waitFor(async () => (await pool('cli-aaa')).quota.left_percent === 80, 15000, 'the load to tell what is left');
    const first = await pool('cli-aaa');
    assert.equal(first.out_of_quota_until, undefined);
    assert.ok(first.room > 0);
    // The usual account is the same account: back as well, and its conversation takes messages again.
    assert.deepEqual([(await pool('default')).quota.left_percent, (await pool('default')).out_of_quota_until], [80, undefined]);
    assert.equal((await say('alpha: welcome back again', { to_windows: ['alpha'] })).ok, true);
    // Not said any more: the usual account is nobody's again, and still listed.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', main_account: null });
    const usual = await pool('default');
    assert.deepEqual([usual.account, usual.quota, usual.shares_account_with], [undefined, undefined, undefined]);
    // A folder the tool does not manage is listed once somebody wrote about it.
    assert.equal((await pool('by-hand')), undefined);
    assert.equal((await call(claude, 'set_account_pool', { app: 'codex', pool: 'by-hand', note: 'started by hand, outside the tool' })).ok, true);
    assert.equal((await pool('by-hand')).note, 'started by hand, outside the tool');
    await sleep(1600);
    assert.equal((await pool('by-hand')).note, 'started by hand, outside the tool', 'the tool telling its accounts again does not take it away');
  });

  it('starts nothing under a Codex folder that lacks AGORA\'s MCP entry', async () => {
    assert.equal(lacksAgora(folder('cli-aaa')), false);
    assert.equal(lacksAgora(join(base, 'nowhere')), true);
    writeFileSync(join(folder('cli-key'), 'config.toml'), 'service_tier = "fast"\n');
    await waitFor(async () => (await pool('cli-key'))?.no_agora_tools === true, 15000, 'the folder without AGORA to be flagged');
    const flagged = await pool('cli-key');
    assert.equal(flagged.room, 0);
    const load = (await call(claude, 'running_load')).result;
    const codex = load.applications.find((application) => application.app === 'codex');
    assert.notEqual(codex.start_under, 'cli-key');
    assert.ok(!(codex.start_order ?? []).includes('cli-key'), JSON.stringify(codex.start_order));
    writeFileSync(join(folder('cli-key'), 'config.toml'), withAgora);
    await waitFor(async () => (await pool('cli-key'))?.no_agora_tools === undefined, 15000, 'the flag to go once the entry is there');
  });

  it('does not put an account last because one newer reading of its quota failed', async () => {
    writeFileSync(join(state, 'stale'), '');
    await waitFor(async () => (await pool('cli-bbb'))?.quota_problem?.reason === 'stale', 15000, 'the failed reading to be told');
    const read = await pool('cli-bbb');
    assert.deepEqual([read.quota.left_percent, read.last_resort], [95, undefined], 'what was read a minute ago still counts');
    rmSync(join(state, 'stale'));
    await waitFor(async () => (await pool('cli-bbb'))?.quota_problem === undefined, 15000, 'the reading to be sound again');
  });

  it('starts nothing under a folder whose sign-in Cockpit renewed and that has run out since', async () => {
    const day = 86_400_000;
    const home = folder('cli-bbb');
    const written = (ago) => {
      writeFileSync(join(home, 'auth.json'), '{}');
      utimesSync(join(home, 'auth.json'), new Date(Date.now() - ago), new Date(Date.now() - ago));
    };
    const renewed = (ago) => {
      const at = new Date(Date.now() - ago).toISOString().replace('Z', '123456+00:00');
      mkdirSync(join(cockpit, 'logs'), { recursive: true });
      appendFileSync(join(cockpit, 'logs', 'app.log.2026-12-24'), `${at}  INFO Codex Token Authority 开始刷新: account_id=codex_b, email=x, reason=TokenKeeper 授权保活\n${at}  INFO Codex Token Authority 刷新成功: account_id=codex_b, generation=2\n`);
    };
    writeFileSync(join(home, '.cockpit_codex_auth.json'), JSON.stringify({ credential_account_id: 'codex_b' }));
    written(9 * day);
    renewed(day);
    await waitFor(async () => (await pool('cli-bbb'))?.sign_in_until !== undefined, 15000, 'the outdated sign-in to be told');
    const soonOut = await pool('cli-bbb');
    assert.ok(soonOut.room > 0);
    assert.ok(Math.abs(Date.parse(soonOut.sign_in_until) - Date.now() - day) < 60_000, soonOut.sign_in_until);
    // The same account under a folder with the current sign-in: that one is started under, not the older copy.
    const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));
    if (DatabaseSync !== undefined) {
      const rows = (work) => {
        const database = new DatabaseSync(join(cockpit, 'instance_registry.sqlite'));
        work(database);
        database.close();
      };
      mkdirSync(folder('cli-new'), { recursive: true });
      writeFileSync(join(folder('cli-new'), 'config.toml'), withAgora);
      rows((database) => database.prepare('INSERT INTO instance_profiles VALUES (?, ?, ?, ?, ?, ?)').run('codex_instances.json', 90, 'cli-new', folder('cli-new'), 'codex_b', '{}'));
      await waitFor(async () => (await pool('cli-new')) !== undefined, 15000, 'the new folder to be told');
      await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'cli-bbb', priority: 'first' });
      const next = (await call(claude, 'running_load')).result.applications.find((application) => application.app === 'codex');
      assert.ok(next.pools.find((entry) => entry.pool === 'cli-bbb').room > 0);
      assert.ok(![next.start_under, ...(next.start_order ?? [])].includes('cli-bbb'), JSON.stringify([next.start_under, next.start_order]));
      await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'cli-bbb', priority: null });
      rows((database) => database.prepare('DELETE FROM instance_profiles WHERE instance_id = ?').run('cli-new'));
      rmSync(folder('cli-new'), { recursive: true, force: true });
      await waitFor(async () => (await pool('cli-new')) === undefined, 15000, 'the new folder to be gone');
    }
    written(10.5 * day);
    await waitFor(async () => (await pool('cli-bbb'))?.signed_out === true, 15000, 'the folder to be told as signed out');
    const load = (await call(claude, 'running_load')).result;
    const codex = load.applications.find((application) => application.app === 'codex');
    assert.equal(codex.pools.find((entry) => entry.pool === 'cli-bbb').room, 0);
    assert.notEqual(codex.start_under, 'cli-bbb');
    assert.ok(!(codex.start_order ?? []).includes('cli-bbb'));
    assert.match(load.advice, /signed_out/);
    // A prepaid key as old as that stays usable.
    writeFileSync(join(folder('cli-key'), 'auth.json'), '{}');
    utimesSync(join(folder('cli-key'), 'auth.json'), new Date(Date.now() - 30 * day), new Date(Date.now() - 30 * day));
    writeFileSync(join(folder('cli-key'), '.cockpit_codex_auth.json'), JSON.stringify({ account_id: 'codex_key' }));
    writeFileSync(join(cockpit, 'config.json'), JSON.stringify({ token_keeper_enabled: true }));
    const told = (await readAccounts({ dataDir: cockpit })).accounts;
    assert.equal(told.find((entry) => entry.pool === 'cli-bbb').signed_out, true);
    assert.equal(told.find((entry) => entry.pool === 'cli-key').signed_out, undefined);
    // Started in Cockpit: the current sign-in is in the folder.
    written(0);
    await waitFor(async () => (await pool('cli-bbb'))?.signed_out === undefined, 15000, 'the mark to go once the folder is written anew');
    assert.ok((await pool('cli-bbb')).room > 0);
  });

  it('lets a later reading of quota left outweigh what a client said before it', async () => {
    const application = async () => (await service.admin('GET', '/api/v1/running')).load.applications.find((entry) => entry.app === 'codex');
    const marks = async () => (await service.admin('GET', '/api/v1/bootstrap')).client_limits;
    const keyOf = async (name) => (await application()).tool_accounts.find((entry) => entry.account === name).key;
    const until = soon();
    const before = new Date(Date.now() - 2 * 3600_000).toISOString();
    // Nobody's yet: an old word of the client marks the usual account, as ever.
    await limit({ client: 'codex', until, detail: 'You have hit your usage limit.', at: before });
    assert.equal((await marks()).codex.until, until);
    // Said to be an account the tool reads with quota left, read after that: the mark goes on the tool's next round ...
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', main_account: await keyOf('sec...@example.org') });
    await waitFor(async () => (await marks()).codex === undefined, 15000, 'the old mark to be taken away');
    // ... and the same old word, said again (as after a restart), is not taken.
    assert.equal((await limit({ client: 'codex', until, detail: 'You have hit your usage limit.', at: before })).overtaken, true);
    assert.equal((await marks()).codex, undefined);
    // What the client says after the reading counts, and stays.
    await limit({ client: 'codex', until, detail: 'You have hit your usage limit.', at: new Date(Date.now() + 60_000).toISOString() });
    await sleep(1600);
    assert.equal((await marks()).codex?.until, until);
    await limit({ client: 'codex' });
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', main_account: null });
  });

  it('leaves an account the operator switched off out of what sessions are told, and starts nothing under it', async () => {
    const use = (name, used) => service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: name, off: !used });
    const operators = async (name) => (await service.admin('GET', '/api/v1/running')).load.applications.find((entry) => entry.app === 'codex').pools.find((entry) => entry.pool === name);
    // A third conversation, under the prepaid key: one that nothing was started for yet.
    const gamma = { threadId: 'thread-gamma', 'x-codex-turn-metadata': { thread_id: 'thread-gamma', thread_source: 'user' } };
    const KEYED = { CODEX_HOME: folder('cli-key') };
    await call(codex, 'check_in', {}, gamma);
    await call(codex, 'name_window', { name: 'gamma' }, gamma);
    await hook('codex', 'start', { session_id: 'thread-gamma' }, KEYED);
    assert.equal(windowOf(await rosterOf(claude, 'Codex'), 'gamma').account, 'cli-key');
    // A session writes about an account; whether it is in use is not a session's to say.
    assert.equal((await call(claude, 'set_account_pool', { app: 'codex', pool: 'cli-key', note: 'prepaid', off: true })).ok, true);
    assert.deepEqual([(await pool('cli-key')).note, (await operators('cli-key')).off], ['prepaid', undefined]);
    await use('cli-bbb', false);
    await use('cli-key', false);
    // Sessions are told nothing of them: not in the list, not by the folder that runs under the same account.
    const listed = (await pools()).map((entry) => entry.pool);
    assert.ok(!listed.includes('cli-bbb') && !listed.includes('cli-key') && listed.includes('inst-ccc') && listed.includes('default'), listed.join(' '));
    assert.equal((await pool('inst-ccc')).shares_account_with, undefined);
    const told = JSON.stringify((await call(claude, 'running_load')).result);
    assert.ok(!told.includes('cli-bbb') && !told.includes('cli-key'), 'an account out of use is not named to a session');
    // Asked for by name it is like one nobody knows, and it is not a session's to write about.
    assert.deepEqual((await call(claude, 'running_load', { app: 'codex', pool: 'cli-bbb' })).result.account, { app: 'codex', pool: 'cli-bbb', on_record: false });
    assert.equal((await call(claude, 'set_account_pool', { app: 'codex', pool: 'cli-bbb', note: 'mine now' })).error.code, 'ACCOUNT_OFF');
    // The conversations that run under them are still there; their accounts are not named.
    const named = await rosterOf(claude, 'Codex');
    assert.deepEqual([windowOf(named, 'beta').account, windowOf(named, 'gamma').account], [undefined, undefined]);
    // The operator sees it, as switched off and taking nothing.
    const mine = await operators('cli-bbb');
    assert.deepEqual([mine.off, mine.room, mine.account], [true, 0, 'sec...@example.org']);
    // Its quota running out is nobody's news.
    await limit({ client: 'codex', pool: 'cli-bbb', until: soon(), detail: 'usage_limit_exceeded' });
    const entry = await rosterOf(claude, 'Codex');
    assert.deepEqual([entry.out_of_quota, entry.accounts_out_of_quota, windowOf(entry, 'beta').out_of_quota], [undefined, undefined, undefined]);
    assert.equal((await say('beta: a note for later', { to_windows: ['beta'] })).ok, true);
    await limit({ client: 'codex', pool: 'cli-bbb' });
    // Nothing is started for its conversation: an urgent message waits until the account is in use again.
    // (Long enough for a conversation that sits idle to be started: the one under the usual account is.)
    assert.equal((await say('gamma: are you there?', { to_windows: ['gamma'], urgent: true })).ok, true);
    await sleep(9000);
    assert.ok(queued().every((job) => job.thread !== 'thread-gamma'), 'nothing is started under an account that is out of use');
    await use('cli-key', true);
    await waitFor(() => queued().some((job) => job.thread === 'thread-gamma'), 20000, 'the conversation to be handed its message once its account is in use again');
    assert.equal(queued().find((job) => job.thread === 'thread-gamma').home, folder('cli-key'));
    await use('cli-bbb', true);
    const back = (await pools()).map((item) => item.pool);
    assert.ok(back.includes('cli-bbb') && back.includes('cli-key'), back.join(' '));
    assert.equal(windowOf(await rosterOf(claude, 'Codex'), 'beta').account, 'cli-bbb');
    assert.deepEqual([...(await pool('inst-ccc')).shares_account_with], ['cli-bbb']);
  });

  it('switches an account of the tool off as a whole: every folder it has, and one that has no folder yet', async () => {
    const application = async () => (await service.admin('GET', '/api/v1/running')).load.applications.find((entry) => entry.app === 'codex');
    const known = async (name) => (await application()).tool_accounts.find((entry) => entry.account === name);
    const use = (key, used) => service.admin('PUT', '/api/v1/running/pools', { app: 'codex', account_key: key, off: !used });
    const off = (view) => view.pools.filter((entry) => entry.off).map((entry) => entry.pool).sort();
    const second = await known('sec...@example.org');
    const newcomer = await known('new...@example.net');
    // The account that has no folder yet is listed for the operator all the same, with what is left on it;
    // sessions, who could start nothing under it, are not told of it.
    assert.deepEqual([newcomer.plan, newcomer.quota.left_percent, newcomer.off], ['plus', 60, undefined]);
    assert.ok(!(await application()).pools.some((entry) => entry.account_key === newcomer.key));
    assert.ok(!JSON.stringify((await call(claude, 'running_load')).result).includes('new...@example.net'));
    await use(second.key, false);
    await use(newcomer.key, false);
    const mine = await application();
    assert.deepEqual(off(mine), ['cli-bbb', 'inst-ccc']);
    assert.deepEqual(mine.tool_accounts.filter((entry) => entry.off).map((entry) => entry.account).sort(), ['new...@example.net', 'sec...@example.org']);
    const listed = (await pools()).map((entry) => entry.pool);
    assert.ok(!listed.includes('cli-bbb') && !listed.includes('inst-ccc') && listed.includes('cli-aaa'), listed.join(' '));
    // The tool telling its accounts again changes nothing about it.
    await sleep(1600);
    assert.deepEqual(off(await application()), ['cli-bbb', 'inst-ccc']);
    // One folder taken back by itself: the account is no longer off as a whole, its other folder still is.
    await service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'cli-bbb', off: false });
    await sleep(1600);
    const after = await application();
    assert.deepEqual(off(after), ['inst-ccc']);
    assert.equal(after.tool_accounts.find((entry) => entry.key === second.key).off, undefined);
    assert.equal(after.tool_accounts.find((entry) => entry.key === newcomer.key).off, true);
    // Back as a whole.
    await use(second.key, true);
    await use(newcomer.key, true);
    const back = await application();
    assert.deepEqual([off(back), back.tool_accounts.filter((entry) => entry.off).length], [[], 0]);
    assert.deepEqual([...(await pool('inst-ccc')).shares_account_with], ['cli-bbb']);
    // What is asked for is checked.
    await assert.rejects(service.admin('PUT', '/api/v1/running/pools', { app: 'codex', account_key: 'not a key', off: true }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(service.admin('PUT', '/api/v1/running/pools', { app: 'codex', account_key: second.key }), { code: 'INVALID_ARGUMENT' });
  });

  it('keeps the part of an account\'s quota the operator sets aside: nothing more is started under an account that is down to it', async () => {
    const view = async () => (await service.admin('GET', '/api/v1/running')).load;
    const codex = (load) => load.applications.find((entry) => entry.app === 'codex');
    const set = (name, change) => service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: name, ...change });
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 0, parallel_limit_total: 0 });
    // Nothing is kept until the operator says so.
    let load = await view();
    assert.equal(load.quota_reserve, null);
    assert.ok(codex(load).pools.every((entry) => !('reserve' in entry)));
    const left = (await pool('cli-bbb')).quota.left_percent;
    assert.equal((await pool('cli-key')).balance, '12.50');
    // Said for one account: a percentage of its quota window. Its other folder shares the account, and what is kept of it.
    const kept = await set('cli-bbb', { reserve_percent: left });
    assert.equal(kept.account.reserve_percent, left);
    for (const name of ['cli-bbb', 'inst-ccc']) {
      const entry = await pool(name);
      assert.deepEqual([entry.room, entry.reserve], [0, { percent: left, own_percent: true, reached: true }], name);
    }
    // One percent less is kept: it takes tasks again.
    await set('cli-bbb', { reserve_percent: left - 1 });
    assert.deepEqual([(await pool('cli-bbb')).room, (await pool('cli-bbb')).reserve], [null, { percent: left - 1, own_percent: true }]);
    // A prepaid key: an amount of its balance.
    await set('cli-key', { reserve_amount: 12.5 });
    assert.deepEqual([(await pool('cli-key')).room, (await pool('cli-key')).reserve], [0, { amount: 12.5, own_amount: true, reached: true }]);
    const told = (await call(claude, 'running_load')).result;
    assert.match(told.advice, /reserve\.reached/);
    assert.equal(codex(told).accounts_at_reserve, 1);
    assert.notEqual(codex(told).start_under, 'cli-key');
    await set('cli-key', { reserve_amount: 12.49 });
    assert.equal((await pool('cli-key')).room, null);
    // For every account at once; an account that was given a number of its own keeps that, also 0.
    const settings = await service.admin('PUT', '/api/v1/settings', { quota_reserve_percent: 99, quota_reserve_amount: 500 });
    assert.deepEqual([settings.quota_reserve_percent, settings.quota_reserve_amount], [99, 500]);
    load = (await call(claude, 'running_load')).result;
    assert.deepEqual(load.quota_reserve, { percent: 99, amount: 500 });
    assert.deepEqual((await pool('cli-aaa')).reserve, { percent: 99, amount: 500, reached: true });
    assert.equal((await pool('cli-bbb')).reserve.reached, undefined);
    assert.equal((await pool('cli-key')).reserve.reached, undefined);
    await set('cli-key', { reserve_amount: null });
    assert.deepEqual((await pool('cli-key')).reserve, { percent: 99, amount: 500, reached: true });
    await set('cli-key', { reserve_amount: 0 });
    assert.equal((await pool('cli-key')).room, null);
    // It is the operator's: a session cannot set it, and only what makes sense is taken.
    const refused = await call(claude, 'set_account_pool', { app: 'codex', pool: 'cli-aaa', reserve_percent: 0 });
    assert.equal(refused.ok, false);
    await assert.rejects(set('cli-aaa', { reserve_percent: 100 }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(service.admin('PUT', '/api/v1/settings', { quota_reserve_amount: -1 }), { code: 'INVALID_ARGUMENT' });
    // Putting limits and rests back leaves what is kept; it is taken away by name.
    await service.admin('DELETE', '/api/v1/running/pools');
    assert.equal((await pool('cli-bbb')).reserve.percent, left - 1);
    await set('cli-bbb', { reserve_percent: null });
    await set('cli-key', { reserve_amount: null });
    await service.admin('PUT', '/api/v1/settings', { quota_reserve_percent: 0, quota_reserve_amount: 0, parallel_limit_per_pool: 6, parallel_limit_total: 12 });
    assert.ok(codex(await view()).pools.every((entry) => !('reserve' in entry)));
  });

  it('starts nothing under a prepaid account whose balance is used up, however high the operator ranks it', async () => {
    const codex = async () => (await call(claude, 'running_load')).result.applications.find((entry) => entry.app === 'codex');
    const set = (change) => service.admin('PUT', '/api/v1/running/pools', { app: 'codex', pool: 'cli-key', ...change });
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 0, parallel_limit_total: 0 });
    // Ranked first, with money on it: the next task goes there.
    await set({ priority: 'first' });
    assert.equal((await codex()).start_under, 'cli-key');
    assert.equal((await pool('cli-key')).out_of_balance, undefined);
    // The money is gone: the tool says 0.
    writeFileSync(join(state, 'spent'), '');
    await waitFor(async () => (await pool('cli-key')).balance === '0.00', 20000, 'the tool to tell the balance is used up');
    const empty = await pool('cli-key');
    assert.deepEqual([empty.room, empty.out_of_balance, empty.priority], [0, true, 'first']);
    const told = (await call(claude, 'running_load')).result;
    const application = told.applications.find((entry) => entry.app === 'codex');
    assert.equal(application.accounts_out_of_balance, 1);
    assert.notEqual(application.start_under, 'cli-key');
    assert.ok(application.start_under !== null, 'another account takes the next task');
    assert.match(told.advice, /out_of_balance has no prepaid balance left: start no task under it/);
    // The operator knows better (a tool that tells 0 for a key that works): nothing is kept of it, 0.
    await set({ reserve_amount: 0 });
    assert.deepEqual([(await pool('cli-key')).room, (await pool('cli-key')).out_of_balance], [null, undefined]);
    assert.equal((await codex()).start_under, 'cli-key');
    await set({ reserve_amount: null });
    assert.equal((await pool('cli-key')).out_of_balance, true);
    // Topped up again: it takes tasks as before.
    rmSync(join(state, 'spent'));
    await waitFor(async () => (await pool('cli-key')).balance === '12.50', 20000, 'the tool to tell the new balance');
    assert.deepEqual([(await pool('cli-key')).room, (await pool('cli-key')).out_of_balance], [null, undefined]);
    await set({ priority: 'normal' });
    await service.admin('PUT', '/api/v1/settings', { parallel_limit_per_pool: 6, parallel_limit_total: 12 });
  });

  it("reads a whole round through Cockpit's MCP server, one process for all, and asks it for nothing but readings", async () => {
    const server = join(base, 'cockpit-with-mcp.mjs');
    const log = join(base, 'mcp-calls.log');
    writeFileSync(server, `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = (text) => appendFileSync(${JSON.stringify(log)}, text + '\\n');
log('start ' + process.argv.slice(2).join(' '));
if (process.argv[2] !== 'mcp') process.exit(2);
const now = Math.floor(Date.now() / 1000);
const answers = {
  list_accounts: ({ platform }) => (platform === 'codex' ? { accounts: [{ id: 'codex_a', email: 'firstperson@example.com', plan: 'promax', tags: [] }] } : undefined),
  get_codex_default_status: () => ({ boundAccountId: 'codex_a' }),
  get_account_quota: () => ({ quota: { status: 'failed', data: null, updatedAt: now - 9000 } }),
  refresh_account_quota: () => ({ quota: { status: 'available', updatedAt: now, data: { hourly: { remainingPercent: 63, resetAt: now + 600, windowMinutes: 10080 }, resetCreditsAvailable: 2 } } }),
};
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return void console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } } }));
  log(params.name);
  const answer = answers[params.name]?.(params.arguments);
  console.log('not a message');
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: answer ? { structuredContent: answer, isError: false } : { structuredContent: { code: 'account_not_found', message: 'none' }, isError: true } }));
});
`);
    const cli = [process.execPath, server];
    const plain = join(base, 'cockpit-mcp');
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, 'codex_instances.json'), JSON.stringify({ instances: [{ id: 'i-1', userDataDir: folder('cli-aaa'), bindAccountId: 'codex_a' }] }));
    const seen = await readAccounts({ env: {}, dataDir: plain, cli, refresh: 'all' });
    assert.equal(seen.way, 'mcp');
    assert.equal(seen.problem, undefined);
    assert.equal(seen.known.length, 1);
    const { left, window_minutes, reset_credits, current, account } = seen.known[0];
    assert.deepEqual({ left, window_minutes, reset_credits, current, account }, { left: 63, window_minutes: 10080, reset_credits: 2, current: true, account: 'fir...@example.com' });
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['start mcp', 'list_accounts', 'get_codex_default_status', 'get_account_quota', 'refresh_account_quota', 'list_accounts']);
    const mcp = await openCockpitMcp(cli);
    await assert.rejects(mcp.ask('switch_account', { platform: 'codex', accountId: 'codex_a' }), /not asked from here/);
    await assert.rejects(mcp.ask('list_accounts', { platform: 'claude_manager' }), (error) => error.code === 'account_not_found');
    mcp.close();
    await assert.rejects(mcp.ask('list_accounts', { platform: 'codex' }), /ended/);
    // An older Cockpit without the server, and a program that is not there.
    assert.equal(await openCockpitMcp([process.execPath, fakeCli, state]), undefined);
    assert.equal(await openCockpitMcp([join(base, 'nowhere.exe')]), undefined);
  });

  it('finds the command line Cockpit installs for other programs, and keeps the last answer while Cockpit is silent', async (t) => {
    if (process.platform === 'win32') {
      const local = join(base, 'local');
      mkdirSync(join(local, 'Cockpit Tools', 'bin'), { recursive: true });
      writeFileSync(join(local, 'Cockpit Tools', 'bin', 'cockpit-cli.exe'), '');
      assert.deepEqual(await findCli({ LOCALAPPDATA: local, PATH: '' }), [join(local, 'Cockpit Tools', 'bin', 'cockpit-cli.exe')]);
    }
    const bodies = [];
    const core = createServer((request, response) => {
      let text = '';
      request.on('data', (chunk) => (text += chunk)).on('end', () => {
        bodies.push(JSON.parse(text));
        response.end(JSON.stringify({ ok: true, result: {} }));
      });
    });
    await new Promise((done) => core.listen(0, '127.0.0.1', done));
    t.after(() => core.close());
    const plain = join(base, 'cockpit-silent');
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, 'codex_instances.json'), JSON.stringify({ instances: [{ id: 'i-1', userDataDir: folder('cli-aaa'), bindAccountId: 'codex_a' }] }));
    const env = { COCKPIT_TOOLS_DATA_DIR: plain, PATH: '', ACM_COCKPIT_CLI: JSON.stringify([process.execPath, fakeCli, state]) };
    const said = [];
    const link = startCockpitLink({ coreUrl: `http://127.0.0.1:${core.address().port}`, adminToken: () => 'x', intervalMs: 250, say: (text) => said.push(text), env });
    t.after(() => link());
    await waitFor(() => bodies.length > 0, 10_000, 'the first reading');
    assert.equal(bodies.at(-1).known.length, 4);
    env.ACM_COCKPIT_CLI = join(base, 'nowhere.exe');
    await waitFor(() => said.some((text) => /stands for now/.test(text)), 10_000, 'the silence to be noticed');
    await sleep(600);
    assert.ok(bodies.every((body) => body.known.length === 4), 'the accounts stay');
    // Asked for by the operator: told as it is.
    assert.match((await link.refreshNow()).problem, /not found/);
    assert.equal(bodies.at(-1).known.length, 0);
  });

  it('does not treat a truncated registry as complete after filtering out other platforms', async (t) => {
    const dir = join(base, 'large-registry');
    mkdirSync(dir);
    // The unsupported platform sorts before Codex.
    const rows = Array.from({ length: 199 }, (_, i) => ({ platform: 'aaa', instance: 'unused-' + i, folder: '', account_id: '' }));
    rows.push(INSTANCES[0], INSTANCES[1]);
    if (!(await register(dir, rows))) return t.skip('SQLite is unavailable');
    const seen = await readAccounts({ dataDir: dir, env: { ACM_COCKPIT_CLI: join(base, 'missing.exe') } });
    assert.deepEqual(seen.accounts.map((entry) => entry.pool), ['cli-aaa']);
    assert.equal(seen.complete, false);
  });

  it('tells an outdated sign-in from times alone', async () => {
    const day = 86_400_000;
    const now = Date.now();
    const dir = join(base, 'signin');
    mkdirSync(join(dir, 'logs'), { recursive: true });
    const of = (ago, more = {}) => {
      utimesSync(join(dir, 'auth.json'), new Date(now - ago), new Date(now - ago));
      return signInOf({ folder: dir, account: 'codex_x', now, ...more });
    };
    assert.deepEqual(signInOf({ folder: dir, account: 'codex_x', now }), {}, 'nothing there says nothing');
    writeFileSync(join(dir, 'auth.json'), 'not read');
    writeFileSync(join(dir, '.cockpit_codex_auth.json'), JSON.stringify({ credential_account_id: 'codex_x' }));
    assert.deepEqual(of(12 * day), {}, 'old, but its own to renew');
    assert.deepEqual(of(12 * day, { keeper: true }), { signed_out: true }, 'Cockpit has renewed it by then');
    assert.deepEqual(of(9 * day, { keeper: true }), {});
    assert.deepEqual(of(12 * day, { keeper: true, account: 'codex_y' }), {}, 'the folder has another account');
    assert.deepEqual(of(day, { renewal: { at: now - 2 * day } }), {}, 'written after the renewal');
    assert.deepEqual(of(9 * day, { renewal: { at: now - day } }), { sign_in_until: new Date(now + day).toISOString() });
    assert.deepEqual(of(9 * day, { renewal: { at: now - day, expired: true } }), { signed_out: true });

    const log = renewalLog(dir);
    assert.equal((await log.read()).size, 0);
    const file = join(dir, 'logs', 'app.log.2026-12-24');
    writeFileSync(file, '2026-12-24T00:20:54.332198400-08:00  INFO Codex Token Authority 开始刷新: account_id=codex_x, email=x, reason=额度查询前 access_token 已过期\n2026-12-24T00:20:56.034545900-08:00  INFO Codex Token Authority 刷新成功: account_id=codex_x, gene');
    assert.equal((await log.read()).size, 0, 'half a line is not a line');
    appendFileSync(file, 'ration=2\n');
    assert.deepEqual((await log.read()).get('codex_x'), { at: Date.parse('2026-12-24T08:20:56.034Z'), expired: true });
    const renewal = async (reason) => {
      appendFileSync(file, `2026-12-24T06:10:30.528214500-08:00  INFO Codex Token Authority 开始刷新: account_id=codex_x, email=x, reason=${reason}\n2026-12-24T06:10:32.099364500-08:00  INFO Codex Token Authority 刷新成功: account_id=codex_x, generation=3\n`);
      return (await log.read()).get('codex_x').expired;
    };
    assert.equal(await renewal('配额接口返回 401'), true, 'turned away: every older copy is over too');
    assert.equal(await renewal('TokenKeeper 授权保活'), false, 'renewed ahead of time: older copies still serve');
  });

  it('keeps to one reset time while the vendor tells it a second off', () => {
    const at = '2026-12-26T21:58:51.000Z';
    assert.equal(steadyReset(undefined, at), at);
    assert.equal(steadyReset(at, '2026-12-26T21:58:52.000Z'), at);
    assert.equal(steadyReset(at, '2027-01-02T02:47:56.000Z'), '2027-01-02T02:47:56.000Z');
  });

  it('tells the operator of a sign-in that has run out or does so within a day', () => {
    const now = Date.now();
    const at = (hours) => new Date(now + hours * 3600_000).toISOString();
    const keys = findSignInProblems([{ pool: 'a', signed_out: true }, { pool: 'b', sign_in_until: at(5) }, { pool: 'c', sign_in_until: at(40) }], now).map((entry) => entry.key);
    assert.deepEqual(keys, ['sign-in:a:out', 'sign-in:b:soon']);
  });

  it('recognizes an AGORA table followed by a TOML comment', () => {
    const dir = join(base, 'commented-table');
    mkdirSync(dir);
    const file = join(dir, 'config.toml');
    writeFileSync(file, "[mcp_servers.acm] # installed here\r\ncommand = 'node'\r\n");
    assert.equal(lacksAgora(dir), false);
    writeFileSync(file, '# [mcp_servers.acm]\r\n[mcp_servers.acm.env] # only the environment\r\n');
    assert.equal(lacksAgora(dir), true);
  });

  it('keeps a stale quota with data from overriding a client limit', async () => {
    const stale = join(base, 'stale-quota');
    mkdirSync(stale);
    writeFileSync(join(stale, 'stale'), '');
    writeFileSync(join(stale, 'codex_instances.json'), JSON.stringify({ instances: [
      { id: 'i-2', userDataDir: folder('cli-bbb'), bindAccountId: 'codex_b' },
    ] }));
    const seen = await readAccounts({ dataDir: stale, cli: [process.execPath, fakeCli, stale], refresh: 'all' });
    const account = seen.known.find((entry) => entry.account === 'sec...@example.org');
    assert.equal(account.left, 95);
    assert.equal(account.problem, 'stale');
    assert.equal(seen.accounts[0].problem, 'stale');
    const checked = seen.checked.find((entry) => entry.account === account.account);
    assert.equal(checked.ok, false);
    assert.equal(checked.problem, 'stale');
  });

  it('shortens names, reads quotas of any shape and falls back to the lists beside the register', async () => {
    assert.equal(shortName('firstperson@example.com'), 'fir...@example.com');
    assert.equal(shortName('ab@example.com'), 'ab...@example.com');
    assert.equal(shortName('no address'), 'no address');
    assert.equal(poolOf('C:\\Users\\someone\\.cockpit_tools\\instances\\codex\\cli-aaa\\'), 'cli-aaa');
    const now = Date.parse('2026-12-08T12:00:00Z');
    const at = Math.floor(now / 1000);
    const answer = (data, status = 'available', updatedAt = at - 60) => ({ quota: { data, status, updatedAt } });
    assert.deepEqual(quotaOf(answer({ hourly: { remainingPercent: 40.4, resetAt: at + 600 }, weekly: { remainingPercent: 12, resetAt: at + 86400 } }), now), { left: 12, resets_at: new Date((at + 86400) * 1000).toISOString() });
    assert.deepEqual(quotaOf(answer({ models: [{ usedPercent: 100, resetTime: '2026-12-09T00:00:00Z' }] }), now), { left: 0, resets_at: '2026-12-09T00:00:00.000Z' });
    assert.deepEqual(quotaOf(answer({ providerUsage: { remaining: 3 } }), now), { balance: '3.00' });
    // Nothing usable: a failed reading, one that is long out of date, no answer at all.
    assert.deepEqual(quotaOf(answer({ hourly: { remainingPercent: 0, resetAt: at + 600 } }, 'failed'), now), {});
    assert.deepEqual(quotaOf(answer({ hourly: { remainingPercent: 0, resetAt: at + 600 } }, 'available', at - 7 * 3600), now), {});
    assert.deepEqual(quotaOf(undefined, now), {});
    // Why there is nothing to go by, with when it was last read: shown instead of an empty line.
    assert.deepEqual(quotaProblem(answer({ providerUsage: {} }, 'failed', at - 79 * 3600), now), { problem: 'failed', read_at: new Date((at - 79 * 3600) * 1000).toISOString() });
    assert.equal(quotaProblem(answer({}, 'stale'), now).problem, 'stale');
    assert.equal(quotaProblem(answer({ hourly: { remainingPercent: 5 } }, 'available', at - 7 * 3600), now).problem, 'old');
    assert.deepEqual(quotaProblem(answer({ hourly: { remainingPercent: 5 } }), now), {});
    assert.equal(quotaProblem(undefined, now).problem, 'failed');
    // Read anew at Cockpit: one that failed or is older than half an hour; a fresh one is not.
    assert.equal(wantsRefresh(answer({}, 'failed'), now), true);
    assert.equal(wantsRefresh(answer({}, 'available', at - 31 * 60), now), true);
    assert.equal(wantsRefresh(answer({}, 'available', at - 60), now), false);
    // Without the register: the list Cockpit keeps beside it.
    const plain = join(base, 'cockpit-plain');
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, 'codex_instances.json'), JSON.stringify({ instances: [{ id: 'i-1', userDataDir: folder('cli-aaa'), bindAccountId: 'codex_a' }] }));
    assert.deepEqual(await instancesOf(plain), [{ platform: 'codex', instance: 'i-1', folder: folder('cli-aaa'), account_id: 'codex_a' }]);
    // Without its command line the folders are still told, with the reason nothing more is.
    const blind = await readAccounts({ env: { COCKPIT_TOOLS_DATA_DIR: plain, ACM_COCKPIT_CLI: join(base, 'nowhere.exe'), PATH: '' }, dataDir: plain, cli: undefined });
    assert.match(blind.problem, /command line of Cockpit Tools was not found/);
    assert.deepEqual(blind.accounts.map((entry) => [entry.app, entry.pool, entry.account]), [['codex', 'cli-aaa', undefined]]);
    assert.deepEqual(blind.known, []);
    // With it: every account the tool manages, whether a folder runs under it or not, and the one it has selected.
    const seen = await readAccounts({ env: {}, dataDir: plain, cli: [process.execPath, fakeCli, state] });
    assert.deepEqual(seen.known.map((entry) => [entry.app, entry.account.replace(/[0-9a-f]{6}$/, '#'), entry.plan, entry.current === true]), [['codex', 'fir...@example.com', 'promax', true], ['codex', 'sec...@example.org', 'plus', false], ['codex', 'API key #', 'api_key', false], ['codex', 'new...@example.net', 'plus', false]]);
    assert.deepEqual(seen.accounts.map((entry) => [entry.pool, entry.account, entry.key === seen.known[0].key, entry.current]), [['cli-aaa', 'fir...@example.com', true, undefined]]);
    assert.equal(seen.problem, undefined);
    // How each account came out, by its shortened name only.
    assert.equal(seen.checked.length, seen.known.length);
    assert.doesNotMatch(JSON.stringify(seen.checked), /firstperson|second@/);
    assert.deepEqual(await readAccounts({ env: { COCKPIT_TOOLS_DATA_DIR: join(base, 'no-cockpit-here') } }), { accounts: [], known: [], problem: 'Cockpit Tools has no data on this computer' });
  });
});
