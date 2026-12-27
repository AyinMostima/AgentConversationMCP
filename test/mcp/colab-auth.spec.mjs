// Test for Google sign-ins of Colab runtimes through the service (colab_auth), against the
// real service and the real bridge, with stand-ins for this computer's sign-in tools
// (test/support/fake-colab-auth.mjs): the Drive link is taken from the runtime's history and
// never from the session, sign-ins run one at a time, the outcome is written to the session
// that asked, and a request for the user's phone or password stops further Drive sign-ins.
// Nothing here opens Chrome or asks Google.
//
// Run: node --test test/mcp/colab-auth.spec.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { authCommands, driveResult, filled, pendingDriveLink, vmResult } from '../../src/mcp/colab-auth.mjs';
import { startColab } from '../../src/mcp/colab.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const base = mkdtempSync(join(tmpdir(), `acm-colab-auth-${randomBytes(4).toString('hex')}-`));
const dataDir = join(base, 'data');
const fake = join(base, 'fake');
mkdirSync(fake, { recursive: true });
const stand = join(repoRoot, 'test', 'support', 'fake-colab-auth.mjs');
const LINK = 'https://accounts.google.com/o/oauth2/auth?client_id=x&state=fresh';
const event = (type, at, extra = {}) => JSON.stringify({ timestamp: new Date(at).toISOString(), event_type: type, ...extra });
const history = (runtime, lines) => writeFileSync(join(fake, `history-${runtime}.jsonl`), `${lines.join('\n')}\n`);
const runs = () => (existsSync(join(fake, 'runs.log')) ? readFileSync(join(fake, 'runs.log'), 'utf8').trim().split('\n') : []);

process.env.ACM_COLAB = 'on';
process.env.ACM_COLAB_INTERVAL_MS = '600';
process.env.ACM_COLAB_TICK_MS = '200';
process.env.FAKE_AUTH_DIR = fake;
// The Colab Playground app is not needed for sign-ins: none is there.
process.env.COLAB_PLAYGROUND_EXE = join(base, 'no-such-app.exe');
process.env.ACM_COLAB_AUTH_COMMANDS = JSON.stringify({
  history: [process.execPath, stand, 'history', '{runtime}'],
  drive: [process.execPath, stand, 'drive', '{url_file}'],
  vm: [process.execPath, stand, 'vm', '{runtime}', '{mode}'],
});

