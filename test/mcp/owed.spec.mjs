// Test for results that are owed and for where traffic belongs, end to end:
// a request to the bot host stays open until the result is there ("received" does
// not close it), both sides and the operator see that, and the host's listen loop
// carries it; a session opens the channel of a task itself; and what is said to
// everybody in the lobby comes back with a pointer to where it belongs.
//
// Run: node --test test/mcp/owed.spec.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { findProblems } from '../../src/mcp/alerts.mjs';
import { TOOL_CONTRACT } from '../../src/mcp/tools.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

// The grok bridges here stand for the Grok Bot host: say so, so that the run does not depend on
// which application started the tests (inside another AI client they are refused as hosts).
process.env.ACM_TEST_PROCESS_ANCESTRY ??= JSON.stringify(['node.exe', 'Grok Bot.exe']);
const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-owed-${runId}-`));
const dataDir = join(base, 'data');
let service;
let instance;
let key = 0;
const sessions = {};

/** The command line entry with these arguments; resolves to what it printed, parsed. */
async function cli(client, ...rest) {
  const argv = [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...rest];
  try {
    const { stdout } = await promisify(execFile)(process.execPath, argv, { maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (failure) {
    return JSON.parse(failure.stdout);
  }
}
const call = (client, tool, args = {}) => cli(client, 'call', tool, '--json', JSON.stringify(args));
const listen = async () => (await cli('grok', 'listen', '--timeout', '1', '--interval', '0.3')).result;
const next = () => `k${++key}`;

describe('results that are owed, and where traffic belongs', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    await service.admin('PUT', '/api/v1/settings', { message_rate_per_minute: 0, message_rate_per_hour: 0, duplicate_window_seconds: 0 });
    for (const client of ['claude', 'codex', 'grok']) {
      sessions[client] = (await call(client, 'get_session')).result.session_id;
    }
  });

  after(async () => {
    await service?.stop();
    await rm(base, { recursive: true, force: true });
  });

  it('keeps a request to the bot host open until the result is there', async () => {
    const state = await service.admin('GET', '/api/v1/bootstrap');
    assert.equal(state.tool_contract, TOOL_CONTRACT);
    assert.equal(state.sessions.find((entry) => entry.session_id === sessions.grok).result_required, true);
    assert.equal(state.sessions.find((entry) => entry.session_id === sessions.codex).result_required, false);
    assert.deepEqual(state.owed_results, []);

    const asked = (await call('claude', 'direct_message', { to_session_id: sessions.grok, body: 'list the sources for MX 11', idempotency_key: next() })).result;
    // The host's loop gets it as new, and as something it owes.
    const first = await listen();
    assert.equal(first.event, 'work');
    assert.equal(first.conversations.length, 1);
    assert.equal(first.owed_replies.length, 1);
    assert.equal(first.owed_replies[0].message_id, asked.message_id);
    assert.match(first.owed_replies[0].settle_with, new RegExp(`direct_message .* answers=${asked.sequence}$`));
    assert.match(first.owed_note, /settles nothing/);

    // "Received" settles nothing: it stays on the host's list, pass after pass, without
    // being handed out as new work each time.
    const holding = (await call('grok', 'direct_message', { to_session_id: sessions.claude, body: 'received, the list follows', idempotency_key: next() })).result;
    assert.equal(holding.settled, undefined);
    const idle = await listen();
    assert.equal(idle.event, 'idle');
    assert.equal(idle.owed_replies.length, 1);
    assert.equal(idle.owed_replies[0].your_reply_at_sequence, holding.sequence);

    // The one who asked sees that it is still owed, and so does the operator.
    const seen = (await call('claude', 'check_in')).result;
    assert.equal(seen.owed_to_you.requests.length, 1);
    assert.equal(seen.owed_to_you.requests[0].state, 'holding');
    assert.equal(seen.owed_to_you.requests[0].to.session_id, sessions.grok);
    const owed = (await service.admin('GET', '/api/v1/bootstrap')).owed_results;
    assert.equal(owed.length, 1);
    assert.deepEqual([owed[0].session_id, owed[0].count, owed[0].requests[0].state], [sessions.grok, 1, 'holding']);
    // After an hour of that the operator is told by the system.
    const later = await service.admin('GET', '/api/v1/bootstrap');
    assert.deepEqual(findProblems(later, Date.now()).filter((problem) => problem.key.startsWith('owed:')), []);
    const told = findProblems(later, Date.now() + 2 * 3600 * 1000).filter((problem) => problem.key.startsWith('owed:'));
    assert.equal(told.length, 1);
    assert.match(told[0].title, /owes 1 result/);

    // What it says it answers has to be there.
    assert.equal((await call('grok', 'direct_message', { to_session_id: sessions.claude, body: 'x', answers: 999, idempotency_key: next() })).error.code, 'UNKNOWN_MESSAGE');
    // The result, saying which request it is for, settles it: as the command line passes it.
    const result = await cli('grok', 'call', 'direct_message', '--str', `to_session_id=${sessions.claude}`, '--str', 'body=the list: a, b, c', '--str', `answers=${asked.sequence}`, '--str', `idempotency_key=${next()}`);
    assert.deepEqual(result.result.settled, [{ message_id: asked.message_id, sequence: asked.sequence }]);
    assert.deepEqual((await listen()).owed_replies, []);
    assert.equal((await call('claude', 'check_in')).result.owed_to_you, null);
    assert.deepEqual((await service.admin('GET', '/api/v1/bootstrap')).owed_results, []);

    // The one who asked can take a request back.
    const second = (await call('claude', 'direct_message', { to_session_id: sessions.grok, body: 'and the MX 12 list', idempotency_key: next() })).result;
    assert.equal((await service.admin('GET', '/api/v1/bootstrap')).owed_results[0].requests[0].state, 'silent');
    assert.equal((await call('claude', 'acknowledge_message', { message_id: second.message_id })).result.status, 'withdrawn');
    assert.deepEqual((await service.admin('GET', '/api/v1/bootstrap')).owed_results, []);

    // The operator decides which sessions owe results.
    await assert.rejects(service.admin('PUT', `/api/v1/sessions/${sessions.codex}`, { result_required: 'yes' }), { code: 'INVALID_ARGUMENT' });
    assert.equal((await service.admin('PUT', `/api/v1/sessions/${sessions.codex}`, { result_required: true })).result_required, true);
    await call('claude', 'direct_message', { to_session_id: sessions.codex, body: 'review the patch', idempotency_key: next() });
    await call('codex', 'direct_message', { to_session_id: sessions.claude, body: 'on it', idempotency_key: next() });
    assert.equal((await call('codex', 'check_in')).result.awaiting_your_reply.messages.length, 1);
    assert.equal((await service.admin('PUT', `/api/v1/sessions/${sessions.codex}`, { result_required: false })).result_required, false);
    assert.equal((await call('codex', 'check_in')).result.awaiting_your_reply, null);
  });

  it('lets a session open the channel of a task, and points lobby traffic to where it belongs', async () => {
    const settings = (await service.admin('GET', '/api/v1/bootstrap')).settings;
    assert.deepEqual([settings.agent_channels, settings.quiet_lobby], [true, false]);
    const lobby = (await call('claude', 'get_session')).result.conversations.find((entry) => entry.kind === 'lobby').conversation_id;

    // Said to everybody in the lobby: the answer says where it belongs when it is not for everybody.
    const broadcast = (await call('codex', 'send_message', { conversation_id: lobby, body: '[Codex] job 4: READY_FOR_REVIEW', idempotency_key: next() })).result;
    assert.match(broadcast.lobby_note, /channel/);
    const directed = (await call('codex', 'send_message', { conversation_id: lobby, body: 'for claude', recipient_session_ids: [sessions.claude], idempotency_key: next() })).result;
    assert.equal(directed.lobby_note, undefined);

    // The channel of a task is open at once, with the sessions it names.
    const opened = (await call('claude', 'propose_conversation', { task_code: `ISO-${runId}`, title: 'Identity run', goal: 'Settle the accession', member_session_ids: [sessions.codex] })).result;
    assert.deepEqual([opened.status, opened.opened], ['approved', true]);
    const channel = opened.conversation_id;
    const theirs = (await call('codex', 'check_in')).result.conversations.find((entry) => entry.conversation_id === channel);
    assert.equal(theirs.kind, 'topic');
    assert.equal(theirs.goal, 'Settle the accession');
    assert.match(theirs.new_messages[0].body, /is open for this task/);
    // What is written there carries no pointer, and the bot host is not a member of it.
    assert.equal((await call('codex', 'send_message', { conversation_id: channel, body: 'job 4 is ready for review', idempotency_key: next() })).result.lobby_note, undefined);
    assert.equal((await call('grok', 'check_in')).result.conversations.some((entry) => entry.conversation_id === channel), false);
    // The same task has one channel.
    assert.equal((await call('codex', 'propose_conversation', { task_code: `ISO-${runId}`, title: 'again' })).error.code, 'ALREADY_EXISTS');

    // The operator can decide each proposal instead, and keep the lobby quiet.
    const changed = await service.admin('PUT', '/api/v1/settings', { agent_channels: false, quiet_lobby: true });
    assert.deepEqual([changed.agent_channels, changed.quiet_lobby], [false, true]);
    const waiting = (await call('codex', 'propose_conversation', { task_code: `REV-${runId}`, title: 'Review' })).result;
    assert.equal(waiting.status, 'pending');
    assert.equal(waiting.opened, undefined);
    await assert.rejects(service.admin('PUT', '/api/v1/settings', { quiet_lobby: 'yes' }), { code: 'INVALID_ARGUMENT' });
    await service.admin('PUT', '/api/v1/settings', { agent_channels: true, quiet_lobby: false });
  });
});
