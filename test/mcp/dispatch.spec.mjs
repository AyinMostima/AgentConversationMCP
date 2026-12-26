// Test for the idle dispatcher (src/mcp/dispatch.mjs): the routes of a client
// are tried in order, a command that runs a whole turn counts as handed over
// once it is under way, and a stand-in acts for a conversation that cannot be
// started itself. Stand-in programs take the place of the vendors' command
// lines; no real client is started.
//
// Run: node --test test/mcp/dispatch.spec.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { freePort, repoRoot, startService } from '../support/service.mjs';
import { codexQuota, dispatchRoutes, proxyEnv, retryTime, startDispatcher } from '../../src/mcp/dispatch.mjs';

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-dispatch-${runId}-`));
const dataDir = join(base, 'data');
const refusedFile = join(base, 'refused.jsonl');
const turnsFile = join(base, 'turns.jsonl');
const refusing = join(base, 'queue-stand-in.mjs');
const turning = join(base, 'turn-stand-in.mjs');
const queuedFile = join(base, 'queued.jsonl');
const openedFile = join(base, 'opened.jsonl');
const noting = join(base, 'note-stand-in.mjs');
// Stands in for "codex queue" when nothing answers it.
writeFileSync(refusing, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(refusedFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.error('app-server is not running');\nprocess.exit(2);\n`);
// Stands in for a command that runs a whole turn: says which conversation it used, works for a while, ends.
writeFileSync(
  turning,
  [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(turnsFile)}, JSON.stringify({ args: process.argv.slice(2), hooks: process.env.ACM_HOOKS ?? null }) + '\\n');`,
    "console.log(JSON.stringify({ conversation_id: '0f0f0f0f-aaaa-bbbb-cccc-121212121212', status: 'SUCCESS' }));",
    'setTimeout(() => process.exit(0), 2500);',
  ].join('\n'),
);
// Stands in for a command that only hands something on: notes what it was given in the file named first.
writeFileSync(noting, "import { appendFileSync } from 'node:fs';\nappendFileSync(process.argv[2], JSON.stringify([...process.argv.slice(3), Date.now()]) + '\\n');\n");
// Stand in for Codex when the thread is gone: the queue does not know it, and a new conversation is started instead.
const goneFile = join(base, 'gone.jsonl');
const freshFile = join(base, 'fresh.jsonl');
const forgetting = join(base, 'gone-stand-in.mjs');
const freshening = join(base, 'fresh-stand-in.mjs');
writeFileSync(forgetting, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(goneFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.error('Error: failed to queue session message: no rollout found for thread id ' + process.argv[2]);\nprocess.exit(1);\n`);
writeFileSync(
  freshening,
  [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(freshFile)}, JSON.stringify({ args: process.argv.slice(2) }) + '\\n');`,
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: '0199bbbb-1111-2222-3333-555555555555' }));",
    'setTimeout(() => process.exit(0), 1500);',
  ].join('\n'),
);
process.env.ACM_DISPATCH_INTERVAL_MS = '250';
process.env.ACM_DISPATCH_GRACE_MS = '600';
process.env.ACM_DISPATCH_COMMANDS = JSON.stringify({
  codex: [[process.execPath, refusing], { command: [process.execPath, turning], long: true }],
  antigravity: [{ command: [process.execPath, turning], long: true, standIn: true }],
  helper: [
    { command: [process.execPath, noting, queuedFile], step: 0, patience: 5 },
    { command: [process.execPath, noting, openedFile], step: [1, 2], patience: 5, spacing: 2500 },
  ],
  forgetful: [[process.execPath, forgetting], { command: [process.execPath, freshening], long: true, standIn: true, whenGone: true }],
});

let service;
let instance;
let lobby;
const sessions = {};
let key = 0;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(check, timeoutMs, what) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    if (await check()) {
      return;
    }
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}
async function cli(client, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...args]);
  return JSON.parse(stdout).result;
}
function hook(client, event, input) {
  return new Promise((done, fail) => {
    const args = instance.filter((value, index, all) => value !== '--mcp-port' && all[index - 1] !== '--mcp-port');
    const child = spawn(process.execPath, [join(repoRoot, 'src', 'mcp', 'hook.mjs'), '--client', client, '--event', event, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.once('error', fail);
    child.once('exit', () => done(stdout));
    child.stdin.end(JSON.stringify(input));
  });
}
const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
const hooksOf = async (client) => (await service.admin('GET', '/api/v1/bootstrap')).client_hooks.find((entry) => entry.session_id === sessions[client]);

// Claim one batch without waiting for real windows to become idle.
async function dispatchBatch(t, jobs, routes, stopOnClaim = false) {
  const reports = [];
  const limits = [];
  let claimed = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    let result = {};
    if (url.endsWith('/claim')) {
      result = { jobs: claimed ? [] : jobs.map((job, i) => ({
        client: 'codex', client_session: 'thread-' + i, delivery_id: i + 1, window_id: 'win_' + i, window: 'test', text: 'request', ...job,
      })) };
      claimed = true;
      if (stopOnClaim) await stop();
    }
    if (url.endsWith('/report')) reports.push(body);
    if (url.endsWith('/limit')) limits.push(body);
    return { json: async () => ({ ok: true, result }) };
  });
  const stop = startDispatcher({ coreUrl: 'http://dispatcher.invalid', adminToken: () => 'test', intervalMs: 10, routes, checkCodexQuota: false, say: () => {} });
  try {
    await waitFor(() => reports.length === jobs.length, 10000, 'the batch reports');
    return { reports, limits };
  } finally {
    await stop();
  }
}

describe('idle dispatch through the clients\' command lines', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    for (const client of ['claude', 'codex', 'antigravity']) {
      const who = await cli(client, 'call', 'get_session');
      sessions[client] = who.session_id;
      lobby = who.conversations.find((entry) => entry.kind === 'lobby').conversation_id;
    }
  });

  after(async () => {
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('offers the vendors\' commands in order, and a stand-in where a conversation cannot be opened', () => {
    // A machine with both command lines installed, and one Antigravity command-line conversation on record.
    const home = join(base, 'home');
    mkdirSync(join(home, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
    writeFileSync(join(home, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), '');
    mkdirSync(join(home, 'AppData', 'Local', 'agy', 'bin'), { recursive: true });
    writeFileSync(join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'), '');
    mkdirSync(join(home, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'conversations', 'aaaaaaaa-1111-2222-3333-444444444444.db'), '');
    const routes = dispatchRoutes({ USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') });

    const job = { window_id: 'win_1', window: 'iso', client_session: 'thread-1', text: 'do it' };
    // Codex: into the thread's queue, then the desktop app is asked to open the thread. No command-line turn.
    assert.deepEqual(routes.codex.map((route) => [route.name, route.step, route.long]), [['codex queue', 0, false], ['open in Codex desktop', [1, 2], false], ['codex exec (new conversation)', undefined, true]]);
    // The last one is only for a thread Codex does not have any more: a new conversation stands in for it.
    const fresh = routes.codex[2];
    assert.equal(fresh.whenGone, true);
    assert.equal(fresh.standIn, true);
    const started = fresh.command(job, {});
    assert.deepEqual(started.args.slice(1, 4), ['exec', '--skip-git-repo-check', '--json']);
    assert.match(started.args.at(-1), /^\[ACM\] You were started from the command line as a stand-in for the Codex conversation "iso", which Codex no longer has/);
    assert.ok(started.args.at(-1).endsWith('do it'));
    assert.deepEqual(started.env, { ACM_HOOKS: 'off' });
    // Later wakes continue the conversation that stood in before.
    const continued = fresh.command(job, { win_1: '0199aaaa-1111-2222-3333-444444444444' });
    assert.deepEqual(continued.args.slice(1, 6), ['exec', 'resume', '--skip-git-repo-check', '--json', '0199aaaa-1111-2222-3333-444444444444']);
    assert.ok(routes.codex[1].spacingMs >= 5000, 'the app is not asked for two threads in the same instant');
    assert.deepEqual(routes.codex[0].command(job).args.slice(1), ['queue', '--thread', 'thread-1', '--message', 'do it']);
    const uuid = { ...job, client_session: '01a1f740-8164-7423-bad4-18972bd6686f' };
    assert.equal(routes.codex[1].command(uuid).args.at(-1), "Start-Process 'codex://threads/01a1f740-8164-7423-bad4-18972bd6686f'");
    // Nothing that is not a plain id ends up in a link.
    assert.equal(routes.codex[1].command({ ...job, client_session: 'x" & calc' }), undefined);
    // Running the turn from the command line is something the operator switches on.
    const withCli = dispatchRoutes({ USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), ACM_CODEX_CLI: 'on' });
    assert.deepEqual(withCli.codex.map((route) => route.name), ['codex queue', 'open in Codex desktop', 'codex exec resume', 'codex exec (new conversation)']);
    assert.equal(withCli.codex[2].command({ ...job, attempt: 2 }), undefined);
    assert.deepEqual(withCli.codex[2].command({ ...job, attempt: 3 }).args.slice(1), ['exec', 'resume', '--skip-git-repo-check', 'thread-1', 'do it']);

    const [own, standIn] = routes.antigravity;
    // A desktop conversation is not on the command line's record: only the stand-in applies.
    const desktop = { ...job, client_session: 'bbbbbbbb-1111-2222-3333-444444444444' };
    assert.equal(own.command(desktop, {}), undefined);
    const first = standIn.command(desktop, {});
    assert.ok(!first.args.includes('--conversation'), 'the first wake starts a new command-line conversation');
    assert.match(first.args.at(-1), /^\[ACM\] You were started from the command line as a stand-in for the Antigravity desktop conversation "iso"/);
    assert.ok(first.args.at(-1).endsWith('do it'));
    assert.deepEqual(first.env, { ACM_HOOKS: 'off' });
    // Nobody confirms its tool calls: it is given a settings file that allows the acm tools, for that run only.
    assert.ok(!first.args.includes('--settings'));
    const allowed = standIn.command(desktop, {}, 'C:\data\stand-in-settings.json');
    assert.deepEqual(allowed.args.slice(0, 2), ['--settings', 'C:\data\stand-in-settings.json']);
    // Later wakes continue the conversation that stood in before.
    const later = standIn.command(desktop, { win_1: 'aaaaaaaa-1111-2222-3333-444444444444' });
    assert.deepEqual(later.args.slice(0, 2), ['--conversation', 'aaaaaaaa-1111-2222-3333-444444444444']);
    // A window that is a command-line conversation is resumed as itself, with nothing added.
    const cliWindow = own.command({ ...job, client_session: 'aaaaaaaa-1111-2222-3333-444444444444' }, {});
    assert.deepEqual(cliWindow.args.slice(0, 2), ['--conversation', 'aaaaaaaa-1111-2222-3333-444444444444']);
    assert.equal(cliWindow.args.at(-1), 'do it');
    // It may call the acm tools without anyone confirming them, as the stand-in may.
    const cliAllowed = own.command({ ...job, client_session: 'aaaaaaaa-1111-2222-3333-444444444444' }, {}, 'C:\data\stand-in-settings.json');
    assert.deepEqual(cliAllowed.args.slice(2, 4), ['--settings', 'C:\data\stand-in-settings.json']);
    // None of it without the command lines, and none in a test run.
    assert.deepEqual(dispatchRoutes({ USERPROFILE: join(base, 'nobody'), APPDATA: join(base, 'nobody'), LOCALAPPDATA: join(base, 'nobody') }), {});
    assert.deepEqual(dispatchRoutes({ USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), ACM_DISPATCH_BUILTIN: 'off' }), {});
  });

  it('never launches a named account under the default home or inherits a foreign home', async (t) => {
    const log = join(base, 'homes.jsonl');
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(base, 'foreign');
    try {
      const script = "require('node:fs').appendFileSync(process.argv[1], JSON.stringify(process.env.CODEX_HOME ?? null) + '\\n')";
      const routes = dispatchRoutes({ ACM_DISPATCH_BUILTIN: 'off', ACM_DISPATCH_COMMANDS: JSON.stringify({ codex: [process.execPath, '-e', script, log] }) });
      const { reports } = await dispatchBatch(t, [{ account: 'missing', home: null }, { account: null }, { account: 'mine', home: base }], routes);
      assert.equal(reports[0].postponed, true);
      assert.deepEqual(lines(log), [null, base]);
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    }
  });

  it('checks Cursor chat history in the account used for the wake', { skip: process.platform !== 'win32' }, () => {
    const home = join(base, 'cursor-home');
    const folder = join(home, 'cursor-agent', 'versions', '2026.11.22-abcd');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'node.exe'), '');
    writeFileSync(join(folder, 'index.js'), '');
    const id = 'aaaaaaaa-1111-2222-3333-444444444444';
    const other = join(home, 'other');
    mkdirSync(join(other, 'chats', 'workspace', id), { recursive: true });
    const [route] = dispatchRoutes({ LOCALAPPDATA: home, USERPROFILE: home, APPDATA: home }).cursor;
    const job = { client_session: id, text: 'do it' };
    assert.ok(route.command({ ...job, home: other }));
    assert.equal(route.command(job), undefined);
    mkdirSync(join(home, '.cursor', 'chats', 'workspace', id), { recursive: true });
    assert.equal(route.command({ ...job, home: join(home, 'empty') }), undefined);
    assert.ok(route.command(job));
  });

  it('does not run in the gateway directory when the window directory disappeared', async (t) => {
    const log = join(base, 'missing-cwd.jsonl');
    const routes = dispatchRoutes({ ACM_DISPATCH_BUILTIN: 'off', ACM_DISPATCH_COMMANDS: JSON.stringify({ codex: [{ command: [process.execPath, noting, log], long: true }] }) });
    const { reports } = await dispatchBatch(t, [{ cwd: join(base, 'missing') }, { cwd: base }], routes);
    assert.deepEqual(reports.map((report) => report.ok), [false, true]);
    assert.deepEqual(lines(log).map(([thread]) => thread), ['thread-1']);
  });

  it('keeps a command quota limit until a newer successful turn or the reset', () => {
    const home = join(base, 'command-limit');
    const now = new Date('2026-11-22T12:00:00Z');
    const limit = { at: '2026-11-22T11:00:00Z', until: '2026-11-22T13:00:00Z', detail: 'quota exceeded' };
    assert.deepEqual(codexQuota(home, now, limit), limit);
    const day = join(home, '.codex', 'sessions', String(now.getFullYear()), '11', String(now.getDate()).padStart(2, '0'));
    mkdirSync(day, { recursive: true });
    const turn = (timestamp, error) => writeFileSync(join(day, 'rollout.jsonl'), JSON.stringify({ timestamp, payload: { type: 'task_complete', error } }));
    turn('2026-11-22T10:00:00Z');
    assert.deepEqual(codexQuota(home, now, limit), limit);
    turn('2026-11-22T11:30:00Z', { message: 'connection lost' });
    assert.deepEqual(codexQuota(home, now, limit), limit);
    assert.equal(codexQuota(home, new Date(limit.until), limit), undefined);
    turn('2026-11-22T11:30:00Z');
    assert.equal(codexQuota(home, now, limit), undefined);
  });

  it('stops retries and sibling windows of the exhausted account in the claimed batch', async (t) => {
    const log = join(base, 'quota-routes.jsonl');
    const script = "console.error('usage_limit_exceeded ' + 'x'.repeat(900)); process.exitCode = 1";
    const routes = dispatchRoutes({ ACM_DISPATCH_BUILTIN: 'off', ACM_DISPATCH_COMMANDS: JSON.stringify({
      codex: [[process.execPath, '-e', script], [process.execPath, noting, log]],
    }) });
    const { reports, limits } = await dispatchBatch(t, [{}, {}], routes);
    assert.equal(reports[0].quota, true);
    assert.equal(reports[1].postponed, true);
    assert.equal(limits.length, 1);
    assert.deepEqual(lines(log), []);
  });

  it('keeps non-ASCII reports within the core byte limits', async (t) => {
    const script = "console.error('quota exceeded ' + String.fromCharCode(0x4e2d).repeat(250)); process.exitCode = 1";
    const routes = dispatchRoutes({ ACM_DISPATCH_BUILTIN: 'off', ACM_DISPATCH_COMMANDS: JSON.stringify({ codex: [process.execPath, '-e', script] }) });
    const { reports, limits } = await dispatchBatch(t, [{}], routes);
    assert.ok(Buffer.byteLength(reports[0].detail) <= 500);
    assert.ok(Buffer.byteLength(limits[0].detail) <= 400);
    assert.doesNotMatch(reports[0].detail + limits[0].detail, /\uFFFD/);
  });

  it('does not launch work returned by a claim after shutdown', async (t) => {
    const log = join(base, 'after-stop.jsonl');
    const routes = dispatchRoutes({ ACM_DISPATCH_BUILTIN: 'off', ACM_DISPATCH_COMMANDS: JSON.stringify({ codex: [process.execPath, noting, log] }) });
    const { reports } = await dispatchBatch(t, [{}], routes, true);
    assert.equal(reports[0].postponed, true);
    assert.deepEqual(lines(log), []);
  });

  it('reads from the record Codex keeps when its quota is used up, and until when', () => {
    const home = join(base, 'quota-home');
    const now = new Date('2026-11-22T12:00:00Z');
    const day = join(home, '.codex', 'sessions', '2026', '11', String(now.getDate()).padStart(2, '0'));
    mkdirSync(day, { recursive: true });
    const turn = (at, error) => JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'task_complete', ...(error === undefined ? {} : { error }) } });
    const limit = { message: 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 28th, 2026 12:59 PM.', codex_error_info: 'usage_limit_exceeded' };
    writeFileSync(join(day, 'rollout-a.jsonl'), `${turn('2026-11-22T03:00:00Z')}
