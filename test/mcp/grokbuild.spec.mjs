// Test for Grok Build as a client of its own. Grok Build reads Claude Code's and
// Codex's settings for compatibility, so it also starts the hooks and the bridge
// that were installed for those: started by Grok Build they must not make its
// session a window of another application. Its own hooks use what Grok Build
// honours: nothing can be added at a prompt, a note after a tool call, a reason
// to go on at the end of a turn.
//
// Run: node --test test/mcp/grokbuild.spec.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startedByGrokBuild } from '../../src/mcp/bridge.mjs';
import { dispatchRoutes } from '../../src/mcp/dispatch.mjs';
import { recordPath, recordedModel } from '../../src/mcp/record.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-grokbuild-${runId}-`));
const dataDir = join(base, 'data');
// What Grok Build keeps on disk, in a home of its own for this test.
const grokHome = join(base, 'grok-home');
const SESSION = '01a227d8-323a-7a00-b296-00000000aaaa';
const OTHER = '01a227d8-323a-7a00-b296-00000000bbbb';
let service;
let instance;
let lobby;
const ids = {};
let key = 0;
const open = [];

async function cli(client, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...args]);
  return JSON.parse(stdout).result;
}
const call = (client, tool, args = {}) => cli(client, 'call', tool, '--json', JSON.stringify(args));
const say = (client, body, extra = {}) => call(client, 'send_message', { conversation_id: lobby, body, idempotency_key: `g${++key}`, ...extra });

