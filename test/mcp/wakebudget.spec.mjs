// Test for the operator's budget for wake signals: every signal starts a run of
// the woken client, so ordinary work waits once the budget is used up, the
// asker is told until when, and what cannot wait (an urgent message, a request
// for data, a Colab authorization) goes out all the same.
//
// Run: node --test test/mcp/wakebudget.spec.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-wakebudget-${runId}-`));
const dataDir = join(base, 'data');
let service;
let instance;
let lobby;
const ids = {};
let key = 0;

// Stands in for the vendor's webhook: records what arrives and accepts it.
const signals = [];
const webhook = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    signals.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
});

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(check, timeoutMs, what) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) {
      return;
    }
    await sleep(150);
  }
  assert.fail(`timed out waiting for ${what}`);
}
const cliEnv = { ...process.env, ACM_TEST_PROCESS_ANCESTRY: JSON.stringify(['node.exe', 'Grok Bot.exe']) };
async function cli(client, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...args], { env: cliEnv });
  return JSON.parse(stdout).result;
}
const call = (client, tool, args = {}) => cli(client, 'call', tool, '--json', JSON.stringify(args));
/** A command that is expected to be refused: the error it printed. */
async function refusal(client, ...args) {
  try {
    await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...args], { env: cliEnv });
  } catch (error) {
    return JSON.parse(error.stdout).error;
  }
  return assert.fail(`${args.join(' ')} was not refused`);
}
const write = (body, extra = {}) => call('claude', 'direct_message', { to_session_id: ids.grok, body, idempotency_key: `wb-${runId}-${++key}`, ...extra });
const hook = async () => (await service.admin('GET', '/api/v1/bootstrap')).wake_hooks.find((entry) => entry.session_id === ids.grok);
// Two signals for one session are at least this far apart, whatever they announce.
const MERGE_MS = 11000;

