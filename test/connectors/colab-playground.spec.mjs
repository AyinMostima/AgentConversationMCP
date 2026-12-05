// Test for the Colab Playground connector: finding the program, telling how
// things stand, opening it, and passing the app's own tools through. The app is
// stood in for throughout: nothing here starts or asks a real copy.
//
// Run: node --test test/connectors/colab-playground.spec.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { findExe, probe, stateFile } from '../../connectors/colab-playground/locate.mjs';
import { launcherScript, open, proxyFor } from '../../connectors/colab-playground/open.mjs';
import { createConnector } from '../../connectors/colab-playground/server.mjs';

const base = mkdtempSync(join(tmpdir(), `colab-connector-${randomBytes(4).toString('hex')}-`));
let homes = 0;
/** A user folder of its own, with nothing in it. */
const freshEnv = (extra = {}) => {
  const home = join(base, `home-${++homes}`);
  mkdirSync(home, { recursive: true });
  return { USERPROFILE: home, HOME: home, ...extra };
};
/** A file that stands for the program. */
const program = (folder, name = 'colab-playground.exe') => {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  writeFileSync(file, '');
  return file;
};
const nobody = () => undefined;

/** The app's `ctl`, answering as a copy in the given state would. */
const appThat = (state) => async (exe, args) => {
  if (state.running === false) {
    return { ok: false, backend: 'real', error: { code: 'not_running', message: 'no copy runs' } };
  }
  if (state.quitting) {
    return { ok: false, backend: 'real', error: { code: 'quitting', message: 'closing' } };
  }
  if (state.control === false) {
    return { ok: false, backend: 'real', error: { code: 'control_off', message: 'off' } };
  }
  if (args[0] === 'status') {
    return { ok: true, backend: 'real', data: { version: '0.9.0', now: 1 } };
  }
  return state.changes === false ? { ok: false, backend: 'real', error: { code: 'changes_off', message: 'off' } } : { ok: true, backend: 'real', data: { preview: {} } };
};