let service;
let instance;
let claude;
let codex;
const open = [];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function bridge(client, env = {}) {
  const sdk = new Client({ name: `${client}-stand-in`, version: '0.0.1' });
  await sdk.connect(new StdioClientTransport({ command: process.execPath, args: [join(repoRoot, 'src', 'mcp', 'stdio.mjs'), '--client', client, ...instance, '--no-autostart'], env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', ...env } }));
  open.push(sdk);
  return sdk;
}
async function call(sdk, name, args = {}) {
  const response = await sdk.callTool({ name, arguments: args });
  return response.isError ? { ok: false, error: response.structuredContent?.error ?? { code: 'SCHEMA' } } : { ok: true, result: response.structuredContent };
}
const signIns = async () => (await call(claude, 'colab_auth', { action: 'list' })).result.jobs;
async function settled(id, timeoutMs = 15000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(150)) {
    const job = (await signIns()).find((entry) => entry.id === id);
    if (job !== undefined && job.state !== 'waiting' && job.state !== 'trying') {
      return job;
    }
  }
  assert.fail(`sign-in ${id} did not end`);
}
/** What the service wrote to the session about its sign-ins, newest last. */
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

describe('pieces of a sign-in', () => {
  it('takes only a fresh, unanswered Google link from the history', () => {
    const now = Date.parse('2026-12-17T08:00:00Z');
    const since = now - 10 * 60_000;
    assert.deepEqual(pendingDriveLink([event('drive_auth_needed', now - 60_000, { uri: LINK }), 'not json'].join('\n'), since, now), { uri: LINK, at: now - 60_000 });
    assert.equal(pendingDriveLink(event('drive_auth_needed', now - 11 * 60_000, { uri: LINK }), since, now).reason, 'none');
    assert.equal(pendingDriveLink([event('drive_auth_needed', now - 60_000, { uri: LINK }), event('drive_auth_success', now - 30_000)].join('\n'), since, now).reason, 'done');
    assert.equal(pendingDriveLink(event('drive_auth_needed', now - 60_000, { uri: 'https://evil.example/x' }), since, now).reason, 'foreign');
    assert.equal(pendingDriveLink(event('drive_auth_needed', now - 9.5 * 60_000, { uri: LINK }), now - 20 * 60_000, now).reason, 'stale');
  });

  it('rejects a helper that exits unsuccessfully after printing success', async (t) => {
    const jobs = startColab({
      dataDir: mkdtempSync(join(base, 'exit-')),
      callCore: async () => ({ ok: true, result: { session_id: 'one' } }),
      env: { COLAB_PLAYGROUND_EXE: process.env.COLAB_PLAYGROUND_EXE, ACM_COLAB_AUTH_COMMANDS: JSON.stringify({ vm: [process.execPath, '-e', "console.log('DRIVE_API_OK\\nVM_AUTH=SUCCESS'); process.exitCode = 1"] }) },
    });
    t.after(() => jobs.stop());
    await jobs.handle('one', 'colab_auth', { kind: 'vm', runtime: 'rt-exit' });
    const until = Date.now() + 5000;
    while (jobs.jobs()[0].state === 'trying' && Date.now() < until) await sleep(30);
    assert.equal(jobs.jobs()[0].state, 'failed');
    assert.equal(jobs.jobs()[0].last.code, 'FAILED');
  });

  it('mounts Drive itself where no drivemount waits, and says why when it cannot', async () => {
    const outcome = async (history, mount) => {
      const jobs = startColab({
        dataDir: mkdtempSync(join(base, 'mount-')),
        callCore: async () => ({ ok: true, result: { session_id: 'one' } }),
        env: { COLAB_PLAYGROUND_EXE: process.env.COLAB_PLAYGROUND_EXE, ACM_COLAB_AUTH_COMMANDS: JSON.stringify({ history: [process.execPath, '-e', `console.log(${JSON.stringify(history)})`], drive: [process.execPath, '-e', "console.log('RESULT=SUCCESS')"], mount: [process.execPath, '-e', mount, '{runtime}'] }) },
      });
      try {
        await jobs.handle('one', 'colab_auth', { kind: 'drive', runtime: 'rt-mount' });
        for (const until = Date.now() + 8000; ['waiting', 'trying'].includes(jobs.jobs()[0].state) && Date.now() < until; ) await sleep(30);
        const { state, last } = jobs.jobs()[0];
        return [state, last.code, last.detail ?? last.why ?? null];
      } finally {
        await jobs.stop();
      }
    };
    const mounted = "console.log('VM_AUTH=SUCCESS MOUNTED')";
    assert.deepEqual((await outcome('', mounted)).slice(0, 2), ['got', 'SUCCESS']);
    assert.deepEqual((await outcome(event('drive_auth_needed', Date.now() - 30 * 60_000, { uri: LINK }), mounted)).slice(0, 2), ['got', 'SUCCESS']);
    assert.deepEqual((await outcome('', "console.log('VM_AUTH=FAILED NO_SESSION'); process.exitCode = 1")).slice(0, 2), ['failed', 'FAILED']);
    assert.equal((await outcome('', "console.log('VM_AUTH=FAILED CHROME_NEED_REAUTH_PASSWORD'); process.exitCode = 3"))[0], 'needs_user');
    // One that waits is signed in as before, and a link to elsewhere is not gone round.
    assert.deepEqual((await outcome(event('drive_auth_needed', Date.now() - 5000, { uri: LINK }), 'process.exitCode = 9')).slice(0, 2), ['got', 'SUCCESS']);
    assert.equal((await outcome(event('drive_auth_needed', Date.now() - 5000, { uri: 'https://elsewhere.example/x' }), mounted))[0], 'failed');
  });

  it('uses the mount of this machine only where no commands of one\'s own are given', () => {
    assert.equal(authCommands({ ACM_COLAB_AUTH_COMMANDS: JSON.stringify({ vm: ['x'] }) }).mount, null);
  });

  it('reports interrupted and queued sign-ins once to their owners after restart', async (t) => {
    const folder = mkdtempSync(join(base, 'restart-'));
    const file = join(folder, 'colab-jobs.json');
    const now = Date.now();
    const saved = ['trying', 'waiting'].map((state, i) => ({
      id: `auth-${i}`, kind: 'auth', state, what: i ? 'vm' : 'drive', mode: 'auth', runtime: `rt-${i}`,
      created_at: now, until: now + 60000, attempts: i ? 0 : 1,
      owner: { conversation_id: 'project', session_id: `session-${i}`, window: `worker-${i}` },
    }));
    const pause = { kind: 'reauth_pause', until: now + 60000 };
    writeFileSync(file, JSON.stringify([...saved, pause]));
    const messages = [];
    t.mock.method(globalThis, 'fetch', async (url, request) => {
      messages.push(JSON.parse(request.body));
      return { json: async () => ({ ok: true }) };
    });
    const restart = () => startColab({ dataDir: folder, coreUrl: 'http://core.invalid', adminToken: () => 'test' });
    const jobs = restart();
    try {
      assert.equal(jobs.jobs().length, 2);
      for (const job of saved) {
        const result = jobs.jobs().find((entry) => entry.id === job.id);
        assert.deepEqual([result.state, result.last.code, result.attempts], ['failed', 'INTERRUPTED', job.attempts]);
        const message = messages.find((entry) => entry.body.includes(job.runtime));
        assert.deepEqual(message.recipient_session_ids, [job.owner.session_id]);
        assert.equal(message.urgent, true);
        assert.match(message.body, /restart/i);
      }
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [pause]);
    } finally {
      await jobs.stop();
    }
    await restart().stop();
    assert.equal(messages.length, 2);
  });

  it('reads result codes and passes on no account and no link', () => {
    assert.equal(driveResult('STEP=x\nRESULT=TAB_GONE\nRESULT=SUCCESS\n'), 'SUCCESS');
    assert.equal(driveResult('nothing'), null);
    const vm = vmResult('[vm-auth] Consent needed. Scopes: drive for someone@example.com at https://x.example/y\nVM_AUTH=FAILED NEED_REAUTH_PHONE');
    assert.equal(vm.code, 'FAILED');
    assert.equal(vm.reauth, 'phone');
    assert.doesNotMatch(JSON.stringify(vm), /@example|https:/);
    assert.deepEqual(filled(['sh', 'x.sh', '{runtime}', '{mode}'], { runtime: 'r1', mode: 'auth' }), ['sh', 'x.sh', 'r1']);
    assert.deepEqual(filled(['sh', 'x.sh', '{runtime}', '{mode}'], { runtime: 'r1', mode: 'check' }), ['sh', 'x.sh', 'r1', '--check']);
  });
});

describe('Google sign-ins for Colab runtimes', { concurrency: false }, () => {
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
    for (const name of ['ACM_COLAB', 'ACM_COLAB_INTERVAL_MS', 'ACM_COLAB_TICK_MS', 'FAKE_AUTH_DIR', 'COLAB_PLAYGROUND_EXE', 'ACM_COLAB_AUTH_COMMANDS']) {
      delete process.env[name];
    }
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('refuses what is plainly wrong before anything runs', async () => {
    assert.equal((await call(claude, 'colab_auth', { kind: 'drive', runtime: 'bad name; rm -rf' })).error.code, 'INVALID_ARGUMENT');
    assert.equal((await call(claude, 'colab_auth', { kind: 'vm', runtime: 'r1', mode: 'everything' })).ok, false);
    assert.deepEqual(runs(), []);
  });

  it('signs a waiting drivemount in with the link from its history and says to press Enter', async () => {
    // Nothing asked yet: told so, and nothing is opened.
    const early = await call(claude, 'colab_auth', { kind: 'drive', runtime: 'rt-a' });
    assert.ok(early.ok, JSON.stringify(early.error));
    assert.equal((await settled(early.result.job.id)).state, 'failed');
    assert.equal(runs().length, 0);

    history('rt-a', [event('drive_auth_needed', Date.now() - 60 * 60_000, { uri: `${LINK}-old` }), event('drive_auth_needed', Date.now() - 30_000, { uri: LINK })]);
    const asked = await call(claude, 'colab_auth', { kind: 'drive', runtime: 'rt-a' });
    assert.ok(asked.ok, JSON.stringify(asked.error));
    assert.equal(asked.result.job.what, 'drive');
    assert.doesNotMatch(JSON.stringify(asked.result), /accounts\.google/);
    const job = await settled(asked.result.job.id);
    assert.equal(job.state, 'got');
    assert.equal(job.last.code, 'SUCCESS');
    assert.deepEqual(readFileSync(join(fake, 'links.log'), 'utf8').trim().split('\n'), [LINK]);
    // The link file is gone once the sign-in ended.
    const folder = join(dataDir, 'colab-auth');
    assert.deepEqual(existsSync(folder) ? readdirSync(folder) : [], []);
    const lines = await told(claude);
    assert.ok(lines.some((line) => /Press Enter in the drivemount/.test(line)), lines.join('\n'));
    assert.ok(lines.every((line) => !/accounts\.google/.test(line)));
  });

  it('runs sign-ins one at a time and refuses the same one twice', async () => {
    rmSync(join(fake, 'runs.log'), { force: true });
    writeFileSync(join(fake, 'delay-ms'), '900');
    const one = await call(claude, 'colab_auth', { kind: 'vm', runtime: 'rt-b' });
    const two = await call(codex, 'colab_auth', { kind: 'vm', runtime: 'rt-c', mode: 'check' });
    assert.ok(one.ok && two.ok);
    assert.match(two.result.note, /1 sign-in\(s\) go first/);
    assert.equal((await call(claude, 'colab_auth', { kind: 'vm', runtime: 'rt-b' })).error.code, 'ALREADY_ASKED');
    assert.equal((await settled(one.result.job.id)).state, 'got');
    assert.equal((await settled(two.result.job.id)).state, 'got');
    const order = runs().map((line) => line.split(' ').slice(0, -1).join(' '));
    assert.deepEqual(order, ['start vm rt-b', 'end vm', 'start vm rt-c --check', 'end vm']);
    writeFileSync(join(fake, 'delay-ms'), '200');
  });

  it('does not report failed previews or diagnostics mentioning an API check as success', async () => {
    const output = join(fake, 'vm-result');
    try {
      writeFileSync(output, 'VM_AUTH=FAILED\n');
      const preview = await call(claude, 'colab_auth', { kind: 'vm', runtime: 'rt-show', mode: 'show' });
      assert.equal((await settled(preview.result.job.id)).state, 'failed');
      writeFileSync(output, 'missing DRIVE_API_OK\nVM_AUTH=SUCCESS\n');
      const check = await call(claude, 'colab_auth', { kind: 'vm', runtime: 'rt-check', mode: 'check' });
      assert.equal((await settled(check.result.job.id)).state, 'failed');
    } finally {
      rmSync(output, { force: true });
    }
    assert.notEqual(driveResult('RESULT=SUCCESS2\r\n'), 'SUCCESS');
    assert.equal(driveResult('RESULT=SUCCESS\r\n'), 'SUCCESS');
  });

  it('stops for the user when Google asks for the phone, and tries no Drive sign-in meanwhile', async () => {
    writeFileSync(join(fake, 'delay-ms'), '1200');
    writeFileSync(join(fake, 'drive-result'), 'NEED_REAUTH_PHONE');
    history('rt-queued', [event('drive_auth_needed', Date.now() - 10_000, { uri: LINK })]);
    history('rt-d', [event('drive_auth_needed', Date.now() - 10_000, { uri: LINK })]);
    const asked = await call(codex, 'colab_auth', { kind: 'drive', runtime: 'rt-d' });
    const queued = await call(claude, 'colab_auth', { kind: 'drive', runtime: 'rt-queued' });
    assert.equal(queued.result.job.state, 'waiting');
    const job = await settled(asked.result.job.id);
    assert.equal(job.state, 'needs_user');
    const paused = await settled(queued.result.job.id);
    assert.equal(paused.state, 'needs_user');
    assert.equal(paused.attempts, 0);
    // Load a copy of the saved queue without touching the running service.
    const copy = mkdtempSync(join(base, 'resume-'));
    writeFileSync(join(copy, 'colab-jobs.json'), readFileSync(join(dataDir, 'colab-jobs.json')));
    const restarted = startColab({ dataDir: copy, callCore: async () => ({ ok: true, result: { session_id: 'one' } }), notifyUser: () => {} });
    try {
      const blocked = await restarted.handle('one', 'colab_auth', { kind: 'drive', runtime: 'rt-after' });
      assert.equal(blocked.error.code, 'NEEDS_USER');
    } finally {
      await restarted.stop();
    }
    writeFileSync(join(fake, 'delay-ms'), '200');
    const again = await call(codex, 'colab_auth', { kind: 'drive', runtime: 'rt-d' });
    assert.equal(again.error.code, 'NEEDS_USER');
    // A VM check is another matter and still runs.
    assert.ok((await call(codex, 'colab_auth', { kind: 'vm', runtime: 'rt-d', mode: 'check' })).ok);
  });

  it('writes each sign-in to the event log as a change', async () => {
    const used = (await service.admin('GET', '/api/v1/events?limit=200')).events.filter((entry) => entry.event_type === 'colab.used');
    assert.ok(used.some((entry) => JSON.stringify(entry).includes('colab_auth:start')), JSON.stringify(used).slice(0, 500));
  });
});
