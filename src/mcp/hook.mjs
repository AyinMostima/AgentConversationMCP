#!/usr/bin/env node
// The program a desktop client runs at fixed points of its conversation (its
// hooks). It asks the local service what other sessions wrote for this one and
// prints it in the form that client takes as context for its model, so the
// messages appear inside the conversation the person is looking at.
//
//   node hook.mjs --client claude|codex|antigravity --event start|prompt|stop|watch|guard|spawned
//
//   start   the conversation starts            -> unread messages as context
//   prompt  the person sends a prompt          -> unread messages as context
//           (Antigravity: before each call of the model)
//   stop    the model finished its turn        -> urgent messages; the client
//                                                 continues the turn with them
//   watch   background, where the client can be woken while idle (Claude's
//           asyncRewake): waits until an urgent message arrives, prints it to
//           stderr and exits with code 2, which wakes the model.
//   guard   before a tool runs: whether it may (see place-guard.mjs). The one event that
//           can refuse something. It asks no service and refuses only what its rules are sure of.
//   spawned a sub-agent starts: which folder is its own.
//
// Rules this program keeps, because a hook runs inside someone's conversation:
//   - it never blocks the client: every wait has a short limit, and whatever
//     goes wrong (no identity yet, service not running, bad input) ends in
//     "nothing to add" with exit code 0;
//   - it never starts the service and never registers an identity: that is the
//     MCP bridge's job, and a client that has not used the bridge has no session;
//   - it prints nothing but the client's own output format on stdout.
// Each run leaves one line in <data>/logs/hooks.log, which is where to look when
// a client seems not to run its hooks.
//
// Options: --data-dir DIR  --core-port N  --identity-file PATH
//          --max-seconds N  (watch: how long to wait, default 14000)
//          --interval-ms N  (watch: how often to ask, default 3000)
import './loopback.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDataDir } from './paths.mjs';
import { recordPath, recordedModel } from './record.mjs';

const CLIENTS = ['claude', 'codex', 'antigravity', 'grok-build'];
// An editor that also runs the hooks it finds in Claude Code's settings, and is no client here.
const GUEST = 'guest';

/**
 * The application that runs this hook, as far as it can be told. Two programs also run the hooks
 * they find in Claude Code's settings: Grok Build, which sets a variable for its hooks, and the
 * Cursor editor (GUEST: not a client of this service), which names its version in the input.
 */
