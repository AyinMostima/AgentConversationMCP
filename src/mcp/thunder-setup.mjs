// Thunder Compute setup: what the operator enters once, so that nothing asks again later.
//
// Everything lives in <dataDir>/thunder (C:\Users\<you>\.acm\thunder on this machine), outside
// the program folder, so it can be copied to another machine or uploaded to an instance:
//   token             the Thunder API token (Authorization: Bearer <token>)
//   rclone.conf       a Google Drive remote with its refresh token; rclone renews access by itself
//   drive-client.json the operator's own Google OAuth desktop client, when one was given
//   bin/              rclone.exe and tnr.exe, looked for here before PATH
//   setup.json        when things were saved and how the last checks came out (no secrets)
//
// Secrets never leave this module: no answer, error or log line carries the token, the client
// secret or the contents of rclone.conf. The console sees states, names and counts only.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { proxyFor } from './wake.mjs';

export const THUNDER_API = 'https://api.thundercompute.com:8443/v1';
const GOOGLE = 'https://oauth2.googleapis.com/token';
const CALL_TIMEOUT_MS = 15000;
const AUTH_TIMEOUT_MS = 10 * 60 * 1000;
const DRIVE_REMOTE = 'gdrive';
// Optional Drive root folder checked during setup (set via ACM_THUNDER_WORK_FOLDER).
const workFolderOf = (env) => (env?.ACM_THUNDER_WORK_FOLDER ?? '').trim();
// What the browser automation answered, where the operator has to step in (see connect-once.ps1).
const NEEDS_USER = new Set(['NEED_REAUTH_PHONE', 'NEED_REAUTH_PASSWORD', 'WRONG_ACCOUNT']);
// A refresh token Google no longer takes is authorised again by itself, at most this often.
const AUTO_AGAIN_MS = 60 * 60 * 1000;
// How old a check may be before a read starts a new one in the background: the console reads
// every few seconds, so the instance count and the Drive state follow what happens elsewhere.
const TOKEN_FRESH_MS = 30 * 1000;
const DRIVE_FRESH_MS = 10 * 60 * 1000;
// A look that did not get through is taken again soon, not after the usual wait.
const AGAIN_SOON_MS = 60 * 1000;
// A consent given by the automation is cheap to give again: a network failure while rclone fetches
// the token (the local proxy drops connections now and then) is retried this many times in all.
const AUTO_ATTEMPTS = 3;
const NETWORK_FAILURE = /\bEOF\b|timeout|timed out|connection reset|refused|handshake|i\/o|no such host|unexpected end/i;

/** A refusal the console shows as it is. */
/**
 * Whether a setup can be used though this computer's own last look did not get through: a check
 * that could not reach the service says nothing against the grant, and the platforms reach Drive
 * their own way. Only a missing, refused or lapsed grant stops work; the call itself tells the rest.
 */
export const usableState = (state) => ['ok', 'unreachable', 'unchecked'].includes(state);
export const driveUsable = (drive) => usableState(drive?.state) && Boolean(drive?.remote);

export class SetupError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Replaces every secret in `text` with ***, and keeps it short. */
export function scrub(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('***');
    }
  }
  return out.replace(/"(access_token|refresh_token)"\s*:\s*"[^"]*"/g, '"$1":"***"').slice(0, 200);
}

/** The sections of an rclone.conf: name, backend type and what matters about each. */
export function parseRcloneConf(text) {
  const sections = [];
  let current;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    const head = /^\[(.+)\]$/.exec(line);
    if (head !== null) {
      current = { name: head[1].trim(), fields: {} };
      sections.push(current);
      continue;
    }
    const pair = /^([^=]+?)\s*=\s*(.*)$/.exec(line);
    if (pair !== null && current !== undefined) {
      current.fields[pair[1].trim().toLowerCase()] = pair[2];
    }
  }
  return sections.map((section) => ({
    name: section.name,
    type: section.fields.type ?? null,
    authorised: typeof section.fields.token === 'string' && /refresh_token/.test(section.fields.token),
    // A root other than My Drive makes paths differ from what Colab sees.
    elsewhere: section.fields.shared_with_me === 'true' || (section.fields.root_folder_id ?? '') !== '' || (section.fields.team_drive ?? '') !== '',
  }));
}

