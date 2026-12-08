// Test for a conversation that switches the service off and on for itself,
// against the real service, the real bridge and the real hook program: it is
// then shown nothing, is not woken and cannot be named, while the other
// conversations of the same application go on as before; a line of the
// person's prompt does the same as the tool, and the operator can undo it.
//
// Run: node --test test/mcp/switch.spec.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-switch-${runId}-`));
const dataDir = join(base, 'data');
const queuedFile = join(base, 'queued.jsonl');
const standIn = join(base, 'codex-stand-in.mjs');
// Stands in for "codex queue": one line per conversation it was asked to add a message to.
writeFileSync(standIn, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(queuedFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
process.env.ACM_DISPATCH_INTERVAL_MS = '250';
process.env.ACM_DISPATCH_COMMANDS = JSON.stringify({ codex: [process.execPath, standIn] });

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
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** An application's bridge, started the way its client starts it. */
async function bridge(client, env = {}) {
  const sdk = new Client({ name: `${client}-stand-in`, version: '0.0.1' });
  await sdk.connect(new StdioClientTransport({ command: process.execPath, args: [join(repoRoot, 'src', 'mcp', 'stdio.mjs'), '--client', client, ...instance, '--no-autostart'], env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', ...env } }));
  open.push(sdk);
  return sdk;
}
/** One tool call; `meta` is what the client says about the conversation it comes from. */
async function call(sdk, name, args = {}, meta = undefined) {
  const response = await sdk.callTool({ name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) });
  return response.isError ? { ok: false, error: response.structuredContent.error } : { ok: true, result: response.structuredContent };
}
// Codex names the thread with every call.
const alpha = { threadId: 'thread-alpha', 'x-codex-turn-metadata': { thread_id: 'thread-alpha', thread_source: 'user' } };
const beta = { threadId: 'thread-beta', 'x-codex-turn-metadata': { thread_id: 'thread-beta', thread_source: 'user' } };
/** Runs the hook program as the client would for one conversation; what it puts in front of the model, or ''. */
function hook(client, event, input) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(repoRoot, 'src', 'mcp', 'hook.mjs'), '--client', client, '--event', event, '--data-dir', dataDir, '--core-port', instance[3]], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.once('error', fail);
    child.once('exit', () => done(stdout === '' ? '' : JSON.parse(stdout).hookSpecificOutput.additionalContext));
    child.stdin.end(JSON.stringify(input));
  });
}
const queued = () => (existsSync(queuedFile) ? readFileSync(queuedFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
const say = (body, extra = {}) => call(claude, 'send_message', { conversation_id: lobby, body, idempotency_key: `k${++key}`, ...extra });
/** A window as the other sessions see it in their roster. */
async function seen(name) {
  const roster = (await call(claude, 'check_in')).result.project_sessions;
  return roster.flatMap((entry) => entry.windows ?? []).find((entry) => entry.name === name);
}

describe('a conversation that switches the service off for itself', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    codex = await bridge('codex');
    // Claude starts one bridge per conversation and names the conversation in its environment.
    claude = await bridge('claude', { CLAUDE_CODE_SESSION_ID: 'conv-lead' });
    lobby = (await call(claude, 'check_in')).result.conversations.find((entry) => entry.kind === 'lobby').conversation_id;
    await call(codex, 'check_in', {}, alpha);
    await call(codex, 'check_in', {}, beta);
    assert.equal((await call(codex, 'name_window', { name: 'alpha' }, alpha)).result.name, 'alpha');
    assert.equal((await call(codex, 'name_window', { name: 'beta' }, beta)).result.name, 'beta');
  });

  after(async () => {
    for (const sdk of open) {
      await sdk.close().catch(() => undefined);
    }
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('is shown nothing and lists nothing, while the conversation beside it goes on', async () => {
    const off = (await call(codex, 'switch_acm', { on: false }, alpha)).result;
    assert.deepEqual([off.acm, off.changed, off.window.name], ['off', true, 'alpha']);
    assert.match(off.note, /shown nothing others write/);
    // Said twice, it is off once.
    assert.equal((await call(codex, 'switch_acm', { on: false }, alpha)).result.changed, false);
    await say('for everybody: the build is green');
    // Its check_in says only that it is off: no conversations, no messages, no roster.
    const quiet = (await call(codex, 'check_in', {}, alpha)).result;
    assert.deepEqual(Object.keys(quiet).sort(), ['acm', 'note', 'off_since', 'window']);
    assert.deepEqual([quiet.acm, quiet.window.name, quiet.window.acm], ['off', 'alpha', 'off']);
    assert.ok(Date.now() - Date.parse(quiet.off_since) < 60000);
    // Its hooks put nothing in front of it; the other conversation of the same application is told as before.
    assert.equal(await hook('codex', 'prompt', { session_id: 'thread-alpha' }), '');
    assert.match(await hook('codex', 'prompt', { session_id: 'thread-beta' }), /for everybody: the build is green/);
    assert.ok(JSON.stringify((await call(codex, 'check_in', {}, beta)).result).includes('for everybody: the build is green'));
    // The others see that it is off, and since when.
    assert.deepEqual([(await seen('alpha')).acm, (await seen('beta')).acm], ['off', undefined]);
    assert.equal((await seen('alpha')).off_since, quiet.off_since);
  });

  it('cannot be named and is not woken', async () => {
    const refused = await say('alpha: take the review', { to_windows: ['alpha'], urgent: true });
    assert.equal(refused.error.code, 'WINDOW_OFF');
    assert.match(refused.error.message, /window alpha has AGORA switched off/);
    // An unknown name is answered with the windows that take messages.
    const unknown = await say('nobody', { to_windows: ['gamma'] });
    assert.equal(unknown.error.code, 'UNKNOWN_WINDOW');
    assert.ok(unknown.error.details.windows.includes('beta') && !unknown.error.details.windows.includes('alpha'), JSON.stringify(unknown.error.details.windows));
    // Both sit idle; an urgent message for the one that is on wakes that one alone.
    await hook('codex', 'stop', { session_id: 'thread-alpha' });
    await hook('codex', 'stop', { session_id: 'thread-beta' });
    assert.equal((await say('beta: resume the audit now', { to_windows: ['beta'], urgent: true })).ok, true);
    await waitFor(() => queued().length === 1, 15000, 'the conversation that is on to be handed its message');
    assert.equal(queued()[0][0], 'thread-beta');
    await sleep(1500);
    assert.equal(queued().length, 1, 'the conversation that is off is left alone');
  });

  it('is reminded in one line when it starts again, and gets what waited once it is on', async () => {
    const reminder = await hook('codex', 'start', { session_id: 'thread-alpha' });
    assert.match(reminder, /^\[ACM\] AGORA is off for this conversation \(window "alpha"\) since /);
    assert.ok(!reminder.includes('the build is green') && reminder.length < 400, reminder);
    assert.equal(await hook('codex', 'prompt', { session_id: 'thread-alpha' }), '');
    const on = (await call(codex, 'switch_acm', { on: true }, alpha)).result;
    assert.deepEqual([on.acm, on.changed], ['on', true]);
    assert.equal((await seen('alpha')).acm, undefined);
    // What was written while it was away is there now.
    const caught = (await call(codex, 'check_in', {}, alpha)).result;
    assert.ok(Array.isArray(caught.conversations) && JSON.stringify(caught).includes('for everybody: the build is green'));
    assert.equal((await say('alpha: welcome back', { to_windows: ['alpha'] })).ok, true);
    assert.match(await hook('codex', 'prompt', { session_id: 'thread-alpha' }), /alpha: welcome back/);
  });

  it('follows a line of the person\'s prompt, and nothing that merely talks about it', async () => {
    // A prompt that mentions the service switches nothing.
    await hook('codex', 'prompt', { session_id: 'thread-alpha', prompt: 'should we turn acm off for the nightly runs? ACM is on everywhere today' });
    assert.equal((await seen('alpha')).acm, undefined);
    // A line that says only that does, whatever else the prompt holds; nothing else is listed with it.
    await say('for everybody: second note');
    const told = await hook('codex', 'prompt', { session_id: 'thread-alpha', prompt: 'Rework the parser as discussed.\nacm off\nKeep the tests green.' });
    assert.match(told, /^\[ACM\] AGORA is now off for this conversation \(window "alpha"\), as asked\./);
    assert.ok(!told.includes('second note'));
    assert.equal((await seen('alpha')).acm, 'off');
    assert.equal((await call(codex, 'check_in', {}, alpha)).result.acm, 'off');
    assert.equal(await hook('codex', 'prompt', { session_id: 'thread-alpha', prompt: 'next step please' }), '');
    // And on again, in the words people use.
    assert.match(await hook('codex', 'prompt', { session_id: 'thread-alpha', prompt: '\u5f00\u542f ACM' }), /AGORA is on again for this conversation \(window "alpha"\)/);
    assert.equal((await seen('alpha')).acm, undefined);
    // Claude's conversation the same way.
    assert.match(await hook('claude', 'prompt', { session_id: 'conv-lead', prompt: '\u672c\u5bf9\u8bdd\u4e0d\u4f7f\u7528ACM\u3002' }), /AGORA is now off for this conversation/);
    const lead = (await call(claude, 'check_in')).result;
    assert.equal(lead.acm, 'off');
    // The operator switches it on again, and sees who switched it and how.
    await assert.rejects(service.admin('PUT', `/api/v1/windows/${lead.window.window_id}`, { acm: 'maybe' }), { code: 'INVALID_ARGUMENT' });
    const view = await service.admin('PUT', `/api/v1/windows/${lead.window.window_id}`, { acm: 'on' });
    assert.deepEqual([view.acm, view.off_since, view.off_by], ['on', null, null]);
    assert.ok(Array.isArray((await call(claude, 'check_in')).result.conversations));
    const again = await service.admin('PUT', `/api/v1/windows/${lead.window.window_id}`, { acm: 'off' });
    assert.deepEqual([again.acm, again.off_by], ['off', 'operator']);
    await service.admin('PUT', `/api/v1/windows/${lead.window.window_id}`, { acm: 'on' });
  });
});
