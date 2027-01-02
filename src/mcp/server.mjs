#!/usr/bin/env node
// acm-mcp: the normal service entry. Starts the C++ control service (acm-core)
// as a child process and exposes it to agents as one MCP Streamable HTTP
// endpoint built on the official MCP SDK. This process holds no state and
// makes no rule decisions: it forwards the caller's credential and arguments
// to the control service and relays the answer. The control service also
// serves the operator console and its API on its own port.
//
//   node src/mcp/server.mjs [--data-dir DIR] [--mcp-port 8765] [--core-port 8766] [--core-exe PATH] [--ui-dir DIR]
import './loopback.mjs';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { HOST, VERSION, buildMcpServer, conversationOf, createCoreClient } from './mcp-server.mjs';
import { TOOL_CONTRACT } from './tools.mjs';
import { resolveDataDir } from './paths.mjs';
import { ngrokComponent, startRemoteAccess } from './remote.mjs';
import { startAlerts } from './alerts.mjs';
import { dataDirOf, startCockpitLink } from './cockpit.mjs';
import { instanceCleaner } from './instance-clean.mjs';
import { startColab } from './colab.mjs';
import { driveUsable, thunderSetup, SetupError } from './thunder-setup.mjs';
import { codeVersions, LedgerError } from './code-versions.mjs';
import { githubToken, TokenError } from './github-token.mjs';
import { startExec } from './exec.mjs';
import { startPlaces } from './places.mjs';
import { startPatrol } from './place-patrol.mjs';
import { startCloud } from './place-cloud.mjs';
import { sumOf } from './place-disk.mjs';
import { placeConsole } from './place-console.mjs';
import { startLedger } from './place-ledger.mjs';
import { startConfig } from './place-config.mjs';
import { startReleases } from './place-release.mjs';
import { runCore, startSurvey } from './place-survey.mjs';
import { startFollow } from './place-follow.mjs';
import { startPrograms, watchPrograms } from './programs.mjs';
import { startOld } from './old.mjs';
import { startHpc } from './hpc.mjs';
import { startB2 } from './b2.mjs';
import { startStorage } from './storage.mjs';
import { startThunder } from './thunder.mjs';
import { stopProcess } from './stop-process.mjs';
import { companionsState, startCompanions } from './companions.mjs';
import { startDiscovery } from './discover.mjs';
import { startDispatcher } from './dispatch.mjs';
import { turnLog } from './log-file.mjs';
import { noPace, startPace } from './pace.mjs';
import { startWakeDispatcher } from './wake.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function parseOptions(argv) {
  const options = {
    dataDir: undefined,
    mcpPort: 8765,
    corePort: 8766,
    coreExe: process.env.ACM_CORE_EXE ?? join(repoRoot, 'build', 'windows-dev', 'RelWithDebInfo', 'acm-core.exe'),
    // A console built elsewhere (for example to try it beside the running service) is served with ACM_UI_DIR.
    uiDir: process.env.ACM_UI_DIR ?? join(repoRoot, 'ui', 'dist'),
  };
  const names = { '--data-dir': 'dataDir', '--mcp-port': 'mcpPort', '--core-port': 'corePort', '--core-exe': 'coreExe', '--ui-dir': 'uiDir' };
  for (let index = 0; index < argv.length; index += 2) {
    const key = names[argv[index]];
    const value = argv[index + 1];
    if (key === undefined || value === undefined) {
      throw new Error(`unknown or incomplete option ${argv[index]}`);
    }
    options[key] = key.endsWith('Port') ? Number.parseInt(value, 10) : resolve(value);
  }
  // Without --data-dir the installation's own folder in the home directory is used.
  options.dataDir ??= resolveDataDir();
  for (const key of ['mcpPort', 'corePort']) {
    if (!Number.isInteger(options[key]) || options[key] < 1 || options[key] > 65535) {
      throw new Error(`${key} must be a TCP port number`);
    }
  }
  return options;
}