/**
 * The part of an rclone.conf a machine needs for one remote: its section, and the sections it is
 * built on (an alias, crypt or union names others as `name:`). Every other remote, with whatever
 * it holds, stays on this computer. Undefined when the remote is not in it.
 */
export function confOnly(text, remote) {
  const sections = new Map();
  let name;
  for (const raw of String(text).split(/\r?\n/)) {
    const head = /^\s*\[(.+)\]\s*$/.exec(raw);
    if (head !== null) {
      name = head[1].trim();
      sections.set(name, [raw.trim()]);
    } else if (name !== undefined && raw.trim() !== '') sections.get(name).push(raw);
  }
  const wanted = [];
  // The remote a value names: all before its first colon, when that is a section (a name may hold spaces; a path
  // of the machine or a remote made on the spot, ":s3,...", names none).
  const named = (value) => {
    const at = value.indexOf(':');
    const name = at > 0 ? value.slice(0, at).trim() : undefined;
    return name !== undefined && sections.has(name) ? name : undefined;
  };
  // The parts of `upstreams`: apart by spaces, one with spaces in double quotes.
  const parts = (value) => [...value.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((found) => found[1] ?? found[2]);
  const take = (one) => {
    if (!sections.has(one) || wanted.includes(one)) return;
    wanted.push(one);
    const lines = sections.get(one).slice(1);
    const type = lines.map((line) => /^\s*type\s*=\s*(\S+)/i.exec(line)?.[1]).find(Boolean);
    for (const line of lines) {
      const pair = /^\s*(remote|upstreams)\s*=\s*(.*?)\s*$/i.exec(line);
      if (pair === null) continue;
      // `remote` is one remote and its path, whatever stands in the path; `upstreams` is several (in combine: folder=remote:path).
      const values = pair[1].toLowerCase() === 'remote' ? [pair[2]] : parts(pair[2]).map((part) => (type === 'combine' && part.includes('=') ? part.slice(part.indexOf('=') + 1) : part));
      for (const value of values) {
        const other = named(value);
        if (other !== undefined) take(other);
      }
    }
  };
  take(String(remote).split(':')[0]);
  return wanted.length === 0 ? undefined : `${wanted.map((one) => sections.get(one).join('\n')).join('\n\n')}\n`;
}

/** What the operator pasted or picked: an rclone.conf, or a Google OAuth client JSON. */
export function classifyDrive(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') {
    throw new SetupError('INVALID_ARGUMENT', 'nothing was given');
  }
  if (trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new SetupError('NOT_RECOGNISED', 'this JSON could not be read');
    }
    const client = parsed.installed ?? parsed.web;
    if (typeof client?.client_id === 'string' && typeof client?.client_secret === 'string') {
      return { kind: 'client', client_id: client.client_id, client_secret: client.client_secret, web: parsed.installed === undefined };
    }
    throw new SetupError('NOT_RECOGNISED', 'this JSON is not a Google OAuth client (no client_id and client_secret)');
  }
  const drives = parseRcloneConf(trimmed).filter((section) => section.type === 'drive');
  if (drives.length === 0) {
    throw new SetupError('NOT_RECOGNISED', 'neither an rclone.conf with a Google Drive remote (type = drive) nor a Google OAuth client JSON');
  }
  return { kind: 'rclone', remotes: drives };
}