/** Runs the hook as Grok Build runs one: the event on stdin, and Grok Build's own variables around it. */
function hook(client, event, input, env = {}) {
  return new Promise((done, fail) => {
    const hookArgs = instance.filter((value, index, all) => value !== '--mcp-port' && all[index - 1] !== '--mcp-port');
    const started = Date.now();
    const child = spawn(process.execPath, [join(repoRoot, 'src', 'mcp', 'hook.mjs'), '--client', client, '--event', event, ...hookArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', GROK_HOOK_EVENT: 'x', GROK_SESSION_ID: input.session_id ?? '', GROK_HOME: grokHome, ...env },
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.resume();
    child.once('error', fail);
    child.once('exit', (code) => done({ code, stdout, ms: Date.now() - started }));
    child.stdin.end(JSON.stringify(input));
  });
}
const BUILD = 'xai-build';
const windowsOf = async (provider) => (await call('claude', 'check_in', { all_windows: true })).project_sessions.filter((entry) => entry.provider === provider).flatMap((entry) => entry.windows.map((window) => ({ ...window, label: entry.label, display_name: entry.display_name })));
const lobbyMessages = async () => (await service.admin('GET', `/api/v1/conversations/${lobby}/messages?after_seq=0&limit=200`)).messages;

describe('Grok Build as a client of its own', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    for (const client of ['claude', 'grok', 'grok-build']) {
      ids[client] = (await cli(client, 'call', 'get_session')).session_id;
    }
    await service.admin('PUT', '/api/v1/settings', { message_rate_per_minute: 0, message_rate_per_hour: 0, urgent_per_hour: 0 });
    lobby = (await service.admin('GET', '/api/v1/bootstrap')).conversations.find((conversation) => conversation.kind === 'lobby').conversation_id;
    // The record Grok Build keeps of a session: one folder per working directory, one per session.
    const record = join(grokHome, 'sessions', encodeURIComponent('C:\\work\\project'), SESSION);
    mkdirSync(record, { recursive: true });
    writeFileSync(join(record, 'chat_history.jsonl'), [
      { type: 'user', content: 'a text that quotes "model_id":"not-this-one" inside' },
      { type: 'assistant', content: 'done', model_id: 'grok-test-build', model_fingerprint: 'fp', reasoning_effort: 'high' },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  });

  after(async () => {
    await Promise.all(open.map((sdk) => sdk.close().catch(() => undefined)));
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('has an identity of its own, apart from Grok Bot and from Claude', async () => {
    const agents = (await service.admin('GET', '/api/v1/bootstrap')).agents;
    const own = agents.find((agent) => agent.agent_id === 'agt_grok_build');
    // xAI's, and a client of its own: the console tells applications apart by this key
    // (face, name, what can wake them), so it is not Grok Bot's.
    assert.deepEqual([own.provider, own.client_kind, own.display_name], ['xai-build', 'grok-build', 'Grok Build']);
    assert.deepEqual(agents.filter((agent) => agent.provider === 'xai').map((agent) => agent.client_kind), ['grok-bot']);
    assert.equal(new Set(Object.values(ids)).size, 3);
  });

  it("does nothing when Grok Build runs another client's hooks", async () => {
    // Grok Build finds these in Claude Code's and Codex's settings and runs them too.
    for (const [client, event] of [['claude', 'start'], ['claude', 'prompt'], ['claude', 'stop'], ['codex', 'prompt'], ['codex', 'tool']]) {
      const ran = await hook(client, event, { session_id: SESSION, cwd: repoRoot, hook_event_name: 'x' });
      assert.deepEqual([ran.code, ran.stdout], [0, ''], `${client} ${event}`);
    }
    // The watcher waits for hours where it can run beside a turn. Grok Build cannot run it so: it ends at once.
    const watcher = await hook('claude', 'watch', { session_id: SESSION, cwd: repoRoot });
    assert.equal(watcher.code, 0);
    assert.ok(watcher.ms < 4000, `the watcher took ${watcher.ms} ms`);
    // No window of Claude's came of it.
    assert.deepEqual((await windowsOf('anthropic')).filter((window) => window.is_you !== true).map((window) => window.name), []);
    // Outside Grok Build the same hooks work as they always did.
    const plain = await hook('claude', 'prompt', { session_id: 'claude-conv-1', cwd: repoRoot }, { GROK_HOOK_EVENT: undefined, GROK_SESSION_ID: undefined });
    assert.equal(plain.code, 0);
    assert.equal((await windowsOf('anthropic')).length, 1);
  });

  it('notes a prompt without a word, and brings what is unread after the first tool call of the turn', async () => {
    await say('claude', 'For everybody: the nightly run is done.');
    const prompt = await hook('grok-build', 'prompt', { session_id: SESSION, cwd: 'C:\\work\\project', hook_event_name: 'UserPromptSubmit' });
    // Grok Build throws away what a hook says at a prompt, so nothing is said, and nothing counts as shown.
    assert.deepEqual([prompt.code, prompt.stdout], [0, '']);
    const own = (await windowsOf(BUILD)).filter((window) => window.display_name === 'Grok Build');
    assert.equal(own.length, 1);
    assert.equal(own[0].state, 'busy');
    assert.equal(own[0].model, 'grok-test-build');
    assert.equal(own[0].cwd, 'C:\\work\\project');
    assert.match(own[0].name, /^grok-build-/);

    const first = await hook('grok-build', 'tool', { session_id: SESSION, cwd: 'C:\\work\\project', hook_event_name: 'PostToolUse', tool_name: 'read_file' });
    const told = JSON.parse(first.stdout);
    assert.equal(told.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.match(told.hookSpecificOutput.additionalContext, /the nightly run is done/);
    assert.match(told.hookSpecificOutput.additionalContext, /^\[ACM\]/);
    // Once: the next tool calls of the turn add nothing, not even an ordinary new message ...
    assert.equal((await hook('grok-build', 'tool', { session_id: SESSION, cwd: 'C:\\work\\project' })).stdout, '');
    await say('claude', 'For everybody: an ordinary note in the middle of the turn.');
    assert.equal((await hook('grok-build', 'tool', { session_id: SESSION, cwd: 'C:\\work\\project' })).stdout, '');
    // ... but what is urgent for this session reaches it after its next tool call.
    await say('claude', 'Grok Build: stop, the input file changed.', { urgent: true, recipient_session_ids: [ids['grok-build']] });
    const urgent = JSON.parse((await hook('grok-build', 'tool', { session_id: SESSION, cwd: 'C:\\work\\project' })).stdout);
    assert.match(urgent.hookSpecificOutput.additionalContext, /the input file changed/);
    assert.ok(!urgent.hookSpecificOutput.additionalContext.includes('an ordinary note'));
  });

  it('keeps a turn going for what is urgent, and tells the end of a turn from the end of the session', async () => {
    await say('claude', 'Grok Build: one more thing before you finish.', { urgent: true, recipient_session_ids: [ids['grok-build']] });
    // The session itself ends: nobody is there to be told.
    assert.equal((await hook('grok-build', 'stop', { session_id: SESSION, cwd: 'C:\\work\\project', reason: 'shutdown' })).stdout, '');
    // It is at rest all the same, and the urgent message still waits for it.
    assert.equal((await windowsOf(BUILD)).find((window) => window.display_name === 'Grok Build').state, 'idle');
    await hook('grok-build', 'prompt', { session_id: SESSION, cwd: 'C:\\work\\project' });
    const stop = JSON.parse((await hook('grok-build', 'stop', { session_id: SESSION, cwd: 'C:\\work\\project', reason: 'end_turn' })).stdout);
    assert.equal(stop.decision, 'block');
    assert.match(stop.reason, /one more thing before you finish/);
    assert.equal((await hook('grok-build', 'stop', { session_id: SESSION, cwd: 'C:\\work\\project', reason: 'end_turn' })).stdout, '');
    assert.equal((await windowsOf(BUILD)).find((window) => window.display_name === 'Grok Build').state, 'idle');
    // The next turn: the ordinary note that waited is brought after its first tool call.
    await hook('grok-build', 'prompt', { session_id: SESSION, cwd: 'C:\\work\\project' });
    const next = JSON.parse((await hook('grok-build', 'tool', { session_id: SESSION, cwd: 'C:\\work\\project' })).stdout);
    assert.match(next.hookSpecificOutput.additionalContext, /an ordinary note in the middle of the turn/);
  });

  it('knows which session a tool call comes from, and which model wrote', async () => {
    // Grok Build hands its session's id to the bridge it starts.
    const sdk = new Client({ name: 'grok-shell', version: '0.0.1' });
    await sdk.connect(new StdioClientTransport({ command: process.execPath, args: [join(repoRoot, 'src', 'mcp', 'stdio.mjs'), '--client', 'grok-build', ...instance, '--no-autostart'], env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', GROK_SESSION_ID: SESSION }, stderr: 'pipe' }));
    open.push(sdk);
    const sent = await sdk.callTool({ name: 'send_message', arguments: { conversation_id: lobby, body: 'Grok Build here: the audit is done.', idempotency_key: `g${++key}` } });
    assert.ok(!sent.isError, JSON.stringify(sent.structuredContent));
    const written = (await lobbyMessages()).at(-1);
    assert.deepEqual([written.sender.display_name, written.sender.provider, written.sender.model], ['Grok Build', BUILD, 'grok-test-build']);
    assert.match(written.from_window.name, /^grok-build-/);
    const checked = await sdk.callTool({ name: 'check_in', arguments: {} });
    assert.match(checked.structuredContent.window.name, /^grok-build-/);
    assert.equal(checked.structuredContent.model, 'grok-test-build');
  });

  it("takes a bridge that Grok Build started from another client's entry for Grok Build's", () => {
    const grok = { GROK_SESSION_ID: SESSION };
    // Its own entry needs no second look; neither does a bridge that nobody of Grok Build's started.
    assert.equal(startedByGrokBuild('grok-build', grok, () => 'grok.exe'), false);
    assert.equal(startedByGrokBuild('claude', {}, () => 'grok.exe'), false);
    // Started by Grok Build from Claude Code's settings: Grok Build's.
    assert.equal(startedByGrokBuild('claude', grok, () => 'grok.exe'), true);
    assert.equal(startedByGrokBuild('codex', grok, () => 'Grok.exe'), true);
    // A command line somewhere below a Grok Build session inherits the id; its parent is not Grok Build.
    assert.equal(startedByGrokBuild('claude', grok, () => 'claude.exe'), false);
    assert.equal(startedByGrokBuild('claude', grok, () => 'node.exe'), false);
    // When the parent cannot be told, the id Grok Build handed down is what there is to go by.
    assert.equal(startedByGrokBuild('claude', grok, () => ''), true);
    // A conversation that was named outright is nobody's to reassign.
    assert.equal(startedByGrokBuild('claude', { ...grok, ACM_CLIENT_SESSION: 'conv-1' }, () => 'grok.exe'), false);
  });

  it('finds the record of a session and reads the model from it', () => {
    const env = { GROK_HOME: grokHome };
    const path = recordPath('grok-build', SESSION, { env });
    assert.equal(path, join(grokHome, 'sessions', encodeURIComponent('C:\\work\\project'), SESSION, 'chat_history.jsonl'));
    assert.deepEqual(recordedModel(path), { model: 'grok-test-build' });
    assert.equal(recordPath('grok-build', OTHER, { env }), undefined);
    assert.equal(recordPath('grok-build', '..\\..\\elsewhere', { env }), undefined);
  });

  it('continues an idle session through its own command line, and only one it can name', () => {
    const home = join(base, 'route-home');
    mkdirSync(join(home, 'bin'), { recursive: true });
    writeFileSync(join(home, 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok'), '');
    const routes = dispatchRoutes({ GROK_HOME: home, APPDATA: join(base, 'none'), LOCALAPPDATA: join(base, 'none'), USERPROFILE: join(base, 'none') });
    assert.deepEqual(Object.keys(routes), ['grok-build']);
    const [route] = routes['grok-build'];
    assert.equal(route.long, true);
    const command = route.command({ client_session: SESSION, text: '[ACM] Urgent: one message', window: 'grok-build-aaaa', window_id: 'win_1' });
    assert.equal(command.file, join(home, 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok'));
    assert.deepEqual(command.args, ['--resume', SESSION, '--output-format', 'json', '--single', '[ACM] Urgent: one message']);
    // Nothing that is not a plain id ends up on a command line.
    assert.equal(route.command({ client_session: 'x; rm -rf', text: 't' }), undefined);
    assert.equal(route.command({ client_session: undefined, text: 't' }), undefined);
    // Not installed: no route.
    assert.deepEqual(Object.keys(dispatchRoutes({ GROK_HOME: join(base, 'nowhere'), APPDATA: join(base, 'none'), LOCALAPPDATA: join(base, 'none'), USERPROFILE: join(base, 'none') })), []);
  });
});