describe('the budget for wake signals', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    for (const client of ['claude', 'grok']) {
      ids[client] = (await cli(client, 'call', 'get_session')).session_id;
    }
    await service.admin('PUT', '/api/v1/settings', { message_rate_per_minute: 0, message_rate_per_hour: 0 });
    lobby = (await service.admin('GET', '/api/v1/bootstrap')).conversations.find((conversation) => conversation.kind === 'lobby').conversation_id;
    await new Promise((done) => webhook.listen(0, '127.0.0.1', done));
  });

  after(async () => {
    await new Promise((done) => webhook.close(done));
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('holds ordinary work back, says until when, and lets what cannot wait through', async () => {
    const url = `http://127.0.0.1:${webhook.address().port}/routines/r_1`;
    const fresh = await service.admin('PUT', `/api/v1/sessions/${ids.grok}/wake-hook`, { url, key: 'wk_budget_key' });
    // A new hook has a budget from the start; the operator sets another one.
    assert.deepEqual([fresh.max_per_hour, fresh.max_per_day, fresh.held_until], [2, 16, null]);
    await assert.rejects(service.admin('PUT', `/api/v1/sessions/${ids.grok}/wake-hook`, { url, max_per_hour: 61 }), { code: 'INVALID_ARGUMENT' });
    const set = await service.admin('PUT', `/api/v1/sessions/${ids.grok}/wake-hook`, { url, max_per_hour: 1, max_per_day: 5 });
    assert.deepEqual([set.max_per_hour, set.max_per_day], [1, 5]);

    // The first message is announced: that was the hour's one signal.
    await write('the first question');
    await waitFor(() => signals.length === 1, 8000, 'the first signal');
    assert.deepEqual(signals[0], { source: 'acm', pending_requests: 0, unread_direct_messages: 1 });
    await waitFor(async () => (await hook()).last_status === 'ok', 4000, 'the signal to be recorded');

    // The second one waits, and both the operator and the asker see until when.
    await write('a second question');
    await sleep(MERGE_MS);
    assert.equal(signals.length, 1);
    const held = await hook();
    assert.deepEqual([held.sent_last_hour, held.sent_last_day, held.urgent_last_day], [1, 1, 0]);
    assert.ok(Date.parse(held.held_until) > Date.now() + 50 * 60 * 1000);
    const roster = (await call('claude', 'check_in')).project_sessions;
    assert.equal(roster.find((entry) => entry.session_id === ids.grok).next_wake_at, held.held_until);
    assert.ok(!('next_wake_at' in roster.find((entry) => entry.session_id === ids.claude)));

    // A Colab authorization does not wait: the signal names the kind and still no text.
    const auth = await write(`AUTH-${runId} approve Drive access for runtime p09`, { instant: 'colab_auth' });
    assert.equal(auth.instant, 'colab_auth');
    await waitFor(() => signals.length === 2, 8000, 'the signal for the authorization');
    assert.deepEqual(signals[1], { source: 'acm', pending_requests: 0, unread_direct_messages: 3, urgent_messages: 1, instant: { colab_auth: 1 } });
    await waitFor(async () => (await hook()).last_status === 'ok', 4000, 'the second signal to be recorded');

    // Neither does a request for data.
    await sleep(MERGE_MS);
    await write('the tile list for AM, please', { instant: 'data_request' });
    await waitFor(() => signals.length === 3, 8000, 'the signal for the data request');
    assert.deepEqual(signals[2], { source: 'acm', pending_requests: 0, unread_direct_messages: 4, urgent_messages: 1, instant: { data_request: 1 } });
    await waitFor(async () => (await hook()).last_status === 'ok', 4000, 'the third signal to be recorded');
    // Nor an urgent message, which has no kind.
    await sleep(MERGE_MS);
    await write('stop: the build is broken', { urgent: true });
    await waitFor(() => signals.length === 4, 8000, 'the signal for the urgent message');
    assert.deepEqual(signals[3], { source: 'acm', pending_requests: 0, unread_direct_messages: 5, urgent_messages: 1 });
    await waitFor(async () => (await hook()).last_status === 'ok', 4000, 'the fourth signal to be recorded');

    // None of them used up the budget, and they are counted by themselves.
    const after = await hook();
    assert.deepEqual([after.sent_last_hour, after.urgent_last_day], [1, 3]);
    assert.equal(after.held_until, held.held_until);
    // Ordinary work after them still waits.
    await write('a third question');
    await sleep(MERGE_MS);
    assert.equal(signals.length, 4);

    // The operator's own message of such a kind wakes it too (here: in the lobby, for this one session).
    const fromConsole = await service.admin('POST', `/api/v1/conversations/${lobby}/messages`, { body: 'approve the Drive access for runtime p10', recipient_session_ids: [ids.grok], instant: 'colab_auth', idempotency_key: `wb-${runId}-op` });
    assert.equal(fromConsole.instant, 'colab_auth');
    await waitFor(() => signals.length === 5, 8000, "the signal for the operator's message");
    assert.deepEqual(signals[4], { source: 'acm', pending_requests: 0, unread_direct_messages: 6, urgent_messages: 1, instant: { colab_auth: 1 } });
    await waitFor(async () => (await hook()).last_status === 'ok', 4000, 'the fifth signal to be recorded');
    // A kind needs the reader it is for: said to everybody it is refused.
    assert.equal((await refusal('claude', 'call', 'send_message', '--json', JSON.stringify({ conversation_id: lobby, body: 'data, anyone?', instant: 'data_request', idempotency_key: `wb-${runId}-all` }))).code, 'INVALID_ARGUMENT');

    // The budget is the operator's. The session cannot lift it by setting its hook again,
    // cannot switch back on what the operator switched off, and cannot take that away.
    await service.admin('PUT', `/api/v1/sessions/${ids.grok}/wake-hook`, { url, enabled: false });
    const own = await cli('grok', 'wake', 'set', '--url', url);
    assert.deepEqual([own.hook.max_per_hour, own.hook.max_per_day, own.hook.enabled], [1, 5, false]);
    assert.equal((await refusal('grok', 'wake', 'remove')).code, 'WAKE_HOOK_OFF');
    await service.admin('PUT', `/api/v1/sessions/${ids.grok}/wake-hook`, { url, enabled: true });
    // Its own test would start another run, so it is refused while the limit is used up.
    const over = await refusal('grok', 'wake', 'test', '--wait', '1');
    assert.equal(over.code, 'WAKE_LIMIT_REACHED');
    assert.equal(over.details.held_until, held.held_until);
    assert.equal(signals.length, 5);

    // The woken session reads through listen, and sees there which of its messages are of such a kind.
    const heard = await cli('grok', 'listen', '--timeout', '1', '--interval', '0.3');
    const direct = heard.conversations.find((entry) => entry.kind === 'direct');
    assert.equal(direct.new_messages.length, 6);
    assert.deepEqual(direct.new_messages.map((message) => message.instant).filter(Boolean).sort(), ['colab_auth', 'data_request']);
    assert.deepEqual(heard.owed_replies.map((entry) => entry.instant).filter(Boolean).sort(), ['colab_auth', 'colab_auth', 'data_request']);
    // Without a limit nothing is held.
    await service.admin('PUT', `/api/v1/sessions/${ids.grok}/wake-hook`, { url, max_per_hour: 0, max_per_day: 0 });
    assert.equal((await hook()).held_until, null);
  });
});
