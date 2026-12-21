// Test for the stdio bridge (src/mcp/stdio.mjs): a client that launches the MCP
// server as a local command reaches the same store as HTTP clients, a missing
// credential is reported clearly, and the bridge starts the service by itself.
//
// Run: node --test test/mcp/stdio.spec.mjs
import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createBridge } from '../../src/mcp/bridge.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { callTool, connectClient, freePort, repoRoot, startService } from '../support/service.mjs';

const bridge = join(repoRoot, 'src', 'mcp', 'stdio.mjs');
const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-stdio-${runId}-`));
const dataDir = join(base, 'data');
let service;
let ports;
const tokens = {};
const sessions = {};
const open = [];

/** Launch the bridge the way a desktop client does: a command, arguments and an env block. */
async function connectStdio(extraArgs, env, launch) {
  const transport = new StdioClientTransport({
    command: launch?.command ?? process.execPath,
    args: [...(launch?.args ?? [bridge, '--data-dir', dataDir, '--mcp-port', String(ports.mcpPort), '--core-port', String(ports.corePort)]), ...extraArgs],
    env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', LOCALAPPDATA: process.env.LOCALAPPDATA ?? '', ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-desktop-stand-in', version: '0.0.1' });
  await client.connect(transport);
  open.push(client);
  return client;
}

async function stopDetachedService() {
  const adminToken = readFileSync(join(dataDir, 'admin-token.txt'), 'utf8').trim();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fetch(`http://127.0.0.1:${ports.mcpPort}/shutdown`, { method: 'POST', headers: { 'x-acm-admin-token': adminToken, connection: 'close' } });
      break;
    } catch {
      await new Promise((done) => setTimeout(done, 200));
    }
  }
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await fetch(`http://127.0.0.1:${ports.corePort}/healthz`);
      await new Promise((done) => setTimeout(done, 100));
    } catch {
      return true;
    }
  }
  return false;
}

