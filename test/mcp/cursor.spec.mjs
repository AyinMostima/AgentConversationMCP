// Test for Cursor as a client of its own. Cursor names the conversation and the
// model in every hook's input; it takes a note when a session starts and after a
// tool call, a follow-up message at the end of a turn, and nothing at a prompt.
// It also runs the hooks it finds in Claude Code's settings, which must not make
// its conversation a window of Claude's.
//
// Run: node --test test/mcp/cursor.spec.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { hostClient, hostCommandRefusal } from '../../src/mcp/bridge.mjs';
import { hostOf } from '../../src/mcp/hook.mjs';
import { dispatchRoutes } from '../../src/mcp/dispatch.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-cursor-${runId}-`));
const dataDir = join(base, 'data');
const CHAT = 'c0ffee00-1111-4222-8333-444455556666';
let service;
let instance;
let lobby;
const ids = {};
let key = 0;

async function cli(client, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...args]);
  return JSON.parse(stdout).result;
}
const call = (client, tool, args = {}) => cli(client, 'call', tool, '--json', JSON.stringify(args));
const say = (client, body, extra = {}) => call(client, 'send_message', { conversation_id: lobby, body, idempotency_key: `c${++key}`, ...extra });

/** What Cursor puts on a hook's stdin, whatever the event. */
const fromCursor = (extra = {}) => ({ conversation_id: CHAT, generation_id: 'gen-1', model: 'cursor-test-model', cursor_version: '9.9.9', workspace_roots: ['C:\\work\\app'], user_email: null, transcript_path: null, ...extra });

/** Runs the hook with `input` on stdin; resolves to {code, stdout, ms}. */
function hook(client, event, input) {
  return new Promise((done, fail) => {
    const hookArgs = instance.filter((value, index, all) => value !== '--mcp-port' && all[index - 1] !== '--mcp-port');
    const started = Date.now();
    const child = spawn(process.execPath, [join(repoRoot, 'src', 'mcp', 'hook.mjs'), '--client', client, '--event', event, ...hookArgs], { stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '' } });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.resume();
    child.once('error', fail);
    child.once('exit', (code) => done({ code, stdout, ms: Date.now() - started }));
    child.stdin.end(JSON.stringify(input));
  });
}
const windowsOf = async (provider) => (await call('claude', 'check_in', { all_windows: true })).project_sessions.filter((entry) => entry.provider === provider).flatMap((entry) => entry.windows.filter((window) => window.is_you !== true));

