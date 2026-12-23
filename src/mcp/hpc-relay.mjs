// The operator's own server as the way for uploads from the supercomputer to Google Drive.
//
// The platform's proxy lets files in and refuses most of what goes out. The data node is open to
// the operator's own SFTP login, so a server of theirs fetches the results there and sends them on
// to Drive, as a stream. Downloads and mounts never go this way.
//
// That server gets nothing lasting: the login of the supercomputer and an access to Drive of one
// hour lie in its memory while a copy runs (scripts/hpc/relay.sh). New access after an hour is
// asked of this computer, through the same ssh connection, from a small server on 127.0.0.1 that
// answers to one secret address only. Its own password or passphrase is kept apart from the
// supercomputer's, encrypted, and never offered to Tabby.
import { spawn } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { passwordDesk, passwordKeeper } from './hpc-secrets.mjs';
import { classify } from './hpc-shell.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'hpc', 'relay.sh');
const FIELDS = ['enabled', 'mode', 'host', 'port', 'user', 'via', 'key_file', 'password', 'passphrase', 'clear_passphrase', 'transfers', 'chunk_mb'];
const CHUNKS = [8, 16, 32, 64, 128];
/** Google's refusal of uploads past 750 GB a day (or of too many at once): it passes with time. */
export const DRIVE_CAP = /uploadLimitExceeded|userRateLimitExceeded|upload limit|User rate limit exceeded/i;
// Google named its daily upload limit (rclone says so with --drive-stop-on-upload-limit).
export const UPLOAD_CAP = /uploadLimitExceeded|upload limit/i;
// Not tried again by itself with the same login: the server may ban an address that keeps trying.
const HOLDS = new Set(['denied', 'host_key', 'key_permissions', 'key_unreadable']);

const b64 = (text) => Buffer.from(String(text), 'utf8').toString('base64');
const short = (text, n = 300) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const refusal = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const invalid = (message) => refusal('INVALID_ARGUMENT', message);
const notSet = () => refusal('NOT_SET_UP', 'no server is set up for uploads', 409);
const refusedThere = (text) => /unable to authenticate|handshake failed|no supported methods/i.test(text);
// The server of the operator is off campus: there the platform may hold a login until the account's
// owner allows it in the Jiaowoban app or by mail, and lets it run out when nobody does.
const lateThere = (text) => /handshake failed[^\n]*(i\/o timeout|deadline exceeded|connection timed out|connection reset|EOF)/i.test(text);
const bare = (text) => String(text ?? '').replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d (ERROR|CRITICAL|NOTICE)\s*:\s*/, '').replace(/^Failed to create file system for "[^"]*": (NewFs: )?/, '');
/** Said when the platform did not let the upload server in: it lets it in again by itself, mostly within minutes. */
export const NOT_LET_IN = /ssh: unable to authenticate|refused the login that came from the upload server/i;
const refusalOf = (text, stamp) => (refusedThere(text) ? { refused: stamp, why: lateThere(text) ? 'late' : 'refused' } : {});
/** What became of the login with a password; undefined when it did not fail. */
const loginOf = (stdout, stamp) => {
  const [, secs, said] = /^HPC_LOGIN=FAIL (\d+) (.*)$/m.exec(stdout) ?? [];
  return secs === undefined ? undefined : { ok: false, detail: `${short(said, 400)} (${secs} s)`, refused: stamp, why: Number(secs) >= 60 && /timed out|Connection (closed|reset)/i.test(said) ? 'late' : 'refused' };
};

/**
 * The refusal that keeps the server from logging in at `place`, if one stands. A password that was turned down is not
 * sent again anywhere, for both platforms take the same one and lock who goes on: the last word counts, until the
 * operator checks. A key locks nobody out and a node may refuse it for a moment only: that holds back this platform
 * alone, and for a quarter of an hour.
 */
export function standingRefusal(probes, place, from, now = Date.now()) {
  const said = Object.entries(probes ?? {}).filter(([where, one]) => (from.key ? where === place : where.split('@')[1] === from.user) && [one.refused, one.accepted].includes(from.stamp)).map(([, one]) => one);
  const [last] = said.sort((x, y) => Date.parse(y.at) - Date.parse(x.at));
  if (last?.refused === undefined || (from.key && now - Date.parse(last.at) >= 900_000)) return undefined;
  return last;
}