function atomicWrite(path, text) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, path);
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** One HTTPS request, directly or through an HTTP proxy (CONNECT). Resolves to {status, text}. */
export function httpCall(url, { method = 'GET', headers = {}, body, proxy, timeoutMs = CALL_TIMEOUT_MS } = {}) {
  const target = new URL(url);
  const secure = target.protocol === 'https:';
  const port = Number(target.port || (secure ? 443 : 80));
  return new Promise((done, fail) => {
    let unsure = () => false;
    const timer = setTimeout(() => fail(Object.assign(new Error('no answer in time'), { code: 'ETIMEDOUT', sent: unsure() })), timeoutMs);
    const finish = (action) => (value) => {
      clearTimeout(timer);
      action(value);
    };
    const send = (socket) => {
      const options = { host: target.hostname, port, path: `${target.pathname}${target.search}`, method, headers: { ...headers, host: target.host, ...(body !== undefined && { 'content-length': Buffer.byteLength(body) }) } };
      if (socket !== undefined) {
        options.createConnection = () => socket;
      }
      let sent = socket !== undefined;
      const call = (secure && socket === undefined ? httpsRequest : httpRequest)(options, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => finish(done)({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8'), location: response.headers.location, headers: response.headers }));
      });
      // Once it is connected the request goes out: whether it was carried out is then not known.
      call.on('socket', (own) => (own.connecting || (secure && socket === undefined) ? own.once(secure && socket === undefined ? 'secureConnect' : 'connect', () => { sent = true; }) : (sent = true)));
      unsure = () => sent;
      call.on('error', (error) => finish(fail)(Object.assign(error, { sent })));
      call.end(body);
    };
    if (proxy === undefined) {
      send(undefined);
      return;
    }
    const tunnel = httpRequest({ host: proxy.hostname, port: Number(proxy.port || 80), method: 'CONNECT', path: `${target.hostname}:${port}`, headers: { host: `${target.hostname}:${port}` } });
    tunnel.on('error', finish(fail));
    tunnel.on('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        finish(fail)(Object.assign(new Error(`the proxy answered ${response.statusCode}`), { code: 'EPROXY' }));
        return;
      }
      if (!secure) {
        send(socket);
        return;
      }
      const encrypted = tlsConnect({ socket, servername: target.hostname });
      encrypted.on('error', finish(fail));
      encrypted.on('secureConnect', () => send(encrypted));
    });
    tunnel.end();
  });
}

/** Runs a program to the end; resolves to {code, out}. */
function runTool(command, args, { env, timeoutMs = 60000 } = {}) {
  const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  return new Promise((done) => {
    let out = '';
    const child = spawn(command, args, { env, windowsHide: true, shell });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('error', (error) => { clearTimeout(timer); done({ code: -1, out: String(error.message) }); });
    child.on('close', (code) => { clearTimeout(timer); done({ code, out }); });
  });
}

/**
 * The setup of one installation. `call` and `run` are replaced in tests; `env` gives the proxy
 * (HTTPS_PROXY or the Windows system proxy, as wake signals use) and ACM_THUNDER_API for tests.
 */