// --takeover: this process replaces a running one (see restart below) and
// first waits for it to release the ports.
const launchArgs = process.argv.slice(2).filter((value) => value !== '--takeover');
const takeover = launchArgs.length !== process.argv.length - 2;
const options = parseOptions(launchArgs);
const coreUrl = `http://${HOST}:${options.corePort}`;
// Colab on this computer, for the sessions: started once the control service answers.
let colab;
let thunder;
// The supercomputer's queues, files and billing, through the operator's own login.
let hpc;
// compute_exec: run code and jobs on any of them, recorded against the code ledger.
let exec;
let storage;
// The register of working folders, and what removes them.
let places;
// What the sessions' programs take of this computer.
let programs;
let patrol;
let releases;
let cloudPlaces;
let placesForConsole;
let old;
const placesOff = { status: 503, ok: false, error: { code: 'PLACES_UNAVAILABLE', message: 'the register of working folders is still starting', details: {} } };
const execOff = { status: 503, ok: false, error: { code: 'EXEC_UNAVAILABLE', message: 'compute_exec is not served by this service (Colab, Thunder and the supercomputer are off, or the service is still starting)', details: {} } };
const colabOff = { status: 503, ok: false, error: { code: 'COLAB_UNAVAILABLE', message: 'Colab is not served by this service (ACM_COLAB is off, or the service is still starting)', details: {} } };
const thunderOff = { status: 503, ok: false, error: { code: 'THUNDER_UNAVAILABLE', message: 'Thunder is not served by this service (ACM_THUNDER is off, or the service is still starting)', details: {} } };
const hpcOff = { status: 503, ok: false, error: { code: 'HPC_UNAVAILABLE', message: 'The supercomputer is not served by this service (ACM_HPC is off, or the service is still starting)', details: {} } };
// Code sources and their version ledger, kept here (records in the data folder, mirrors of the repositories).
let code;
const codeTool = async (token, args, origin) => {
  // Who records: the control service says (an active session, and its window).
  const who = await callCore(token, 'get_session', {}, origin);
  if (!who.ok) {
    return who;
  }
  if (who.result?.status !== 'active') {
    return { status: 403, ok: false, error: { code: 'NOT_ACTIVE', message: 'this session is not active', details: {} } };
  }
  try {
    const result = await code.call({ window: who.result.window?.name ?? who.result.label, session_id: who.result.session_id }, args);
    return { status: 200, ok: true, result };
  } catch (error) {
    if (error instanceof LedgerError) {
      return { status: error.status, ok: false, error: { code: error.code, message: error.message, details: error.details } };
    }
    return { status: 500, ok: false, error: { code: 'INTERNAL', message: String(error.message).slice(0, 200), details: {} } };
  }
};
const callCore = createCoreClient(coreUrl, {
  // Whoever asks what runs is about to start something: what the computer has left belongs to it.
  more: (tool, result) => (tool === 'running_load' && programs?.brief() !== undefined ? { ...result, computer: programs.brief() } : result),
  gateway: async (token, tool, args, origin) => {
    if (tool === 'code_version') {
      return codeTool(token, args, origin);
    }
    if (tool === 'place') {
      return places === undefined ? placesOff : places.handle(token, tool, args, origin);
    }
    let note;
    if (cloudPlaces !== undefined && ['compute_exec', 'b2_call', 'hpc_call', 'colab_call'].includes(tool)) {
      const against = await cloudPlaces.before(tool, args, { client: origin?.client, session: origin?.clientSession }).catch(() => undefined);
      note = against?.note;
      if (against !== undefined && note === undefined) return { status: 409, ok: false, error: { ...against, details: {} } };
    }
    const answer = await carriedOut(token, tool, args, origin);
    return note === undefined || answer?.ok !== true || answer.result === null || typeof answer.result !== 'object' ? answer : { ...answer, result: { ...answer.result, path_note: note } };
  },
});
function carriedOut(token, tool, args, origin) {
  if (tool === 'compute_exec') {
    return exec === undefined ? execOff : exec.handle(token, tool, args, origin);
  }
  if (tool === 'b2_call') {
    return b2.handle(token, tool, args, origin);
  }
  if (tool === 'hpc_call') {
    return hpc === undefined ? hpcOff : hpc.handle(token, tool, args, origin);
  }
  if (tool.startsWith('thunder_')) {
    return thunder === undefined ? thunderOff : thunder.handle(token, tool, args, origin);
  }
  return colab === undefined ? colabOff : colab.handle(token, tool, args, origin);
}
const consoleBuilt = existsSync(join(options.uiDir, 'index.html'));

function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? undefined : JSON.parse(text);
}

function rpcError(code, message) {
  return { jsonrpc: '2.0', error: { code, message }, id: null };
}

async function handleMcp(request, response) {
  if (request.method !== 'POST') {
    // Stateless mode: no server-initiated stream and no session to delete.
    sendJson(response, 405, rpcError(-32000, 'Method not allowed; this endpoint accepts POST only'), { allow: 'POST' });
    return;
  }
  const header = request.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (token === '') {
    sendJson(response, 401, rpcError(-32001, 'A session credential is required: Authorization: Bearer <token>'), {
      'www-authenticate': 'Bearer realm="agent-conversation-mcp"',
    });
    return;
  }
  // A stdio bridge that relays here says which application it serves and, when its
  // client told it, which conversation; both only label the caller's own windows.
  const said = (name) => {
    const value = request.headers[name];
    return typeof value === 'string' && value !== '' ? value.slice(0, 250) : undefined;
  };
  const client = /^[a-z0-9-]{1,32}$/.test(said('x-acm-client') ?? '') ? said('x-acm-client') : undefined;
  const hint = said('x-acm-client-session');
  const origin = (meta) => ({ client, clientSession: conversationOf(meta, hint) });
  // Reject unknown and revoked credentials at the door, before any MCP exchange.
  const session = await callCore(token, 'get_session', {}, origin(undefined));
  if (!session.ok && (session.status === 401 || session.status === 503)) {
    sendJson(response, session.status, rpcError(-32001, `${session.error.code}: ${session.error.message}`));
    return;
  }
  let body;
  try {
    body = await readJsonBody(request);
  } catch {
    sendJson(response, 400, rpcError(-32700, 'Parse error'));
    return;
  }
  // A fresh MCP server per request keeps the endpoint stateless; the credential is the only context.
  const server = buildMcpServer((tool, args, meta) => callCore(token, tool, args, origin(meta)));
  // Lets a relaying bridge notice that the tools changed since its client last listed them.
  response.setHeader('x-acm-contract', String(TOOL_CONTRACT));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, body);
}

// ---- lifecycle -------------------------------------------------------------

if (!existsSync(options.coreExe)) {
  console.error(`[ERROR] control service binary not found: ${options.coreExe}. Build it with: cmake --build --preset windows-dev`);
  process.exit(1);
}
mkdirSync(options.dataDir, { recursive: true });