describe('MCP stdio bridge', { concurrency: false }, () => {
  before(async () => {
    ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    await service.admin('POST', '/api/v1/projects', { project_id: 'prj_stdio', name: 'Stdio bridge' });
    await service.admin('POST', '/api/v1/agents', { agent_id: 'agt_agy', provider: 'google', client_kind: 'antigravity', display_name: 'Antigravity' });
    await service.admin('POST', '/api/v1/agents', { agent_id: 'agt_codex', provider: 'openai', client_kind: 'codex-desktop', display_name: 'Codex' });
    for (const [label, agent] of [['stdio', 'agt_agy'], ['http', 'agt_codex']]) {
      const pairing = await service.admin('POST', '/api/v1/pairings', { agent_id: agent, project_id: 'prj_stdio', label });
      tokens[label] = pairing.token;
      sessions[label] = pairing.session_id;
    }
  });

  after(async () => {
    for (const client of open) {
      await client.close().catch(() => undefined);
    }
    if (service?.child.exitCode === null) {
      await service.stop().catch(() => service.child.kill());
    }
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('exposes the same tools and reaches the same store as an HTTP client', async () => {
    const stdio = await connectStdio(['--no-autostart'], { ACM_SESSION_TOKEN: tokens.stdio });
    const names = (await stdio.listTools()).tools.map((tool) => tool.name).sort();
    assert.equal(names.length, 37);
    assert.ok(names.includes('code_version'));
    assert.ok(names.includes('check_in') && names.includes('update_task') && names.includes('direct_message'));
    assert.ok(names.includes('send_message') && names.includes('get_inbox'));
    assert.equal(stdio.getServerVersion().name, 'agent-conversation-mcp');

    assert.equal((await callTool(stdio, 'get_session')).result.status, 'pending');
    // Default interconnection: reporting the instance is enough, no approval step.
    assert.equal((await callTool(stdio, 'request_pairing', { client_kind: 'antigravity', cwd: base })).result.status, 'active');

    const http = await connectClient(service.mcpUrl, tokens.http, 'http-peer');
    open.push(http);
    assert.equal((await callTool(http, 'request_pairing', { client_kind: 'codex-desktop' })).result.status, 'active');
    // Both transports land in the same lobby.
    const lobbies = [stdio, http].map(async (client) => (await callTool(client, 'list_conversations')).result.conversations);
    const [viaStdio, viaHttp] = await Promise.all(lobbies);
    assert.equal(viaStdio[0].kind, 'lobby');
    assert.equal(viaStdio[0].conversation_id, viaHttp[0].conversation_id);
    const conversation = await service.admin('POST', '/api/v1/conversations', { project_id: 'prj_stdio', task_code: 'STDIO-1', title: 'Bridge check' });
    await service.admin('PUT', `/api/v1/conversations/${conversation.conversation_id}/members`, { expected_version: 1, members: [{ session_id: sessions.stdio }, { session_id: sessions.http }] });

    // HTTP -> stdio
    const marker = `BRIDGE-${runId}`;
    const sent = await callTool(http, 'send_message', { conversation_id: conversation.conversation_id, body: `${marker} from http`, recipient_session_ids: [sessions.stdio], idempotency_key: `h-${runId}` });
    const inbox = await callTool(stdio, 'get_inbox');
    assert.equal(inbox.result.items.length, 1);
    assert.equal(inbox.result.items[0].body, `${marker} from http`);
    assert.equal((await callTool(stdio, 'acknowledge_message', { message_id: sent.result.message_id })).result.status, 'acknowledged');

    // stdio -> HTTP, with the author taken from the bridge's credential
    const reply = await callTool(stdio, 'send_message', { conversation_id: conversation.conversation_id, body: `${marker} from stdio`, reply_to_message_id: sent.result.message_id, idempotency_key: `s-${runId}` });
    assert.equal(reply.result.sender.session_id, sessions.stdio);
    assert.equal(reply.result.sequence, 2);
    const page = await callTool(http, 'read_messages', { conversation_id: conversation.conversation_id, after_seq: 1 });
    assert.deepEqual(page.result.messages.map((message) => message.body), [`${marker} from stdio`]);
    // Business errors pass through the bridge unchanged.
    assert.equal((await callTool(stdio, 'get_conversation', { conversation_id: 'cnv_missing' })).code, 'NOT_MEMBER');
  });

  it('hands out a launch command that reaches this instance, not the default one', async () => {
    // This service runs on a private data directory and private ports, like a second installation.
    const { service: info } = await service.admin('GET', '/api/v1/bootstrap');
    assert.deepEqual(info.stdio_args, [bridge, '--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)]);
    // A client launched with exactly what the service hands out lands on this store.
    const viaConfig = await connectStdio(['--no-autostart'], { ACM_SESSION_TOKEN: tokens.stdio }, { command: info.node_path, args: info.stdio_args });
    const session = await callTool(viaConfig, 'get_session');
    assert.equal(session.result.session_id, sessions.stdio);
    assert.equal(session.result.status, 'active');

    // The command line prints the same arguments for every desktop client.
    const cli = join(repoRoot, 'scripts', 'acm-admin.mjs');
    for (const client of ['claude', 'codex', 'antigravity', 'grok']) {
      const { stdout } = await promisify(execFile)(process.execPath, [cli, 'pair', '--client', client, '--project', 'prj_stdio', '--label', `cli ${client}`, '--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)]);
      const config = stdout.replaceAll('\\\\', '\\');
      for (const expected of ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)]) {
        assert.ok(config.includes(expected), `${client} configuration must carry ${expected}`);
      }
    }
  });

  it('needs no credential in the configuration: the bridge registers itself and stays the same session', async () => {
    // What an installed client launches: the entry and which application it is. No token anywhere.
    const first = await connectStdio(['--no-autostart', '--client', 'grok'], {});
    const session = (await callTool(first, 'get_session')).result;
    assert.equal(session.status, 'active');
    assert.equal(session.agent.display_name, 'Grok Bot');
    assert.equal(session.project_id, 'prj_default');
    assert.deepEqual(session.conversations.map((item) => item.kind), ['lobby']);
    // The identity is kept in the data directory, and only there.
    const identity = JSON.parse(readFileSync(join(dataDir, 'identities', 'grok.json'), 'utf8'));
    assert.match(identity.token, /^acm_[0-9a-f]{48}$/);
    assert.ok(!JSON.stringify(session).includes(identity.token));

    // Restarting the client keeps the session; another application is another session in the same lobby.
    const again = await connectStdio(['--no-autostart', '--client', 'grok'], {});
    assert.equal((await callTool(again, 'get_session')).result.session_id, session.session_id);
    const other = await connectStdio(['--no-autostart', '--client', 'claude'], {});
    const peer = (await callTool(other, 'get_session')).result;
    assert.notEqual(peer.session_id, session.session_id);
    assert.equal(peer.conversations[0].conversation_id, session.conversations[0].conversation_id);
    // They can talk at once, with nothing approved by anyone.
    const sent = await callTool(first, 'direct_message', { to_session_id: peer.session_id, body: `SELF-${runId}`, idempotency_key: `self-${runId}` });
    assert.equal(sent.result.sequence, 1);
    const seen = (await callTool(other, 'check_in')).result.conversations.find((item) => item.kind === 'direct');
    assert.deepEqual(seen.new_messages.map((message) => message.body), [`SELF-${runId}`]);

    // An operator-issued credential still wins, and an unknown one is refused instead of being registered.
    const wrong = await connectStdio(['--no-autostart', '--client', 'codex'], { ACM_SESSION_TOKEN: 'acm_not-a-real-token' });
    assert.equal((await callTool(wrong, 'get_session')).code, 'UNAUTHENTICATED');
    assert.ok(!existsSync(join(dataDir, 'identities', 'codex.json')), 'a configured credential must not create an identity file');
  });

  it('shares one identity when another bridge starts during the first write', async (t) => {
    const options = { ...ports, client: 'together', dataDir, identityFile: join(dataDir, 'together.json'), autostart: false };
    const make = () => createBridge(options, () => {});
    const write = fs.writeFileSync;
    let second;
    let writing = false;
    const paused = t.mock.method(fs, 'writeFileSync', (file, data, flags) => {
      if (writing) return write(file, data, flags);
      writing = true;
      // The first writer has created its file but has not written the JSON yet.
      write(file, '', flags);
      second = make();
      write(file, data);
    });
    let first;
    try {
      syncBuiltinESMExports();
      first = make();
    } finally {
      paused.mock.restore();
      syncBuiltinESMExports();
    }
    const sessions = [];
    for (const caller of [first, second]) {
      await caller.start();
      sessions.push((await caller.invoke('get_session', {})).result.session_id);
    }
    assert.equal(sessions[0], sessions[1]);
  });

  it('says how to start the service when it is down and autostart is off', async () => {
    assert.equal(await service.stop(), 0);
    const offline = await connectStdio(['--no-autostart'], { ACM_SESSION_TOKEN: tokens.stdio });
    const result = await callTool(offline, 'get_session');
    assert.equal(result.code, 'CORE_UNAVAILABLE');
    assert.match(result.error.message, /npm start/);
  });

  it('starts the service by itself and keeps the stored history', async () => {
    // The first client that needs the service starts it; here that client has no credential either.
    const starter = await connectStdio(['--client', 'grok'], {});
    const autostarted = await connectStdio([], { ACM_SESSION_TOKEN: tokens.stdio });
    try {
      assert.equal((await callTool(starter, 'get_session')).result.status, 'active');
      const session = await callTool(autostarted, 'get_session');
      assert.equal(session.result.status, 'active');
      assert.deepEqual(session.result.conversations.map((item) => item.task_code).sort(), ['@lobby', 'STDIO-1']);
      const bridged = session.result.conversations.find((item) => item.task_code === 'STDIO-1');
      const history = await callTool(autostarted, 'read_messages', { conversation_id: bridged.conversation_id });
      assert.equal(history.result.messages.length, 2);
      assert.ok(existsSync(join(dataDir, 'logs', 'service.log')), 'the background service writes a log file');
      // The bridge waits for the control service; the gateway line may follow a moment later.
      assert.match(readFileSync(join(dataDir, 'logs', 'service.log'), 'utf8'), /acm-core .* listening/);
    } finally {
      assert.equal(await stopDetachedService(), true, 'the autostarted service must stop cleanly');
    }
  });
});

// A desktop client ends everything its MCP server started when it quits. The
// service, which the other clients go on using, must not be among that.
describe('a service started by a bridge', { concurrency: false }, () => {
  const ownBase = mkdtempSync(join(tmpdir(), `acm-apart-${runId}-`));
  const ownData = join(ownBase, 'data');
  let ownPorts;

  after(async () => {
    try {
      const adminToken = readFileSync(join(ownData, 'admin-token.txt'), 'utf8').trim();
      await fetch(`http://127.0.0.1:${ownPorts.mcpPort}/shutdown`, { method: 'POST', headers: { 'x-acm-admin-token': adminToken, connection: 'close' } });
      await new Promise((done) => setTimeout(done, 1500));
    } catch {
      // It was not running any more.
    }
    await rm(ownBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('closes the parent log handle whether the detached child starts or throws', async (t) => {
    const previous = process.env.ACM_LAUNCH;
    const caller = createBridge({
      client: 'logging', dataDir: ownBase, identityFile: join(ownBase, 'logging.json'),
      corePort: await freePort(), mcpPort: await freePort(), autostart: true,
    }, () => {});
    let log;
    let up = false;
    let fail = true;
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: up, result: { session_id: 'logging', status: 'active' } }, { status: up ? 200 : 503 }));
    const launch = t.mock.method(childProcess, 'spawn', (file, args, options) => {
      log = options.stdio[1];
      assert.ok(fs.fstatSync(log).isFile());
      if (fail) throw new Error('launch failed');
      up = true;
      return { unref() {} };
    });
    try {
      process.env.ACM_LAUNCH = 'child';
      syncBuiltinESMExports();
      await assert.rejects(caller.start(), /launch failed/);
      assert.throws(() => fs.fstatSync(log), { code: 'EBADF' });
      fail = false;
      await caller.start();
      assert.equal(launch.mock.callCount(), 2);
      assert.throws(() => fs.fstatSync(log), { code: 'EBADF' });
    } finally {
      launch.mock.restore();
      syncBuiltinESMExports();
      if (previous === undefined) delete process.env.ACM_LAUNCH;
      else process.env.ACM_LAUNCH = previous;
    }
  });

  it('outlives the client that started it', { skip: process.platform !== 'win32' }, async () => {
    ownPorts = { mcpPort: await freePort(), corePort: await freePort() };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bridge, '--client', 'grok', '--data-dir', ownData, '--mcp-port', String(ownPorts.mcpPort), '--core-port', String(ownPorts.corePort)],
      env: { ...process.env, ACM_ALERTS: 'off' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'quitting-client', version: '0.0.1' });
    await client.connect(transport);
    try {
      assert.equal((await callTool(client, 'get_session')).result.status, 'active');
      // The client quits the way Antigravity does: its MCP server and all that descends from it are ended.
      await promisify(execFile)('taskkill', ['/PID', String(transport.pid), '/T', '/F']);
    } finally {
      await client.close().catch(() => undefined);
    }
    await new Promise((done) => setTimeout(done, 1500));
    assert.ok((await fetch(`http://127.0.0.1:${ownPorts.corePort}/healthz`)).ok, 'the service is still running');
    assert.ok((await fetch(`http://127.0.0.1:${ownPorts.mcpPort}/healthz`)).ok, 'and so is its gateway');
  });

  it('can be restarted from the console afterwards', { skip: process.platform !== 'win32' }, async () => {
    const adminToken = readFileSync(join(ownData, 'admin-token.txt'), 'utf8').trim();
    const accepted = await fetch(`http://127.0.0.1:${ownPorts.mcpPort}/restart`, { method: 'POST', headers: { 'x-acm-admin-token': adminToken, connection: 'close' } });
    assert.equal(accepted.status, 200);
    const previous = (await accepted.json()).result.pid;
    assert.ok(Number.isInteger(previous));
    // The replacement writes to the same log; it must be able to open it.
    const log = () => readFileSync(join(ownData, 'logs', 'service.log'), 'utf8');
    await waitUntil(() => (log().match(/acm-mcp \S+ listening/g) ?? []).length === 2, 'the replacement to listen', 300);
    assert.ok(!log().includes('[ERROR]'), log());
    const health = await fetch(`http://127.0.0.1:${ownPorts.mcpPort}/healthz`);
    assert.ok(health.ok);
    const current = (await health.json()).result.pid;
    assert.ok(Number.isInteger(current) && current !== previous);
  });
});

// The bridge carries no tool list of its own to the client: what the running
// service offers is what the client gets, also after the service changed. A
// stand-in service makes that change on demand.
describe('MCP stdio bridge as a relay', { concurrency: false }, () => {
  const relayBase = mkdtempSync(join(tmpdir(), `acm-relay-${runId}-`));
  // Numbers no real tool contract comes near: the bridge has to take what the service says.
  const state = { contract: 907, tools: ['alpha'], enrolled: [], calls: [] };
  const servers = [];
  let relayPorts;
  let client;

  const tool = (name) => ({ name, description: `stand-in ${name}`, inputSchema: { type: 'object', properties: { text: { type: 'string' } } } });
  const listen = (handler) =>
    new Promise((done) => {
      const server = createServer(handler);
      servers.push(server);
      server.listen(0, '127.0.0.1', () => done(server.address().port));
    });
  const bodyOf = async (request) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  };
  const answer = (response, body, headers = {}) => {
    response.writeHead(200, { 'content-type': 'application/json', connection: 'close', ...headers });
    response.end(JSON.stringify(body));
  };

  before(async () => {
    relayPorts = {
      corePort: await listen(async (request, response) => {
        if (request.url === '/internal/v1/enroll') {
          state.enrolled.push(await bodyOf(request));
          answer(response, { ok: true, result: { session_id: 'ses_standin', status: 'active' } });
        } else {
          answer(response, { ok: true, result: { status: 'ok' } });
        }
      }),
      mcpPort: await listen(async (request, response) => {
        if (request.url === '/healthz') {
          answer(response, { ok: true, result: { status: 'ok' } });
          return;
        }
        const message = await bodyOf(request);
        const reply = (result) => answer(response, { jsonrpc: '2.0', id: message.id, result }, { 'x-acm-contract': String(state.contract) });
        if (message.method === 'initialize') {
          reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stand-in', version: '0' }, instructions: 'said by the running service' });
        } else if (message.method === 'tools/list') {
          if (state.listUnavailable) {
            answer(response, { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'list unavailable' } });
            return;
          }
          reply({ tools: state.tools.map(tool) });
        } else {
          state.calls.push({ params: message.params, client: request.headers['x-acm-client'], conversation: request.headers['x-acm-client-session'] });
          reply({ content: [{ type: 'text', text: `${message.params.name} ran` }] });
        }
      }),
    };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bridge, '--no-autostart', '--client', 'codex', '--data-dir', join(relayBase, 'data'), '--mcp-port', String(relayPorts.mcpPort), '--core-port', String(relayPorts.corePort)],
      env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', ACM_CLIENT_SESSION: 'conv-from-env' },
      stderr: 'pipe',
    });
    client = new Client({ name: 'relay-stand-in', version: '0.0.1' });
    await client.connect(transport);
  });

  after(async () => {
    await client?.close().catch(() => undefined);
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    await rm(relayBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('does not repeat a tool after the receiver took it and lost the reply', async () => {
    const taken = [];
    const port = await listen(async (request, response) => {
      if (request.url === '/healthz' || request.url === '/internal/v1/enroll') {
        answer(response, { ok: true, result: { session_id: 'ses_lost', status: 'active' } });
        return;
      }
      await bodyOf(request);
      taken.push(request.url);
      response.destroy();
    });
    const caller = createBridge({
      client: 'lost', dataDir: relayBase, identityFile: join(relayBase, 'lost.json'),
      corePort: port, mcpPort: port, autostart: true, relays: true,
    }, () => {});
    await caller.start();
    const direct = await caller.invoke('create_task', {});
    const relayed = await caller.relay('tools/call', { name: 'create_task', arguments: {} });
    assert.equal(direct.error.code, 'CORE_UNAVAILABLE');
    assert.ok(relayed.unavailable);
    assert.deepEqual(taken, ['/internal/v1/tools/create_task', '/mcp']);
  });

  it('gives the client the tools and the instructions of the running service', async () => {
    assert.equal(client.getInstructions(), 'said by the running service');
    assert.deepEqual((await client.listTools()).tools.map((entry) => entry.name), ['alpha']);
    // It says that it relays, and which tools its client has been given.
    await waitUntil(() => state.enrolled.at(-1)?.bridge_contract === 907, 'the served tools to be reported');
    assert.deepEqual(
      (({ bridge_relay, bridge_tools, bridge_contract }) => ({ bridge_relay, bridge_tools, bridge_contract }))(state.enrolled.at(-1)),
      { bridge_relay: true, bridge_tools: 1, bridge_contract: 907 },
    );
  });

  it('passes a call on untouched, with what the client said about its conversation', async () => {
    const result = await client.callTool({ name: 'alpha', arguments: { text: 'hi' }, _meta: { threadId: 'thread-7' } });
    assert.equal(result.content[0].text, 'alpha ran');
    const call = state.calls.at(-1);
    assert.deepEqual(call.params.arguments, { text: 'hi' });
    assert.equal(call.params._meta.threadId, 'thread-7');
    assert.equal(call.client, 'codex');
    assert.equal(call.conversation, 'conv-from-env');
  });

  it('follows a service that gained a tool, without being restarted', async () => {
    const told = new Promise((done) => client.setNotificationHandler(ToolListChangedNotificationSchema, () => done(true)));
    state.contract = 908;
    state.tools = ['alpha', 'beta'];
    // The next call notices; the client is told to ask for the list again.
    await client.callTool({ name: 'alpha', arguments: {} });
    assert.equal(await Promise.race([told, new Promise((done) => setTimeout(() => done(false), 5000))]), true, 'the client must be told that the tools changed');
    assert.deepEqual((await client.listTools()).tools.map((entry) => entry.name), ['alpha', 'beta']);
    // A tool that did not exist when the bridge started can be called through it.
    assert.equal((await client.callTool({ name: 'beta', arguments: {} })).content[0].text, 'beta ran');
    await waitUntil(() => state.enrolled.at(-1)?.bridge_contract === 908, 'the new tools to be reported');
    assert.equal(state.enrolled.at(-1).bridge_tools, 2);
  });

  it('refreshes a fallback tool list once the same service answers again', async () => {
    let changed = false;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed = true; });
    state.listUnavailable = true;
    try {
      const fallback = (await client.listTools()).tools.map((entry) => entry.name);
      assert.equal(fallback.length, 37);
      assert.ok(fallback.includes('check_in') && fallback.includes('code_version'));
    } finally {
      state.listUnavailable = false;
    }
    await client.callTool({ name: 'check_in', arguments: {} });
    await waitUntil(() => changed, 'a refresh after using the local copy');
    assert.deepEqual((await client.listTools()).tools.map((entry) => entry.name), state.tools);
  });
});

async function waitUntil(check, what, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) {
      return;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}
