// Test for what a session is handed: every client carries the instructions and
// the tool list in its context and reads a check-in with every turn, so each of
// them has a budget, and a check-in says a thing once, to the reader it is for.
//
// Run: node --test test/mcp/lean.spec.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { freePort, repoRoot, startService } from '../support/service.mjs';
import { TOOL_CONTRACT } from '../../src/mcp/tools.mjs';

// What all clients carry at all times, in bytes. Raise a budget only for something a
// caller cannot do without; a longer explanation is not that.
const INSTRUCTIONS_BYTES = 2200;
// 33700: raised for code_version (sources and the version ledger), a tool no caller can do without,
// and its configure action, by which scheduling sessions change a source (the operator asked for it).
// 35400: raised for thunder_status and thunder_call (Thunder Compute instances, which no caller can reach otherwise).
// 36700: raised for compute_exec (code, files and jobs on Colab and Thunder, recorded against the
// code ledger: one tool for both, which no caller can do without) and the Drive refusals it brought.
// 38300: raised for hpc_call (the supercomputer's queues, jobs, files and billing, which no caller can
// reach otherwise; the operator asked that sessions can work all of it) and its targets in compute_exec.
// 38600: raised for Drive's daily upload limit (hpc_call drive_cap and held, thunder_call park): the operator
// asked that every session knows to keep data on the supercomputer, recorded, while Drive refuses it.
// 39500: raised for b2_call (the operator's Backblaze B2 bucket, where uploads go first) and compute_exec's
// important: the operator asked that every session uploads to B2 first and keeps core results on B2 and Drive.
// 39600: raised for b2_call stores (B2, Drive and the supercomputer's disks with their limits), compute_exec's
// b2_in and hpc_call's copies to and from the bucket: the operator asked that the state and the limits of every
// store are told, and that machines use what is in the bucket. The older texts were shortened to make room.
const TOOL_LIST_BYTES = 39600;
// The tool list as of this contract number. A client keeps the list it was given until its bridge tells it the
// number changed: a tool added, removed or changed without a new number is one no running session ever sees.
// When this fails: raise TOOL_CONTRACT (src/mcp/tools.mjs) and kToolContract (src/core/control_service.hpp), then put both here.
const TOOL_LIST_AS_OF = { contract: 24, digest: '5bd696587370e389' };
const DESCRIPTION_BYTES = 1100;

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-lean-${runId}-`));
const dataDir = join(base, 'data');
let service;
let instance;
let lobby;
let codex;
const ids = {};
let key = 0;
const open = [];
const bytes = (value) => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));

async function raw(client, ...args) {
  return (await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...args])).stdout;
}
const cli = async (client, ...args) => JSON.parse(await raw(client, ...args)).result;
const call = (client, tool, args = {}) => cli(client, 'call', tool, '--json', JSON.stringify(args));

/** Codex's bridge, started the way Codex starts it; each call names the thread it comes from. */
async function bridge(client) {
  const sdk = new Client({ name: `${client}-stand-in`, version: '0.0.1' });
  await sdk.connect(new StdioClientTransport({ command: process.execPath, args: [join(repoRoot, 'src', 'mcp', 'stdio.mjs'), '--client', client, ...instance, '--no-autostart'], env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', ...(process.env.ACM_CORE_EXE ? { ACM_CORE_EXE: process.env.ACM_CORE_EXE } : {}) }, stderr: 'ignore' }));
  open.push(sdk);
  return sdk;
}
const from = (thread) => ({ threadId: thread, 'x-codex-turn-metadata': { thread_id: thread, thread_source: 'user' } });
async function tool(sdk, thread, name, args = {}) {
  const response = await sdk.callTool({ name, arguments: args, _meta: from(thread) });
  assert.ok(!response.isError, JSON.stringify(response.structuredContent));
  return response.structuredContent;
}

describe('what a session is handed stays lean', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    for (const client of ['claude', 'codex', 'grok']) {
      ids[client] = (await cli(client, 'call', 'get_session')).session_id;
    }
    await service.admin('PUT', '/api/v1/settings', { message_rate_per_minute: 0, message_rate_per_hour: 0 });
    lobby = (await service.admin('GET', '/api/v1/bootstrap')).conversations.find((conversation) => conversation.kind === 'lobby').conversation_id;
    codex = await bridge('codex');
  });

  after(async () => {
    await Promise.all(open.map((sdk) => sdk.close().catch(() => undefined)));
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('keeps the instructions and the tool list within their budget', async () => {
    const instructions = codex.getInstructions();
    assert.ok(bytes(instructions) <= INSTRUCTIONS_BYTES, `instructions are ${bytes(instructions)} bytes`);
    // What a session cannot work without is still said.
    for (const word of ['check_in', 'awaiting_your_reply', 'acknowledge_message', 'request_pairing', 'shared_rules', 'to_windows', 'direct_message', '[ACM]', 'running_load', 'switch_acm', 'acm on']) {
      assert.ok(instructions.includes(word), `the instructions name ${word}`);
    }
    const { tools } = await codex.listTools();
    assert.equal(tools.length, 38);
    assert.ok(bytes(tools) <= TOOL_LIST_BYTES, `the tool list is ${bytes(tools)} bytes`);
    for (const listed of tools) {
      assert.ok(listed.description.length > 20 && bytes(listed.description) <= DESCRIPTION_BYTES, `${listed.name}: ${bytes(listed.description)} bytes of description`);
      assert.equal(listed.inputSchema.type, 'object');
      assert.equal(listed.inputSchema.$schema, undefined);
      assert.equal(listed.execution, undefined);
      assert.equal(typeof listed.annotations.readOnlyHint, 'boolean');
      assert.ok(!JSON.stringify(listed.inputSchema).includes('9007199254740991'), `${listed.name} lists a limit that says nothing`);
    }
    // The limits that do say something are still listed, and so is what is required.
    const send = tools.find((listed) => listed.name === 'send_message');
    assert.deepEqual([send.inputSchema.properties.body.minLength, send.inputSchema.properties.body.maxLength], [1, 65536]);
    assert.deepEqual(send.inputSchema.required, ['conversation_id', 'body', 'idempotency_key']);
  });

  it('gives the tool list a new contract number whenever it changes, the same number in the core', async () => {
    const { tools } = await codex.listTools();
    const digest = createHash('sha256').update(JSON.stringify(tools.map((one) => [one.name, one.description, one.inputSchema]))).digest('hex').slice(0, 16);
    assert.deepEqual({ contract: TOOL_CONTRACT, digest }, TOOL_LIST_AS_OF, 'the tool list changed: raise TOOL_CONTRACT and kToolContract, then update TOOL_LIST_AS_OF');
    const core = Number(/kToolContract = (\d+);/.exec(readFileSync(join(repoRoot, 'src', 'core', 'control_service.hpp'), 'utf8'))?.[1]);
    assert.equal(core, TOOL_CONTRACT, 'kToolContract in src/core/control_service.hpp');
  });

  it('gives a conversation the shared rules once per version, then a pointer to them', async () => {
    await service.admin('PUT', '/api/v1/settings', { shared_rules: 'Rule one: reports go to whoever asked.' });
    const first = (await tool(codex, 'thread-a', 'check_in')).shared_rules;
    assert.equal(first.text, 'Rule one: reports go to whoever asked.');
    const again = (await tool(codex, 'thread-a', 'check_in')).shared_rules;
    assert.deepEqual([again.text, again.unchanged, again.updated_at], [undefined, true, first.updated_at]);
    assert.match(again.note, /get_session/);
    assert.ok(bytes(again) < 260, `the pointer is ${bytes(again)} bytes`);
    // A conversation that no longer has them asks for them.
    assert.equal((await tool(codex, 'thread-a', 'get_session')).shared_rules.text, first.text);
    // Another conversation of the same application has not been given them yet.
    assert.equal((await tool(codex, 'thread-b', 'check_in')).shared_rules.text, first.text);
    // A new version is news to every conversation.
    await service.admin('PUT', '/api/v1/settings', { shared_rules: 'Rule one, changed.' });
    assert.equal((await tool(codex, 'thread-a', 'check_in')).shared_rules.text, 'Rule one, changed.');
    assert.equal((await tool(codex, 'thread-a', 'check_in')).shared_rules.unchanged, true);
    // A caller that cannot be told apart may be a new run each time: it gets the text.
    assert.equal((await call('grok', 'check_in')).shared_rules.text, 'Rule one, changed.');
    assert.equal((await call('grok', 'check_in')).shared_rules.text, 'Rule one, changed.');
    await service.admin('PUT', '/api/v1/settings', { shared_rules: '' });
    assert.equal((await tool(codex, 'thread-a', 'check_in')).shared_rules, null);
  });

  it('lists a window by its name and state, without ids, blanks and "false"', async () => {
    const mine = await tool(codex, 'thread-a', 'check_in');
    const own = mine.project_sessions.find((entry) => entry.is_you).windows;
    assert.deepEqual(own.filter((entry) => entry.is_you).map((entry) => entry.name), [mine.window.name]);
    const seen = (await call('claude', 'check_in')).project_sessions.find((entry) => entry.session_id === ids.codex).windows;
    assert.equal(seen.length, 2);
    for (const entry of seen) {
      assert.ok(entry.name && ['idle', 'busy', 'watching'].includes(entry.state) && entry.last_active_at);
      assert.deepEqual(['window_id', 'is_you', 'imported'].filter((field) => field in entry), []);
      assert.ok(Object.values(entry).every((value) => value !== null && value !== false), JSON.stringify(entry));
      assert.ok(bytes(entry) < 220, `one window is ${bytes(entry)} bytes`);
    }
    // The name is what addresses it.
    const sent = await call('claude', 'send_message', { conversation_id: lobby, body: 'For one window.', to_windows: [seen[0].name], idempotency_key: `l${++key}` });
    assert.ok(sent.message_id);
  });

  it('leaves a direct conversation with nothing new out of a check-in, and counts it', async () => {
    const sent = await call('claude', 'direct_message', { to_session_id: ids.grok, body: 'A question for you alone.', idempotency_key: `l${++key}` });
    const told = await call('grok', 'check_in');
    const listed = told.conversations.filter((entry) => entry.kind === 'direct');
    assert.deepEqual(listed.map((entry) => entry.new_messages.map((message) => message.body)), [['A question for you alone.']]);
    assert.equal(told.quiet_direct_conversations, 0);
    // Read, but not answered: it still waits, though the conversation itself has nothing new.
    const waiting = await call('grok', 'check_in');
    assert.deepEqual(waiting.awaiting_your_reply.messages.map((message) => message.message_id), [sent.message_id]);
    assert.deepEqual([waiting.conversations.filter((entry) => entry.kind === 'direct').length, waiting.quiet_direct_conversations], [0, 1]);
    await call('grok', 'acknowledge_message', { message_id: sent.message_id });
    const quiet = await call('grok', 'check_in');
    assert.deepEqual([quiet.awaiting_your_reply, quiet.conversations.filter((entry) => entry.kind === 'direct').length, quiet.quiet_direct_conversations], [null, 0, 1]);
    // Asked for by its id, it is there; and the next message brings it back.
    assert.equal((await call('grok', 'check_in', { conversation_id: listed[0].conversation_id })).conversations.length, 1);
    await call('claude', 'direct_message', { to_session_id: ids.grok, body: 'One more.', idempotency_key: `l${++key}` });
    const back = await call('grok', 'check_in');
    assert.deepEqual(back.conversations.filter((entry) => entry.kind === 'direct').map((entry) => entry.new_messages.length), [1]);
    await call('grok', 'acknowledge_message', { message_id: back.awaiting_your_reply.messages[0].message_id });
  });

  it('says what became of a proposal in a few fields', async () => {
    const proposed = await call('claude', 'propose_conversation', { task_code: 'LEAN-1', title: 'A channel of its own', goal: 'A goal that is long enough to cost something if it came back with every check-in. '.repeat(4) });
    assert.equal(proposed.opened, true);
    const news = (await call('claude', 'check_in')).proposals;
    assert.equal(news.length, 1);
    assert.deepEqual(Object.keys(news[0]).sort(), ['conversation_id', 'decided_at', 'proposal_id', 'status', 'task_code', 'title']);
    assert.deepEqual([news[0].task_code, news[0].conversation_id], ['LEAN-1', proposed.conversation_id]);
    assert.ok(bytes(news[0]) < 300, `one proposal is ${bytes(news[0])} bytes`);
  });

  it('does not hand a session that owes results what the lobby says to everybody', async () => {
    await service.admin('PUT', `/api/v1/sessions/${ids.grok}`, { result_required: true });
    await call('grok', 'check_in');
    await call('claude', 'send_message', { conversation_id: lobby, body: 'A report for everybody.', idempotency_key: `l${++key}` });
    await call('claude', 'send_message', { conversation_id: lobby, body: 'Another report for everybody.', idempotency_key: `l${++key}` });
    const asked = await call('claude', 'send_message', { conversation_id: lobby, body: 'A request for the bot host.', recipient_session_ids: [ids.grok], idempotency_key: `l${++key}` });
    const told = (await call('grok', 'check_in')).conversations.find((entry) => entry.kind === 'lobby');
    assert.deepEqual(told.new_messages.map((message) => message.body), ['A request for the bot host.']);
    assert.equal(told.to_everybody_not_shown, 2);
    // Counted once, like everything read; read_messages still has the text.
    const next = (await call('grok', 'check_in')).conversations.find((entry) => entry.kind === 'lobby');
    assert.deepEqual([next.new_messages.length, next.to_everybody_not_shown], [0, undefined]);
    const all = await call('grok', 'read_messages', { conversation_id: lobby });
    assert.ok(all.messages.some((message) => message.body === 'A report for everybody.'));
    // Any other session reads the lobby as ever.
    const other = (await tool(codex, 'thread-a', 'check_in')).conversations.find((entry) => entry.kind === 'lobby');
    assert.ok(other.new_messages.some((message) => message.body === 'A report for everybody.'));
    assert.equal(other.to_everybody_not_shown, undefined);
    await call('grok', 'acknowledge_message', { message_id: asked.message_id });
    await service.admin('PUT', `/api/v1/sessions/${ids.grok}`, { result_required: false });
  });

  it('keeps a check-in small when nothing is new', async () => {
    const idle = await tool(codex, 'thread-a', 'check_in');
    assert.ok(bytes(idle) < 6000, `an idle check-in is ${bytes(idle)} bytes`);
  });

  it('prints one line, and indents only when asked to', async () => {
    const plain = await raw('claude', 'call', 'get_session');
    assert.equal(plain.trimEnd().split('\n').length, 1);
    const pretty = await raw('claude', '--pretty', 'call', 'get_session');
    assert.ok(pretty.split('\n').length > 5);
    assert.deepEqual(Object.keys(JSON.parse(pretty).result).sort(), Object.keys(JSON.parse(plain).result).sort());
  });
});