${turn('2026-11-22T04:00:41Z', limit)}
`);
    const found = codexQuota(home, now);
    assert.equal(found.until, new Date('Nov 28, 2026 12:59 PM').toISOString());
    assert.match(found.detail, /usage limit/);
    // A turn that ended well after it, in any thread, means the quota is back.
    writeFileSync(join(day, 'rollout-b.jsonl'), `${turn('2026-11-22T05:00:00Z')}
`);
    assert.equal(codexQuota(home, now), undefined);
    // A time that has passed is no limit either; one that cannot be read counts as an hour.
    assert.equal(codexQuota(home, new Date('2026-12-01T00:00:00Z')), undefined);
    assert.equal(retryTime('quota exceeded', now).toISOString(), '2026-11-22T13:00:00.000Z');
    assert.equal(codexQuota(join(base, 'nobody'), now), undefined);
    // The command lines get the user's proxy: from the environment, else from the system setting.
    assert.deepEqual(proxyEnv({ HTTPS_PROXY: 'http://10.0.0.1:8080' }, () => undefined), { HTTPS_PROXY: 'http://10.0.0.1:8080', HTTP_PROXY: 'http://10.0.0.1:8080', NO_PROXY: 'localhost,127.0.0.1,::1' });
    assert.equal(proxyEnv({ HTTPS_PROXY: '  ' }, () => '127.0.0.1:8888').HTTPS_PROXY, 'http://127.0.0.1:8888');
    assert.deepEqual(proxyEnv({}, () => undefined), {});
  });

  it('falls back to the next command, and wakes Antigravity through a stand-in when its window is named', async () => {
    await hook('codex', 'stop', { session_id: 'thread-a', cwd: base });
    await hook('antigravity', 'stop', { conversationId: 'agy-desktop-1', workspacePaths: [base] });
    const send = (extra) => cli('claude', 'call', 'send_message', '--json', JSON.stringify({ conversation_id: lobby, urgent: true, idempotency_key: `k${++key}`, ...extra }));
    // To everybody: nobody is started.
    await send({ body: 'everybody: start the nightly build' });
    await sleep(7000);
    assert.equal(lines(turnsFile).length, 0);
    assert.equal(lines(refusedFile).length, 0);

    // For Codex as such: its thread is idle, and is started through its command line.
    await send({ body: 'codex: start the nightly build', recipient_session_ids: [sessions.codex] });
    await waitFor(() => lines(turnsFile).length === 1, 20000, 'the Codex turn to be started');
    const forCodex = lines(turnsFile)[0];
    assert.equal(forCodex.args[0], 'thread-a');
    assert.match(forCodex.args[1], /codex: start the nightly build/);
    // The queue refused first, then the turn was run from the command line.
    assert.deepEqual(lines(refusedFile).map((entry) => entry[0]), ['thread-a']);
    // Neither of them put a stand-in to work for the Antigravity window; a message that names it does.
    const desktop = (await hooksOf('antigravity')).windows[0].name;
    await send({ body: 'antigravity: redraw figure 3', to_windows: [desktop] });
    await waitFor(() => lines(turnsFile).length === 2, 20000, 'the stand-in to be started');
    const forAntigravity = lines(turnsFile)[1];
    assert.equal(forAntigravity.args[0], 'agy-desktop-1');
    assert.match(forAntigravity.args[1], /antigravity: redraw figure 3/);
    assert.ok(!forAntigravity.args[1].includes('start the nightly build'));

    await waitFor(async () => (await hooksOf('codex')).last_urgent?.status === 'ok' && (await hooksOf('antigravity')).last_urgent?.status === 'ok', 10000, 'both to be reported as handed over');
    assert.match((await hooksOf('codex')).last_urgent.detail, /turn-stand-in\.mjs: started; the turn is running/);
    // The conversation that stood in is remembered for the next wake of that window.
    await waitFor(() => existsSync(join(dataDir, 'stand-ins.json')), 10000, 'the stand-in to be remembered');
    assert.deepEqual(Object.values(JSON.parse(readFileSync(join(dataDir, 'stand-ins.json'), 'utf8'))), ['0f0f0f0f-aaaa-bbbb-cccc-121212121212']);
    // What a stand-in is allowed without anyone confirming: the acm tools, nothing else.
    const allowed = JSON.parse(readFileSync(join(dataDir, 'stand-in-settings.json'), 'utf8')).permissions.allow;
    assert.ok(allowed.includes('mcp(acm/check_in)') && allowed.includes('mcp(acm/send_message)'));
    assert.ok(allowed.every((rule) => /^mcp\(acm\/[a-z0-9_]+\)$/.test(rule)));

    // The Codex thread itself received the message: its next prompt does not repeat it.
    // What went to everybody was not handed over with it: that comes now, and once.
    const next = await hook('codex', 'prompt', { session_id: 'thread-a' });
    assert.match(next, /everybody: start the nightly build/);
    assert.doesNotMatch(next, /codex: start the nightly build/);
    assert.equal(await hook('codex', 'prompt', { session_id: 'thread-a' }), '');
    // The Antigravity desktop conversation did not (a stand-in did the work): its next prompt shows it.
    const shown = JSON.parse(await hook('antigravity', 'prompt', { conversationId: 'agy-desktop-1' }));
    assert.match(JSON.stringify(shown), /antigravity: redraw figure 3/);
  });

  it('asks the application to open a conversation that did not start on what was queued for it', async () => {
    // A window of another client, with the two steps Codex has: hand the message over, then have the app open it.
    const helper = (await cli('helper', 'call', 'get_session')).session_id;
    // Its client reports through the same entry the hook program uses.
    const token = JSON.parse(readFileSync(join(dataDir, 'identities', 'helper.json'), 'utf8')).token;
    const report = async (event, conversation = 'helper-thread-1') => {
      const response = await fetch(`http://127.0.0.1:${instance[3]}/internal/v1/hook`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ event, client: 'helper', client_session: conversation }) });
      assert.equal(response.status, 200);
      return (await response.json()).result.window.name;
    };
    // Two idle conversations of it, both named by one message.
    const names = [await report('stop'), await report('stop', 'helper-thread-2')];
    await cli('claude', 'call', 'send_message', '--json', JSON.stringify({ conversation_id: lobby, body: 'helpers: resume', urgent: true, to_windows: names, idempotency_key: `k${++key}` }));
    await waitFor(() => lines(queuedFile).length === 2, 20000, 'the message to be queued for both');
    assert.match(lines(queuedFile)[0][1], /helpers: resume/);
    assert.equal(lines(openedFile).length, 0, 'opening is not tried before the queue had its chance');
    // Nothing is heard from either within the time the first step allows: the application is asked
    // to open them, one after the other and not in the same instant.
    await waitFor(() => lines(openedFile).length === 2, 25000, 'the application to be asked to open both conversations');
    const opened = lines(openedFile);
    assert.deepEqual(opened.map((entry) => entry[0]).sort(), ['helper-thread-1', 'helper-thread-2']);
    assert.ok(Math.abs(opened[1].at(-1) - opened[0].at(-1)) >= 2000, 'the two requests are kept apart');
    assert.equal(lines(queuedFile).length, 2, 'the message is not queued a second time');
    // One of them acts: nothing more for it. The other is asked for once more, then given up.
    await report('prompt');
    await report('stop');
    await waitFor(() => lines(openedFile).length === 3, 25000, 'the silent conversation to be asked for a second time');
    assert.equal(lines(openedFile)[2][0], 'helper-thread-2');
    await sleep(9000);
    assert.equal(lines(openedFile).length, 3, 'and not a third time');
  });

  it('starts a new conversation in place of one the client does not have any more, and remembers it for the next wake', async () => {
    const forgetful = (await cli('forgetful', 'call', 'get_session')).session_id;
    const token = JSON.parse(readFileSync(join(dataDir, 'identities', 'forgetful.json'), 'utf8')).token;
    const response = await fetch(`http://127.0.0.1:${instance[3]}/internal/v1/hook`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ event: 'stop', client: 'forgetful', client_session: 'deleted-thread-1', cwd: base }) });
    const name = (await response.json()).result.window.name;
    // Nothing for it while nobody names it.
    assert.equal(lines(freshFile).length, 0);
    await cli('claude', 'call', 'send_message', '--json', JSON.stringify({ conversation_id: lobby, body: 'forgetful: rerun the audit', urgent: true, to_windows: [name], idempotency_key: `k${++key}` }));
    // The client says the thread is gone; the fallback starts a new conversation with the request.
    await waitFor(() => lines(freshFile).length === 1, 20000, 'a new conversation to be started');
    assert.deepEqual(lines(goneFile).map((entry) => entry[0]), ['deleted-thread-1']);
    assert.match(lines(freshFile)[0].args.at(-1), /forgetful: rerun the audit/);
    // Reported as handed over by the fallback, not as a conversation that is gone.
    const status = async () => (await service.admin('GET', '/api/v1/bootstrap')).client_hooks.find((entry) => entry.session_id === forgetful);
    await waitFor(async () => (await status())?.last_urgent?.status === 'ok', 10000, 'the delivery to be reported');
    assert.match((await status()).last_urgent.detail, /fresh-stand-in\.mjs/);
    // The new conversation is remembered for that window, so the next wake continues it.
    await waitFor(() => Object.values(JSON.parse(readFileSync(join(dataDir, 'stand-ins.json'), 'utf8'))).includes('0199bbbb-1111-2222-3333-555555555555'), 10000, 'the new conversation to be remembered');
  });
  it('sends nothing to an application that has used up its quota, and says so', async () => {
    const until = new Date(Date.now() + 3600_000).toISOString();
    await service.admin('POST', '/api/v1/delivery/limit', { client: 'codex', until, detail: 'You’ve hit your usage limit.' });
    try {
      // Every session sees it in the roster.
      const roster = (await cli('claude', 'call', 'check_in')).project_sessions;
      assert.equal(roster.find((entry) => entry.session_id === sessions.codex).out_of_quota.until, until);
      // A message for Codex alone is refused, with the time it can be used again.
      const refused = await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', 'claude', ...instance, '--no-autostart', 'call', 'direct_message', '--json', JSON.stringify({ to_session_id: sessions.codex, body: 'codex: run the audit', idempotency_key: `k${++key}` })]).then(({ stdout }) => JSON.parse(stdout), (failure) => JSON.parse(failure.stdout));
      assert.equal(refused.ok, false);
      assert.equal(refused.error.code, 'CLIENT_OUT_OF_QUOTA');
      assert.match(refused.error.message, new RegExp(until.slice(0, 16)));
      // A message for everybody still reaches the others.
      const everybody = await cli('claude', 'call', 'send_message', '--json', JSON.stringify({ conversation_id: lobby, body: 'everybody: status at noon', idempotency_key: `k${++key}` }));
      assert.ok(everybody.sequence > 0);
      // The console says it too.
      assert.equal((await service.admin('GET', '/api/v1/bootstrap')).client_limits.codex.until, until);
    } finally {
      await service.admin('POST', '/api/v1/delivery/limit', { client: 'codex' });
    }
    assert.equal((await cli('claude', 'call', 'direct_message', '--json', JSON.stringify({ to_session_id: sessions.codex, body: 'codex: run the audit', idempotency_key: `k${++key}` }))).conversation_id !== undefined, true);
  });
});