/** The settings from what was entered. Passwords are not among them: they are kept encrypted. */
export function validateRelayInput(given, old = null) {
  for (const key of Object.keys(given)) if (!FIELDS.includes(key)) throw invalid(`unknown field ${short(key, 40)}`);
  const pick = (key, fallback) => given[key] ?? old?.[key] ?? fallback;
  const whole = (key, fallback, low, high) => {
    const value = pick(key, fallback);
    if (String(value).trim() === '' || !Number.isInteger(Number(value)) || Number(value) < low || Number(value) > high) throw invalid(`${key} is a whole number from ${low} to ${high}`);
    return Number(value);
  };
  const host = String(pick('host', '')).trim();
  // Neither an option of ssh nor anything a shell would read.
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/.test(host)) throw invalid('host is the name or address of the server');
  const user = String(pick('user', '')).trim();
  if (!/^[a-z_][a-z0-9_.-]{0,63}$/i.test(user)) throw invalid('user is the account on that server');
  // The server first: the platform's proxy refuses most files that are not text.
  const mode = pick('mode', 'always');
  if (!['fallback', 'always'].includes(mode)) throw invalid('mode is fallback or always');
  const via = pick('via', 'key');
  if (!['key', 'password'].includes(via)) throw invalid('via is key or password');
  const chunk = Number(pick('chunk_mb', 32));
  if (!CHUNKS.includes(chunk)) throw invalid(`chunk_mb is one of ${CHUNKS.join(', ')}`);
  for (const key of ['password', 'passphrase']) if (String(given[key] ?? '').length > 512 || /[\0\r\n]/.test(String(given[key] ?? ''))) throw invalid(`that is not a ${key}`);
  const next = { enabled: pick('enabled', false) === true, mode, host, port: whole('port', 22, 1, 65535), user, via, transfers: whole('transfers', 4, 1, 8), chunk_mb: chunk };
  if (via === 'key') {
    const key = String(pick('key_file', '')).trim().replace(/^"|"$/g, '');
    if (!isAbsolute(key) || /["\r\n]/.test(key) || !existsSync(key)) throw refusal('KEY_NOT_FOUND', 'key_file is the full path of the private key on this computer');
    if (!/PRIVATE KEY/.test(readFileSync(key, 'utf8').slice(0, 200))) throw refusal('NOT_A_KEY', 'that file is not a private key');
    next.key_file = key;
  }
  return next;
}

/** The Drive remote as that server gets it: nothing that outlives the hour, and where new access is asked for. */
export function relayDriveLines(lines, url) {
  const kept = lines.filter((line) => !/^(token|token_url|auth_url|client_id|client_secret|service_account\w*)\s*=/.test(line));
  const found = lines.find((line) => /^token\s*=/.test(line));
  if (found === undefined) return kept;
  const { access_token, expiry } = JSON.parse(found.replace(/^token\s*=\s*/, ''));
  const token = { access_token, token_type: 'Bearer', ...(url ? { refresh_token: 'agora-broker' } : {}), expiry };
  return [...kept, 'client_id = agora-relay', 'client_secret = agora-relay', ...(url ? [`token_url = ${url}`] : []), `token = ${JSON.stringify(token)}`];
}

/** Gives a running copy new access to Drive, an hour each: at a secret address, on this computer only. */
export async function startTokenBroker(renew) {
  const nonce = randomBytes(24).toString('hex');
  const server = createServer((request, response) => {
    const answer = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
      response.end(body);
    };
    request.resume();
    if (request.method === 'GET' && request.url === `/ping/${nonce}`) return answer(200, '"ok"');
    if (renew === undefined || request.method !== 'POST' || request.url !== `/token/${nonce}`) return answer(404, '{}');
    return void renew().then(({ text, expires }) => {
      answer(200, JSON.stringify({ access_token: JSON.parse(text).access_token, token_type: 'Bearer', expires_in: Math.max(1, Math.floor((expires - Date.now()) / 1000)) }));
    }).catch(() => answer(503, '{"error":"temporarily_unavailable"}'));
  });
  await new Promise((done, failed) => {
    server.once('error', failed);
    server.listen(0, '127.0.0.1', done);
  });
  return {
    port: server.address().port,
    nonce,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

// What ssh remarks on by itself is no reason for anything.
const spoken = (stderr) => stderr.trim().split('\n').filter((line) => !/^(\*\* |Warning: (Permanently added|remote port forwarding failed))/.test(line));

/**
 * `getConfig`/`setConfig` hold the settings (no secrets), `getState`/`setState` what the last check
 * found. `source(place, {sample})` gives the login of the supercomputer for one copy: {host, port?,
 * user, known, algorithms?, key?, cert?, password?, stamp, sample?, done?}. `drive()` gives
 * {lines, renew?}: the Drive remote with an access of an hour, and how a new one is made.
 */
export function createUploadRelay({ dir, env = process.env, getConfig, setConfig, getState, setState, source, drive, beatMs = 30_000 }) {
  const secrets = passwordKeeper({ dir, env, name: 'relay-secrets.json' });
  const desk = passwordDesk({ dir, keeper: secrets, bridge: () => undefined, mayTell: () => false });
  const hosts = join(dir, 'relay_known_hosts');
  const open = new Set();
  let uploading = 0;
  let checking;
  let stopped = false;
  // Counts the logins entered: what was started with an earlier one neither goes on nor is noted.
  let entered = 0;
  // A server that takes a password as a question only.
  let asksBack = false;

  const stampOf = (path) => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return 0;
    }
  };
  const loginKey = (cfg) => [cfg.host, cfg.port, cfg.user, cfg.via, ...(cfg.via === 'key' ? [cfg.key_file, stampOf(cfg.key_file), secrets.stamp('passphrase')] : [secrets.stamp('password')])].join('|');
  const status = () => getState() ?? { state: 'unchecked' };
  const note = (part) => setState({ ...status(), ...part });
  const probed = (place, entry) => note({ hpc_probes: { ...status().hpc_probes, [place]: { at: new Date().toISOString(), ...entry } } });

  function sshArgs(cfg, forward) {
    // ACM_HPC_RELAY_SSH_AT ("host:port") is for tests.
    const at = env.ACM_HPC_RELAY_SSH_AT?.split(':');
    const asked = cfg.via === 'password' || secrets.has('passphrase');
    return [
      '-T', '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile="${hosts}"`,
      '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=4', '-o', `BatchMode=${asked ? 'no' : 'yes'}`,
      ...(cfg.via === 'key' ? ['-i', cfg.key_file, '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey']
        : ['-o', 'PubkeyAuthentication=no', '-o', 'NumberOfPasswordPrompts=1', '-o', `PreferredAuthentications=${asksBack ? 'keyboard-interactive' : 'password'}`]),
      ...(forward ? ['-o', 'ExitOnForwardFailure=no', '-R', `127.0.0.1:${forward.there}:127.0.0.1:${forward.here}`] : []),
      ...(at ? ['-o', `HostName=${at[0]}`, '-o', `Port=${at[1]}`] : ['-p', String(cfg.port)]),
      `${cfg.user}@${cfg.host}`,
    ];
  }

  /** The script there, once. `payload` follows it; with `hold` the copy there lives as long as this end. */
  function once(cfg, words, { payload, forward, hold = false, on = () => undefined, heard = () => undefined, adopt = () => undefined, timeoutMs } = {}) {
    let asked = false;
    const mine = entered;
    const wanted = cfg.via === 'password' ? 'password' : secrets.has('passphrase') ? 'passphrase' : undefined;
    const program = env.ACM_HPC_RELAY_SSH || 'ssh';
    const args = [...sshArgs(cfg, forward), 'bash', '-s', '--', ...words.map(String)];
    const options = { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...env, ...(wanted ? desk.ticket(wanted, () => { asked = true; }, () => mine === entered) : {}) } };
    return new Promise((resolve) => {
      const child = program.toLowerCase().endsWith('.mjs') ? spawn(process.execPath, [program, ...args], options) : spawn(program, args, options);
      open.add(child);
      adopt(child);
      let stdout = '';
      let stderr = '';
      const limit = timeoutMs && setTimeout(() => child.kill(), timeoutMs);
      const beat = hold && setInterval(() => child.stdin.write('\n'), beatMs);
      const done = (code) => {
        clearTimeout(limit);
        clearInterval(beat);
        open.delete(child);
        resolve({ code, stdout, stderr, asked, connected: /^RELAY=1\s*$/m.test(stdout) });
      };
      child.stdin.on('error', () => undefined);
      child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-20_000); heard(stdout); });
      child.stderr.on('data', (chunk) => {
        stderr = `${stderr}${chunk}`.slice(-6000);
        const last = spoken(stderr).at(-1);
        if (last) on(short(last, 200));
      });
      child.on('error', (error) => {
        stderr += error.message;
        done(255);
      });
      child.on('close', (code) => done(code ?? 255));
      child.stdin.write(`${readFileSync(SCRIPT, 'utf8').replaceAll('\r', '')}\n`);
      if (payload !== undefined) child.stdin.write(`${Object.entries(payload).map(([name, data]) => `FILE ${name} ${Buffer.from(data).toString('base64')}\n`).join('')}END\n`);
      if (!hold) child.stdin.end();
    });
  }
  /** What knocks at the server with one login goes one after the other until it is let in. */
  const knocking = new Map();
  async function run(cfg, words, options = {}) {
    const key = loginKey(cfg);
    const before = knocking.get(key);
    const mine = entered;
    let pass;
    const turn = new Promise((done) => { pass = done; });
    knocking.set(key, turn);
    try {
      await before;
      // Stopped while it waited for its turn: it does not begin.
      if (options.wanted && !options.wanted()) return { code: 1, stdout: '', stderr: 'stopped', connected: true };
      // Refused for the one before: not sent again, but for a check of the operator.
      if (!options.anyway && mine === entered && HOLDS.has(status().state) && status().key === key) return { code: 255, stdout: '', stderr: 'this login was refused before', connected: false };
      return await knock(cfg, words, { ...options, heard: (stdout) => {
        if (/^RELAY=1\s*$/m.test(stdout)) pass();
        options.heard?.(stdout);
      } }, mine);
    } finally {
      pass();
      if (knocking.get(key) === turn) knocking.delete(key);
    }
  }
  /** One login; a wrong password is sent once. Notes how the login stands when there was none. */
  async function knock(cfg, words, options, mine) {
    const key = loginKey(cfg);
    const gone = () => stopped || mine !== entered;
    if (gone()) return { code: 255, stdout: '', stderr: 'stopped', connected: false };
    let told = await once(cfg, words, options);
    if (!told.connected && !gone() && cfg.via === 'password' && !told.asked && !asksBack && classify(told.stderr) === 'denied') {
      asksBack = true;
      told = await once(cfg, words, options);
      if (!told.connected) asksBack = false;
    }
    if (!told.connected && !gone()) {
      const said = spoken(told.stderr).slice(-2).join(' ');
      note({ state: classify(told.stderr), key, checked_at: new Date().toISOString(), detail: short(said, 240) || null });
    }
    return told;
  }
  const way = async (renew) => {
    const broker = await startTokenBroker(renew);
    return { broker, forward: { here: broker.port, there: randomInt(49152, 61000) } };
  };

  /** What a probe and a copy hand over: the login of the supercomputer, and for a copy Drive. */
  function papers(from, connections, driveLines, extra = []) {
    const line = (key, value) => (value ? [`${key} = ${value}`] : []);
    const conf = [
      '[HPCSFTP]', 'type = sftp',
      ...(from.key ? [
        `host = ${from.host}`, ...line('port', from.port), `user = ${from.user}`, 'key_file = @DIR@/hpc_key', ...(from.cert ? ['pubkey_file = @DIR@/hpc_cert.pub'] : []),
        'known_hosts_file = @DIR@/known_hosts', ...line('host_key_algorithms', from.algorithms),
      ] : ['ssh = ssh -F @DIR@/ssh.conf -o BatchMode=yes -o ProxyCommand=false hpc'] /* through the one login or not at all */),
      // No checksums are computed there: the platform forbids heavy work on its nodes.
      'shell_type = none', 'disable_hashcheck = true', `connections = ${connections}`, `idle_timeout = ${from.key ? '5m' : 0}`,
      ...(driveLines ? ['', '[gdrive]', ...driveLines] : []), ...(extra.length ? ['', ...extra] : []), '',
    ].join('\n');
    // The one login of an account with a password, which every connection of rclone goes through.
    const ssh = [
      'Host hpc', `HostName ${from.host}`, `Port ${from.port || 22}`, `User ${from.user}`, 'UserKnownHostsFile @DIR@/known_hosts', 'GlobalKnownHostsFile /dev/null', 'StrictHostKeyChecking yes',
      ...(from.algorithms ? [`HostKeyAlgorithms ${from.algorithms.split(' ').join(',')}`] : []), 'PubkeyAuthentication no', 'PreferredAuthentications keyboard-interactive,password', 'NumberOfPasswordPrompts 1',
      'ConnectTimeout 30', 'ServerAliveInterval 30', 'ServerAliveCountMax 4', 'ControlPath @DIR@/ctl', 'ControlPersist 120', '',
    ].join('\n');
    return { ...(from.key ? { hpc_key: from.key } : { hpc_pass: from.password, 'ssh.conf': ssh }), ...(from.cert ? { 'hpc_cert.pub': from.cert } : {}), known_hosts: from.known, 'rclone.conf': conf };
  }

  async function checkNow(place) {
    const cfg = getConfig();
    if (cfg === null) throw notSet();
    const key = loginKey(cfg);
    const mine = entered;
    const { broker, forward } = await way();
    try {
      const told = await run(cfg, ['check', `http://127.0.0.1:${forward.there}/ping/${broker.nonce}`], { forward, timeoutMs: 280_000, anyway: true });
      if (!told.connected || stopped || mine !== entered) return;
      const has = (name) => new RegExp(`^${name}=(.*?)\\s*$`, 'm').exec(told.stdout)?.[1];
      const state = told.code === 0 ? 'ok' : has('SHM') === 'NO' ? 'no_shm' : has('RCLONE') === 'NONE' || has('CURL') === 'NONE' ? 'no_rclone' : has('GOOGLE') === 'FAIL' ? 'no_google' : 'unreachable';
      note({
        state, key, checked_at: new Date().toISOString(), detail: state === 'ok' ? null : short(spoken(told.stderr).join(' '), 240) || null,
        rclone_version: has('RCLONE_VER') ?? null, shm_ok: has('SHM')?.startsWith('OK') ?? null, shm_avail_mb: Number(has('SHM')?.split(' ')[1]) || null,
        google_ok: has('GOOGLE') === undefined ? null : has('GOOGLE') === 'OK', tunnel_ok: has('TUNNEL') === undefined ? null : has('TUNNEL') === 'OK',
      });
      if (state === 'ok' && place !== undefined) await probe(cfg, place);
    } finally {
      broker.close();
    }
  }
  /** One login with a password at a time for an account, so that a wrong one is sent once. `go` gets what to call when it stands. */
  const entering = new Map();
  async function inTurn(from, go) {
    if (from.key) {
      const told = await go(() => undefined);
      // Refused for a moment, as the data node does now and then: asked once more, and only then written down.
      if (stopped || !told?.connected || told.code === 0 || !refusedThere(told.stderr) || lateThere(told.stderr)) return told;
      await new Promise((on) => setTimeout(on, beatMs));
      return stopped ? told : go(() => undefined);
    }
    // Both platforms take the same password.
    const key = `${from.user}|${from.stamp}`;
    const before = entering.get(key);
    let pass;
    const mine = new Promise((done) => { pass = done; });
    entering.set(key, mine);
    void mine.then(() => { if (entering.get(key) === mine) entering.delete(key); });
    try {
      await before;
      // A refusal is written down by `go` before the next one may look.
      return await go((stdout) => { if (/^HPC_LOGIN=OK\s*$/m.test(stdout)) pass(); });
    } finally {
      pass();
    }
  }
  const refusalFor = (place, from) => standingRefusal(status().hpc_probes, place, from);
  async function probe(cfg, place) {
    let from;
    const mine = entered;
    const gone = () => stopped || mine !== entered;
    try {
      from = await source(place, { sample: true });
      if (gone()) return;
      await inTurn(from, async (heard) => {
        const told = await run(cfg, ['probe', b64(from.sample)], { payload: papers(from, 1), timeoutMs: 420_000, hold: true, heard });
        if (gone()) return;
        const [, bytes, ms] = /^HPC_PROBE=OK (\d+) (\d+)\s*$/m.exec(told.stdout) ?? [];
        const why = /^HPC_PROBE=FAIL (.*)$/m.exec(told.stdout)?.[1] ?? told.stderr;
        probed(place, bytes === undefined ? loginOf(told.stdout, from.stamp) ?? { ok: false, detail: short(bare(why), 240) || 'no answer', ...refusalOf(why, from.stamp) } : { ok: true, accepted: from.stamp, detail: null, mb_per_sec: Math.round(Number(bytes) / 1e5 / Math.max(0.001, Number(ms) / 1000)) / 10 });
      });
    } catch (error) {
      if (!gone()) probed(place, { ok: false, detail: short(error.message, 240) });
    } finally {
      await from?.done?.();
    }
  }
  function check({ place } = {}) {
    // One after the other: each is a login.
    const mine = (checking ?? Promise.resolve()).then(() => checkNow(place));
    const settled = mine.catch(() => undefined).finally(() => { if (checking === settled) checking = undefined; });
    checking = settled;
    return mine;
  }

  /** Another login from here on. A copy keeps the one it has: it may have to log in again. */
  function anew() {
    if (uploading > 0) throw refusal('COPY_RUNNING', 'a copy is going through that server: stop it or wait', 409);
    entered += 1;
    checking = undefined;
    for (const child of open) child.kill();
  }
  async function save(given) {
    const old = getConfig();
    const next = validateRelayInput(given, old);
    const password = String(given.password ?? '');
    const passphrase = String(given.passphrase ?? '');
    // What was entered for one server is never sent to another.
    const changed = old === null || old.via !== next.via || old.key_file !== next.key_file || password !== '' || passphrase !== '' || given.clear_passphrase === true;
    const moved = old !== null && (old.host !== next.host || old.port !== next.port || old.user !== next.user);
    if (next.via === 'password' && password === '' && (moved || !secrets.has('password'))) throw refusal('PASSWORD_NEEDED', moved ? 'another server or user: enter the password again' : 'enter the password of that server');
    if (changed || moved) anew();
    if (next.via !== 'password') secrets.drop('password');
    else if (password !== '') await secrets.set('password', password);
    if (next.via !== 'key' || given.clear_passphrase === true || (old?.key_file !== undefined && old.key_file !== next.key_file)) secrets.drop('passphrase');
    if (next.via === 'key' && passphrase !== '') await secrets.set('passphrase', passphrase);
    asksBack = false;
    const probes = moved ? undefined : status().hpc_probes;
    setConfig(next);
    setState({ state: 'unchecked', ...(probes ? { hpc_probes: probes } : {}) });
  }

  /** A copy from the supercomputer to Drive. Resolves with { code, detail, through }. */
  async function upload({ id = randomBytes(6).toString('hex'), place, there, to, on, adopt, wanted = () => true }) {
    const cfg = getConfig();
    if (cfg?.enabled !== true) throw refusal('NOT_SET_UP', 'the upload server is switched off', 409);
    const now = status();
    if (HOLDS.has(now.state) && now.key === loginKey(cfg)) throw refusal('RELAY_HELD', `the upload server refused the login (${now.state}): the operator looks at it at the console`, 503);
    const through = `vps (${cfg.host})`;
    uploading += 1;
    let from;
    try {
      from = await source(place);
      const free = () => {
        const held = refusalFor(place, from);
        if (held !== undefined) throw refusal('RELAY_HELD', held.why === 'late' ? 'nobody allowed the login of the upload server at the supercomputer: the operator starts a check at the console (Settings, SJTU) and allows it in the Jiaowoban app or by mail' : 'the supercomputer refused the login that came from the upload server: the operator checks it at the console, for repeated tries get an address banned', 503);
      };
      free();
      const few = from.key === undefined;
      for (let attempt = 0; ; attempt += 1) {
        const { lines, renew } = await drive();
        const { broker, forward } = await way(renew);
        let told;
        try {
          const url = renew && `http://127.0.0.1:${forward.there}/token/${broker.nonce}`;
          if (!wanted() || stopped) return { code: 1, detail: 'stopped', through };
          told = await inTurn(from, async (heard) => {
            free();
            if (!wanted() || stopped) return { code: 1, stdout: '', stderr: 'stopped', connected: true };
            const done = await run(cfg, ['upload', b64(there), b64(to), cfg.transfers, cfg.chunk_mb, b64(id)], { payload: papers(from, cfg.transfers, relayDriveLines(lines, url)), forward, hold: true, on, adopt, heard, wanted });
            const failed = loginOf(done.stdout, from.stamp);
            if (failed) probed(place, failed);
            return done;
          });
        } finally {
          broker.close();
        }
        if (told.code === 0) return { code: 0, detail: '', through };
        const capped = DRIVE_CAP.test(told.stderr);
        const login = loginOf(told.stdout, from.stamp);
        if (login) return { code: told.code || 1, detail: login.detail, through };
        // Cut off on the way: rclone goes on with what is missing. A password goes out again only after a login that stood.
        if (told.connected && told.code === 255 && (few ? attempt < 1 && /^HPC_LOGIN=OK\s*$/m.test(told.stdout) : attempt < 3) && wanted() && !stopped) {
          await new Promise((go) => setTimeout(go, Math.min(5000, beatMs)));
          continue;
        }
        if (/^HPC_LOGIN=LOST\s*$/m.test(told.stdout) && attempt < 1 && wanted() && !stopped) continue;
        const said = spoken(told.stderr);
        let detail = short(bare(said.filter((line) => /ERROR|CRITICAL|Failed|limit/i.test(line)).at(-1) ?? said.at(-1) ?? ''), 240);
        if (!told.connected) detail = `the upload server could not be used (${status().state}): ${detail}`;
        else if (refusedThere(told.stderr)) probed(place, { ok: false, detail, ...refusalOf(told.stderr, from.stamp) });
        else if (/^TUNNEL=NO\s*$/m.test(told.stdout) && /token expired|invalid_grant|couldn't fetch token|\b401\b/i.test(told.stderr)) detail = `the access to Drive ended after an hour, and the server allows no tunnel to renew it: AllowTcpForwarding yes in its sshd_config (${detail})`;
        return { code: told.code || 1, detail: capped && !DRIVE_CAP.test(detail) ? `Drive's upload limit (750 GB a day) is reached: ${detail}` : detail, through, ...(capped ? { capped } : {}) };
      }
    } finally {
      uploading -= 1;
      await from?.done?.();
    }
  }

  /**
   * The files of a commit, fetched by the server and put on the supercomputer at `to` as an
   * archive. Resolves with its sha256 and the commit object, which the supercomputer checks.
   */
  async function code({ place, url, commit, to, secret }) {
    const cfg = getConfig();
    if (cfg?.enabled !== true) throw refusal('NOT_SET_UP', 'the upload server is switched off', 409);
    const now = status();
    if (HOLDS.has(now.state) && now.key === loginKey(cfg)) throw refusal('RELAY_HELD', `the upload server refused the login (${now.state}): the operator looks at it at the console`, 503);
    uploading += 1;
    let from;
    try {
      from = await source(place);
      const held = refusalFor(place, from);
      if (held !== undefined) throw refusal('RELAY_HELD', 'the supercomputer does not let the upload server in now: the operator checks it at the console (Settings, SJTU)', 503);
      const told = await inTurn(from, async (heard) => {
        const done = await run(cfg, ['code', b64(url), b64(commit), b64(to)], { payload: { ...papers(from, 1), ...(secret ? { gh_token: secret } : {}) }, hold: true, heard, timeoutMs: 30 * 60_000 });
        const failed = loginOf(done.stdout, from.stamp);
        if (failed) probed(place, failed);
        return done;
      });
      if (from.key && told.code !== 0 && refusedThere(told.stderr)) probed(place, { ok: false, detail: short(bare(told.stderr), 240), ...refusalOf(told.stderr, from.stamp) });
      const has = (name) => new RegExp(`^${name}=(.*?)\\s*$`, 'm').exec(told.stdout)?.[1];
      if (told.code === 0 && /^[0-9a-f]{64}$/.test(has('CODE_SHA') ?? '') && has('CODE_OBJ')) return { sha256: has('CODE_SHA'), commitObject: has('CODE_OBJ'), bytes: Number(has('CODE_BYTES')) || null };
      const said = spoken(told.stderr);
      const why = loginOf(told.stdout, from.stamp)?.detail ?? (has('GIT') === 'NONE' ? 'the upload server has no git and could not install it (it needs root or sudo without a password there): install git there' : has('CODE') ?? short(bare(said.filter((line) => /ERROR|CRITICAL|Failed|fatal/i.test(line)).at(-1) ?? said.at(-1) ?? ''), 240));
      throw refusal('CODE_SHIP_FAILED', `the upload server could not bring the code${told.connected ? '' : ` (${status().state})`}: ${why || 'no answer'}`, 502);
    } finally {
      uploading -= 1;
      await from?.done?.();
    }
  }

  /**
   * Files of another machine of the operator (a Thunder instance) that Drive did not take, put on
   * the supercomputer at `to`: a stream through the server, which keeps the instance's key in
   * memory while it runs. `list` names them under `root` there. Resolves with { code, detail }.
   */
  async function park({ place, machine, root, list, to, on, adopt, wanted = () => true }) {
    const cfg = getConfig();
    if (cfg?.enabled !== true) throw refusal('NOT_SET_UP', 'the upload server is switched off', 409);
    const now = status();
    if (HOLDS.has(now.state) && now.key === loginKey(cfg)) throw refusal('RELAY_HELD', `the upload server refused the login (${now.state}): the operator looks at it at the console`, 503);
    uploading += 1;
    let from;
    try {
      from = await source(place);
      const held = refusalFor(place, from);
      if (held !== undefined) throw refusal('RELAY_HELD', 'the supercomputer does not let the upload server in now: the operator checks it at the console (Settings, SJTU)', 503);
      const thunder = ['[THUNDER]', 'type = sftp', `host = ${machine.host}`, `port = ${machine.port}`, `user = ${machine.user}`, 'key_file = @DIR@/thunder_key', 'known_hosts_file = @DIR@/thunder_hosts', 'shell_type = none', 'disable_hashcheck = true', 'connections = 4'];
      if (!wanted() || stopped) return { code: 1, detail: 'stopped' };
      const told = await inTurn(from, async (heard) => {
        const done = await run(cfg, ['park', b64(root), b64(to)], { payload: { ...papers(from, 4, undefined, thunder), thunder_key: machine.key, thunder_hosts: machine.known, files_list: `${list.join('\n')}\n` }, hold: true, on, adopt, heard, wanted });
        const failed = loginOf(done.stdout, from.stamp);
        if (failed) probed(place, failed);
        return done;
      });
      if (told.code === 0) return { code: 0, detail: '' };
      const said = spoken(told.stderr);
      const detail = loginOf(told.stdout, from.stamp)?.detail ?? short(bare(said.filter((line) => /ERROR|CRITICAL|Failed/i.test(line)).at(-1) ?? said.at(-1) ?? ''), 240);
      return { code: told.code || 1, detail: told.connected ? detail : `the upload server could not be used (${status().state}): ${detail}` };
    } finally {
      uploading -= 1;
      await from?.done?.();
    }
  }

  /**
   * A folder of the supercomputer to Backblaze B2, as a stream through the server: `lend()` gives
   * the lines of a remote B2STORE with a key lent for this copy, held in memory there only.
   * `to` is "bucket/path". Resolves with { code, detail, through }.
   */
  async function store({ id = randomBytes(6).toString('hex'), place, there, to, lend, on, adopt, wanted = () => true, back = false }) {
    const cfg = getConfig();
    if (cfg?.enabled !== true) throw refusal('NOT_SET_UP', 'the upload server is switched off', 409);
    const now = status();
    if (HOLDS.has(now.state) && now.key === loginKey(cfg)) throw refusal('RELAY_HELD', `the upload server refused the login (${now.state}): the operator looks at it at the console`, 503);
    const through = `vps (${cfg.host})`;
    uploading += 1;
    let from;
    try {
      from = await source(place);
      const held = refusalFor(place, from);
      if (held !== undefined) throw refusal('RELAY_HELD', 'the supercomputer does not let the upload server in now: the operator checks it at the console (Settings, SJTU)', 503);
      if (!wanted() || stopped) return { code: 1, detail: 'stopped', through };
      const lines = await lend();
      const told = await inTurn(from, async (heard) => {
        if (!wanted() || stopped) return { code: 1, stdout: '', stderr: 'stopped', connected: true };
        // `back`: the other way, from the bucket to the supercomputer, with a key that may only read.
        const done = await run(cfg, back ? ['bring', b64(to), b64(there), cfg.transfers, b64(id)] : ['store', b64(there), b64(to), cfg.transfers, b64(id), Math.max(5, Number(cfg.chunk_mb) || 64)], { payload: papers(from, cfg.transfers, undefined, lines), hold: true, on, adopt, heard, wanted });
        const failed = loginOf(done.stdout, from.stamp);
        if (failed) probed(place, failed);
        return done;
      });
      if (told.code === 0) return { code: 0, detail: '', through };
      const said = spoken(told.stderr);
      const detail = loginOf(told.stdout, from.stamp)?.detail ?? short(bare(said.filter((line) => /ERROR|CRITICAL|Failed/i.test(line)).at(-1) ?? said.at(-1) ?? ''), 240);
      return { code: told.code || 1, detail: told.connected ? detail : `the upload server could not be used (${status().state}): ${detail}`, through };
    } finally {
      uploading -= 1;
      await from?.done?.();
    }
  }

  /**
   * What Backblaze B2 holds at `from` ("bucket/path") to Drive at `to`, through the server and
   * in its memory only: for what is important, and so kept in both. `lend()` gives the lines of
   * a remote B2STORE with a key lent for this copy. Resolves with { code, detail, through, capped }.
   */
  async function promote({ id = randomBytes(6).toString('hex'), from, to, lend, on, adopt, wanted = () => true }) {
    const cfg = getConfig();
    if (cfg?.enabled !== true) throw refusal('NOT_SET_UP', 'the upload server is switched off', 409);
    const now = status();
    if (HOLDS.has(now.state) && now.key === loginKey(cfg)) throw refusal('RELAY_HELD', `the upload server refused the login (${now.state}): the operator looks at it at the console`, 503);
    const through = `vps (${cfg.host})`;
    uploading += 1;
    try {
      const { lines, renew } = await drive();
      const { broker, forward } = await way(renew);
      let told;
      try {
        const url = renew && `http://127.0.0.1:${forward.there}/token/${broker.nonce}`;
        if (!wanted() || stopped) return { code: 1, detail: 'stopped', through };
        const store = await lend();
        const conf = ['[gdrive]', ...relayDriveLines(lines, url), '', ...store, ''].join('\n');
        told = await run(cfg, ['promote', b64(from), b64(to), cfg.transfers, cfg.chunk_mb, b64(id)], { payload: { 'rclone.conf': conf }, forward, hold: true, on, adopt, wanted });
      } finally {
        broker.close();
      }
      if (told.code === 0) return { code: 0, detail: '', through };
      const capped = DRIVE_CAP.test(told.stderr);
      const said = spoken(told.stderr);
      let detail = short(bare(said.filter((line) => /ERROR|CRITICAL|Failed|limit/i.test(line)).at(-1) ?? said.at(-1) ?? ''), 240);
      if (!told.connected) detail = `the upload server could not be used (${status().state}): ${detail}`;
      return { code: told.code || 1, detail: capped && !DRIVE_CAP.test(detail) ? `Drive's upload limit (750 GB a day) is reached: ${detail}` : detail, through, ...(capped ? { capped } : {}) };
    } finally {
      uploading -= 1;
    }
  }

  return {
    on: () => getConfig()?.enabled === true,
    code,
    park,
    store,
    /** What the bucket holds at `to` ("bucket/path"), to the folder `there` of the supercomputer. */
    bring: (asked) => store({ ...asked, back: true }),
    promote,
    always: () => getConfig()?.enabled === true && getConfig().mode === 'always',
    host: () => getConfig()?.host,
    view() {
      const cfg = getConfig();
      if (cfg === null) return null;
      const { hpc_probes = {}, ...seen } = status();
      return {
        ...cfg, key_file: cfg.key_file ?? '', password_saved: secrets.has('password'), passphrase_saved: secrets.has('passphrase'),
        status: {
          state: checking !== undefined ? 'checking' : seen.state, checked_at: seen.checked_at ?? null, detail: seen.detail ?? null, rclone_version: seen.rclone_version ?? null,
          shm_ok: seen.shm_ok ?? null, shm_avail_mb: seen.shm_avail_mb ?? null, google_ok: seen.google_ok ?? null, tunnel_ok: seen.tunnel_ok ?? null,
          hpc_probes: Object.fromEntries(Object.entries(hpc_probes).map(([place, { refused, accepted, ...one }]) => [place, one])),
        },
      };
    },
    save,
    check,
    upload,
    toggle(enabled) {
      const cfg = getConfig();
      if (cfg === null) throw notSet();
      setConfig({ ...cfg, enabled });
    },
    remove() {
      anew();
      for (const name of ['password', 'passphrase']) secrets.drop(name);
      setConfig(null);
      setState(undefined);
    },
    forgetHost() {
      const cfg = getConfig();
      if (cfg === null) throw notSet();
      const at = env.ACM_HPC_RELAY_SSH_AT?.split(':');
      const [host, port] = at ?? [cfg.host, cfg.port];
      const names = [host, `[${host}]:${port}`];
      if (existsSync(hosts)) writeFileSync(hosts, readFileSync(hosts, 'utf8').split('\n').filter((line) => !line.split(' ')[0].split(',').some((name) => names.includes(name))).join('\n'));
      note({ state: 'unchecked' });
    },
    stop() {
      stopped = true;
      for (const child of open) child.kill();
      desk.stop();
    },
  };
}