describe('Cursor as a client of its own', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    for (const client of ['claude', 'cursor', 'codex']) {
      ids[client] = (await cli(client, 'call', 'get_session')).session_id;
    }
    await service.admin('PUT', '/api/v1/settings', { message_rate_per_minute: 0, message_rate_per_hour: 0, urgent_per_hour: 0 });
    lobby = (await service.admin('GET', '/api/v1/bootstrap')).conversations.find((conversation) => conversation.kind === 'lobby').conversation_id;
  });

  after(async () => {
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('has an identity of its own', async () => {
    const own = (await service.admin('GET', '/api/v1/bootstrap')).agents.find((agent) => agent.agent_id === 'agt_cursor');
    assert.deepEqual([own.provider, own.client_kind, own.display_name], ['cursor', 'cursor', 'Cursor']);
    assert.notEqual(ids.cursor, ids.claude);
  });

  it("knows a hook that Cursor runs from Claude Code's settings, and does nothing in it", async () => {
    assert.equal(hostOf(JSON.stringify(fromCursor()), {}), 'cursor');
    assert.equal(hostOf(JSON.stringify({ session_id: 'x' }), {}), undefined);
    assert.equal(hostOf('not json', {}), undefined);
    assert.equal(hostOf('{}', { GROK_HOOK_EVENT: 'stop' }), 'grok-build');
    for (const event of ['start', 'prompt', 'stop']) {
      const ran = await hook('claude', event, fromCursor({ hook_event_name: event }));
      assert.deepEqual([ran.code, ran.stdout], [0, ''], event);
    }
    // The watcher would wait for hours; in Cursor it ends as soon as it has read who runs it.
    const watcher = await hook('claude', 'watch', fromCursor());
    assert.equal(watcher.code, 0);
    assert.ok(watcher.ms < 5000, `the watcher took ${watcher.ms} ms`);
    assert.deepEqual(await windowsOf('anthropic'), []);
  });

  it('is told what is unread when a session starts, and nothing at a prompt', async () => {
    await say('claude', 'For everybody: the nightly run is done.');
    const started = JSON.parse((await hook('cursor', 'start', fromCursor({ hook_event_name: 'sessionStart', session_id: CHAT }))).stdout);
    assert.match(started.additional_context, /the nightly run is done/);
    // The conversation is a window of Cursor's, with the model Cursor named.
    const [own] = await windowsOf('cursor');
    assert.match(own.name, /^cursor-/);
    assert.equal(own.model, 'cursor-test-model');
    assert.equal(own.cwd, 'C:\\work\\app');
    // At a prompt Cursor takes no text: the hook lets the prompt through and says nothing.
    await say('claude', 'For everybody: a note before the prompt.');
    const prompt = await hook('cursor', 'prompt', fromCursor({ hook_event_name: 'beforeSubmitPrompt', prompt: 'do the thing' }));
    assert.deepEqual(JSON.parse(prompt.stdout), { continue: true });
    assert.equal((await windowsOf('cursor'))[0].state, 'busy');
  });

  it('brings what is unread after the first tool call of a turn, and only what is urgent after that', async () => {
    const first = JSON.parse((await hook('cursor', 'tool', fromCursor({ hook_event_name: 'postToolUse', tool_name: 'Read', cwd: 'C:\\work\\app' }))).stdout);
    assert.match(first.additional_context, /a note before the prompt/);
    assert.ok(!first.additional_context.includes('the nightly run is done'), 'what the session was told at its start is not repeated');
    assert.deepEqual(JSON.parse((await hook('cursor', 'tool', fromCursor())).stdout), {});
    await say('claude', 'For everybody: an ordinary note in the middle of the turn.');
    assert.deepEqual(JSON.parse((await hook('cursor', 'tool', fromCursor())).stdout), {});
    await say('claude', 'Cursor: stop, the schema changed.', { urgent: true, recipient_session_ids: [ids.cursor] });
    assert.match(JSON.parse((await hook('cursor', 'tool', fromCursor())).stdout).additional_context, /the schema changed/);
  });

  it('keeps a finished turn going for what is urgent, and leaves a broken-off one alone', async () => {
    await say('claude', 'Cursor: one more thing before you finish.', { urgent: true, recipient_session_ids: [ids.cursor] });
    assert.deepEqual(JSON.parse((await hook('cursor', 'stop', fromCursor({ hook_event_name: 'stop', status: 'aborted', loop_count: 0 }))).stdout), {});
    // It is at rest all the same, and the urgent message still waits for it.
    assert.equal((await windowsOf('cursor'))[0].state, 'idle');
    await hook('cursor', 'prompt', fromCursor());
    const stop = JSON.parse((await hook('cursor', 'stop', fromCursor({ hook_event_name: 'stop', status: 'completed', loop_count: 0 }))).stdout);
    // Cursor submits this as the next message.
    assert.match(stop.followup_message, /one more thing before you finish/);
    assert.deepEqual(JSON.parse((await hook('cursor', 'stop', fromCursor({ status: 'completed', loop_count: 1 }))).stdout), {});
    assert.equal((await windowsOf('cursor'))[0].state, 'idle');
  });

  it('comes to rest when the command line ends a session, which is all it reports of a turn', async () => {
    // One prompt run by cursor-agent: a start, tool calls, and the end of the session. No prompt, no stop.
    const CLI = 'c0ffee00-1111-4222-8333-00000000c111';
    const run = (extra) => fromCursor({ conversation_id: CLI, session_id: CLI, model: 'default', ...extra });
    await hook('cursor', 'start', run({ hook_event_name: 'sessionStart' }));
    await hook('cursor', 'tool', run({ hook_event_name: 'postToolUse' }));
    const own = async () => (await windowsOf('cursor')).find((window) => window.name !== undefined && window.cwd === 'C:\\work\\cli');
    await hook('cursor', 'tool', run({ hook_event_name: 'postToolUse', workspace_roots: ['C:\\work\\cli'] }));
    assert.equal((await own()).state, 'busy');
    // "default" is Cursor's own choice of a model, not the name of one: nothing is shown for it.
    assert.equal((await own()).model ?? null, null);
    await say('claude', 'Cursor: for the next time you are here.', { urgent: true, recipient_session_ids: [ids.cursor] });
    const ended = await hook('cursor', 'stop', run({ hook_event_name: 'sessionEnd', reason: 'completed', final_status: 'completed', workspace_roots: ['C:\\work\\cli'] }));
    // Nobody is left to be told: nothing is said, and the urgent message is not used up.
    assert.deepEqual(JSON.parse(ended.stdout), {});
    assert.equal((await own()).state, 'idle');
    await hook('cursor', 'start', run({ hook_event_name: 'sessionStart', workspace_roots: ['C:\\work\\cli'] }));
    const next = JSON.parse((await hook('cursor', 'tool', run({ hook_event_name: 'postToolUse', workspace_roots: ['C:\\work\\cli'] }))).stdout);
    assert.match(JSON.stringify(next) + JSON.stringify(await call('cursor', 'check_in')), /for the next time you are here/);
  });

  it('labels what Cursor writes with the model of its conversations at work', async () => {
    // Cursor's bridge serves all its conversations at once, so a call does not say which one it is from.
    await hook('cursor', 'prompt', fromCursor());
    await say('cursor', 'Cursor here: the migration is ready.');
    const written = (await service.admin('GET', `/api/v1/conversations/${lobby}/messages?after_seq=0&limit=200`)).messages.at(-1);
    assert.deepEqual([written.sender.display_name, written.sender.provider, written.sender.model], ['Cursor', 'cursor', 'cursor-test-model']);
  });

  it("takes a bridge that Cursor started from another client's entry for Cursor's", () => {
    assert.equal(hostClient('claude', {}, () => 'Cursor.exe'), 'cursor');
    assert.equal(hostClient('cursor', {}, () => 'Cursor.exe'), undefined);
    assert.equal(hostClient('claude', {}, () => 'claude.exe'), undefined);
    assert.equal(hostClient('claude', {}, () => ''), undefined);
    // A conversation that was named outright is nobody's to reassign.
    assert.equal(hostClient('claude', { ACM_CLIENT_SESSION: 'conv-1' }, () => 'Cursor.exe'), undefined);
  });

  it('protects Grok host commands from other AI client ancestry', () => {
    for (const ancestor of ['claude.exe', 'Claude Desktop.exe', 'codex.exe', 'codex-code-mode-host.exe', 'antigravity.exe', 'cursor.exe', 'ChatGPT.exe', 'grok.exe']) {
      for (const operation of ['listen', 'respond', 'bot_pull', 'bot_respond']) {
        const refusal = hostCommandRefusal('grok', operation, { ACM_TEST_PROCESS_ANCESTRY: JSON.stringify([ancestor]) });
        assert.equal(refusal.code, 'NOT_THE_HOST');
      }
    }
    for (const ancestor of ['node.exe', 'Grok Bot.exe']) {
      assert.equal(hostCommandRefusal('grok', 'listen', { ACM_TEST_PROCESS_ANCESTRY: JSON.stringify([ancestor]) }), undefined);
    }
    assert.equal(hostCommandRefusal('grok', 'listen', { ACM_TEST_PROCESS_ANCESTRY: JSON.stringify(['unknown-parent.exe']) }), undefined);
    assert.equal(hostCommandRefusal('claude', 'listen', { ACM_TEST_PROCESS_ANCESTRY: JSON.stringify(['claude.exe']) }), undefined);
    assert.equal(hostCommandRefusal('grok', 'listen', {}, () => undefined), undefined);
    assert.equal(hostCommandRefusal('grok', 'listen', {}, () => { throw new Error('ancestry unavailable'); }), undefined);
  });

  it('serves the application that runs a hook, when its entry was copied from Cursor', async () => {
    // A tool that keeps several applications' settings in step copied Cursor's hooks into a Codex
    // instance. Codex hands over what Codex hands over: a rollout, and no word of Cursor.
    // Codex keeps this conversation: its rollout is on disk (one without a record is a helper thread).
    const rollout = join(base, 'rollout-2026-12-01T10-00-00-thread-copied-1.jsonl');
    writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: { id: 'thread-copied-1' } })}\n`);
    const fromCodex = (extra = {}) => ({ session_id: 'thread-copied-1', transcript_path: rollout, cwd: 'C:/work/copied', model: 'gpt-test-model', ...extra });
    assert.equal(hostOf(JSON.stringify(fromCodex()), {}), 'codex');
    assert.equal(hostOf(JSON.stringify({ session_id: 's', transcript_path: 'C:/Users/someone/.claude/projects/F--work/0a1b.jsonl' }), {}), 'claude');
    assert.equal(hostOf(JSON.stringify({ conversationId: 'c', workspacePaths: ['C:/work'] }), {}), 'antigravity');
    const before = (await windowsOf('cursor')).length;
    await say('claude', 'Codex: this one is for you, urgently.', { urgent: true, recipient_session_ids: [ids.codex] });
    const prompt = await hook('cursor', 'prompt', fromCodex({ hook_event_name: 'UserPromptSubmit' }));
    // Answered as Codex takes it, not as Cursor does ({"continue":true}).
    assert.match(JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext, /this one is for you, urgently/);
    // The conversation is a window of Codex's, with Codex's model, and none of Cursor's came of it.
    const [own] = await windowsOf('openai');
    assert.match(own.name, /^codex-/);
    assert.deepEqual([own.model, own.state], ['gpt-test-model', 'busy']);
    assert.equal((await windowsOf('cursor')).length, before);
    await hook('cursor', 'stop', fromCodex({ hook_event_name: 'Stop' }));
    assert.equal((await windowsOf('openai'))[0].state, 'idle');
    // A hook that names Cursor and is run by nobody who says so does nothing at all.
    const nobody = await hook('cursor', 'prompt', { session_id: 'who-knows', cwd: 'C:/work' });
    assert.deepEqual(JSON.parse(nobody.stdout), { continue: true });
    assert.equal((await windowsOf('cursor')).length, before);
    assert.equal((await windowsOf('openai')).length, 1);
  });

  it('takes a bridge for the application that runs it, whatever entry it was copied from', () => {
    const never = () => {
      throw new Error('the program above the parent is looked at only for a helper');
    };
    // A tool that keeps several applications' servers in step copied Claude's entry into Codex's
    // settings: the ChatGPT application runs Codex, and Codex runs the bridge.
    assert.equal(hostClient('claude', {}, () => 'codex.exe', never), 'codex');
    assert.equal(hostClient('claude', {}, () => 'ChatGPT.exe', never), 'codex');
    assert.equal(hostClient('codex', {}, () => 'codex.exe', never), undefined);
    // The other way round, and an entry that is right.
    assert.equal(hostClient('codex', {}, () => 'claude.exe', never), 'claude');
    assert.equal(hostClient('claude', {}, () => 'claude.exe', never), undefined);
    // Antigravity starts its servers through a helper; only under Antigravity is it Antigravity's.
    assert.equal(hostClient('claude', {}, () => 'language_server.exe', () => 'Antigravity.exe'), 'antigravity');
    assert.equal(hostClient('claude', {}, () => 'language_server_windows_x64.exe', () => 'SomeEditor.exe'), undefined);
    assert.equal(hostClient('antigravity', {}, () => 'language_server.exe', never), undefined);
    // A command line, a test, a script: the entry stands.
    assert.equal(hostClient('claude', {}, () => 'node.exe', never), undefined);
    assert.equal(hostClient('codex', {}, () => 'bash.exe', never), undefined);
    assert.equal(hostClient('codex', {}, () => 'codex-helper.exe', never), undefined);
    // A conversation that was named outright is nobody's to reassign.
    assert.equal(hostClient('claude', { ACM_CLIENT_SESSION: 'conv-1' }, () => 'codex.exe', never), undefined);
  });

  it('continues an idle conversation through the command line, and only one the command line keeps', { skip: process.platform !== 'win32' }, () => {
    const nowhere = { APPDATA: join(base, 'none'), LOCALAPPDATA: join(base, 'none'), USERPROFILE: join(base, 'none'), GROK_HOME: join(base, 'none') };
    // Not installed: no route.
    assert.ok(!('cursor' in dispatchRoutes(nowhere)));
    // Installed: two versions, the newer one is the one that runs.
    const local = join(base, 'local');
    const home = join(base, 'home');
    for (const version of ['2026.9.30-aaaaaaa', '2026.11.22-e9042b2']) {
      mkdirSync(join(local, 'cursor-agent', 'versions', version), { recursive: true });
      writeFileSync(join(local, 'cursor-agent', 'versions', version, 'node.exe'), '');
      writeFileSync(join(local, 'cursor-agent', 'versions', version, 'index.js'), '');
    }
    const KEPT = 'c0ffee00-1111-4222-8333-00000000aaaa';
    mkdirSync(join(home, '.cursor', 'chats', 'workspace-hash', KEPT), { recursive: true });
    const routes = dispatchRoutes({ ...nowhere, LOCALAPPDATA: local, USERPROFILE: home });
    assert.deepEqual(Object.keys(routes), ['cursor']);
    const [route] = routes.cursor;
    assert.equal(route.long, true);
    const command = route.command({ client_session: KEPT, text: '[ACM] Urgent: one message' });
    const folder = join(local, 'cursor-agent', 'versions', '2026.11.22-e9042b2');
    assert.equal(command.file, join(folder, 'node.exe'));
    assert.deepEqual(command.args, [join(folder, 'index.js'), '--resume', KEPT, '-p', '--output-format', 'json', '--approve-mcps', '[ACM] Urgent: one message']);
    // Started from Git Bash, the command line would run none of its hooks: those two are taken out.
    assert.deepEqual([command.env.SHELL, command.env.MSYSTEM, 'SHELL' in command.env, 'MSYSTEM' in command.env], [undefined, undefined, true, true]);
    // A conversation of the desktop app is not on the command line's record. Asked to resume
    // it, the command line would start an empty one under its id: it is never asked to.
    assert.equal(route.command({ client_session: CHAT, text: 't' }), undefined);
    assert.equal(route.command({ client_session: '..\\..\\elsewhere', text: 't' }), undefined);
    assert.equal(route.command({ client_session: undefined, text: 't' }), undefined);
  });
});
