// Test for hooks and entries that run in another application than the one they
// were written for. Cursor is no client of this service, yet it runs the hooks it
// finds in Claude Code's settings: they must do nothing there. A tool that keeps
// several applications' settings in step copies entries from one to another: they
// must serve the application that runs them.
//
// Run: node --test test/mcp/borrowed.spec.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { hostClient, hostCommandRefusal, startedByGuest } from '../../src/mcp/bridge.mjs';
import { hostOf } from '../../src/mcp/hook.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-borrowed-${runId}-`));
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

/** What Cursor puts on a hook's stdin, whatever the event. Cursor is no client of AGORA's, yet it runs the hooks of Claude Code's settings. */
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

describe('hooks and entries that another application runs', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    for (const client of ['claude', 'codex']) {
      ids[client] = (await cli(client, 'call', 'get_session')).session_id;
    }
    await service.admin('PUT', '/api/v1/settings', { message_rate_per_minute: 0, message_rate_per_hour: 0, urgent_per_hour: 0 });
    lobby = (await service.admin('GET', '/api/v1/bootstrap')).conversations.find((conversation) => conversation.kind === 'lobby').conversation_id;
  });

  after(async () => {
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('knows a hook that Cursor runs from the settings of another application, and does nothing in it', async () => {
    assert.equal(hostOf(JSON.stringify(fromCursor()), {}), 'guest');
    assert.equal(hostOf(JSON.stringify({ session_id: 'x' }), {}), undefined);
    assert.equal(hostOf('not json', {}), undefined);
    assert.equal(hostOf('{}', { GROK_HOOK_EVENT: 'stop' }), 'grok-build');
    for (const event of ['start', 'prompt', 'stop', 'guard']) {
      const ran = await hook('claude', event, fromCursor({ hook_event_name: event, tool_name: 'Shell', tool_input: { command: 'mkdir F:/not-made-by-agora' } }));
      assert.deepEqual([ran.code, ran.stdout], [0, ''], event);
    }
    // The watcher would wait for hours; in Cursor it ends as soon as it has read who runs it.
    const watcher = await hook('claude', 'watch', fromCursor());
    assert.equal(watcher.code, 0);
    assert.ok(watcher.ms < 5000, `the watcher took ${watcher.ms} ms`);
    assert.deepEqual(await windowsOf('anthropic'), []);
    // What was left in its own settings from when it was a client does nothing either.
    for (const event of ['prompt', 'guard']) assert.equal((await hook('cursor', event, fromCursor())).stdout, '', event);
  });

  it('does not serve a bridge that Cursor started', async () => {
    await assert.rejects(cli('cursor', 'call', 'get_session'), (failure) => failure.code !== 0 && /Cursor is not a client of AGORA/.test(`${failure.stdout}${failure.stderr}`));
    assert.equal(hostClient('claude', {}, () => 'Cursor.exe'), undefined);
    assert.equal(startedByGuest({}, () => 'Cursor.exe'), true);
    assert.equal(startedByGuest({}, () => 'claude.exe'), false);
    assert.ok(!(await service.admin('GET', '/api/v1/bootstrap')).agents.some((agent) => agent.provider === 'cursor'));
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

  it('serves the application that runs a hook, when its entry was copied from another', async () => {
    // A tool that keeps several applications' settings in step copied Claude's hooks into a Codex
    // instance. Codex hands over what Codex hands over: a rollout, and no word of Claude.
    // Codex keeps this conversation: its rollout is on disk (one without a record is a helper thread).
    const rollout = join(base, 'rollout-2026-12-01T10-00-00-thread-copied-1.jsonl');
    writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: { id: 'thread-copied-1' } })}\n`);
    const fromCodex = (extra = {}) => ({ session_id: 'thread-copied-1', transcript_path: rollout, cwd: 'C:/work/copied', model: 'gpt-test-model', ...extra });
    assert.equal(hostOf(JSON.stringify(fromCodex()), {}), 'codex');
    assert.equal(hostOf(JSON.stringify({ session_id: 's', transcript_path: 'C:/Users/someone/.claude/projects/F--work/0a1b.jsonl' }), {}), 'claude');
    assert.equal(hostOf(JSON.stringify({ conversationId: 'c', workspacePaths: ['C:/work'] }), {}), 'antigravity');
    await say('claude', 'Codex: this one is for you, urgently.', { urgent: true, recipient_session_ids: [ids.codex] });
    const prompt = await hook('claude', 'prompt', fromCodex({ hook_event_name: 'UserPromptSubmit' }));
    assert.match(JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext, /this one is for you, urgently/);
    // The conversation is a window of Codex's, with Codex's model, and none of Claude's came of it.
    const [own] = await windowsOf('openai');
    assert.match(own.name, /^codex-/);
    assert.deepEqual([own.model, own.state], ['gpt-test-model', 'busy']);
    assert.deepEqual(await windowsOf('anthropic'), []);
    await hook('claude', 'stop', fromCodex({ hook_event_name: 'Stop' }));
    assert.equal((await windowsOf('openai'))[0].state, 'idle');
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
});