if (takeover) {
  // Both ports must be quiet before the control service and this gateway can bind them.
  const quiet = async (url) => {
    try {
      await fetch(url);
      return false;
    } catch {
      return true;
    }
  };
  let released = false;
  for (let attempt = 0; attempt < 150 && !released; attempt += 1) {
    released = (await quiet(`${coreUrl}/healthz`)) && (await quiet(`http://${HOST}:${options.mcpPort}/healthz`));
    if (!released) {
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  if (!released) {
    console.error('[ERROR] the previous service did not stop within 15 seconds; not starting a second one');
    process.exit(1);
  }
}

let stopping = false;
let stopWake = () => undefined;
let stopDispatch = () => undefined;
let pace = noPace;
let stopDiscovery = () => undefined;
let stopAlerts = () => undefined;
let stopCockpit = () => undefined;
// The operator's "clear old instances": see instance-clean.mjs.
const runningNow = async () => {
  const envelope = await fetch(`${coreUrl}/api/v1/running`, { headers: { 'x-acm-admin-token': adminToken() }, signal: AbortSignal.timeout(15_000) }).then((answer) => answer.json());
  if (!envelope.ok) throw new Error(envelope.error.message);
  return envelope.result;
};
const oldInstances = instanceCleaner({
  dataDir: () => dataDirOf(process.env),
  accounts: () => stopCockpit.folders?.() ?? [],
  running: async () => new Set((await runningNow()).processes.filter((one) => one.app === 'codex' && one.pool !== null).map((one) => one.pool)),
  // Used first before: so is the one that takes its place, unless the operator said something of that one.
  inherit: async (entry) => {
    const pools = (await runningNow()).load.applications.find((one) => one.app === 'codex')?.pools ?? [];
    const priority = pools.find((one) => one.pool === entry.pool)?.priority;
    if (priority !== 'first' || pools.find((one) => one.pool === entry.into.pool)?.priority !== undefined) return;
    await fetch(`${coreUrl}/api/v1/running/pools`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() }, body: JSON.stringify({ app: 'codex', pool: entry.into.pool, priority }), signal: AbortSignal.timeout(10_000) });
  },
  backups: join(options.dataDir, 'backups'),
  say: (line) => console.log(line),
});
// The Thunder Compute setup the operator enters in the console (nothing runs until asked).
const thunderSetupLayer = thunderSetup({ dataDir: options.dataDir });
// Backblaze B2, where uploads go first: its key is entered at the console and kept encrypted here.
const b2 = startB2({
  dataDir: options.dataDir,
  callCore,
  rcloneExe: async () => (await thunderSetupLayer.state().catch(() => ({}))).tools?.rclone?.path ?? process.env.ACM_RCLONE,
  say: (line) => console.log(`[OK] ${line}`),
});
// One GitHub token for every source: mirrors here use it, the exec layer hands it to VMs.
const github = githubToken({ dataDir: options.dataDir, sources: () => (code === undefined ? [] : code.sources().sources.filter((source) => !source.removed_at)) });
code = codeVersions({ dataDir: options.dataDir, gitEnv: () => github.gitEnv() });
let stopRemote = async () => undefined;
const coreArgs = [
  '--data-dir', options.dataDir, '--host', HOST, '--port', String(options.corePort),
  // Shown by the console in ready-to-paste client configuration.
  '--mcp-url', `http://${HOST}:${options.mcpPort}/mcp`,
  '--mcp-port', String(options.mcpPort),
  '--stdio-entry', join(repoRoot, 'src', 'mcp', 'stdio.mjs'),
  '--node-path', process.execPath,
];
if (consoleBuilt) {
  coreArgs.push('--ui-dir', options.uiDir);
}
// Several clients may start the service in the same instant. The gateway port
// decides which start is the one: it is bound before anything else happens, and
// a start that finds it taken ends quietly without touching the running
// service. Only then is the control service started. `ready` turns true once it
// answers; until then the gateway says so instead of serving.
let core;
let ready = false;
function startCore() {
  core = spawn(options.coreExe, coreArgs, { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  core.on('exit', (code) => {
    if (!stopping) {
      console.error(`[ERROR] control service exited unexpectedly with code ${code}; is port ${options.corePort} already in use?`);
      process.exit(1);
    }
  });
}

async function waitForCore() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${coreUrl}/healthz`);
      if (response.ok) {
        return (await response.json()).result;
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`control service did not become healthy on ${coreUrl}`);
}

const adminToken = () => readFileSync(join(options.dataDir, 'admin-token.txt'), 'utf8').trim();

const http = createServer((request, response) => {
  const path = new URL(request.url ?? '/', `http://${HOST}`).pathname;
  const fail = (error) => {
    console.error(`[ERROR] ${request.method} ${path}: ${error.stack ?? error}`);
    if (!response.headersSent) {
      sendJson(response, 500, rpcError(-32603, 'Internal error'));
    }
  };
  if (!ready) {
    sendJson(response, 503, { ok: false, error: { code: 'STARTING', message: 'the service is starting', details: {} } });
  } else if (path === '/mcp') {
    handleMcp(request, response).catch(fail);
  } else if (path === '/healthz' && request.method === 'GET') {
    sendJson(response, 200, { ok: true, result: { status: 'ok', version: VERSION, core: coreUrl, pid: process.pid } });
  } else if ((path === '/restart' || path.startsWith('/connectors/') || path.startsWith('/code/')) && request.method === 'OPTIONS') {
    // The console is served by the control service on another port, so its buttons
    // reach these endpoints across origins. Only that origin is let in.
    response.writeHead(204, consoleCors);
    response.end();
  } else if (path === '/restart' && request.method === 'POST') {
    void operator(request).then((yes) => {
      if (!yes) {
        sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
        return;
      }
      sendJson(response, 200, { ok: true, result: { restarting: true, pid: process.pid } }, consoleCors);
      restart().catch(fail);
    });
  } else if (path.startsWith('/internal/v1/gateway/') && request.method === 'POST') {
    // A tool that is carried out here rather than in the store, asked by a bridge that
    // talks to the control service directly. The credential is the session's own.
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const said = (name) => (typeof request.headers[name] === 'string' && request.headers[name] !== '' ? request.headers[name].slice(0, 250) : undefined);
    readJsonBody(request)
      .then((args) => callCore(token, decodeURIComponent(path.slice('/internal/v1/gateway/'.length)), args ?? {}, { client: /^[a-z0-9-]{1,32}$/.test(said('x-acm-client') ?? '') ? said('x-acm-client') : undefined, clientSession: said('x-acm-client-session') }))
      .then((envelope) => {
        const { status, ...body } = envelope;
        sendJson(response, status ?? (body.ok ? 200 : 400), body);
      })
      .catch(fail);
  } else if (/^\/connectors\/colab-playground\/jobs\/[A-Za-z0-9_]{1,40}\/stop$/.test(path) && request.method === 'POST') {
    // The operator ends a grab or a keep-alive from the console.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        if (colab === undefined) {
          sendJson(response, 503, { ok: false, error: colabOff.error }, consoleCors);
          return;
        }
        try {
          const result = colab.stopJob(path.split('/')[4]);
          // The control service is told before the answer, so that the page that asks next sees it ended.
          await Promise.race([colab.told(), new Promise((done) => setTimeout(done, 4000))]);
          sendJson(response, 200, { ok: true, result }, consoleCors);
        } catch (error) {
          sendJson(response, error.status ?? 500, { ok: false, error: { code: error.code ?? 'INTERNAL', message: String(error.message).slice(0, 200) } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (path === '/connectors/accounts/old' && (request.method === 'GET' || request.method === 'POST')) {
    // Instances of Cockpit Tools another one has replaced: what they hold, and clearing them away for good.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        try {
          if (request.method === 'GET') {
            sendJson(response, 200, { ok: true, result: { instances: await oldInstances.list() } }, consoleCors);
            return;
          }
          const body = (await readJsonBody(request)) ?? {};
          if (!Array.isArray(body.pools) || body.pools.length === 0 || body.pools.length > 24 || !body.pools.every((one) => typeof one === 'string') || typeof body.keep_sessions !== 'boolean') {
            sendJson(response, 400, { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'give pools (names) and keep_sessions (true or false)' } }, consoleCors);
            return;
          }
          const result = await oldInstances.clean([...new Set(body.pools)], { keepSessions: body.keep_sessions });
          // Told to the control service at once, so that the page shows them gone.
          await Promise.race([stopCockpit.tellNow?.(), new Promise((done) => setTimeout(done, 15_000))]);
          sendJson(response, 200, { ok: true, result }, consoleCors);
        } catch (error) {
          sendJson(response, error.status ?? 500, { ok: false, error: { code: error.code ?? 'INTERNAL', message: String(error.message).slice(0, 200) } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (path === '/connectors/accounts/refresh' && request.method === 'POST') {
    // The operator's "refresh and check": Cockpit Tools reads every account's quota anew now,
    // the control service is told at once, and the console hears how each account came out.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        if (typeof stopCockpit.refreshNow !== 'function') {
          sendJson(response, 503, { ok: false, error: { code: 'COCKPIT_OFF', message: 'Cockpit Tools is not followed by this service' } }, consoleCors);
          return;
        }
        try {
          const result = await stopCockpit.refreshNow();
          sendJson(response, 200, { ok: true, result: result ?? { checked: [], folders: 0 } }, consoleCors);
        } catch (error) {
          sendJson(response, 502, { ok: false, error: { code: 'COCKPIT_FAILED', message: String(error.message).slice(0, 200) } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (/^\/connectors\/processes\/\d{1,10}\/stop$/.test(path) && request.method === 'POST') {
    // The operator ends a command-line task or terminal of an AI application, with what it started.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        try {
          const body = (await readJsonBody(request)) ?? {};
          const result = await stopProcess({ coreUrl, adminToken, pid: Number(path.split('/')[3]), startedAt: typeof body.started_at === 'string' ? body.started_at : null });
          console.log(`[OK] process ${result.pid} (${result.app} ${result.role}${result.pool ? ` under ${result.pool}` : ''}) ended by the operator`);
          sendJson(response, 200, { ok: true, result }, consoleCors);
        } catch (error) {
          sendJson(response, error.status ?? 500, { ok: false, error: { code: error.code ?? 'INTERNAL', message: String(error.message).slice(0, 200) } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (path === '/connectors/companions' && request.method === 'GET') {
    // Which of the programs beside the service are installed and run: the console offers
    // to start with the service only those that are there.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        sendJson(response, 200, { ok: true, result: await companionsState({ dataDir: options.dataDir }) }, consoleCors);
      })
      .catch(fail);
  } else if (path.startsWith('/connectors/thunder/setup') && (request.method === 'GET' || request.method === 'POST')) {
    // What the operator enters once for Thunder Compute: the API token and the Google Drive
    // credential, kept in <dataDir>/thunder. Answers carry states and names, never the secrets.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        const action = `${request.method} ${path.slice('/connectors/thunder/setup'.length) || '/'}`;
        const actions = {
          'GET /': () => thunderSetupLayer.state(),
          'POST /check': () => thunderSetupLayer.check(),
          'POST /token': (body) => thunderSetupLayer.saveToken(body.token),
          'POST /token/remove': () => thunderSetupLayer.removeToken(),
          'POST /drive': (body) => thunderSetupLayer.saveDrive(body.text),
          'POST /drive/remove': () => thunderSetupLayer.removeDrive(),
          'POST /drive/authorise': () => thunderSetupLayer.authorise(),
          'POST /drive/authorise/cancel': () => thunderSetupLayer.cancelAuthorise(),
        };
        if (actions[action] === undefined) {
          sendJson(response, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'no such endpoint' } }, consoleCors);
          return;
        }
        try {
          const body = request.method === 'POST' ? ((await readJsonBody(request)) ?? {}) : {};
          sendJson(response, 200, { ok: true, result: await actions[action](body) }, consoleCors);
        } catch (error) {
          const known = error instanceof SetupError;
          sendJson(response, known ? error.status : 500, { ok: false, error: { code: known ? error.code : 'INTERNAL', message: known ? error.message : 'the Thunder setup could not be read or written' } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (/^\/connectors\/storage(\/|$)/.test(path) && (request.method === 'GET' || request.method === 'POST')) {
    // Where data is kept: the bucket, Drive and the supercomputer's disks, with their limits.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        const action = `${request.method} ${path.replace(/^\/connectors\/storage/, '') || '/'}`;
        if (storage === undefined || !['GET /', 'POST /refresh'].includes(action)) {
          sendJson(response, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'no such endpoint' } }, consoleCors);
          return;
        }
        try {
          sendJson(response, 200, { ok: true, result: await storage.view({ fresh: action === 'POST /refresh' }) }, consoleCors);
        } catch (error) {
          sendJson(response, error.status ?? 500, { ok: false, error: { code: error.code ?? 'INTERNAL', message: String(error.message).slice(0, 300) } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (/^\/connectors\/places(\/|$)/.test(path) && (request.method === 'GET' || request.method === 'POST')) {
    // The register of working folders: what each project holds, what waits for the operator, the rules.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        if (placesForConsole === undefined) {
          sendJson(response, 503, { ok: false, error: placesOff.error }, consoleCors);
          return;
        }
        try {
          const query = Object.fromEntries(new URL(request.url ?? '/', `http://${HOST}`).searchParams);
          const body = request.method === 'POST' ? ((await readJsonBody(request)) ?? {}) : {};
          sendJson(response, 200, { ok: true, result: await placesForConsole.handle({ method: request.method, path, query, body }) }, consoleCors);
        } catch (error) {
          sendJson(response, error.status ?? 500, { ok: false, error: { code: error.code ?? 'INTERNAL', message: String(error.message).slice(0, 300), details: error.details ?? {} } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (/^\/connectors\/b2(\/|$)/.test(path) && (request.method === 'GET' || request.method === 'POST')) {
    // Backblaze B2: the key goes in once and never comes out; answers carry states and names.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        try {
          const body = request.method === 'POST' ? ((await readJsonBody(request)) ?? {}) : {};
          sendJson(response, 200, { ok: true, result: await b2.console({ method: request.method, path, body }) }, consoleCors);
        } catch (error) {
          sendJson(response, error.status ?? 500, { ok: false, error: { code: error.code ?? 'INTERNAL', message: String(error.message).slice(0, 300), details: error.details ?? {} } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (/^\/connectors\/(thunder|hpc)(\/|$)/.test(path) && request.method !== 'OPTIONS') {
    const [provider, off] = path.startsWith('/connectors/hpc') ? [hpc, hpcOff] : [thunder, thunderOff];
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        if (provider === undefined) {
          sendJson(response, 503, { ok: false, error: off.error }, consoleCors);
          return;
        }
        try {
          const result = await provider.console({ method: request.method, path, body: await readJsonBody(request) });
          sendJson(response, result.status ?? 200, result.body?.ok === false ? result.body : { ok: true, result: result.body }, consoleCors);
        } catch (error) {
          sendJson(response, error.status ?? 500, { ok: false, error: { code: error.code ?? 'INTERNAL', message: String(error.message).slice(0, 200) } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (/^\/connectors\/colab-official(\/check)?$/.test(path) && (request.method === 'GET' || request.method === 'POST')) {
    // The way to a Colab runtime: Google's own service, Colab Playground, or both.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        if (colab === undefined) {
          sendJson(response, 503, { ok: false, error: colabOff.error }, consoleCors);
          return;
        }
        try {
          if (request.method === 'POST') {
            if (path.endsWith('/check')) await colab.official.check();
            else await colab.official.set((await readJsonBody(request)) ?? {});
          }
          sendJson(response, 200, { ok: true, result: colab.official.view() }, consoleCors);
        } catch (error) {
          sendJson(response, error.status ?? 500, { ok: false, error: { code: error.code ?? 'INTERNAL', message: String(error.message).slice(0, 200) } }, consoleCors);
        }
      })
      .catch(fail);
  } else if ((path === '/connectors/colab-playground' && request.method === 'GET') || (path === '/connectors/colab-playground/open' && request.method === 'POST')) {
    // A desktop app beside this service, shown and opened from the console. The connector
    // is a module of its own (connectors/colab-playground) that knows nothing of this
    // service; it is loaded when asked for, and the console does without it when it is absent.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        try {
          const connector = await import(request.method === 'GET' ? '../../connectors/colab-playground/locate.mjs' : '../../connectors/colab-playground/open.mjs');
          sendJson(response, 200, { ok: true, result: await (request.method === 'GET' ? connector.probe() : connector.open()) }, consoleCors);
        } catch (error) {
          sendJson(response, 501, { ok: false, error: { code: 'CONNECTOR_UNAVAILABLE', message: String(error.message ?? error).slice(0, 200) } }, consoleCors);
        }
      })
      .catch(fail);
  } else if ((path === '/code/versions' && request.method === 'GET') || ((path.startsWith('/code/sources') || path.startsWith('/code/token')) && (request.method === 'GET' || request.method === 'POST'))) {
    // Code sources and their version ledger for the console: GET /code/versions (summary, or
    // ?action=list|get|cleanup with filters), GET /code/sources, POST /code/sources {name, url,
    // ref?, note?}, POST /code/sources/configure {name, url?, ref?, note?, required?, scopes?,
    // stale_days?, clean_over_gb?}, POST /code/sources/remove {name}. Each change is traced.
    // The shared GitHub token: GET /code/token (state only), POST /code/token {token},
    // POST /code/token/check, POST /code/token/remove. The token itself is never sent back.
    void operator(request)
      .then(async (yes) => {
        if (!yes) {
          sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'sign in first' } }, consoleCors);
          return;
        }
        try {
          const query = Object.fromEntries(new URL(request.url ?? '/', `http://${HOST}`).searchParams);
          let result;
          if (path === '/code/versions') {
            result = ['list', 'get', 'cleanup'].includes(query.action) ? await code.call({}, query) : { ...(await code.summary(query)), github_token: github.state() };
          } else if (request.method === 'GET' && path === '/code/token') {
            result = github.state();
          } else if (request.method === 'POST' && path === '/code/token') {
            result = await github.save(((await readJsonBody(request)) ?? {}).token);
          } else if (request.method === 'POST' && path === '/code/token/check') {
            await github.check();
            result = github.state();
          } else if (request.method === 'POST' && path === '/code/token/remove') {
            result = github.remove();
          } else if (request.method === 'GET' && path === '/code/sources') {
            result = code.sources();
          } else if (request.method === 'POST' && path === '/code/sources') {
            result = await code.addSource({ window: 'operator' }, (await readJsonBody(request)) ?? {});
          } else if (request.method === 'POST' && path === '/code/sources/remove') {
            result = await code.removeSource(((await readJsonBody(request)) ?? {}).name, { window: 'operator' });
          } else if (request.method === 'POST' && path === '/code/sources/configure') {
            const body = (await readJsonBody(request)) ?? {};
            result = await code.configure(body.name, body, { window: 'operator' });
          } else {
            sendJson(response, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'no such action' } }, consoleCors);
            return;
          }
          sendJson(response, 200, { ok: true, result }, consoleCors);
        } catch (error) {
          const known = error instanceof LedgerError || error instanceof TokenError;
          sendJson(response, known ? error.status : 500, { ok: false, error: { code: known ? error.code : 'INTERNAL', message: String(error.message).slice(0, 200) } }, consoleCors);
        }
      })
      .catch(fail);
  } else if (path === '/shutdown' && request.method === 'POST') {
    if (request.headers['x-acm-admin-token'] !== adminToken()) {
      sendJson(response, 401, { ok: false, error: { code: 'ADMIN_REQUIRED', message: 'operator credential required' } });
      return;
    }
    sendJson(response, 200, { ok: true, result: { stopping: true } });
    stop(0).catch(fail);
  } else {
    sendJson(response, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'no such endpoint' } });
  }
});

const consoleCors = {
  'access-control-allow-origin': coreUrl,
  'access-control-allow-methods': 'GET, POST, PUT, DELETE',
  'access-control-allow-headers': 'x-acm-admin-token, content-type',
  vary: 'origin',
};

/** Whether a request carries the installation's credential, or a login of the operator's account (the control service knows those). */
function operator(request) {
  const presented = request.headers['x-acm-admin-token'];
  if (presented === adminToken()) {
    return Promise.resolve(true);
  }
  return typeof presented === 'string' && presented.startsWith('acmlogin_')
    ? fetch(`${coreUrl}/api/v1/session`, { headers: { 'x-acm-admin-token': presented } }).then((answer) => answer.ok, () => false)
    : Promise.resolve(false);
}

/**
 * Start a replacement with the same arguments, then stop. The replacement
 * waits for this process to release the ports; the store is untouched, so
 * sessions, conversations and history are the same afterwards.
 */
async function restart() {
  const logDir = join(options.dataDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const log = openSync(turnLog(join(logDir, 'service.log')), 'a');
  spawn(process.execPath, [fileURLToPath(import.meta.url), ...launchArgs, '--takeover'], { detached: true, stdio: ['ignore', log, log], windowsHide: true }).unref();
  console.log('[OK] acm-mcp restarting');
  await stop(0);
}

/** Stop accepting requests, ask the control service to stop, then exit. */
async function stop(exitCode) {
  if (stopping) {
    return;
  }
  stopping = true;
  stopWake();
  // Before the control service goes: turns started from here are reported as cut short.
  await stopDispatch();
  await patrol?.stop();
  // What was asked of a store already is written down; the rest goes on after the next start.
  await Promise.race([releases?.stop(), new Promise((done) => { setTimeout(done, 10_000).unref(); })]);
  programs?.stop();
  pace.stop();
  stopDiscovery();
  stopAlerts();
  stopCockpit();
  thunderSetupLayer.stop();
  await colab?.stop().catch(() => undefined);
  await exec?.stop().catch(() => undefined);
  await thunder?.stop().catch(() => undefined);
  await hpc?.stop().catch(() => undefined);
  b2.stop();
  await stopRemote();
  http.close();
  http.closeAllConnections();
  if (core === undefined) {
    // Stopped before the control service was started: there is nothing else to end.
    process.exit(exitCode);
  }
  const exited = new Promise((done) => core.once('exit', done));
  try {
    await fetch(`${coreUrl}/internal/v1/shutdown`, { method: 'POST', headers: { 'x-acm-admin-token': adminToken() } });
  } catch {
    core.kill();
  }
  await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
  if (core.exitCode === null) {
    core.kill();
  }
  console.log('[OK] acm-mcp stopped');
  process.exit(exitCode);
}

// A pipe or connection whose other end went away is no reason to end the service; anything else still is.
process.on('uncaughtException', (error) => {
  if (['EOF', 'EPIPE', 'ECONNRESET'].includes(error?.code) && ['write', 'read'].includes(error?.syscall)) {
    console.error(`[WARN] a ${error.syscall} met a closed end and nothing took the error: ${error.stack}`);
    return;
  }
  console.error(error);
  process.exit(1);
});
process.on('SIGINT', () => void stop(0));
process.on('SIGTERM', () => void stop(0));

try {
  await new Promise((bound, refused) => {
    http.once('error', refused);
    http.listen(options.mcpPort, HOST, bound);
  }).catch((error) => {
    if (error.code === 'EADDRINUSE') {
      // Someone else was first. That is the service; this start has nothing to do.
      console.log(`[OK] a service already runs on ${HOST}:${options.mcpPort}; this start is not needed`);
      process.exit(0);
    }
    console.error(`[ERROR] cannot listen on ${HOST}:${options.mcpPort}: ${error.message}`);
    process.exit(1);
  });
  http.on('error', (error) => console.error(`[ERROR] gateway: ${error.message}`));
  startCore();
  const health = await waitForCore();
  ready = true;
  console.log(`[OK] acm-mcp ${VERSION} listening on http://${HOST}:${options.mcpPort}/mcp (core ${coreUrl}, schema ${health.schema_version}, data ${options.dataDir})`);
  console.log(consoleBuilt
    ? `[OK] operator console: ${coreUrl}/  (open it signed in with: npm run console)`
    : '[WARN] operator console is not built; run: npm run build:ui');
  // Outgoing wake signals for sessions that have to be told from outside that work waits.
  // When AGORA's own heavy work is done: the sessions and the operator come first. In tests (no rounds) all begins at once.
  pace = process.env.ACM_PACE === 'on' || (process.env.ACM_PACE !== 'off' && process.env.ACM_DISCOVER !== 'off') ? startPace({ limits: () => places?.policy().programs ?? {}, say: (line) => console.log(line) }) : noPace;
  stopWake = startWakeDispatcher({
    coreUrl,
    adminToken,
    intervalMs: Number(process.env.ACM_WAKE_INTERVAL_MS ?? 5000),
    say: (line) => console.log(`[OK] ${line}`),
  });
  // Urgent messages for sessions whose client is idle: handed to that client's own command.
  stopDispatch = startDispatcher({
    coreUrl,
    adminToken,
    dataDir: options.dataDir,
    intervalMs: Number(process.env.ACM_DISPATCH_INTERVAL_MS ?? 5000),
    graceMs: Number(process.env.ACM_DISPATCH_GRACE_MS ?? 10000),
    patience: () => pace.patience('turn'),
    say: (line) => console.log(`[OK] ${line}`),
  });
  // Conversations a client has on record become windows without having to act first.
  // ACM_DISCOVER=off is for tests, which must not read this machine's own record.
  if (process.env.ACM_DISCOVER !== 'off') {
    stopDiscovery = startDiscovery({
      coreUrl,
      adminToken,
      intervalMs: Number(process.env.ACM_DISCOVER_INTERVAL_MS ?? 60000),
      pace,
      say: (line) => console.log(`[OK] ${line}`),
    });
  }
  // Who is behind each account folder of Cockpit Tools and how much quota it has left, where
  // that program is installed. Off with the reading of this machine's own records (tests),
  // unless ACM_COCKPIT=on asks for it.
  if (process.env.ACM_COCKPIT === 'on' || (process.env.ACM_COCKPIT !== 'off' && process.env.ACM_DISCOVER !== 'off')) {
    void oldInstances.resume().catch((error) => console.error(`[WARN] old instances: ${error.message}`));
    stopCockpit = startCockpitLink({
      coreUrl,
      adminToken,
      intervalMs: Number(process.env.ACM_COCKPIT_INTERVAL_MS ?? 120000),
      say: (line) => console.log(`[OK] ${line}`),
    });
  }
  // The programs beside the service (Colab Playground, Cockpit Tools) are started with it
  // where they are installed and the operator did not switch that off. Not on a restart of
  // the service alone, which is no reason to bring back a program the user closed, and
  // not in tests (ACM_AUTOSTART=on asks for it there).
  if (!takeover && (process.env.ACM_AUTOSTART === 'on' || (process.env.ACM_AUTOSTART !== 'off' && process.env.ACM_DISCOVER !== 'off'))) {
    fetch(`${coreUrl}/api/v1/bootstrap`, { headers: { 'x-acm-admin-token': adminToken() }, signal: AbortSignal.timeout(10000) })
      .then((answer) => answer.json())
      .then((envelope) => startCompanions({ settings: envelope.result?.settings ?? {}, dataDir: options.dataDir, say: (line) => console.log(`[OK] ${line}`) }))
      .catch((error) => console.error(`[WARN] programs beside the service were not started: ${error.message}`));
  }
  // Google Colab through the Colab Playground app, where that is installed: told to the
  // control service at intervals, and operated for the sessions (colab_* tools). Off with
  // the reading of this machine's own records (tests), unless ACM_COLAB=on asks for it.
  if (process.env.ACM_COLAB === 'on' || (process.env.ACM_COLAB !== 'off' && process.env.ACM_DISCOVER !== 'off')) {
    colab = startColab({
      coreUrl,
      adminToken,
      dataDir: options.dataDir,
      callCore,
      intervalMs: Number(process.env.ACM_COLAB_INTERVAL_MS ?? 60000),
      tickMs: Number(process.env.ACM_COLAB_TICK_MS ?? 5000),
      minSeconds: Number(process.env.ACM_COLAB_MIN_SECONDS ?? 30),
      operationWait: Number(process.env.ACM_COLAB_OPERATION_WAIT ?? 20),
      say: (line) => console.log(`[OK] ${line}`),
    });
  }
  if (process.env.ACM_THUNDER !== 'off') {
    thunder = startThunder({
      coreUrl,
      adminToken,
      dataDir: options.dataDir,
      setup: thunderSetupLayer,
      callCore,
      intervalMs: Number(process.env.ACM_THUNDER_INTERVAL_MS ?? 60000),
      tickMs: Number(process.env.ACM_THUNDER_TICK_MS ?? 30000),
      say: (line) => console.log(`[OK] ${line}`),
    });
  }
  // Nothing is asked of the platform before the operator has entered the account.
  if (process.env.ACM_HPC !== 'off') {
    hpc = startHpc({
      coreUrl,
      adminToken,
      dataDir: options.dataDir,
      setup: thunderSetupLayer,
      callCore,
      tickMs: Number(process.env.ACM_HPC_TICK_MS ?? 60000),
      b2,
      say: (line) => console.log(`[OK] ${line}`),
    });
  }
  // Working folders: who made them, what they are for, and their removal once they are over.
  places = startPlaces({
    dataDir: options.dataDir,
    callCore,
    coreUrl,
    adminToken,
    jobs: async (key) => exec?.touching?.(key) ?? [],
    cloud: () => cloudPlaces,
    trace: () => trace,
    old: () => old,
    config: () => config,
    releases: () => releases,
    programs: () => programs,
    pace,
    tell: async (owner, text, about) => (await patrol?.tell(owner, text, about)) ?? false,
    say: (line) => console.log(line),
  });
  const trace = startLedger({ dataDir: options.dataDir, places, say: (line) => console.log(line) });
  old = startOld({ dataDir: options.dataDir, places, pace, ...(process.env.ACM_OLD_HOME === undefined ? {} : { home: process.env.ACM_OLD_HOME }), say: (line) => console.log(line) });
  cloudPlaces = startCloud({
    dataDir: options.dataDir, places: () => places, b2, exec: () => exec, sha1Of: (path) => sumOf(path, 'sha1'),
    hpc: () => (hpc === undefined ? undefined : { homeOf: hpc.homeOf, homeNames: hpc.homeNames, quotas: async () => (await hpc.stores()).accounts.filter((one) => one.scope === 'account' && one.limit_gb > 0).map((one) => ({ name: one.place, percent: Math.round((one.used_gb / one.limit_gb) * 100) })) }),
    tell: async (owner, text, about) => (await patrol?.tell(owner, text, about)) ?? false,
    say: (line) => console.log(line),
  });
  b2.beforeRemoving((path, asked) => cloudPlaces.removing(path, asked));
  hpc?.beforeRemoving((asked) => cloudPlaces.removingThere(asked));
  const byWindow = async (owner, text, about) => (await patrol?.tell(owner, text, about)) ?? false;
  // The demo shows drives and programs of its own instead of this computer's.
  const run = process.env.ACM_DEMO_TOOLS === undefined ? runCore(options.coreExe) : runCore(process.execPath, [process.env.ACM_DEMO_TOOLS]);
  const config = startConfig({ dataDir: options.dataDir, places, tell: byWindow });
  releases = startReleases({ dataDir: options.dataDir, places, cloud: cloudPlaces, b2, exec: () => exec, tell: byWindow, say: (line) => console.log(line) });
  const survey = startSurvey({ dataDir: options.dataDir, run, places, pace, trace: () => trace, say: (line) => console.log(line) });
  const follow = startFollow({ dataDir: options.dataDir, run, places, pace, survey, trace: () => trace, programs: () => programs, say: (line) => console.log(line) });
  programs = startPrograms({ dataDir: options.dataDir, run, ...(process.env.ACM_DEMO_TOOLS === undefined ? { watch: watchPrograms(options.coreExe) } : {}), pace, places, trace: () => trace, tell: byWindow, spare: () => [process.pid, core?.pid], intervalMs: Number(process.env.ACM_PROGRAMS_INTERVAL_MS ?? 60_000), say: (line) => console.log(line) });
  await places.readPolicy().catch(() => undefined);
  releases.resume();
  // The rounds look at this computer's drives: not in tests, unless they ask for it.
  if (process.env.ACM_PLACES === 'on' || (process.env.ACM_PLACES !== 'off' && process.env.ACM_DISCOVER !== 'off')) {
    patrol = startPatrol({ places, trace, old, survey, follow, pace, dataDir: options.dataDir, coreUrl, adminToken, cloud: () => cloudPlaces, intervalMs: Number(process.env.ACM_PLACES_INTERVAL_MS ?? 60_000), say: (line) => console.log(line) });
    patrol.start();
    if (process.env.ACM_PROGRAMS !== 'off') programs.start();
  }
  placesForConsole = placeConsole({ places, patrol, trace, old, config, survey, follow, programs, releases, cloud: () => cloudPlaces, jobs: () => exec?.folders?.() ?? [], dataDir: options.dataDir });
  // Every place data is kept, in one view: for the Storage page and for b2_call stores.
  storage = startStorage({ b2, hpc: () => hpc, driveSetUp: async () => driveUsable((await thunderSetupLayer.state()).drive) });
  b2.storesWith(() => storage.brief());
  // The bucket's panel shows what the other layers have under way for it.
  b2.flowWith(() => ({ ...(exec?.storage?.() ?? {}), ...(hpc?.storage?.() ?? {}) }));
  // What is on B2 goes to Drive through the supercomputer's upload server; what waits for Drive is said with it.
  if (hpc !== undefined) {
    b2.toDriveWith(hpc.promote);
    b2.others(async (path) => hpc.whereHeld(path).map((one) => ({ waits_for_drive: one })), (path) => hpc.waitsIn(path));
  }
  // Files a Thunder instance could not send to Drive can wait on the supercomputer.
  if (thunder !== undefined && hpc !== undefined) thunder.parkWith(hpc.park);
  if (colab !== undefined || thunder !== undefined || hpc !== undefined) {
    exec = startExec({
      dataDir: options.dataDir,
      callCore,
      coreUrl,
      adminToken,
      thunder: thunder?.exec,
      hpc: hpc?.exec,
      b2,
      colab: colab === undefined ? undefined : { sh: colab.sh },
      code,
      github,
      setup: thunderSetupLayer,
      tickMs: Number(process.env.ACM_EXEC_TICK_MS ?? 30000),
      pollMs: Number(process.env.ACM_EXEC_POLL_MS ?? 60000),
      say: (line) => console.log(`[OK] ${line}`),
    });
    exec.registerWith(cloudPlaces);
  }
  // The control service tells work from standstill by what moved between two looks at the
  // running command lines. A look once a minute keeps that judgement current also while
  // nobody has the console open; the answer itself is not needed here.
  if (process.env.ACM_DISCOVER !== 'off') {
    // The rounds over the folders ask as well: then that look does, and there is none beside it.
    setInterval(() => void places.running(50_000).catch(() => undefined), 60_000).unref();
  }
  // A system notification when a route stopped working. ACM_ALERTS=off is for tests.
  if (process.env.ACM_ALERTS !== 'off') {
    stopAlerts = startAlerts({
      coreUrl,
      adminToken,
      dataDir: options.dataDir,
      intervalMs: Number(process.env.ACM_ALERT_INTERVAL_MS ?? 30000),
      say: (line) => console.log(`[WARN] ${line}`),
      codeState: () => ({ token: github.state(), health: code.health() }),
      signIns: () => stopCockpit.signIns?.() ?? [],
    });
  }
  // Remote access to the console through a tunnel, when the operator has switched it on.
  // ACM_TUNNEL_STUB=1 is for tests: "installing" writes a marker file and the
  // "tunnel" is the local proxy itself, so nothing is downloaded and no network is used.
  const stubMarker = join(options.dataDir, 'components', 'stub-installed');
  const stubComponent = {
    installed: () => existsSync(stubMarker),
    install: async () => {
      await new Promise((done) => setTimeout(done, 300));
      mkdirSync(join(options.dataDir, 'components'), { recursive: true });
      writeFileSync(stubMarker, 'stub\n');
    },
    // ACM_TUNNEL_STUB_REFUSE: a pattern of domains this stand-in refuses, as ngrok refuses a
    // name to an account that may not choose one. Every domain asked for is written down.
    openTunnel: async ({ port, domain }) => {
      appendFileSync(join(options.dataDir, 'components', 'stub-domains.log'), `${domain}\n`);
      const refuse = process.env.ACM_TUNNEL_STUB_REFUSE;
      if (refuse !== undefined && refuse !== '' && domain !== '' && new RegExp(refuse).test(domain)) {
        throw new Error(`ERR_NGROK_STUB this account may not bind ${domain}`);
      }
      return { url: `http://${HOST}:${port}`, close: async () => undefined };
    },
  };
  stopRemote = startRemoteAccess({
    coreUrl,
    adminToken,
    component: process.env.ACM_TUNNEL_STUB === '1' ? stubComponent : ngrokComponent(options.dataDir),
    onRestart: () => void restart().catch((error) => console.error(`[ERROR] restart: ${error.stack ?? error}`)),
    intervalMs: Number(process.env.ACM_REMOTE_INTERVAL_MS ?? 3000),
    say: (line) => console.log(`[OK] ${line}`),
  });
} catch (error) {
  console.error(`[ERROR] ${error.message}`);
  await stop(1);
}
