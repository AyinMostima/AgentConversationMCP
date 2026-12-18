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
import { driveResult, filled, pendingDriveLink, vmResult } from '../../src/mcp/colab-auth.mjs';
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

  it('stops for the user when Google asks for the phone, and tries no Drive sign-in meanwhile', async () => {
    writeFileSync(join(fake, 'drive-result'), 'NEED_REAUTH_PHONE');
    history('rt-d', [event('drive_auth_needed', Date.now() - 10_000, { uri: LINK })]);
    const asked = await call(codex, 'colab_auth', { kind: 'drive', runtime: 'rt-d' });
    const job = await settled(asked.result.job.id);
    assert.equal(job.state, 'needs_user');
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