export function hostOf(raw, env = process.env) {
  if (env.GROK_HOOK_EVENT !== undefined) {
    return 'grok-build';
  }
  let input;
  try {
    input = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  if (input === null || typeof input !== 'object') {
    return undefined;
  }
  if (typeof input.cursor_version === 'string') {
    return GUEST;
  }
  // The others are told by the record of the conversation they name: Codex keeps rollouts,
  // Claude Code a file per session under its projects. Antigravity names the conversation and
  // its folders in its own way.
  const record = typeof input.transcript_path === 'string' ? input.transcript_path.replaceAll('\\', '/') : '';
  if (/\/rollout-[^/]*\.jsonl$/i.test(record)) {
    return 'codex';
  }
  if (/\/\.claude\/projects\/[^/]+\/[^/]+\.jsonl$/i.test(record)) {
    return 'claude';
  }
  if (typeof input.conversationId === 'string' && Array.isArray(input.workspacePaths)) {
    return 'antigravity';
  }
  return undefined;
}
const EVENTS = ['start', 'prompt', 'stop', 'watch', 'tool', 'guard', 'spawned'];
const HOST = '127.0.0.1';
const CALL_TIMEOUT_MS = 2500;
const STDIN_TIMEOUT_MS = 1500;
const LOG_LIMIT_BYTES = 512 * 1024;

const argv = process.argv.slice(2);
function option(name, fallback) {
  const index = argv.indexOf(name);
  if (index === -1 || argv[index + 1] === undefined) {
    return fallback;
  }
  return argv[index + 1];
}

/**
 * What the client told the hook about itself. Each client names the fields in
 * its own way; a hook started without input simply has none.
 */
export function readInput(client, raw, event) {
  let input;
  try {
    // Some clients hand nothing over; broken input is another matter.
    input = raw.trim() === '' ? {} : JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  const text = (value) => (typeof value === 'string' && value !== '' ? value.slice(0, 250) : undefined);
  // Which model runs the conversation. The client says so in its input (Codex with
  // every hook, Claude only when a session starts); otherwise its own record of the
  // conversation does, which names the model of every turn. A model object is named by its id.
  const named = text(typeof input.model === 'object' && input.model !== null ? (input.model.id ?? input.model.name) : input.model) ?? text(input.modelId) ?? text(input.modelName);
  // Grok Build names a session, not a file: its record is found by the session.
  const session = client === 'grok-build' ? (text(input.session_id) ?? text(input.sessionId) ?? text(process.env.GROK_SESSION_ID)) : undefined;
  const recorded = recordedModel(client === 'grok-build' ? recordPath('grok-build', session) : input.transcript_path);
  const model = named ?? recorded.model;
  // Known to have changed within the record: what was written before that is not this model's.
  const modelSince = recorded.model === model ? recorded.since : undefined;
  if (client === 'antigravity') {
    const workspace = Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : undefined;
    return { clientSession: text(input.conversationId), cwd: text(input.cwd) ?? text(workspace), model, modelSince };
  }
  if (client === 'grok-build') {
    // `reason` tells the end of a turn ("end_turn") from the end of the session ("shutdown").
    return { clientSession: session, cwd: text(input.cwd) ?? text(input.workspaceRoot), model, modelSince, turnEnded: input.reason === undefined || input.reason === 'end_turn' };
  }
  return { clientSession: text(input.session_id), cwd: text(input.cwd), model, modelSince, persistent: client === 'codex' ? keeps(input, event) : undefined };
}

/**
 * Whether the person's prompt asks for the service to be off or on in this conversation:
 * 'off', 'on' or undefined. Only a line that says nothing else counts ("acm off", "ACM: on",
 * "/acm off", and the same in Chinese), so that a prompt which merely talks about the service
 * switches nothing. The last such line decides. Nothing of the prompt leaves this program.
 */
export function switchOf(raw) {
  let prompt;
  try {
    const input = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    prompt = input?.prompt ?? input?.user_prompt;
  } catch {
    return undefined;
  }
  if (typeof prompt !== 'string') {
    return undefined;
  }
  // "this conversation" (optional), then the name and the word, or the word and the name.
  const here = '(?:\u672c\u5bf9\u8bdd|\u6b64\u5bf9\u8bdd|\u672c\u4f1a\u8bdd|\u8fd9\u4e2a\u5bf9\u8bdd|\u5f53\u524d\u5bf9\u8bdd|this conversation[:,]?)?';
  const name = '(?:acm|agora|\u8bae\u575b)';
  const offWords = 'off|\u5173\u95ed|\u5173|\u505c\u7528|\u4e0d\u4f7f\u7528|\u4e0d\u7528';
  const onWords = 'on|\u5f00\u542f|\u5f00|\u542f\u7528|\u4f7f\u7528';
  const line = new RegExp(`^${here}\\s*(?:${name}\\s*[:\uff1a]?\\s*(${offWords}|${onWords})|(${offWords}|${onWords})\\s*${name})$`, 'i');
  const off = new RegExp(`^(?:${offWords})$`, 'i');
  let wanted;
  for (const entry of prompt.split(/\r?\n/).slice(0, 200)) {
    const text = entry.trim().replace(/^[>#/[\u3010(\uff08\s]+|[\]\u3011)\uff09\u3002.!\uff01\s]+$/g, '');
    if (text === '' || text.length > 40) {
      continue;
    }
    const found = line.exec(text);
    if (found !== null) {
      wanted = off.test(found[1] ?? found[2]) ? 'off' : 'on';
    }
  }
  return wanted;
}

// The variable that points an application at the folder of its account, and the folder it uses otherwise.
const ACCOUNT_FOLDER = { codex: ['CODEX_HOME', '.codex'], claude: ['CLAUDE_CONFIG_DIR', '.claude'], 'grok-build': ['GROK_HOME', '.grok'] };

/**
 * The account this conversation's application runs under: 'default' for its usual one, else
 * the name of the folder a multi-account tool pointed it at (the hook inherits that from the
 * application). The service tells accounts apart by it: one may be out of quota while another is not.
 */
export function accountOf(client, env = process.env) {
  const [variable, usual] = ACCOUNT_FOLDER[client] ?? [];
  const folder = variable === undefined ? undefined : env[variable];
  if (typeof folder !== 'string' || folder.trim() === '') {
    return 'default';
  }
  const last = folder.trim().replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() ?? '';
  return last === '' || last === usual ? 'default' : last.slice(0, 64);
}

/**
 * Whether the client keeps this conversation, as far as its hook input tells.
 * Codex runs its hooks for helper threads as well (the one that names a new
 * conversation, for example) and stores no record of those: such a thread can
 * never be continued, so nobody should address or wake it. Its input names the
 * record in transcript_path. Undefined when it cannot be told yet.
 */
function keeps(input, event) {
  if (!('transcript_path' in input)) {
    return undefined;
  }
  if (typeof input.transcript_path !== 'string' || input.transcript_path === '') {
    return false;
  }
  if (existsSync(input.transcript_path)) {
    return true;
  }
  // The record may be written a moment after the conversation starts; by the end of a turn it exists.
  return event === 'stop' ? false : undefined;
}

/** At the end of a turn with nothing else to say: the folders this conversation left open, each named once. */
async function stillOpen(raw, dataDir) {
  if (!existsSync(join(dataDir, 'places', 'rules.json'))) {
    return '';
  }
  const given = parsed(raw);
  return given === undefined ? '' : (await import('./place-guard.mjs')).unfinished({ input: given, dataDir });
}

/**
 * The client's own output for "put this text in front of the model".
 * Returns {stdout, stderr, code}. With no text it is each client's "nothing to add".
 */
export function render(client, event, text) {
  const nothing = { stdout: client === 'antigravity' ? '{}' : '', stderr: '', code: 0 };
  if (text === '') {
    return nothing;
  }
  if (event === 'watch') {
    // Claude's asyncRewake: exit code 2 wakes the model with what is on stderr.
    return { stdout: '', stderr: text, code: 2 };
  }
  if (client === 'antigravity') {
    if (event === 'stop') {
      return { stdout: JSON.stringify({ decision: 'continue', reason: text }), stderr: '', code: 0 };
    }
    return { stdout: JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] }), stderr: '', code: 0 };
  }
  // Claude, Codex and Grok Build share one contract for these events. (Grok Build takes no
  // text at a prompt or at the start of a session: see main for when it is given some.)
  if (event === 'stop') {
    return { stdout: JSON.stringify({ decision: 'block', reason: text }), stderr: '', code: 0 };
  }
  // "tool": after a tool call, in the middle of a turn. What is urgent for this
  // conversation is put in front of the model now, not when the turn is over.
  const hookEventName = event === 'start' ? 'SessionStart' : event === 'tool' ? 'PostToolUse' : 'UserPromptSubmit';
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } }), stderr: '', code: 0 };
}