after(async () => {
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('finding Colab Playground', () => {
  it('takes the place the user names, and says so when nothing is there', () => {
    const env = freshEnv();
    const named = program(join(env.USERPROFILE, 'tools'));
    assert.deepEqual(findExe({ env: { ...env, COLAB_PLAYGROUND_EXE: named }, running: nobody }), { exe: named, found_by: 'setting' });
    const wrong = join(env.USERPROFILE, 'nowhere', 'colab-playground.exe');
    const missing = findExe({ env: { ...env, COLAB_PLAYGROUND_EXE: wrong }, running: () => named });
    // A wrong name is reported; the running copy is not quietly taken instead.
    assert.deepEqual([missing.exe, missing.missing_setting], [undefined, wrong]);
  });

  it('finds the copy that runs, and remembers it for when it does not', () => {
    const env = freshEnv();
    const live = program(join(base, 'anywhere', 'ColabPlayground'));
    assert.deepEqual(findExe({ env, running: () => live }), { exe: live, found_by: 'running' });
    assert.equal(JSON.parse(readFileSync(stateFile(env), 'utf8')).exe, live);
    assert.deepEqual(findExe({ env, running: nobody }), { exe: live, found_by: 'remembered' });
  });

  it('looks in the usual places, and finds nothing where there is nothing', () => {
    const env = freshEnv();
    assert.deepEqual(findExe({ env, running: nobody }), { exe: undefined, found_by: undefined });
    const downloaded = program(join(env.USERPROFILE, 'Downloads'), process.platform === 'win32' ? 'colab-playground-x86_64-pc-windows-msvc.exe' : 'colab-playground');
    assert.deepEqual(findExe({ env, running: nobody }), { exe: downloaded, found_by: 'search' });
  });
});

describe('telling how Colab Playground stands', () => {
  const found = (env) => program(join(env.USERPROFILE, 'app'));

  it('says what is missing, one step at a time', async () => {
    const empty = await probe({ env: freshEnv(), running: nobody, ask: appThat({}) });
    assert.deepEqual([empty.installed, empty.running, empty.control], [false, false, null]);
    assert.match(empty.next_step, /was not found on this computer.*releases\/latest/);

    const env = freshEnv();
    const exe = found(env);
    const stopped = await probe({ env, running: () => exe, ask: appThat({ running: false }) });
    assert.deepEqual([stopped.installed, stopped.exe, stopped.running], [true, exe, false]);
    assert.match(stopped.next_step, /playground_open/);

    const closed = await probe({ env, running: nobody, ask: appThat({ control: false }) });
    assert.deepEqual([closed.running, closed.control, closed.changes], [true, 'off', null]);
    // That switch is the user's: the agent is told to ask, not to flip it.
    assert.match(closed.next_step, /Only the user can turn it on.*Settings > Command line.*do not try to change/s);

    const reading = await probe({ env, running: nobody, ask: appThat({ changes: false }) });
    assert.deepEqual([reading.control, reading.changes, reading.version], ['on', 'off', '0.9.0']);
    assert.match(reading.next_step, /Reading works.*Also allow changes/s);

    const ready = await probe({ env, running: nobody, ask: appThat({}) });
    assert.deepEqual([ready.running, ready.control, ready.changes, ready.next_step, ready.backend], [true, 'on', 'on', 'Ready.', 'real']);

    const leaving = await probe({ env, running: nobody, ask: appThat({ quitting: true }) });
    assert.match(leaving.next_step, /closing or restarting/);

    // Just started: it answers, but cannot say yet what a change would do.
    const loading = await probe({ env, running: nobody, ask: async (file, args) => (args[0] === 'status' ? { ok: true, backend: 'real', data: { version: '0.9.0' } } : { ok: false, backend: 'real', error: { code: 'not_ready', message: 'loading' } }) });
    assert.deepEqual([loading.control, loading.changes], ['on', null]);
    assert.match(loading.next_step, /could not be told yet \(not_ready\).*Ask again in a moment/);
  });

  it('asks the app and changes nothing: no command is given its --yes', async () => {
    const env = freshEnv();
    const exe = found(env);
    const asked = [];
    await probe({ env, running: () => exe, ask: async (program, args) => { asked.push(args); return appThat({})(program, args); } });
    assert.deepEqual(asked, [['status'], ['refresh']]);
  });
});

describe('opening Colab Playground', () => {
  it('starts a copy that does not run and waits until it answers', async () => {
    const env = freshEnv();
    const exe = program(join(env.USERPROFILE, 'app'));
    const state = { running: false };
    const started = [];
    const report = await open({ env, running: () => exe, ask: (...args) => appThat(state)(...args), start: (path, proxy) => { started.push([path, proxy]); setTimeout(() => { state.running = true; }, 30); }, proxy: async () => 'http://127.0.0.1:7890', waitMs: 3000, stepMs: 20 });
    // Through the proxy, which the app needs where Google is reached no other way.
    assert.deepEqual(started, [[exe, 'http://127.0.0.1:7890']]);
    assert.deepEqual([report.opened, report.was_running, report.running, report.next_step, report.started_with_proxy], [true, false, true, 'Ready.', 'http://127.0.0.1:7890']);
  });

  it('brings a running copy to the front without waiting, and starts nothing that is not there', async () => {
    const env = freshEnv();
    const exe = program(join(env.USERPROFILE, 'app'));
    const started = [];
    const lookedUp = [];
    const front = await open({ env, running: () => exe, ask: appThat({ control: false }), start: (path, proxy) => started.push([path, proxy]), proxy: async () => lookedUp.push('proxy'), waitMs: 60000 });
    assert.deepEqual([started.length, front.opened, front.was_running, front.control], [1, true, true, 'off']);
    // A copy that runs keeps the proxy it was started with: none is looked up, none is claimed.
    assert.deepEqual([lookedUp, started[0][1], 'started_with_proxy' in front], [[], undefined, false]);
    const absent = await open({ env: freshEnv(), running: nobody, ask: appThat({}), start: (path) => started.push(path), proxy: async () => undefined });
    assert.deepEqual([started.length, absent.opened, absent.installed], [1, false, false]);
  });

  it('says so when a started copy does not answer in time', async () => {
    const env = freshEnv();
    const exe = program(join(env.USERPROFILE, 'app'));
    const report = await open({ env, running: () => exe, ask: appThat({ running: false }), start: () => undefined, proxy: async () => undefined, waitMs: 60, stepMs: 20 });
    assert.deepEqual([report.opened, report.running, report.started_with_proxy], [true, false, null]);
    assert.match(report.next_step, /has not answered.*look at the screen/s);
  });
});

describe('the proxy Colab Playground is started with', () => {
  const none = { system: () => undefined };

  it('takes the one that is named, as an HTTP proxy, or none when switched off', async () => {
    assert.equal(await proxyFor({ COLAB_PLAYGROUND_PROXY: 'http://10.0.0.2:8080' }, none), 'http://10.0.0.2:8080');
    assert.equal(await proxyFor({ COLAB_PLAYGROUND_PROXY: '127.0.0.1:7890' }, none), 'http://127.0.0.1:7890');
    // The app's own client has no SOCKS support: the same address is handed over as an HTTP proxy.
    assert.equal(await proxyFor({ COLAB_PLAYGROUND_PROXY: 'socks5h://127.0.0.1:7890' }, none), 'http://127.0.0.1:7890');
    for (const off of ['off', 'none', 'direct', 'OFF']) {
      assert.equal(await proxyFor({ COLAB_PLAYGROUND_PROXY: off, HTTPS_PROXY: 'http://127.0.0.1:7890' }, { system: () => 'http://127.0.0.1:7890' }), undefined, off);
    }
  });

  it('falls back to environment proxy variables, then the Windows system proxy, then none', async () => {
    assert.equal(await proxyFor({ HTTPS_PROXY: 'socks5h://127.0.0.1:7890' }, { system: () => 'http://192.168.1.5:3128' }), 'http://127.0.0.1:7890');
    assert.equal(await proxyFor({ ALL_PROXY: 'socks5://127.0.0.1:1080' }, none), 'http://127.0.0.1:1080');
    assert.equal(await proxyFor({}, { system: () => 'http://192.168.1.5:3128' }), 'http://192.168.1.5:3128');
    assert.equal(await proxyFor({}, none), undefined);
  });

  it('sets it for the app alone, in a script that starts the program where it is', () => {
    const script = launcherScript('D:\\Colab Playground\\colab-playground.exe', 'http://127.0.0.1:7890');
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      assert.ok(script.includes(`env("${name}") = "http://127.0.0.1:7890"`), name);
    }
    assert.ok(script.includes('env("NO_PROXY") = "localhost,127.0.0.1,::1"'));
    assert.ok(script.includes('shell.CurrentDirectory = "D:\\Colab Playground"'));
    // The program's path is quoted for the shell, blanks and all.
    assert.ok(script.includes('shell.Run """D:\\Colab Playground\\colab-playground.exe""", 1, False'));
  });
});

describe('the connector as an MCP server', () => {
  /** The app's own MCP server, standing in: two tools, and a record of what it was asked. */
  async function fakeApp(answers = {}) {
    const calls = [];
    const upstream = new Server({ name: 'colab-playground', version: '0.9.0' }, { capabilities: { tools: {} } });
    upstream.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: 'list_runtimes', description: 'ctl sessions', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
        { name: 'start_runtime', description: 'ctl start', inputSchema: { type: 'object', properties: { hardware: { type: 'string' }, name: { type: 'string' }, yes: { type: 'boolean' } } } },
      ],
    }));
    upstream.setRequestHandler(CallToolRequestSchema, async (request) => {
      calls.push(request.params);
      const answer = answers[request.params.name] ?? { ok: true, backend: 'real', data: { asked: request.params.name } };
      return { content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer, isError: answer.ok === false };
    });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await upstream.connect(far);
    const client = new Client({ name: 'connector', version: '0' });
    await client.connect(near);
    return { client, calls, upstream };
  }

  /** A client of the connector, as an agent's application would be. */
  async function agentOf(connector) {
    const [near, far] = InMemoryTransport.createLinkedPair();
    await connector.server.connect(far);
    const agent = new Client({ name: 'agent', version: '0' });
    const changed = [];
    agent.setNotificationHandler(ToolListChangedNotificationSchema, () => changed.push(Date.now()));
    await agent.connect(near);
    return { agent, changed };
  }

  it('offers its own two tools and every tool of the app, and passes calls through as they are', async () => {
    const app = await fakeApp();
    const report = { installed: true, running: true, control: 'on', changes: 'on', next_step: 'Ready.' };
    const connector = createConnector({ env: freshEnv(), deps: { findExe: () => ({ exe: 'C:/app/colab-playground.exe' }), connect: async () => app.client, probe: async () => report, open: async () => ({ ...report, opened: true, was_running: true }) } });
    const { agent } = await agentOf(connector);
    assert.match(agent.getInstructions(), /Start with playground_status/);
    const tools = (await agent.listTools()).tools;
    assert.deepEqual(tools.map((tool) => tool.name), ['playground_status', 'playground_open', 'list_runtimes', 'start_runtime']);
    assert.equal(tools[0].annotations.readOnlyHint, true);
    assert.equal(tools[2].description, 'ctl sessions');

    assert.deepEqual((await agent.callTool({ name: 'playground_status', arguments: {} })).structuredContent, report);
    assert.equal((await agent.callTool({ name: 'playground_open', arguments: {} })).structuredContent.opened, true);
    const listed = await agent.callTool({ name: 'list_runtimes', arguments: {} });
    assert.deepEqual([listed.isError ?? false, listed.structuredContent.data.asked], [false, 'list_runtimes']);
    await agent.callTool({ name: 'start_runtime', arguments: { hardware: 'T4', name: 'gpu-benchmark', yes: true } });
    assert.deepEqual(app.calls.at(-1), { name: 'start_runtime', arguments: { hardware: 'T4', name: 'gpu-benchmark', yes: true } });
    const none = await agent.callTool({ name: 'delete_everything', arguments: {} });
    assert.deepEqual([none.isError, none.structuredContent.error.code], [true, 'unknown_tool']);
    await connector.close();
  });

  it('starts no runtime without a name that says what it is for', async () => {
    const app = await fakeApp();
    const deps = { findExe: () => ({ exe: 'x' }), connect: async () => app.client };
    const strict = createConnector({ env: freshEnv(), deps });
    const { agent } = await agentOf(strict);
    for (const args of [{ hardware: 'T4' }, { hardware: 'T4', name: '  ' }, { hardware: 'A100', name: 'unknown', yes: true }]) {
      const refused = await agent.callTool({ name: 'start_runtime', arguments: args });
      assert.deepEqual([refused.isError, refused.structuredContent.error.code], [true, 'name_required'], JSON.stringify(args));
    }
    assert.equal(app.calls.length, 0, 'the app was not asked');
    await strict.close();
    // The rule is the connector's and can be switched off; the app itself makes a name up.
    const app2 = await fakeApp();
    const lenient = createConnector({ env: freshEnv({ COLAB_PLAYGROUND_REQUIRE_NAME: 'off' }), deps: { findExe: () => ({ exe: 'x' }), connect: async () => app2.client } });
    const second = await agentOf(lenient);
    await second.agent.callTool({ name: 'start_runtime', arguments: { hardware: 'T4' } });
    assert.equal(app2.calls.length, 1);
    await lenient.close();
  });

  it('adds what to do when the app refuses, and never offers to flip the app\'s switches', async () => {
    const app = await fakeApp({ list_runtimes: { ok: false, backend: 'real', error: { code: 'control_off', message: 'x' } }, start_runtime: { ok: false, backend: 'real', error: { code: 'not_running', message: 'y' } } });
    const connector = createConnector({ env: freshEnv(), deps: { findExe: () => ({ exe: 'x' }), connect: async () => app.client } });
    const { agent } = await agentOf(connector);
    const off = await agent.callTool({ name: 'list_runtimes', arguments: {} });
    assert.equal(off.isError, true);
    assert.equal(off.structuredContent.error.code, 'control_off');
    assert.match(off.content.at(-1).text, /Only the user can turn it on.*do not try to change it yourself/);
    const stopped = await agent.callTool({ name: 'start_runtime', arguments: { hardware: 'T4', name: 'check' } });
    assert.match(stopped.content.at(-1).text, /call playground_open/);
    assert.ok(!(await agent.listTools()).tools.some((tool) => /setting|allow|enable/i.test(tool.name)));
    await connector.close();
  });

  it('works before the app is installed, and gains its tools once it is found', async () => {
    const app = await fakeApp();
    let exe;
    const connector = createConnector({ env: freshEnv(), deps: { findExe: () => ({ exe }), connect: async () => app.client, probe: async () => ({ installed: exe !== undefined, next_step: exe === undefined ? 'install it' : 'Ready.' }) } });
    const { agent, changed } = await agentOf(connector);
    assert.deepEqual((await agent.listTools()).tools.map((tool) => tool.name), ['playground_status', 'playground_open']);
    const early = await agent.callTool({ name: 'list_runtimes', arguments: {} });
    assert.deepEqual([early.isError, early.structuredContent.error.code], [true, 'not_installed']);
    assert.equal((await agent.callTool({ name: 'playground_status', arguments: {} })).structuredContent.installed, false);
    assert.equal(changed.length, 0);
    // The user installs and starts it; the next look finds it.
    exe = 'C:/app/colab-playground.exe';
    assert.equal((await agent.callTool({ name: 'playground_status', arguments: {} })).structuredContent.installed, true);
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(changed.length, 1, 'the client is told that there are more tools now');
    assert.equal((await agent.listTools()).tools.length, 4);
    assert.equal((await agent.callTool({ name: 'list_runtimes', arguments: {} })).structuredContent.ok, true);
    await connector.close();
  });

  it('starts the app\'s tool server again after it went away', async () => {
    let app = await fakeApp();
    let connects = 0;
    const connector = createConnector({ env: freshEnv(), deps: { findExe: () => ({ exe: 'x' }), connect: async () => { connects += 1; return app.client; } } });
    const { agent } = await agentOf(connector);
    assert.equal((await agent.callTool({ name: 'list_runtimes', arguments: {} })).structuredContent.ok, true);
    // The app was updated: the helper it started from is gone.
    await app.upstream.close();
    const gone = await agent.callTool({ name: 'list_runtimes', arguments: {} });
    // Said as it is: the program is there, its tool server did not answer.
    assert.deepEqual([gone.isError, gone.structuredContent.error.code], [true, 'no_answer']);
    app = await fakeApp();
    assert.equal((await agent.callTool({ name: 'list_runtimes', arguments: {} })).structuredContent.ok, true);
    // Nothing that failed is kept: each call after it tried anew.
    assert.equal(connects, 3);
    await connector.close();
  });
});