export function thunderSetup({ dataDir, env = process.env, call = httpCall, run = runTool, spawnAuth = spawn, now = () => Date.now() }) {
  // The browser automation Colab's Drive mount uses: opens the consent page in the operator's
  // Chrome, picks the account and clicks agree. Where it is absent the operator clicks.
  const autoScript = env.ACM_THUNDER_AUTH_SCRIPT ?? join(homedir(), '.mio', 'connect-once.ps1');
  const autoAvailable = () => existsSync(autoScript);
  const dir = join(dataDir, 'thunder');
  const bin = join(dir, 'bin');
  const files = { token: join(dir, 'token'), conf: join(dir, 'rclone.conf'), client: join(dir, 'drive-client.json'), record: join(dir, 'setup.json') };
  const apiBase = env.ACM_THUNDER_API ?? THUNDER_API;
  const apiOrigin = (() => {
    const parsed = new URL(apiBase);
    parsed.pathname = parsed.pathname.replace(/\/v1\/?$/, '') || '/';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/$/, '');
  })();
  let tools = { at: 0, value: undefined };
  let auth = null;
  let authChild = null;
  let autoAgainAt = 0;
  // Checks running now, so that reads close together start one each at most.
  const running = { token: null, drive: null };
  const refresh = (kind, check) => {
    if (running[kind] === null) {
      running[kind] = check().catch(() => undefined).finally(() => {
        running[kind] = null;
      });
    }
  };

  const record = () => {
    try {
      return JSON.parse(readText(files.record) ?? '{}');
    } catch {
      return {};
    }
  };
  const remember = (change) => {
    mkdirSync(dir, { recursive: true });
    atomicWrite(files.record, JSON.stringify({ ...record(), ...change }, null, 2));
  };
  const token = () => readText(files.token)?.trim() || undefined;
  const client = () => {
    try {
      const value = classifyDrive(readText(files.client) ?? '');
      return value.kind === 'client' ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const secrets = () => [token(), client()?.client_secret];

  /** Calls Thunder directly first and through the configured proxy after a network failure. */
  const thunderCall = async (path, { method = 'GET', headers = {}, body, timeoutMs = CALL_TIMEOUT_MS, auth = true } = {}) => {
    const base = path.startsWith('/v2') ? apiOrigin : apiBase.replace(/\/$/, '');
    const suffix = base === apiBase.replace(/\/$/, '') && path.startsWith('/v1/') && /\/v1$/.test(base) ? path.slice(3) : path;
    const url = `${base}${suffix}`;
    const saved = token();
    const requestHeaders = { accept: 'application/json', ...headers, ...(auth && saved !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === 'authorization') ? { authorization: `Bearer ${saved}` } : {}) };
    const proxy = proxyFor(url, env);
    let last;
    for (const route of proxy === undefined ? [undefined] : [undefined, proxy]) {
      try {
        return await call(url, { method, headers: requestHeaders, body, proxy: route, timeoutMs });
      } catch (error) {
        last = error;
        // A machine asked for twice is two machines: what may have been carried out is not sent again.
        if (method !== 'GET' && error.sent === true) break;
      }
    }
    throw last ?? new Error('Thunder API call failed');
  };
  const iso = () => new Date(now()).toISOString();
  // Proxy settings for the programs started here: rclone reaches Google the way this machine does.
  const toolEnv = () => {
    const proxy = proxyFor(GOOGLE, env);
    return { ...env, ...(proxy !== undefined && { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href, NO_PROXY: 'localhost,127.0.0.1,::1' }) };
  };

  /** rclone and tnr: in <dataDir>/thunder/bin first, then on PATH. Read at most once a minute. */
  const findTools = async (fresh = false) => {
    if (!fresh && tools.value !== undefined && now() - tools.at < 60000) {
      return tools.value;
    }
    const one = async (name, versionArgs) => {
      const local = join(bin, process.platform === 'win32' ? `${name}.exe` : name);
      let path = existsSync(local) ? local : undefined;
      if (path === undefined) {
        const found = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
        path = found.status === 0 ? found.stdout.split(/\r?\n/)[0].trim() || undefined : undefined;
      }
      if (path === undefined) {
        return { found: false, path: null, version: null };
      }
      const answer = await run(path, versionArgs, { env, timeoutMs: 15000 });
      const version = /v?(\d+\.\d+\.\d+)/.exec(answer.out)?.[1] ?? null;
      return { found: true, path, version };
    };
    tools = { at: now(), value: { rclone: await one('rclone', ['version']), tnr: await one('tnr', ['--version']) } };
    return tools.value;
  };

  /** GET /instances/list with the saved token: directly first, then through the proxy. */
  const checkToken = async () => {
    const saved = token();
    if (saved === undefined) {
      remember({ token_check: null });
      return;
    }
    const proxy = proxyFor(apiBase, env);
    let result = { state: 'unreachable', at: iso(), detail: 'no way through' };
    for (const route of proxy === undefined ? [undefined] : [undefined, proxy]) {
      try {
        const answer = await call(`${apiBase}/instances/list`, { headers: { authorization: `Bearer ${saved}`, accept: 'application/json' }, proxy: route });
        if (answer.status === 200) {
          let instances = null;
          try {
            const body = JSON.parse(answer.text);
            instances = Array.isArray(body) ? body.length : body !== null && typeof body === 'object' ? Object.keys(body.instances ?? body).length : null;
          } catch {
            instances = null;
          }
          result = { state: 'ok', at: iso(), instances };
        } else if (answer.status === 401 || answer.status === 403) {
          result = { state: 'invalid', at: iso(), detail: `HTTP ${answer.status}` };
        } else {
          result = { state: 'unreachable', at: iso(), detail: `HTTP ${answer.status}` };
        }
        break;
      } catch (error) {
        result = { state: 'unreachable', at: iso(), detail: scrub(`${error.code ?? error.name}: ${error.message}`, secrets()) };
      }
    }
    remember({ token_check: result });
  };

  /** Lists the Drive root through rclone: proves the refresh token works and that the work folder is there. */
  const checkDrive = async () => {
    const remotes = parseRcloneConf(readText(files.conf) ?? '').filter((section) => section.type === 'drive');
    const remote = remotes.find((section) => section.name === DRIVE_REMOTE) ?? remotes[0];
    const found = (await findTools()).rclone;
    if (remote === undefined || !remote.authorised) {
      remember({ drive_check: null });
      return;
    }
    if (!found.found) {
      remember({ drive_check: { state: 'unchecked', at: iso(), detail: 'rclone is not installed' } });
      return;
    }
    const answer = await run(found.path, ['lsf', `${remote.name}:`, '--dirs-only', '--max-depth', '1', '--config', files.conf, '--retries', '2', '--contimeout', '20s', '--timeout', '40s'], { env: toolEnv(), timeoutMs: 90000 });
    if (answer.code === 0) {
      const folders = answer.out.split(/\r?\n/).map((line) => line.trim().replace(/\/$/, '')).filter((line) => line !== '');
      const folder = workFolderOf(env);
      remember({ drive_check: { state: 'ok', at: iso(), remote: remote.name, folders: folders.length, work_folder: folder ? folders.includes(folder) : null } });
    } else {
      const reauthorise = /invalid_grant|invalid_client|unauthorized_client|token.*(expired|revoked)/i.test(answer.out);
      remember({ drive_check: { state: reauthorise ? 'reauthorise' : 'unreachable', at: iso(), remote: remote.name, detail: scrub(answer.out.trim().split(/\r?\n/).at(-1), secrets()) } });
      // Google no longer takes the refresh token: authorised again without asking, where it can be.
      if (reauthorise && client() !== undefined && autoAvailable() && auth?.state !== 'waiting' && now() >= autoAgainAt) {
        autoAgainAt = now() + AUTO_AGAIN_MS;
        void authorise().catch(() => undefined);
      }
    }
  };

  const state = async () => {
    const saved = record();
    const age = (check) => (check?.at === undefined ? Infinity : now() - Date.parse(check.at));
    if (token() !== undefined && age(saved.token_check) > TOKEN_FRESH_MS) {
      refresh('token', checkToken);
    }
    if (auth?.state !== 'waiting' && readText(files.conf) !== undefined && age(saved.drive_check) > (saved.drive_check?.state === 'unreachable' ? AGAIN_SOON_MS : DRIVE_FRESH_MS)) {
      refresh('drive', checkDrive);
    }
    const conf = readText(files.conf);
    const remotes = parseRcloneConf(conf ?? '').filter((section) => section.type === 'drive');
    const remote = remotes.find((section) => section.name === DRIVE_REMOTE) ?? remotes[0];
    const given = client();
    const tokenState = token() === undefined ? 'missing' : saved.token_check?.state ?? 'unchecked';
    const authorised = remote?.authorised === true;
    const driveCheck = authorised ? saved.drive_check ?? { state: 'unchecked' } : null;
    const found = await findTools();
    return {
      dir,
      ready: tokenState === 'ok',
      missing: tokenState === 'ok' ? [] : ['token'],
      token: { state: tokenState, saved_at: token() === undefined ? null : saved.token_saved_at ?? null, ...(saved.token_check && token() !== undefined && { checked_at: saved.token_check.at, instances: saved.token_check.instances ?? null, detail: saved.token_check.detail }) },
      drive: {
        state: !authorised ? (given !== undefined ? 'client' : 'none') : driveCheck.state === 'ok' ? 'ok' : driveCheck.state,
        remote: remote?.name ?? null,
        remotes: remotes.map((section) => section.name),
        client: given !== undefined,
        client_kind: given === undefined ? null : given.web ? 'web' : 'installed',
        elsewhere: remote?.elsewhere === true,
        saved_at: conf === undefined && given === undefined ? null : saved.drive_saved_at ?? null,
        ...(driveCheck !== null && { checked_at: driveCheck.at ?? null, folders: driveCheck.folders ?? null, work_folder: driveCheck.work_folder ?? null, detail: driveCheck.detail }),
      },
      work_folder: workFolderOf(env) || null,
      authorising: auth,
      auto_consent: autoAvailable(),
      tools: found,
    };
  };

  const saveToken = async (value) => {
    if (typeof value !== 'string' || value.trim() === '' || value.trim().length > 4096 || /\s/.test(value.trim())) {
      throw new SetupError('INVALID_ARGUMENT', 'the token is one line without spaces');
    }
    mkdirSync(dir, { recursive: true });
    atomicWrite(files.token, value.trim());
    remember({ token_saved_at: iso(), token_check: null });
    await checkToken();
    return state();
  };

  const removeToken = async () => {
    rmSync(files.token, { force: true });
    remember({ token_saved_at: null, token_check: null });
    return state();
  };

  const saveDrive = async (text) => {
    if (typeof text !== 'string' || text.length > 65536) {
      throw new SetupError('INVALID_ARGUMENT', 'expected the text of an rclone.conf or a client JSON (at most 64 KB)');
    }
    const given = classifyDrive(text);
    mkdirSync(dir, { recursive: true });
    if (given.kind === 'client') {
      atomicWrite(files.client, `${text.trim()}\n`);
    } else {
      atomicWrite(files.conf, `${text.trim()}\n`);
    }
    remember({ drive_saved_at: iso(), drive_check: null });
    if (given.kind === 'rclone') {
      await checkDrive();
    }
    return state();
  };

  const removeDrive = async () => {
    cancelAuthorise();
    rmSync(files.conf, { force: true });
    rmSync(files.client, { force: true });
    remember({ drive_saved_at: null, drive_check: null });
    return state();
  };

  /** Writes [gdrive] with the new token into rclone.conf, keeping every other remote as it was. */
  const writeRemote = (given, tokenJson) => {
    const kept = (readText(files.conf) ?? '').split(/\r?\n(?=\[)/).filter((block) => block.trim() !== '' && !block.trim().startsWith(`[${DRIVE_REMOTE}]`));
    const section = [`[${DRIVE_REMOTE}]`, 'type = drive', `client_id = ${given.client_id}`, `client_secret = ${given.client_secret}`, 'scope = drive', `token = ${tokenJson}`, ''].join('\n');
    atomicWrite(files.conf, `${[...kept.map((block) => block.trimEnd()), section].join('\n\n')}`);
  };

  /**
   * Where the browser automation is installed, it gives the consent: the address rclone waits
   * on is followed to Google's consent page, written to a file (connect-once.ps1 reads its link
   * from one) and handed over. What it answers decides whether the operator has to step in.
   */
  const consentByItself = async (link) => {
    auth = { ...auth, mode: 'auto', step: 'clicking' };
    let google;
    try {
      google = (await call(link, { timeoutMs: 10000 })).location;
    } catch {
      google = undefined;
    }
    if (typeof google !== 'string' || !/^https:\/\/accounts\.google\.com\//.test(google)) {
      auth = { ...auth, step: 'needs_user', result: 'NO_CONSENT_PAGE', detail: 'the consent address could not be read; open it yourself' };
      return;
    }
    const file = join(dir, 'auth.url');
    let answer;
    try {
      atomicWrite(file, `${google}\n`);
      answer = await run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', autoScript, 'auth-flow', file, 'grant=drive'], { env, timeoutMs: 330000 });
    } finally {
      rmSync(file, { force: true });
    }
    if (auth?.state !== 'waiting') {
      return;
    }
    const result = /RESULT=([A-Z_]+)/.exec(answer.out)?.[1] ?? 'NO_RESULT';
    auth = result === 'SUCCESS'
      ? { ...auth, step: 'consented', result }
      : { ...auth, step: 'needs_user', result, detail: NEEDS_USER.has(result) ? 'Google wants you to confirm it yourself (phone, password or account)' : 'the automatic consent did not finish; open the consent page yourself' };
  };

  /**
   * The one consent: `rclone authorize drive <client_id> <client_secret>` waits on 127.0.0.1 for
   * Google's answer. The consent is given by the browser automation where it is installed, else
   * by the operator in the browser rclone opens. The refresh token that comes back is kept, so
   * this is not asked again.
   */
  const authorise = async (attempt = 1) => {
    if (auth?.state === 'waiting' && attempt === 1) {
      return state();
    }
    const given = client();
    if (given === undefined) {
      throw new SetupError('NO_CLIENT', 'give the Google OAuth client JSON first');
    }
    const found = await findTools(true);
    if (!found.rclone.found) {
      throw new SetupError('NO_RCLONE', `rclone is not installed (looked in ${bin} and PATH)`);
    }
    const auto = autoAvailable();
    auth = { state: 'waiting', started_at: attempt === 1 ? iso() : auth.started_at, url: null, detail: null, mode: auto ? 'auto' : 'manual', step: auto ? 'starting' : 'browser', result: null, attempt };
    let out = '';
    const child = spawnAuth(found.rclone.path, ['authorize', 'drive', given.client_id, given.client_secret, ...(auto ? ['--auth-no-open-browser'] : [])], { env: toolEnv(), windowsHide: true });
    authChild = child;
    const timer = setTimeout(() => {
      if (authChild === child) {
        child.kill();
        auth = { ...auth, state: 'failed', detail: 'no consent within 10 minutes' };
      }
    }, AUTH_TIMEOUT_MS);
    const take = (chunk) => {
      out += chunk;
      const link = /(http:\/\/127\.0\.0\.1:\d+\/auth\?state=[A-Za-z0-9_-]+)/.exec(out)?.[1];
      if (link !== undefined && auth?.state === 'waiting' && auth.url === null) {
        auth = { ...auth, url: link };
        if (auth.mode === 'auto') {
          void consentByItself(link).catch((error) => {
            auth = { ...auth, step: 'needs_user', result: 'NO_RESULT', detail: scrub(error.message, secrets()) };
          });
        }
      }
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (error) => {
      clearTimeout(timer);
      auth = { ...auth, state: 'failed', detail: scrub(error.message, secrets()) };
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (authChild !== child) {
        return;
      }
      authChild = null;
      const pasted = /--->\s*(\{[\s\S]*?\})\s*<---/.exec(out)?.[1];
      if (code === 0 && pasted !== undefined && /refresh_token/.test(pasted)) {
        try {
          writeRemote(given, JSON.stringify(JSON.parse(pasted)));
          remember({ drive_saved_at: iso(), drive_check: null });
          auth = { ...auth, state: 'done', url: null, finished_at: iso() };
          void checkDrive().catch(() => undefined);
          return;
        } catch (error) {
          auth = { ...auth, state: 'failed', url: null, detail: scrub(error.message, secrets()) };
          return;
        }
      }
      if (auth?.state === 'waiting') {
        const detail = scrub(out.trim().split(/\r?\n/).filter((line) => !/--->|<---/.test(line)).at(-1) ?? `rclone ended with ${code}`, secrets());
        if (auth.mode === 'auto' && attempt < AUTO_ATTEMPTS && NETWORK_FAILURE.test(detail)) {
          auth = { ...auth, url: null, step: 'starting', detail };
          setTimeout(() => {
            void authorise(attempt + 1).catch((error) => {
              auth = { ...auth, state: 'failed', detail: scrub(error.message, secrets()) };
            });
          }, 2000);
          return;
        }
        auth = { ...auth, state: 'failed', url: null, detail };
      }
    });
    // The consent link, once rclone has printed it, so the console can offer it if no browser opened.
    for (let waited = 0; waited < 3000 && auth.url === null && auth.state === 'waiting'; waited += 100) {
      await new Promise((done) => setTimeout(done, 100));
    }
    return state();
  };

  function cancelAuthorise() {
    if (authChild !== null) {
      const child = authChild;
      authChild = null;
      child.kill();
      auth = { ...auth, state: 'cancelled', url: null };
    }
  }

  const check = async () => {
    await findTools(true);
    await Promise.all([checkToken(), checkDrive()]);
    return state();
  };

  return {
    state,
    thunderCall,
    saveToken,
    removeToken,
    saveDrive,
    removeDrive,
    authorise,
    cancelAuthorise: async () => {
      cancelAuthorise();
      return state();
    },
    check,
    stop: cancelAuthorise,
  };
}