function readStdin() {
  return new Promise((done) => {
    if (process.stdin.isTTY) {
      done('');
      return;
    }
    let data = '';
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      // A client that never closes the pipe must not keep this process alive.
      process.stdin.removeAllListeners();
      process.stdin.destroy();
      done(data);
    };
    const timer = setTimeout(finish, STDIN_TIMEOUT_MS);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      finish();
    });
  });
}

function parsed(raw) {
  try {
    const input = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return input !== null && typeof input === 'object' && !Array.isArray(input) ? input : undefined;
  } catch {
    return undefined;
  }
}

async function main() {
  const configured = option('--client', '');
  const event = option('--event', '');
  if (!CLIENTS.includes(configured) || !EVENTS.includes(event)) {
    process.stderr.write(`usage: hook.mjs --client ${CLIENTS.join('|')} --event ${EVENTS.join('|')}\n`);
    process.exitCode = 0;
    return;
  }
  // Grok Build also runs the hooks it finds in Claude Code's and Codex's settings. Those are
  // for their own clients: run by Grok Build they would make its session a window of the
  // wrong application (and the watcher, which Grok Build cannot run beside the turn, would
  // hold the turn up). Grok Build has hooks of its own.
  if (process.env.GROK_HOOK_EVENT !== undefined && configured !== 'grok-build') {
    process.stdout.write(render(configured, event, '').stdout);
    return;
  }
  const raw = await readStdin();
  const host = hostOf(raw);
  // A borrowed hook does nothing: Grok Build has hooks of its own, and the editor is no client
  // here, so its conversation must not become a window of Claude's. And a hook that names Grok
  // Build but is not run by it (it always says who it is) is not Grok Build's to answer.
  const borrowed = host === GUEST || (host === 'grok-build' && host !== configured);
  const orphaned = configured === 'grok-build' && host === undefined;
  if (borrowed || orphaned) {
    process.stdout.write(render(configured, event, '').stdout);
    return;
  }
  // A tool that keeps several applications' settings in step copies one client's hooks into
  // another application's file, with that client's name in them. The application that runs the
  // hook is told by what it hands over, and the hook serves that application: its conversation
  // is its own window, and it gets the answer in the form it understands.
  const client = host !== undefined && host !== configured ? host : configured;
  const dataDir = resolveDataDir(option('--data-dir'));
  const coreUrl = `http://${HOST}:${option('--core-port', '8766')}`;
  const identityFile = resolve(option('--identity-file', join(dataDir, 'identities', `${client}.json`)));

  function note(outcome) {
    try {
      const file = join(dataDir, 'logs', 'hooks.log');
      mkdirSync(join(dataDir, 'logs'), { recursive: true });
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {
        // First line of a new file.
      }
      const line = `${new Date().toISOString()} ${client} ${event} ${outcome}\n`;
      if (size > LOG_LIMIT_BYTES) {
        writeFileSync(file, line);
      } else {
        appendFileSync(file, line);
      }
    } catch {
      // The log is a convenience; a hook never fails over it.
    }
  }

  if (event === 'guard' || event === 'spawned') {
    // Rules about folders hold for every conversation, one without an identity included.
    const given = parsed(raw);
    const { guard, started } = await import('./place-guard.mjs');
    if (event === 'guard') {
      const { out, note: what } = given === undefined ? { out: client === 'antigravity' ? '{}' : '', note: 'invalid hook input' } : guard({ client, input: given, dataDir });
      if (what !== '' && what !== 'noted') {
        note(what);
      }
      process.stdout.write(out);
      return;
    }
    const text = given === undefined ? '' : started({ input: given, dataDir });
    process.stdout.write(text === '' ? '' : JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text } }));
    return;
  }

  if (process.env.ACM_HOOKS === 'off') {
    // A conversation that ACM itself started as a stand-in for another one: it is
    // not a window of its own, and it was handed what it needs when it was started.
    process.stdout.write(render(client, event, '').stdout);
    return;
  }

  let token = (process.env.ACM_SESSION_TOKEN ?? '').trim();
  if (token === '') {
    try {
      token = String(JSON.parse(readFileSync(identityFile, 'utf8')).token ?? '');
    } catch {
      token = '';
    }
  }
  if (!/^acm_[0-9a-f]{48}$/.test(token) && (process.env.ACM_SESSION_TOKEN ?? '') === '') {
    note('no identity yet (the client has not used the acm tools)');
    process.stdout.write(render(client, event, '').stdout);
    return;
  }

  const input = readInput(client, raw, event);
  if (input === undefined) {
    // A broken pipe must not count as delivery to the client's unnamed window.
    note('invalid hook input');
    process.stdout.write(render(client, event, '').stdout);
    return;
  }
  // A line of the prompt may switch the service off or on for this conversation.
  const wanted = event === 'prompt' ? switchOf(raw) : undefined;

  /** One call to the service; resolves to its result, or undefined when it cannot be reached or refuses. */
  async function ask(body) {
    try {
      const response = await fetch(`${coreUrl}/internal/v1/hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ client, client_session: input.clientSession, cwd: input.cwd, persistent: input.persistent, model: input.model, model_since: input.modelSince, acm: wanted, pool: accountOf(client), ...body }),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const envelope = await response.json();
      return envelope.ok ? envelope.result : { refused: envelope.error?.code ?? `HTTP ${response.status}` };
    } catch (error) {
      return { unreachable: error.name === 'TimeoutError' ? 'timeout' : (error.cause?.code ?? error.message) };
    }
  }

  function finish(text) {
    const out = render(client, event, text);
    if (out.stdout !== '') {
      process.stdout.write(out.stdout);
    }
    if (out.stderr !== '') {
      process.stderr.write(out.stderr);
    }
    process.exitCode = out.code;
  }

  if (client === 'grok-build') {
    // What Grok Build honours decides when it can be told something: nothing at a prompt or
    // at the start of a session, a note after a tool call, a reason to go on at the end of a
    // turn. So a prompt only says that the conversation is at work; the first tool call of
    // the turn brings what is unread, later ones what is urgent; the end of the turn, what
    // is urgent.
    if (input.clientSession === undefined) {
      note('no conversation id: nothing to do');
      finish('');
      return;
    }
    const stateFile = join(dataDir, 'hook-state', `${client}-${createHash('sha256').update(input.clientSession).digest('hex').slice(0, 24)}.json`);
    const briefed = () => {
      try {
        return JSON.parse(readFileSync(stateFile, 'utf8')).briefed === true;
      } catch {
        // No prompt was seen for this turn (a conversation that began before the hooks): tell it once.
        return false;
      }
    };
    const remember = (value) => {
      try {
        mkdirSync(join(dataDir, 'hook-state'), { recursive: true });
        writeFileSync(stateFile, JSON.stringify({ briefed: value, at: new Date().toISOString() }));
      } catch {
        // Without the note the next tool call lists what is unread again, which is harmless: nothing is listed twice.
      }
    };
    if (event === 'stop' && !input.turnEnded) {
      // The session itself ends, or the turn was broken off: there is nobody to tell. The
      // conversation is at rest all the same, and what waits for it keeps waiting.
      await ask({ event: 'stop', silent: true });
      note('ended without a turn to continue');
      finish('');
      return;
    }
    const asked =
      event === 'prompt' || event === 'start' ? { event: 'prompt', silent: true }
      : event === 'tool' && !briefed() ? { event: 'prompt' }
      : { event: event === 'tool' ? 'tool' : 'stop' };
    const result = await ask(asked);
    if (result.unreachable !== undefined || result.refused !== undefined) {
      note(result.unreachable !== undefined ? `service not reachable (${result.unreachable})` : `refused (${result.refused})`);
      finish('');
      return;
    }
    if (asked.silent) {
      remember(false);
      note(result.switched ? `switched ${result.acm}` : result.acm === 'off' ? 'off for this conversation' : 'at work');
      finish('');
      return;
    }
    if (asked.event === 'prompt') {
      remember(true);
    }
    note(`shown ${result.count}${result.urgent > 0 ? ` (${result.urgent} urgent)` : ''}${result.held ? ' held' : ''}${result.rules ? ' +rules' : ''}`);
    finish(result.text);
    return;
  }

  if (event !== 'watch') {
    const result = await ask({ event });
    if (result.unreachable !== undefined || result.refused !== undefined) {
      note(result.unreachable !== undefined ? `service not reachable (${result.unreachable})` : `refused (${result.refused})`);
      finish('');
      return;
    }
    note(result.switched ? `switched ${result.acm}` : result.acm === 'off' ? 'off for this conversation' : `shown ${result.count}${result.urgent > 0 ? ` (${result.urgent} urgent)` : ''}${result.held ? ' held' : ''}${result.rules ? ' +rules' : ''}${input.persistent === false ? ' [not a kept conversation]' : ''}`);
    finish(result.text !== '' || event !== 'stop' || result.acm === 'off' ? result.text : await stillOpen(raw, dataDir));
    return;
  }

  // Watch: wait for an urgent message without taking part in the conversation.
  const watchId = randomBytes(8).toString('hex');
  const maxMs = Number(option('--max-seconds', '14000')) * 1000;
  const intervalMs = Math.max(250, Number(option('--interval-ms', '3000')));
  const started = Date.now();
  let fresh = true;
  note(`watching as ${watchId}`);
  while (Date.now() - started < maxMs) {
    const result = await ask({ event, watch_id: watchId, fresh });
    if (result.refused !== undefined) {
      note(`watch ended: refused (${result.refused})`);
      return;
    }
    if (result.unreachable === undefined) {
      fresh = false;
      if (result.superseded) {
        note(`watch ${watchId} ended: another one took over`);
        return;
      }
      if (result.count > 0) {
        note(`watch ${watchId} woke the model with ${result.count} urgent`);
        finish(result.text);
        return;
      }
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  note(`watch ${watchId} ended: time is up`);
}

// Only when run as a program; the functions above are also imported by tests.
if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    // Last line of defence: a hook that throws must still not disturb the client.
    process.stderr.write(`acm hook: ${error.message}\n`);
    process.exitCode = 0;
  });
}
