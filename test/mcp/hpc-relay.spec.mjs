// Uploads through a server of the operator's: the server is a bash in WSL Ubuntu, the data node a
// real SFTP server there, rclone is the real one on every side, and a folder stands in for Drive.
// Its logins are tried with the real ssh. Neither the platform nor Google is ever asked.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import { startExec } from '../../src/mcp/exec.mjs';
import { startHpc } from '../../src/mcp/hpc.mjs';
import { judgeSums } from '../../src/mcp/b2.mjs';
import { createUploadRelay, NOT_LET_IN, relayDriveLines, startTokenBroker, validateRelayInput } from '../../src/mcp/hpc-relay.mjs';
import { miniSshd } from '../support/mini-sshd.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const wslOk = process.platform === 'win32' && spawnSync('wsl', ['-d', 'Ubuntu', '-e', 'true'], { timeout: 30000 }).status === 0;
const rclone = [process.env.ACM_RCLONE, join(homedir(), '.acm', 'thunder', 'bin', 'rclone.exe')].find((path) => path && existsSync(path));
const zip = [process.env.ACM_RCLONE_LINUX_ZIP, join(repoRoot, 'build', 'rclone-v1.76.1-linux-amd64.zip'), join(homedir(), '.acm', 'hpc', 'bin', 'rclone-v1.76.1-linux-amd64.zip')].find((path) => path && existsSync(path));
const skip = !wslOk ? 'needs WSL Ubuntu' : !rclone ? 'needs rclone' : !zip ? 'needs rclone-v1.76.1-linux-amd64.zip (from downloads.rclone.org) in build/' : false;
const id = randomBytes(3).toString('hex');
const base = resolve(repoRoot, '..', 'tmp', `relay-spec-${id}`);
const root = `/tmp/acm-relay-${id}`;
const toWsl = (path) => `/mnt/${path[0].toLowerCase()}${path.slice(2).replaceAll('\\', '/')}`;
const wsl = (script) => execFileSync('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', script], { encoding: 'utf8' });
const dataDir = join(base, 'data');
const driveDir = join(base, 'drive');
const key = join(base, 'keys', 'id_hpc');
const vpsKey = join(base, 'keys', 'id_vps');
const VPS_PASSWORD = 'v"ps %pw\' 密';
const HPC_PASSWORD = 'hpc$pw "x" 码';
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const env = { ...process.env };
const told = [];
const servers = [];
let hpc;
let exec;
// What a scope resolves to: set by the test that checks code out.
let codeRun;
const codeSource = {
  resolveRun: async () => { if (!codeRun) throw Object.assign(new Error('no code here'), { code: 'CODE_UNRESOLVED' }); return codeRun; },
  record: async () => ({ recorded: 'ver_1' }),
};

const callCore = async () => ({ ok: true, result: { session_id: 'ses_a', label: 'tester', window: 'w-a', conversation_id: 'cnv_1' } });
const setup = { state: async () => ({ drive: { state: 'ok', remote: 'gdrive' }, tools: { rclone: { path: rclone } } }) };
const fetchImpl = async (url, options = {}) => {
  if (options.method === 'POST') told.push(JSON.parse(options.body));
  return { json: async () => ({ ok: true, result: { settings: { hpc_sessions: true } } }) };
};
const ok = (answer) => {
  assert.ok(answer.ok ?? answer.body?.ok !== false, JSON.stringify(answer.error ?? answer.body));
  return answer.result ?? answer.body;
};
const ui = (method, path, body) => hpc.console({ method, path: `/connectors/hpc${path}`, body });
const drive = (args) => hpc.handle('t', 'hpc_call', { op: 'drive', args });
const run = (op, args, target = 'hpc:pi@tester') => exec.handle('t', 'compute_exec', { target, op, args });
const relayView = async () => ok(await ui('GET', '')).settings.upload_relay;
async function until(test_, what, tries = 120) {
  for (let n = 0; n < tries; n += 1) {
    const value = await test_();
    if (value) return value;
    await pause(250);
  }
  throw new Error(`not in time: ${what}`);
}
const checked = () => until(async () => {
  const view = await relayView();
  return view.status.state !== 'checking' && view.status.state !== 'unchecked' && view;
}, 'the check of the server');
const copied = (copy) => until(async () => {
  const seen = ok(await drive({ action: 'status' })).copies.find((one) => one.id === copy.id);
  return seen.state !== 'running' && seen;
}, 'the copy');
const visits = () => (existsSync(join(base, 'vps.log')) ? readFileSync(join(base, 'vps.log'), 'utf8').trim().split('\n').length : 0);
const inMemory = () => Number(wsl('ls -d /dev/shm/agora-relay.* 2>/dev/null | wc -l'));
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const VPS = { host: 'vps.example.test', port: 22, user: 'root', via: 'key', key_file: vpsKey };
// Backblaze B2 as the supercomputer sees it: keys lent as the lines of a remote, here a folder.
const bucket = { on: false, lent: [], uploads: [], asked: [] };
// What the service wrote to its log.
const said = [];
const b2 = {
  set: () => bucket.on,
  bucket: () => 'labdata',
  lend: async (asked) => {
    const { name } = asked;
    const id = `k${bucket.asked.length + 1}-${Date.now()}`;
    bucket.asked.push(asked);
    bucket.lent.push(id);
    // As at B2: a key that only reads shows the one folder it was lent for, or the one file, and nothing of any other name.
    if (asked.readOnly === true) wsl(`S='${root}/b2store/labdata/${asked.prefix}'; D='${root}/keys/${id}/labdata/${asked.prefix}'; mkdir -p "$(dirname "$D")"; ${asked.file === true ? '[ -f "$S" ] && ln "$S" "$D"' : '[ -d "$S" ] && cp -al "$S" "$D"'}; true`);
    return { id, lines: [`[${name}]`, 'type = alias', `remote = ${root}/${asked.readOnly === true ? `keys/${id}` : 'b2store'}`, ''] };
  },
  giveBack: async (id) => {
    bucket.lent = bucket.lent.filter((one) => one !== id);
    return true;
  },
  lentNow: () => bucket.now ?? [],
  shape: async (path) => ({ f: 'file', d: 'folder' }[wsl(`P='${root}/b2store/labdata/${path}'; if [ -f "$P" ]; then echo f; elif [ -d "$P" ]; then echo d; fi`).trim()]),
  list: async (path) => {
    const out = wsl(`cd '${root}/b2store/labdata/${path}' 2>/dev/null && find . -type f -printf '%s %P\\n' | while read -r S P; do printf '%s %s %s\\n' "$S" "$(sha1sum "$P" | cut -c1-40)" "$P"; done || true`);
    const items = out.split('\n').filter(Boolean).map((line) => { const [size, sha1, ...rest] = line.split(' '); return { path: rest.join(' '), dir: false, size: Number(size), sha1 }; });
    return { path, count: items.length, items };
  },
  verify: async (path, made) => (made === undefined ? { on_b2: `labdata/${path}`, files: 0, bytes: 0, verified: false, checked_by: 'b2', why: 'no list' } : judgeSums(`labdata/${path}`, made, (await b2.list(path)).items)),
  noteUpload: (one) => bucket.uploads.push(one),
};
function start() {
  const say = (line) => { said.push(String(line)); if (said.length > 400) said.shift(); if (process.env.HPC_SPEC_LOG) console.log(line); };
  hpc = startHpc({ coreUrl: 'http://core', adminToken: () => 'x', dataDir, setup, callCore, env, fetchImpl, tickMs: 3600_000, copyPollMs: 400, say, notifyUser: () => undefined, b2 });
  exec = startExec({ dataDir, callCore, coreUrl: 'http://core', adminToken: () => 'x', hpc: hpc.exec, code: codeSource, github: { state: () => ({ state: 'ok' }), value: () => '', gitEnv: () => ({}) }, setup, env, fetchImpl, say, tickMs: 300, pollMs: 300, b2 });
}
/**
 * The supercomputer's SFTP side: rclone serving a folder. With `--dir-cache-time 0s` it stopped answering in the
 * middle of a run (busy, every listing empty), and the tests after it waited for minutes and failed for no fault of
 * the product: at 0s rclone 1.76 clears each folder's cache without pause, thousands of threads waiting for one lock
 * (seen in what it wrote on SIGQUIT). Hence 100ms, which is as good as none here. And before each test it is asked
 * for a listing all the same: one that does not answer in time is made to write where every part
 * of it is (kept beside the test's folder as sftp-stuck-<id>-N.txt), is ended, and a new one takes its place on the same port.
 */
const standIn = {
  port: 0,
  restarts: [],
  command() {
    const keys = toWsl(join(base, 'keys'));
    return `exec ${root}/rclone serve sftp ${root}/srv -L --addr 127.0.0.1:${this.port} --authorized-keys ${keys}/id_hpc-cert.pub --user student --pass "$(cat ${keys}/pw)" --key ${root}/hostkey --dir-cache-time 100ms 2>>${root}/sftp.err`;
  },
  start() {
    servers.push(spawn('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', this.command()], { windowsHide: true, stdio: 'ignore' }));
  },
  answers() {
    const keys = toWsl(join(base, 'keys'));
    try {
      return wsl(`timeout 20 ${root}/rclone lsf ":sftp,host=127.0.0.1,port=${this.port},user=student,pass=$(${root}/rclone obscure "$(cat ${keys}/pw)"):/" --max-depth 1 --contimeout 5s --low-level-retries 1 --retries 1 2>/dev/null || true`).includes('tmp/');
    } catch { return false; }
  },
  async check(before_) {
    if (this.port === 0 || this.answers()) return;
    const n = this.restarts.length + 1;
    // "[s]erve": the pattern must not match the shell that runs pkill, whose command line holds it.
    wsl(`pkill -QUIT -f '[s]erve sftp ${root}/srv ' ; sleep 2; cp ${root}/sftp.err '${toWsl(dirname(base))}/sftp-stuck-${id}-${n}.txt' 2>/dev/null; pkill -KILL -f '[s]erve sftp ${root}/srv ' ; : > ${root}/sftp.err; true`);
    this.restarts.push(before_);
    console.log(`# the stand-in SFTP server did not answer before "${before_}": ended and started again (${n})`);
    this.start();
    await until(() => this.answers(), 'the stand-in SFTP server, started again', 80);
  },
};
beforeEach(async (t) => { if (!skip) await standIn.check(t.name); });

/** A program in WSL that prints a port when it is ready. */
async function serving(args) {
  const child = spawn('wsl', ['-d', 'Ubuntu', '-e', ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  servers.push(child);
  return Number(String(await new Promise((done) => { child.stdout.once('data', done); })));
}

before(async () => {
  if (skip) return;
  for (const path of [dataDir, dirname(key), driveDir, join(dataDir, 'thunder'), join(dataDir, 'hpc')]) mkdirSync(path, { recursive: true });
  for (const [name, path] of [['ca', join(base, 'keys', 'ca')], ['host', join(base, 'keys', 'host')], ['hpc', key], ['vps', vpsKey]]) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', path]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 'pass phrase', '-f', join(base, 'keys', 'id_locked')]);
  execFileSync('ssh-keygen', ['-q', '-s', join(base, 'keys', 'ca'), '-I', 'test', '-n', 'tester', '-V', '+2d', `${key}.pub`]);
  // Drive is a folder: the stand-in server calls it by its path there.
  writeFileSync(join(base, 'rclone'), `#!/bin/bash
case "$1" in copy|copyto) ;; *) false ;; esac && { echo "$*" >> ${root}/copies; sed -i '/^\\[gdrive\\]/,/^\\[/ s#^remote = .*#remote = ${toWsl(driveDir)}#' "$5"; cp "$5" ${root}/seen.conf; stat -c '%a %n' "\${5%/*}"/* > ${root}/seen.modes; }
[ ! -e ${root}/slow ] || export RCLONE_BWLIMIT=1M
[ ! -e ${root}/google ] || . ${root}/google
# Drive at its daily limit: it refuses every upload.
[ ! -e ${root}/capped ] || case "$3" in gdrive:*) echo '2026/12/21 23:57:00 ERROR : t.csv: Failed to copy: googleapi: Error 403: User rate limit exceeded., userRateLimitExceeded' >&2; exit 7 ;; esac
exec ${root}/rclone "$@"
`);
  // The cluster's own rclone and curl: the platform's proxy lets nothing but text out.
  writeFileSync(join(base, 'rclone-there'), `#!/bin/bash
# The bucket is not Google: the proxy lets that through as it is.
case "$1 $2 $3" in copy\\ *B2STORE:*|copyto\\ *B2STORE:*) exec ${root}/rclone "$@" ;; esac
[ "$1" = copy ] || exit 3
A=\${2/#gdrive:/${toWsl(driveDir)}/}; B=\${3/#gdrive:/${toWsl(driveDir)}/}
echo "$2 $3" >> ${root}/direct
if [ "$A" = "$2" ] && find "$A" -name '*.bin' | grep -q .; then printf '2026/12/20 10:00:00 ERROR : x.bin: Failed to copy: googleapi: got HTTP response code 403 with body: <!doctype html>\\n</html>\\n' >&2; exit 1; fi
mkdir -p "$B" && cp -r "$A/." "$B/"
`);
  writeFileSync(join(base, 'curl'), `#!/bin/bash
case "$*" in *127.0.0.1*|*'-K -'*) exec /usr/bin/curl "$@" ;; esac
[ ! -e ${root}/nogoogle ] || { echo '*  issuer: O=Somebody' >&2; exit 0; }
[ ! -e ${root}/nonet ] || exit 28
echo '*  issuer: C=US; O=Google Trust Services; CN=WR2' >&2
`);
  const slurm = toWsl(join(here, '..', 'support', 'fake-hpc', 'slurm.py'));
  wsl(`mkdir -p ${root}/bin ${root}/home ${root}/vps/bin ${root}/vps/home/.agora-relay/bin ${root}/srv/tmp ${root}/unpacked
cd ${root}/unpacked && python3 -m zipfile -e '${toWsl(zip)}' . && install -m 755 */rclone ${root}/rclone
sed 's/\\r$//' ${slurm} > ${root}/bin/slurm.py; chmod +x ${root}/bin/slurm.py; cd ${root}/bin; for t in sbatch squeue sacct sstat scancel scontrol sinfo srun sacctmgr sshare; do ln -s slurm.py $t; done
cp ${toWsl(base)}/rclone ${root}/vps/home/.agora-relay/bin/rclone; cp ${toWsl(base)}/rclone-there ${root}/bin/rclone; cp ${toWsl(base)}/curl ${root}/vps/bin/curl; cp ${toWsl(base)}/curl ${root}/bin/curl; chmod +x ${root}/bin/* ${root}/vps/bin/curl ${root}/vps/home/.agora-relay/bin/rclone
mkdir -p ${root}/srv${root}; ln -s ${root}/home ${root}/srv${root}/home; mkdir -p ${root}/home/agora/data/in/子; head -c 10000000 /dev/urandom > ${root}/home/agora/data/in/子/r.bin; echo text > "${root}/home/agora/data/in/a b.txt"; echo no > ${root}/home/agora/data/in/x.agora-secret`);
  const port = 20000 + (parseInt(id, 16) % 20000);
  const keys = toWsl(join(base, 'keys'));
  writeFileSync(join(base, 'keys', 'pw'), HPC_PASSWORD);
  wsl(`cp ${keys}/host ${root}/hostkey; chmod 600 ${root}/hostkey`);
  standIn.port = port;
  standIn.start();
  await until(() => standIn.answers(), 'the stand-in SFTP server', 80);
  writeFileSync(join(dataDir, 'hpc', 'known_hosts'), `[127.0.0.1]:${port} ${readFileSync(join(base, 'keys', 'host.pub'), 'utf8')}elsewhere ssh-ed25519 AAAA\n`);
  writeFileSync(join(dataDir, 'thunder', 'rclone.conf'), `[gdrive]\ntype = alias\nremote = ${driveDir}\n`);
  // The bucket through the operator's server, as where a data node does not reach B2; one test below takes the straight way.
  env.ACM_HPC_B2_DIRECT = 'off';
  Object.assign(env, { ACM_HPC_SSH: join(here, '..', 'support', 'fake-hpc', 'ssh.mjs'), ACM_HPC_RELAY_SSH: join(here, '..', 'support', 'fake-vps', 'ssh.mjs'), ACM_HPC_SFTP: `127.0.0.1:${port}`, FAKE_HPC_DIR: base, FAKE_HPC_ROOT: root, FAKE_VPS_DIR: base, FAKE_VPS_ROOT: `${root}/vps` });
  Object.assign(process.env, { FAKE_HPC_DIR: base, FAKE_HPC_ROOT: root });
  start();
  ok(await ui('POST', '/accounts', { user: 'tester', via: 'certificate', key_file: key }));
});

after(async () => {
  await exec?.stop();
  await hpc?.stop();
  for (const one of servers) {
    one.stdin?.end();
    one.kill();
  }
  if (skip) return;
  wsl(`pkill -f '${root}/rclon[e]'; pkill -f '${root}/[gb][./]'; rm -rf ${root}; true`);
  await pause(300);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('what is entered is checked, and nothing of it can become an option of ssh', () => {
  mkdirSync(join(base, 'unit'), { recursive: true });
  const file = join(base, 'unit', 'k');
  writeFileSync(file, '-----BEGIN OPENSSH PRIVATE KEY-----\n');
  const good = { host: '203.0.113.7', user: 'root', via: 'key', key_file: file };
  assert.deepEqual(validateRelayInput(good), { enabled: false, mode: 'always', host: '203.0.113.7', port: 22, user: 'root', via: 'key', transfers: 4, chunk_mb: 32, key_file: file });
  for (const bad of [{ host: '-oProxyCommand=calc' }, { host: 'a b' }, { host: 'a\nb' }, { host: '' }, { port: 0 }, { port: 65536 }, { port: 2.5 }, { port: '' }, { user: '-l' }, { user: 'a b' }, { user: '' }, { chunk_mb: 24 }, { transfers: 0 }, { transfers: 9 }, { mode: 'x' }, { via: 'x' }, { more: 1 }, { password: 'a\nb' }]) {
    assert.throws(() => validateRelayInput({ ...good, ...bad }), { code: 'INVALID_ARGUMENT' }, JSON.stringify(bad));
  }
  assert.throws(() => validateRelayInput({ ...good, key_file: join(base, 'none') }), { code: 'KEY_NOT_FOUND' });
  writeFileSync(join(base, 'unit', 'n'), 'hello');
  assert.throws(() => validateRelayInput({ ...good, key_file: join(base, 'unit', 'n') }), { code: 'NOT_A_KEY' });
  assert.equal(validateRelayInput({ ...good, via: 'password' }).key_file, undefined);
});

test('the server gets an access of an hour and an address for the next, never what lasts', async () => {
  const lasting = ['type = drive', 'scope = drive', 'root_folder_id = abc', 'client_id = mine', 'client_secret = SECRET', 'service_account_file = /x', 'service_account_credentials = {SECRET}', 'token = {"access_token":"hour","token_type":"Bearer","refresh_token":"SECRET","expiry":"2026-12-20T12:00:00Z"}'];
  const lines = relayDriveLines(lasting, 'http://127.0.0.1:5/token/n').join('\n');
  assert.doesNotMatch(lines, /SECRET|mine|service_account/);
  assert.match(lines, /root_folder_id = abc\n.*\n.*\ntoken_url = http:\/\/127\.0\.0\.1:5\/token\/n\ntoken = \{"access_token":"hour"/);
  assert.doesNotMatch(relayDriveLines(lasting).join('\n'), /SECRET|refresh_token|token_url/);
  let made = 0;
  const broker = await startTokenBroker(async () => {
    made += 1;
    return { text: JSON.stringify({ access_token: `new-${made}`, refresh_token: 'SECRET', client_secret: 'SECRET' }), expires: Date.now() + 3000_000 };
  });
  const at = (path, method) => fetch(`http://127.0.0.1:${broker.port}${path}`, { method });
  for (const [path, method] of [['/token/wrong', 'POST'], [`/token/${broker.nonce}`, 'GET'], [`/ping/${broker.nonce}`, 'POST'], ['/', 'GET']]) assert.equal((await at(path, method)).status, 404);
  assert.equal(made, 0);
  assert.equal((await at(`/ping/${broker.nonce}`, 'GET')).status, 200);
  const given = await (await at(`/token/${broker.nonce}`, 'POST')).json();
  assert.deepEqual([Object.keys(given).sort(), given.access_token, given.expires_in > 2900 && given.expires_in <= 3000], [['access_token', 'expires_in', 'token_type'], 'new-1', true]);
  broker.close();
  await assert.rejects(at(`/ping/${broker.nonce}`, 'GET'));
});

test('set up at the console: checked, with the speed from the supercomputer, and switched on', { skip }, async () => {
  assert.equal(await relayView(), null);
  ok(await ui('POST', '/relay', VPS));
  const view = await checked();
  assert.deepEqual([view.status.state, view.status.rclone_version, view.status.shm_ok, view.status.google_ok, view.status.tunnel_ok, view.enabled], ['ok', 'v1.76.1', true, true, true, false], JSON.stringify(view));
  ok(await ui('POST', '/relay/check', { place: 'pi@tester' }));
  const probe = await until(async () => (await relayView()).status.hpc_probes['pi@tester'], 'the probe');
  assert.ok(probe.ok && probe.mb_per_sec > 0, JSON.stringify(probe));
  assert.equal(wsl(`ls ${root}/home/agora/.rclone`), '', 'the file to measure by is gone');
  // Somebody between the server and Google.
  wsl(`touch ${root}/nogoogle`);
  ok(await ui('POST', '/relay/check'));
  assert.equal((await checked()).status.state, 'no_google');
  wsl(`rm ${root}/nogoogle`);
  ok(await ui('POST', '/relay/toggle', { enabled: true }));
  ok(await ui('POST', '/relay/check'));
  const again = await checked();
  assert.deepEqual([again.status.state, again.enabled], ['ok', true], JSON.stringify(again.status));
  const argv = JSON.parse(readFileSync(join(base, 'vps.log'), 'utf8').split('\n')[0]);
  assert.ok(argv.includes('BatchMode=yes') && argv.includes('root@vps.example.test') && argv.includes(vpsKey));
});

test('what the proxy refuses goes through the server; downloads never do; nothing stays there', { skip }, async () => {
  const asked = { action: 'copy', direction: 'to_drive', path: 'data/in', yes: true };
  // When needed (the server is first unless told otherwise).
  ok(await ui('POST', '/relay', { mode: 'fallback' }));
  await checked();
  const before_ = visits();
  // The cluster tries by itself first, is refused, and from then on the way is known.
  const first = await copied(ok(await drive({ ...asked, drive: 'up/结 果' })));
  assert.deepEqual([first.state, first.through], ['done', 'vps (vps.example.test)'], JSON.stringify(first));
  assert.equal(wsl(`wc -l < ${root}/direct`).trim(), '1');
  assert.equal(visits(), before_ + 1);
  assert.equal(`${sha(join(driveDir, 'up', '结 果', '子', 'r.bin'))}\n`, wsl(`sha256sum ${root}/home/agora/data/in/子/r.bin | cut -d' ' -f1`));
  assert.deepEqual(readdirSync(join(driveDir, 'up', '结 果')).sort(), ['a b.txt', '子']);
  assert.equal(inMemory(), 0);
  assert.deepEqual(wsl(`cd ${root}/vps/home && find . -type f`).trim().split('\n'), ['./.agora-relay/bin/rclone']);
  assert.ok(wsl(`cat ${root}/seen.modes`).trim().split('\n').every((line) => /^600 \/dev\/shm\/agora-relay\./.test(line)));
  // No secret was ever an argument, and one host key alone went there.
  const log = readFileSync(join(base, 'vps.log'), 'utf8') + wsl(`cat ${root}/copies`);
  assert.doesNotMatch(log, /PRIVATE|BEGIN|AAAA/);
  assert.match(wsl(`cat ${root}/seen.conf`), /host_key_algorithms = ssh-ed25519/);
  // Always: not even tried there first. A download is the cluster's own, whatever the setting.
  ok(await ui('POST', '/relay', { mode: 'always' }));
  await checked();
  assert.match(ok(await drive({ ...asked, drive: 'b', yes: undefined })).preview.note, /server vps\.example\.test/);
  const now = visits();
  assert.equal((await copied(ok(await drive({ ...asked, drive: 'b' })))).through, 'vps (vps.example.test)');
  assert.equal(wsl(`wc -l < ${root}/direct`).trim(), '1');
  const down = await copied(ok(await drive({ ...asked, direction: 'from_drive', drive: 'b', path: 'data/back' })));
  assert.deepEqual([down.state, down.through, visits()], ['done', undefined, now + 1], JSON.stringify(down));
  ok(await ui('POST', '/relay', { mode: 'fallback' }));
  await checked();
});

test('a job: its results reach Drive through the server and are checked there', { skip }, async () => {
  const asked = { command: 'head -c 5000000 /dev/urandom > "$RESULTS_DIR/r.bin"; echo 1,2 > "$RESULTS_DIR/t.csv"', name: 'bin', results: 'runs/vps-bin', important: true };
  const { preview } = ok(await run('job', asked));
  assert.match(preview.drive_note, /through the operator's server vps\.example\.test/);
  const job = ok(await run('job', { ...asked, yes: true }));
  const seen = await until(async () => {
    const one = ok(await run('poll', { run_id: job.run_id }));
    return one.state !== 'running' && one;
  }, 'the job', 160);
  assert.deepEqual([seen.state, seen.check?.verified], ['done', true], JSON.stringify(seen));
  assert.ok(existsSync(join(driveDir, 'runs', 'vps-bin', 'r.bin')));
});

test('what the supercomputer computed stays there, recorded; only important results leave it, for B2 (checked by SHA-1) and for Drive', { skip }, async () => {
  bucket.on = true;
  try {
    const plain = ok(await run('job', { command: 'head -c 3000000 /dev/urandom > "$RESULTS_DIR/r.bin"; echo 1,2 > "$RESULTS_DIR/t.csv"', name: 'stays', results: 'runs/b2-a' }));
    assert.match(plain.preview.results, /^kept on the supercomputer at \$RESULTS_DIR, recorded under held; not sent to B2 or Drive/);
    const kept = ok(await run('job', { command: 'head -c 3000000 /dev/urandom > "$RESULTS_DIR/r.bin"; echo 1,2 > "$RESULTS_DIR/t.csv"', name: 'stays', results: 'runs/b2-a', yes: true }));
    const one = await until(async () => { const seen = ok(await run('poll', { run_id: kept.run_id })); return seen.state !== 'running' && seen; }, 'the job', 160);
    assert.deepEqual([one.state, one.check?.where, one.check?.kept, one.check?.files, one.check?.verified], ['done', 'hpc', true, 3, false], JSON.stringify(one.check));
    assert.match(one.check.kept_at, /^pi@tester:.*\/results$/);
    assert.match(one.cleanup.why, /kept here on the supercomputer and nowhere else: nothing is removed/);
    assert.ok(!existsSync(join(driveDir, 'runs', 'b2-a')), 'not on Drive');
    assert.equal(wsl(`ls ${root}/b2store/labdata/runs/b2-a 2>/dev/null | wc -l`).trim(), '0', 'not on B2');
    // Written down: where it is, and where it would go.
    const item = ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === `run_${kept.run_id}`);
    assert.deepEqual([item.kind, item.state, item.for_drive, item.files], ['results', 'kept', 'MyDrive/runs/b2-a', 3], JSON.stringify(item));
    assert.equal(item.held_at, one.check.kept_at);
    assert.match(told.find((said) => said.body.includes(kept.run_id) && said.body.includes('Results kept'))?.body ?? '', /Results kept on the supercomputer at pi@tester:.* \(3 files, 3 MB\), listed under held/);
    // Nothing of it may be cleaned away: it has no other copy.
    assert.equal((await run('clean', { run_id: kept.run_id, yes: true })).error.code, 'NOT_VERIFIED');
    // The only copy: deleting it is refused unless asked for by that name, and the preview says what it is.
    const files = (args) => hpc.handle('t', 'hpc_call', { op: 'files', args });
    const dir = one.check.kept_at.replace(/^[^:]+:/, '');
    const look = ok(await files({ action: 'delete', path: dir.replace(/\/results$/, '') }));
    assert.deepEqual([look.preview.only_copy[0].id, look.preview.only_copy[0].at, look.preview.only_copy[0].state], [`run_${kept.run_id}`, dir, 'kept'], JSON.stringify(look));
    assert.match(look.preview.only_copy_note, /held here and nowhere else: send it to Drive first/);
    // The bucket's panel is told what is kept there.
    const stored = hpc.storage();
    assert.ok(stored.kept.items.some((item) => item.id === `run_${kept.run_id}` && item.at === one.check.kept_at), JSON.stringify(stored));
    assert.equal(stored.kept.count >= 1 && typeof stored.drive_cap.state === 'string', true);
    const no = await files({ action: 'delete', path: dir, yes: true });
    assert.equal(no.error.code, 'ONLY_COPY', JSON.stringify(no));
    assert.match(no.error.message, /held here and nowhere else: send it to Drive first \(hpc_call drive copy\), or pass only_copy true/);
    // Later judged important: one call sends it to Drive, and the record says where it went.
    ok(await drive({ action: 'copy', direction: 'to_drive', path: one.check.kept_at.replace(/^[^:]+:/, ''), drive: 'runs/b2-a', yes: true }));
    await until(async () => ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === `run_${kept.run_id}`)?.state === 'sent', 'the kept results on Drive', 160);
    assert.equal(readFileSync(join(driveDir, 'runs', 'b2-a', 't.csv'), 'utf8'), '1,2\n');
    assert.match(ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === `run_${kept.run_id}`).checked, /^copy cp_\w+ to MyDrive\/runs\/b2-a, the files that were kept$/);
    // Core results: B2 and Drive, both checked.
    const core = ok(await run('job', { command: 'echo 3,4 > "$RESULTS_DIR/final.csv"', name: 'core', results: 'runs/b2-core', important: true, yes: true }));
    const two = await until(async () => { const seen = ok(await run('poll', { run_id: core.run_id })); return seen.state !== 'running' && seen; }, 'the important job', 160);
    assert.equal(two.check?.verified, true, JSON.stringify(two.check));
    assert.equal(two.check.on_drive, 'runs/b2-core');
    assert.equal(two.check.b2, 'also on B2: labdata/runs/b2-core, checked');
    assert.equal(wsl(`sha1sum '${root}/b2store/labdata/runs/b2-core/final.csv' | cut -c1-40`).trim(), wsl(`printf '3,4\\n' | sha1sum | cut -c1-40`).trim());
    assert.deepEqual([bucket.uploads.at(-1).state, bucket.uploads.at(-1).path, bucket.lent.length], ['verified', 'runs/b2-core', 0]);
    assert.equal(readFileSync(join(driveDir, 'runs', 'b2-core', 'final.csv'), 'utf8'), '3,4\n');
    // Stopped before it wrote anything: said so, with who asked for it, and Drive is not blamed.
    const gone = ok(await run('job', { command: 'sleep 120', name: 'gone', results: 'runs/b2-gone', important: true, yes: true }));
    ok(await run('stop', { run_id: gone.run_id, yes: true }));
    const none = await until(async () => { const seen = ok(await run('poll', { run_id: gone.run_id })); return seen.state !== 'running' && seen; }, 'the stopped job', 160);
    assert.deepEqual([none.state, none.check?.none], ['stopped', true], JSON.stringify(none));
    const word = told.find((said) => said.body.includes(gone.run_id))?.body ?? '';
    assert.match(word, /stopped \(asked for by w-a\)\. There are no results: it was over before it wrote any\. the work folder is kept\./i);
    assert.doesNotMatch(word, /Drive/);
  } finally {
    bucket.on = false;
  }
});

test('what is on B2 goes to Drive as well through the server, with a key that may only read; while Drive refuses uploads it waits, recorded, and is sent later', { skip }, async () => {
  bucket.on = true;
  env.ACM_HPC_RESEND_SEC = '1';
  const owner = { session_id: 'ses_a', window: 'w-a', conversation_id: 'cnv_1' };
  wsl(`mkdir -p ${root}/b2store/labdata/proj_a/final && printf 'a,b\\n' > ${root}/b2store/labdata/proj_a/final/table.csv && head -c 2000000 /dev/urandom > ${root}/b2store/labdata/proj_a/final/grid.bin`);
  try {
    const started = hpc.promote({ path: 'MyDrive/proj_a/final', owner, by: 'w-a' });
    assert.deepEqual([started.state, started.from, started.to], ['running', 'b2:labdata/proj_a/final', 'MyDrive/proj_a/final']);
    assert.equal(hpc.promote({ path: 'proj_a/final', owner, by: 'w-a' }).copy, started.copy, 'not started twice');
    await until(() => told.find((one) => one.body.includes(`copy ${started.copy} done`)), 'the copy from B2', 240);
    assert.equal(readFileSync(join(driveDir, 'proj_a', 'final', 'table.csv'), 'utf8'), 'a,b\n');
    assert.equal(sha(join(driveDir, 'proj_a', 'final', 'grid.bin')), wsl(`sha256sum ${root}/b2store/labdata/proj_a/final/grid.bin | cut -c1-64`).trim());
    assert.deepEqual([bucket.asked.at(-1).readOnly, bucket.asked.at(-1).prefix, bucket.lent.length], [true, 'proj_a/final', 0]);
    // Drive at its daily limit: the copy waits, is listed with where the data is, and goes once Drive takes uploads.
    wsl(`mkdir -p ${root}/b2store/labdata/proj_a/late && echo late > ${root}/b2store/labdata/proj_a/late/l.csv; touch ${root}/capped`);
    const waiting = hpc.promote({ path: 'proj_a/late', owner, by: 'w-a' });
    const item = await until(async () => ok(await drive({ action: 'status' })).held.items.find((one) => one.id === waiting.copy && one.state === 'waiting'), 'held', 240);
    assert.deepEqual([item.held_at, item.for_drive], ['b2:labdata/proj_a/late', 'MyDrive/proj_a/late'], JSON.stringify(item));
    assert.deepEqual(hpc.whereHeld('proj_a/late').map((one) => one.id), [waiting.copy]);
    // Before something goes: by where it lies. A folder that only has the same name somewhere waits for nothing.
    const at = hpc.whereHeld('proj_a/late')[0].for_drive.replace(/^MyDrive\//, '');
    for (const path of [at, at.split('/').slice(0, -1).join('/'), `${at}/inner`]) assert.deepEqual(hpc.waitsIn(path).map((one) => one.id), [waiting.copy], path);
    for (const path of [at.split('/').at(-1), `${at}x`, 'late']) assert.deepEqual(hpc.waitsIn(path), [], path);
    assert.ok(!existsSync(join(driveDir, 'proj_a', 'late', 'l.csv')));
    // Drive is known to refuse uploads: one asked for meanwhile is not begun, it waits with the first.
    wsl(`mkdir -p ${root}/b2store/labdata/proj_a/more && echo more > ${root}/b2store/labdata/proj_a/more/m.csv`);
    const more = hpc.promote({ path: 'proj_a/more', owner, by: 'w-a' });
    assert.deepEqual([more.state, /nothing is sent until/.test(more.note)], ['waiting', true], JSON.stringify(more));
    assert.match(told.find((one) => one.body.includes(`copy ${more.copy} waits`))?.body ?? '', /Drive takes no more uploads for now/);
    wsl(`rm -f ${root}/capped`);
    await until(async () => {
      await drive({ action: 'status' });
      return existsSync(join(driveDir, 'proj_a', 'late', 'l.csv'));
    }, 'sent once Drive takes uploads', 240);
    await until(async () => ok(await drive({ action: 'status' })).held.items.find((one) => one.id === waiting.copy)?.state === 'sent', 'noted as sent', 80);
    // A small one that passed does not open Drive for all; the next goes after it, and with none left it is open.
    await until(() => told.find((one) => one.body.includes(`copy ${more.copy} done`)), 'the one that was held', 240);
    assert.equal(ok(await drive({ action: 'status' })).drive_cap.state, 'ok');
    for (const id of [waiting.copy, more.copy]) {
      assert.equal(told.find((one) => one.body.includes(`copy ${id} done`)).body.includes('rate limit'), false, 'the old refusal is not told with its end');
      assert.equal(ok(await drive({ action: 'status' })).copies.find((one) => one.id === id)?.error, undefined);
    }
    await until(() => inMemory() === 0, 'nothing left in memory there', 40);
  } finally {
    bucket.on = false;
    delete env.ACM_HPC_RESEND_SEC;
    wsl(`rm -f ${root}/capped`);
  }
});

test('a key whose copy is no longer under way is taken back; a young one, a job\'s own and one of a copy that runs are left', { skip }, async () => {
  bucket.on = true;
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  try {
    bucket.lent.push('orphan', 'orphan-old-form', 'young', 'jobs-own', 'jobs-own-2');
    bucket.now = [
      { id: 'orphan', purpose: 'hpc-direct-cp_gone', made_at: old, owner: 'hpc' },
      // Lent by a version that did not yet say who lent it.
      { id: 'orphan-old-form', purpose: 'to-drive-cp_0a1b2c3d', made_at: old },
      { id: 'young', purpose: 'hpc-in-cp_new', made_at: new Date().toISOString(), owner: 'hpc' },
      // A job with a scope named hpc-...: its key is its own, whatever its name looks like.
      { id: 'jobs-own', purpose: 'hpc-paper-20261222-101010Z-ab12', made_at: old },
      { id: 'jobs-own-2', purpose: 'hpc-direct-x-20261222-101010Z-ab12-in1', made_at: old },
    ];
    await hpc.keysBack();
    assert.deepEqual(bucket.lent.filter((one) => !/^k\d/.test(one)), ['young', 'jobs-own', 'jobs-own-2']);
    assert.ok(said.some((line) => /the key lent for hpc-direct-cp_gone was taken back/.test(line)), 'and it is written down');
  } finally {
    bucket.lent = bucket.lent.filter((one) => /^k\d/.test(one));
    delete bucket.now;
    bucket.on = false;
  }
});

test('between the supercomputer and the bucket, asked for by name: what was kept there goes to B2 and is checked, data on B2 comes with a key that may only read, and the stores say where all of it is', { skip }, async () => {
  bucket.on = true;
  try {
    const kept = ok(await run('job', { command: 'head -c 2000000 /dev/urandom > "$RESULTS_DIR/k.bin"; echo 5,6 > "$RESULTS_DIR/k.csv"', name: 'kept-then-b2', results: 'runs/b2-later', yes: true }));
    const one = await until(async () => { const seen = ok(await run('poll', { run_id: kept.run_id })); return seen.state !== 'running' && seen; }, 'the job', 160);
    assert.equal(one.check?.kept, true, JSON.stringify(one.check));
    const dir = one.check.kept_at.replace(/^[^:]+:/, '');
    // While it is kept here alone nothing from the bucket is put onto it, into it or around it.
    for (const onto of [dir, `${dir}/sub`, dir.replace(/\/[^/]+$/, '')]) {
      const refused = await drive({ action: 'copy', direction: 'from_b2', path: onto, b2: 'inputs/set-a', yes: true });
      assert.deepEqual([refused.error?.code, refused.error?.details?.held], ['ONLY_COPY', `run_${kept.run_id}`], JSON.stringify(refused));
    }
    // Shown first: where it goes, and by which way.
    const look = ok(await drive({ action: 'copy', direction: 'to_b2', path: dir, b2: 'MyDrive/runs/b2-later' }));
    assert.equal(look.preview.b2, 'labdata/runs/b2-later');
    assert.match(look.preview.note, /a key lent for this copy alone; every file is then checked by SHA-1/);
    const asked = bucket.asked.length;
    const up = await copied(ok(await drive({ action: 'copy', direction: 'to_b2', path: dir, b2: 'runs/b2-later', yes: true })));
    assert.deepEqual([up.state, up.b2, up.drive], ['done', 'runs/b2-later', undefined], JSON.stringify(up));
    assert.match(up.check, /^checked on B2: \d+ files$/);
    assert.equal(wsl(`sha1sum '${root}/b2store/labdata/runs/b2-later/k.bin' | cut -c1-40`).trim(), wsl(`sha1sum '${dir}/k.bin' | cut -c1-40`).trim());
    assert.deepEqual([bucket.asked[asked].prefix, bucket.asked[asked].readOnly ?? false, bucket.lent.length, bucket.uploads.at(-1).state], ['runs/b2-later', false, 0, 'verified']);
    // It is no longer the only copy, and the record says where the other is.
    const item = ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === `run_${kept.run_id}`);
    assert.deepEqual([item?.state, item?.checked], ['sent', `copy ${up.id} to B2 labdata/runs/b2-later, checked, the files that were kept`], JSON.stringify(item));
    assert.match(told.find((said) => said.body.includes(`copy ${up.id} done`))?.body ?? '', /to B2 labdata\/runs\/b2-later \(checked on B2: \d+ files\)/);

    // The other way: data on the bucket comes to a folder of the job's user here.
    wsl(`mkdir -p '${root}/b2store/labdata/inputs/set-a/sub' && echo 7,8 > '${root}/b2store/labdata/inputs/set-a/in.csv' && head -c 1500000 /dev/urandom > '${root}/b2store/labdata/inputs/set-a/sub/in.bin'`);
    const before = bucket.asked.length;
    const down = await copied(ok(await drive({ action: 'copy', direction: 'from_b2', path: 'data/set-a', b2: 'inputs/set-a', yes: true })));
    assert.equal(down.state, 'done', JSON.stringify(down));
    assert.match(down.there, /\/agora\/data\/set-a$/);
    assert.equal(wsl(`cat '${down.there}/in.csv'`), '7,8\n');
    assert.equal(wsl(`sha1sum '${down.there}/sub/in.bin' | cut -c1-40`).trim(), wsl(`sha1sum '${root}/b2store/labdata/inputs/set-a/sub/in.bin' | cut -c1-40`).trim());
    assert.deepEqual([bucket.asked[before].prefix, bucket.asked[before].readOnly, bucket.asked[before].name, bucket.lent.length], ['inputs/set-a', true, 'B2STORE', 0]);
    const brought = ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === down.id);
    assert.deepEqual([brought?.kind, brought?.state, brought?.source], ['from_b2', 'held', 'b2:labdata/inputs/set-a'], JSON.stringify(brought));
    assert.deepEqual(hpc.waitsIn('inputs/set-a'), [], 'what was fetched from there waits for no way to Drive');
    // A file that is there with other content is never changed: the copy says so and ends, and the file is as it was.
    wsl(`echo mine > '${down.there}/in.csv'`);
    const again = await copied(ok(await drive({ action: 'copy', direction: 'from_b2', path: 'data/set-a', b2: 'inputs/set-a', yes: true })));
    assert.equal(again.state, 'failed', JSON.stringify(again));
    assert.equal(wsl(`cat '${down.there}/in.csv'`), 'mine\n');
    assert.equal(bucket.lent.length, 0);
    // Never the whole of the user's folder, no line break in a path.
    for (const bad of ['.', './', 'data/a\nb']) assert.equal((await drive({ action: 'copy', direction: 'from_b2', path: bad, b2: 'inputs/set-a', yes: true })).error.code, 'INVALID_ARGUMENT', JSON.stringify(bad));
    // Only below the user's own folder, only a folder of the bucket, and a job is shown this way.
    assert.equal((await drive({ action: 'copy', direction: 'from_b2', path: '/etc/agora-in', b2: 'inputs/set-a', yes: true })).error.code, 'INVALID_ARGUMENT');
    assert.equal((await drive({ action: 'copy', direction: 'to_b2', path: dir, b2: 'MyDrive/', yes: true })).error.code, 'INVALID_ARGUMENT');
    const job = await run('job', { command: 'true', name: 'reads-b2', b2_in: 'inputs/set-a' });
    assert.equal(job.error.code, 'INVALID_ARGUMENT');
    assert.match(job.error.message, /bring the data first with hpc_call drive \{action: "copy", direction: "from_b2", b2, path\}/);

    // What came from the bucket is a copy only while the bucket has every file of it as it is here: one changed here is the only copy.
    const changedHere = await hpc.handle('t', 'hpc_call', { op: 'files', args: { action: 'delete', path: down.there, yes: true } });
    assert.equal(changedHere.error?.code, 'ONLY_COPY', JSON.stringify(changedHere));
    // As it came, it is removed without being called the only copy, and the record follows.
    wsl(`echo 7,8 > '${down.there}/in.csv'`);
    const gone = await hpc.handle('t', 'hpc_call', { op: 'files', args: { action: 'delete', path: down.there, yes: true } });
    assert.equal(gone.ok, true, JSON.stringify(gone));
    assert.equal(ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === down.id)?.state ?? 'removed', 'removed');

    // Kept, then added to before it is sent (a receipt, a file written again): what was copied is the folder as it is, and the record says so.
    const later = ok(await run('job', { command: 'echo 1,2 > "$RESULTS_DIR/first.csv"', name: 'kept-then-changed', results: 'runs/b2-changed', yes: true }));
    const two = await until(async () => { const seen = ok(await run('poll', { run_id: later.run_id })); return seen.state !== 'running' && seen; }, 'the second job', 160);
    const dir2 = two.check.kept_at.replace(/^[^:]+:/, '');
    assert.match(ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === `run_${later.run_id}`)?.manifest ?? '', /^[0-9a-f]{12}$/);
    wsl(`echo 3,4 > '${dir2}/first.csv.new' && mv '${dir2}/first.csv' '${dir2}/renamed.csv'`);
    const sent2 = await copied(ok(await drive({ action: 'copy', direction: 'to_b2', path: dir2, b2: 'runs/b2-changed', yes: true })));
    assert.equal(sent2.state, 'done', JSON.stringify(sent2));
    const changed = ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === `run_${later.run_id}`);
    assert.equal(changed?.state, 'sent', JSON.stringify(changed));
    assert.match(changed?.checked ?? '', /^copy cp_\w+ to B2 labdata\/runs\/b2-changed, checked: the folder as it was copied; it changed after it was kept/);
    // Kept, and then some of it gone before it is sent: the copy is not of all that was kept, and the record stays.
    const third = ok(await run('job', { command: 'echo 1 > "$RESULTS_DIR/a.csv"; echo 2 > "$RESULTS_DIR/b.csv"; echo 3 > "$RESULTS_DIR/c.csv"', name: 'kept-then-fewer', results: 'runs/b2-fewer', yes: true }));
    const three = await until(async () => { const seen = ok(await run('poll', { run_id: third.run_id })); return seen.state !== 'running' && seen; }, 'the third job', 160);
    const dir3 = three.check.kept_at.replace(/^[^:]+:/, '');
    const before3 = ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === `run_${third.run_id}`);
    wsl(`rm -f '${dir3}/a.csv' '${dir3}/b.csv'`);
    const sent3 = await copied(ok(await drive({ action: 'copy', direction: 'to_b2', path: dir3, b2: 'runs/b2-fewer', yes: true })));
    assert.equal(sent3.state, 'done', JSON.stringify(sent3));
    const fewer = ok(await drive({ action: 'status' })).held.items.find((entry) => entry.id === `run_${third.run_id}`);
    assert.equal(fewer?.state, 'kept', JSON.stringify(fewer));
    assert.match(fewer?.checked ?? '', new RegExp(`: ${before3.files - 2} files are there now, ${before3.files} were kept: some of them are gone`));

    // The Storage page: Drive, the account's disk, what is held, and both copies.
    const stores = await hpc.stores({ fresh: true });
    assert.equal(stores.drive.set_up, true);
    assert.ok(stores.drive.about !== null && (typeof stores.drive.about.used_bytes === 'number' || stores.drive.about.error !== undefined), JSON.stringify(stores.drive));
    assert.equal(typeof stores.drive.cap.state, 'string');
    const account = stores.accounts.find((entry) => entry.place === 'pi@tester');
    assert.deepEqual([account?.cluster, typeof account?.kept.count, typeof account?.login], ['pi', 'number', 'string'], JSON.stringify(account));
    assert.deepEqual(stores.copies.items.filter((entry) => entry.b2 !== undefined).map((entry) => [entry.id, entry.direction, entry.b2, entry.state]).sort(), [[up.id, 'to_b2', 'runs/b2-later', 'done'], [sent2.id, 'to_b2', 'runs/b2-changed', 'done'], [sent3.id, 'to_b2', 'runs/b2-fewer', 'done'], [down.id, 'from_b2', 'inputs/set-a', 'done'], [again.id, 'from_b2', 'inputs/set-a', 'failed']].sort());
    assert.ok(!stores.held.items.some((entry) => entry.id === `run_${kept.run_id}`), 'what went to B2 is no longer listed as held');
    assert.ok(!JSON.stringify(stores).includes('session_id'));
    // Where the data node reaches B2 by itself the copy is made there, and the operator's server is not used.
    Object.assign(env, { ACM_HPC_B2_DIRECT: 'on', ACM_HPC_B2_URL: 'file:///etc/hostname' });
    const askedBefore = bucket.asked.length;
    const look2 = ok(await drive({ action: 'copy', direction: 'to_b2', path: dir, b2: 'runs/b2-direct' }));
    assert.match(look2.preview.note, /goes straight between the data node and B2 \(the operator's server is not used\)/);
    const straight = await copied(ok(await drive({ action: 'copy', direction: 'to_b2', path: dir, b2: 'runs/b2-direct', yes: true })));
    assert.equal(straight.state, 'done', JSON.stringify(straight));
    assert.match(straight.through, /the data node, straight to B2/);
    assert.match(straight.check, /checked on B2: 3 files/);
    assert.equal(wsl(`sha1sum '${root}/b2store/labdata/runs/b2-direct/k.bin' | cut -c1-40`).trim(), wsl(`sha1sum '${dir}/k.bin' | cut -c1-40`).trim());
    assert.deepEqual([bucket.asked[askedBefore].prefix, bucket.asked[askedBefore].readOnly, bucket.lent.length], ['runs/b2-direct', false, 0]);
    const back2 = await copied(ok(await drive({ action: 'copy', direction: 'from_b2', path: 'data/set-direct', b2: 'inputs/set-a', yes: true })));
    assert.equal(back2.state, 'done', JSON.stringify(back2));
    assert.match(back2.through, /the data node, straight from B2/);
    assert.equal(wsl(`cat '${back2.there}/in.csv'`), '7,8\n');
    assert.deepEqual([bucket.asked.at(-1).readOnly, bucket.lent.length], [true, 0]);
    // Brought data never changes a file that is there with other content, on this way as on the other.
    wsl(`echo mine > '${back2.there}/in.csv'`);
    const kept2 = await copied(ok(await drive({ action: 'copy', direction: 'from_b2', path: 'data/set-direct', b2: 'inputs/set-a', yes: true })));
    assert.equal(kept2.state, 'failed', JSON.stringify(kept2));
    assert.equal(wsl(`cat '${back2.there}/in.csv'`), 'mine\n');
    assert.equal(wsl(`ls ${root}/home/tester/agora/.rclone/ 2>/dev/null | grep -c agora-secret || true`).trim(), '0', 'no key stays on the data node');
    // One file, either way: into the folder that was named, or to the very path where that has its name.
    for (const [way, through] of [['on', /straight from B2/], ['off', /^vps/]]) {
      env.ACM_HPC_B2_DIRECT = way;
      const lone = await copied(ok(await drive({ action: 'copy', direction: 'from_b2', path: `data/one-${way}`, b2: 'inputs/set-a/in.csv', yes: true })));
      assert.deepEqual([lone.state, lone.there.endsWith(`/data/one-${way}/in.csv`)], ['done', true], JSON.stringify(lone));
      assert.match(lone.through, through);
      assert.equal(wsl(`cat '${lone.there}'`), '7,8\n');
      assert.deepEqual([bucket.asked.at(-1).prefix, bucket.asked.at(-1).file, bucket.asked.at(-1).readOnly], ['inputs/set-a/in.csv', true, true]);
      const exact = await copied(ok(await drive({ action: 'copy', direction: 'from_b2', path: `data/two-${way}/in.csv`, b2: 'inputs/set-a/in.csv', yes: true })));
      assert.deepEqual([exact.state, exact.there.endsWith(`/data/two-${way}/in.csv`), wsl(`cat '${exact.there}'`)], ['done', true, '7,8\n'], JSON.stringify(exact));
      // With other content there it stays as it is, and the copy says so.
      wsl(`echo mine > '${exact.there}'`);
      const other = await copied(ok(await drive({ action: 'copy', direction: 'from_b2', path: `data/two-${way}/in.csv`, b2: 'inputs/set-a/in.csv', yes: true })));
      assert.deepEqual([other.state, wsl(`cat '${exact.there}'`)], ['failed', 'mine\n'], JSON.stringify(other));
      // A name B2 does not have is said at once; what is gone by the time it is copied ends as failed, and not as done.
      assert.equal((await drive({ action: 'copy', direction: 'from_b2', path: 'data/none', b2: 'inputs/set-b', yes: true })).error.code, 'NOT_ON_B2');
      const { shape } = b2;
      b2.shape = async () => 'folder';
      // B2 gives an empty list where the store on this disk would say that the folder is not there.
      wsl(`mkdir -p '${root}/b2store/labdata/inputs/set-b'`);
      try {
        const empty = await copied(ok(await drive({ action: 'copy', direction: 'from_b2', path: `data/none-${way}`, b2: 'inputs/set-b', yes: true })));
        assert.deepEqual([empty.state, /nothing came/.test(empty.error)], ['failed', true], JSON.stringify(empty));
      } finally { b2.shape = shape; wsl(`rmdir '${root}/b2store/labdata/inputs/set-b'`); }
    }
    // To Drive as well: the file, and no folder of its name.
    const up1 = hpc.promote({ path: 'inputs/set-a/in.csv', owner: { session_id: 'ses_a', window: 'w-a', conversation_id: 'cnv_1' }, by: 'w-a' });
    const end1 = await until(() => told.find((one) => one.body.includes(`copy ${up1.copy} `)), 'the one file', 240);
    assert.ok(end1.body.includes(`copy ${up1.copy} done`), end1.body);
    assert.equal(readFileSync(join(driveDir, 'inputs', 'set-a', 'in.csv'), 'utf8'), '7,8\n');
    assert.equal(bucket.lent.length, 0);
    // Without the bucket nothing starts.
    bucket.on = false;
    assert.equal((await drive({ action: 'copy', direction: 'to_b2', path: dir, b2: 'runs/x', yes: true })).error.code, 'B2_NOT_SET_UP');
  } finally {
    bucket.on = false;
    env.ACM_HPC_B2_DIRECT = 'off';
    delete env.ACM_HPC_B2_URL;
  }
});

test('while Drive refuses uploads, results wait on the supercomputer, recorded, and go once it takes them', { skip }, async () => {
  ok(await ui('POST', '/relay', { mode: 'always' }));
  await checked();
  env.ACM_HPC_RESEND_SEC = '1';
  const before = told.length;
  wsl(`touch ${root}/capped`);
  try {
    const job = ok(await run('job', { command: 'echo 1,2 > "$RESULTS_DIR/t.csv"', name: 'capped', results: 'runs/capped', important: true, yes: true }));
    const seen = await until(async () => {
      const one = ok(await run('poll', { run_id: job.run_id }));
      return one.state !== 'running' && one;
    }, 'the job', 160);
    assert.match(seen.check?.why ?? '', /AGORA copies them to Drive by itself once it takes them again \(copy cp_\w+\)/, JSON.stringify(seen));
    const resend = /copy (cp_\w+)/.exec(seen.check.why)[1];
    const status = ok(await drive({ action: 'status' }));
    assert.equal(status.drive_cap.state, 'capped', JSON.stringify(status.drive_cap));
    assert.match(status.drive_cap.rule, /^Drive first/);
    const item = status.held.items.find((one) => one.id === resend);
    assert.deepEqual([item.kind, item.state, item.for_drive], ['results', 'waiting', 'MyDrive/runs/capped'], JSON.stringify(item));
    assert.match(item.source, new RegExp(job.run_id));
    assert.match(item.held_at, /^pi@tester:.*\/results$/);
    assert.ok(told.some((one) => one.body.includes(`copy ${resend} waits`)));
    assert.ok(!existsSync(join(driveDir, 'runs', 'capped', 't.csv')));
    // Who has a job there is told to use B2, once; so is who starts one now.
    assert.equal(told.slice(before).filter((one) => one.body.includes('Drive refuses uploads now (750 GB a day): send to B2 only')).length, 1);
    assert.match(ok(await run('job', { command: 'true', name: 'told-too', results: 'runs/told-too' })).drive_uploads, /send to B2 only, nothing to Drive by any way/);
    // Asked to go to Drive meanwhile: B2 gets it at once, at the same path, and Drive later.
    bucket.on = true;
    const dir = item.held_at.replace(/^[^:]+:/, '');
    assert.match(ok(await drive({ action: 'copy', direction: 'to_drive', path: dir, drive: 'runs/asked' })).preview.drive_uploads, /goes to B2 at the same path now, and to Drive by itself once/);
    const both = ok(await drive({ action: 'copy', direction: 'to_drive', path: dir, drive: 'runs/asked', yes: true }));
    assert.equal(both.state, 'waiting', JSON.stringify(both));
    const inBucket = await copied({ id: both.b2_copy });
    assert.deepEqual([inBucket.state, inBucket.b2], ['done', 'runs/asked'], JSON.stringify(inBucket));
    assert.equal(wsl(`cat '${root}/b2store/labdata/runs/asked/t.csv'`).trim(), '1,2');
    assert.ok(!existsSync(join(driveDir, 'runs', 'asked', 't.csv')));
    bucket.on = false;
    // A few bytes pass meanwhile (Drive weighs each file against what is left of the day): that does not open it.
    // It stays at its limit, since the same moment, and the copy is tried again by itself, still refused.
    const small = await until(async () => {
      const one = ok(await drive({ action: 'status' })).drive_cap;
      return one.small_ok_at !== undefined && one;
    }, 'the few bytes that pass', 160);
    await new Promise((done) => setTimeout(done, 3000));
    const later = ok(await drive({ action: 'status' })).drive_cap;
    assert.deepEqual([small.state, later.state, later.since, typeof later.refused_at], ['capped', 'capped', status.drive_cap.since, 'string'], JSON.stringify(later));
    assert.ok(!existsSync(join(driveDir, 'runs', 'capped', 't.csv')));
    wsl(`rm -f ${root}/capped`);
    const sent = await until(async () => {
      const one = ok(await drive({ action: 'status' }));
      return [resend, both.id].every((id) => one.held.items.some((x) => x.id === id && x.state === 'sent')) && one;
    }, 'the copy sent again', 160);
    assert.equal(sent.drive_cap.state, 'ok');
    assert.equal(told.slice(before).filter((one) => one.body.includes('Drive takes uploads again')).length, 1);
    assert.equal(readFileSync(join(driveDir, 'runs', 'capped', 't.csv'), 'utf8').trim(), '1,2');
    assert.equal(readFileSync(join(driveDir, 'runs', 'asked', 't.csv'), 'utf8').trim(), '1,2');
    assert.equal(told.filter((one) => one.body.includes(`copy ${resend} waits`)).length, 1, 'said once');
    // Checked as results of a run are, once there.
    assert.equal(sent.held.items.find((x) => x.id === resend).checked, 'verified on Drive');
    assert.equal(ok(await run('poll', { run_id: job.run_id })).check?.verified, true);
  } finally {
    bucket.on = false;
    delete env.ACM_HPC_RESEND_SEC;
    wsl(`rm -f ${root}/capped`);
    ok(await ui('POST', '/relay', { mode: 'fallback' }));
    await checked();
  }
});

test('files a Thunder instance could not send are put on the supercomputer by the server, checked, and sent on', { skip }, async () => {
  // The instance: an SFTP server over a folder that holds rclone's cache.
  const port = 20000 + ((parseInt(id, 16) + 7919) % 20000);
  const keys = toWsl(join(base, 'keys'));
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'thunder', '-f', join(base, 'keys', 'id_thunder')]);
  const made = `${root}/thunder/.cache/rclone/vfs/gdrive/proj_a/大 x`;
  const sum = wsl(`mkdir -p '${made}' && head -c 3000000 /dev/urandom > '${made}/w.bin' && sha256sum '${made}/w.bin' | cut -c1-64`).trim();
  servers.push(spawn('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', `exec ${root}/rclone serve sftp ${root}/thunder --addr 127.0.0.1:${port} --authorized-keys ${keys}/id_thunder.pub --key ${root}/hostkey`], { windowsHide: true, stdio: 'ignore' }));
  await until(() => wsl(`(echo > /dev/tcp/127.0.0.1/${port}) 2>/dev/null && echo up || true`).includes('up'), 'the instance');
  const before_ = visits();
  const started = await hpc.park({
    place: 'hpc:pi', name: 'gpu-box', root: '.cache/rclone/vfs', by: 'tester',
    machine: { host: '127.0.0.1', port, user: 'ubuntu', key: readFileSync(join(base, 'keys', 'id_thunder'), 'utf8'), known: `[127.0.0.1]:${port} ${readFileSync(join(base, 'keys', 'host.pub'), 'utf8')}` },
    list: async () => [{ path: 'gdrive/proj_a/大 x/w.bin', size: 3000000, sha256: sum }],
    owner: { session_id: 'ses_a', window: 'w-a', conversation_id: 'cnv_1' },
  });
  assert.match(started.to, /^pi@tester:.*\/agora\/parked\/gpu-box-\d{8}T\d{6}$/);
  const parked = await until(() => told.find((one) => /gpu-box: (1 files|parking)/.test(one.body)), 'parked', 240);
  assert.match(parked.body, /1 files \(3 MB\) that Drive did not take are now on pi@tester at .*sha256 checked there/, parked.body);
  const at = started.to.split(':')[1];
  assert.equal(wsl(`sha256sum '${at}/files/gdrive/proj_a/大 x/w.bin' | cut -c1-64`).trim(), sum);
  // On to Drive, at its own path, and checked there.
  const item = await until(async () => ok(await drive({ action: 'status' })).held.items.find((one) => one.kind === 'parked' && ['sent', 'failed'].includes(one.state)), 'sent on', 240);
  assert.deepEqual([item.state, item.checked], ['sent', 'all 1 files on Drive, sha256 as made'], JSON.stringify(item));
  assert.match(item.source, /gpu-box could not send to Drive \(1 files/);
  assert.ok(!told.some((one) => one.body.includes('waits: Drive takes no more')  && one.body.includes('parked/gpu-box')), 'no word of a limit that was not reached');
  assert.equal(item.held_at, started.to);
  assert.equal(sha(join(driveDir, 'proj_a', '大 x', 'w.bin')), sum);
  // Through the server only, which keeps nothing.
  assert.ok(visits() >= before_ + 2);
  // What was lent is taken away just after the copy: waited for, briefly.
  await until(() => inMemory() === 0, 'nothing left in memory there', 20);
  assert.deepEqual(wsl(`cd ${root}/vps/home && find . -type f`).trim().split('\n'), ['./.agora-relay/bin/rclone']);
  assert.doesNotMatch(readFileSync(join(base, 'vps.log'), 'utf8'), /PRIVATE|BEGIN/);
});

test('the code of a job comes by the server too: fetched there in memory, checked on the supercomputer, nothing here', { skip }, async () => {
  // A git server in WSL stands in for GitHub; this computer cannot be reached from there.
  const gitPort = 9400 + (parseInt(id, 16) % 500);
  wsl(`set -e; R=${root}/git/core.git; mkdir -p ${root}/git/w; cd ${root}/git/w; git init -q -b main; head -c 3000000 /dev/urandom > big.bin; printf 'a\\r\\nb\\n' > crlf.txt
git add . && git -c user.name=t -c user.email=t@t commit -q -m one && git clone -q --bare . "$R" && touch "$R/git-daemon-export-ok"`);
  const commit = wsl(`cd / && git -C ${root}/git/w rev-parse HEAD`).trim();
  const want = wsl(`md5sum ${root}/git/w/big.bin ${root}/git/w/crlf.txt | cut -c1-32`).trim();
  const daemon = spawn('wsl', ['-d', 'Ubuntu', '--cd', '/', '-e', 'git', 'daemon', '--reuseaddr', '--listen=127.0.0.1', `--port=${gitPort}`, `--base-path=${root}/git`, '--export-all'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  servers.push(daemon);
  await until(async () => wsl(`cd / && git ls-remote git://127.0.0.1:${gitPort}/core.git 2>/dev/null | wc -l`).trim() !== '0', 'the git server');
  codeRun = { source: 'core', url: `git://127.0.0.1:${gitPort}/core.git`, commit, chosen_by: 'ref', cache: `core/${commit.slice(0, 12)}`, clean_over_gb: 1 };
  const before = visits();
  try {
    const job = ok(await run('job', { command: 'md5sum "$CODE_DIR/big.bin" "$CODE_DIR/crlf.txt" | cut -c1-32', name: 'code-by-server', scope: 'core', yes: true }));
    // The call answers within 20 s either way: on a busy computer the checkout ends after it, and a poll says how the code came.
    const code = job.code?.checkout !== undefined ? job.code : (await until(async () => {
      const one = ok(await run('poll', { run_id: job.run_id }));
      return (one.code?.checkout !== undefined || one.state !== 'running') && one;
    }, 'the code there', 240)).code;
    assert.deepEqual([code?.checkout, code?.brought], ['fetched', 'by the upload server'], JSON.stringify(job));
    const seen = await until(async () => {
      const one = ok(await run('poll', { run_id: job.run_id }));
      return one.state !== 'running' && one;
    }, 'the job', 160);
    assert.deepEqual([seen.state, seen.log_tail?.trim()], ['done', want], JSON.stringify(seen));
    assert.ok(visits() > before, 'the server was used');
    // Nothing was made here, nothing stays there.
    assert.ok(!existsSync(join(dataDir, 'exec', 'ship')) || readdirSync(join(dataDir, 'exec', 'ship')).length === 0);
    await until(async () => inMemory() === 0, 'the memory folder there to go');
    assert.equal(wsl(`find ${root}/home -name '*.upload-*' | wc -l`).trim(), '0');
    // A server that cannot bring it says so; this computer does not send it instead.
    codeRun = { ...codeRun, url: `git://127.0.0.1:${gitPort}/gone.git`, commit: 'f'.repeat(40), cache: 'core/ffffffffffff' };
    const refused = await run('job', { command: 'true', name: 'code-gone', scope: 'core', yes: true });
    const failed = refused.ok === false ? refused.error : await until(async () => {
      const one = ok(await run('poll', { run_id: ok(refused).run_id }));
      return one.state !== 'running' && one;
    }, 'the refusal');
    assert.match(JSON.stringify(failed), /upload server could not bring the code/, JSON.stringify(failed));
    assert.ok(!existsSync(join(dataDir, 'exec', 'ship')) || readdirSync(join(dataDir, 'exec', 'ship')).length === 0);
    // An address the server cannot fetch from is refused while it is on: not sent from here instead.
    codeRun = { ...codeRun, url: `file:///${base.replaceAll('\\', '/')}/nowhere`, commit: 'e'.repeat(40), cache: 'core/eeeeeeeeeeee' };
    const local = await run('job', { command: 'true', name: 'code-local', scope: 'core', yes: true });
    const said = local.ok === false ? local.error : await until(async () => {
      const one = ok(await run('poll', { run_id: ok(local).run_id }));
      return one.state !== 'running' && one;
    }, 'the refusal');
    assert.match(JSON.stringify(said), /fetches code from https/, JSON.stringify(said));
    assert.ok(!existsSync(join(dataDir, 'exec', 'ship')) || readdirSync(join(dataDir, 'exec', 'ship')).length === 0);
  } finally {
    codeRun = undefined;
    daemon.kill();
  }
});

test('a copy that is stopped ends there too, with all that was lent', { skip }, async () => {
  wsl(`touch ${root}/slow`);
  const copy = ok(await drive({ action: 'copy', direction: 'to_drive', path: 'data/in', drive: 'slow', yes: true }));
  await until(() => inMemory() === 1 && wsl(`pgrep -fc '${root}/rclon[e] copy' || true`).trim() !== '0', 'the copy there');
  assert.equal((await ui('POST', '/relay/remove')).body.error.code, 'COPY_RUNNING');
  // It may have to log in again: not with what is entered for another server.
  assert.equal((await ui('POST', '/relay', { host: 'other.example.test' })).body.error.code, 'COPY_RUNNING');
  assert.equal((await relayView()).host, 'vps.example.test');
  assert.equal(ok(await drive({ action: 'stop', id: copy.id })).state, 'stopped');
  // The script gives rclone 10 s to end before it is killed, then logs out: on a busy computer that is more than 10 s.
  await until(() => inMemory() === 0, 'the end of it there', 360);
  assert.equal(wsl(`pgrep -fc '${root}/rclon[e] copy' || true`).trim(), '0');
  wsl(`rm ${root}/slow`);
});

test('a server that fails is said, and nothing passes this computer instead', { skip }, async () => {
  ok(await ui('POST', '/settings', { relay_here: true }));
  writeFileSync(join(base, 'refuse'), 'ssh: connect to host vps.example.test port 22: Connection timed out\n');
  const asked = { action: 'copy', direction: 'to_drive', path: 'data/in', drive: 'never', yes: true };
  const failed = await copied(ok(await drive(asked)));
  assert.deepEqual([failed.state, failed.through], ['failed', 'vps (vps.example.test)']);
  assert.match(failed.error, /could not be used \(unreachable\).*timed out/);
  assert.ok(!existsSync(join(driveDir, 'never')));
  // Its key changed: no copy is tried with it until the operator has looked.
  writeFileSync(join(base, 'refuse'), '@@@ REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.\n');
  ok(await ui('POST', '/relay/check'));
  assert.equal((await checked()).status.state, 'host_key');
  const before_ = visits();
  assert.match((await copied(ok(await drive(asked)))).error, /refused the login \(host_key\)/);
  assert.equal(visits(), before_);
  // Text passes the platform's own way meanwhile, also while the server waits for the operator.
  wsl(`mkdir -p ${root}/home/agora/data/text && echo 1,2 > ${root}/home/agora/data/text/t.csv`);
  const text = await copied(ok(await drive({ ...asked, path: 'data/text', drive: 'text' })));
  assert.deepEqual([text.state, text.through, visits()], ['done', undefined, before_], JSON.stringify(text));
  assert.equal(readFileSync(join(driveDir, 'text', 't.csv'), 'utf8'), '1,2\n');
  rmSync(join(base, 'refuse'));
  writeFileSync(join(dataDir, 'hpc', 'relay_known_hosts'), 'vps.example.test ssh-ed25519 OLD\nother ssh-ed25519 KEEP\n');
  ok(await ui('POST', '/relay/forget-host'));
  assert.equal((await checked()).status.state, 'ok');
  assert.equal(readFileSync(join(dataDir, 'hpc', 'relay_known_hosts'), 'utf8'), 'other ssh-ed25519 KEEP\n');
  ok(await ui('POST', '/settings', { relay_here: false }));
});

test('after an hour rclone asks this computer for new access, or says that it could not', { skip }, async () => {
  wsl(`cd ${root} && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=www.googleapis.com -addext 'subjectAltName=DNS:www.googleapis.com' -keyout g.key -out g.crt 2>/dev/null`);
  const google = await serving(['python3', toWsl(join(here, '..', 'support', 'fake-vps', 'google.py')), `${root}/g.crt`, `${root}/g.key`, `${root}/asked`]);
  wsl(`echo 'export HTTPS_PROXY=http://127.0.0.1:${google} SSL_CERT_FILE=${root}/g.crt' > ${root}/google`);
  const dir = join(base, 'hour');
  let made = 0;
  const hostLine = readFileSync(join(dataDir, 'hpc', 'known_hosts'), 'utf8').split('\n')[0];
  const [host, port] = env.ACM_HPC_SFTP.split(':');
  let state;
  const relay = createUploadRelay({
    dir, env, getConfig: () => ({ ...validateRelayInput(VPS), enabled: true }), setConfig: () => undefined, getState: () => state, setState: (next) => { state = next; },
    source: async () => ({ host, port, user: 'tester', known: `${hostLine}\n`, stamp: 's', key: readFileSync(key), cert: readFileSync(`${key}-cert.pub`) }),
    drive: async () => ({
      lines: ['type = drive', 'scope = drive', `token = ${JSON.stringify({ access_token: 'old', token_type: 'Bearer', expiry: '2020-01-01T00:00:00Z' })}`],
      renew: async () => {
        made += 1;
        return { text: JSON.stringify({ access_token: `fresh-${made}` }), expires: Date.now() + 3600_000 };
      },
    }),
  });
  try {
    const copy = () => relay.upload({ place: 'pi@tester', there: `${root}/home/agora/data/in`, to: 'x' });
    const refused = await copy();
    assert.match(refused.detail, /not here|403/, JSON.stringify(refused));
    assert.ok(made >= 1);
    assert.ok(wsl(`cat ${root}/asked`).trim().split('\n').every((one) => /^fresh-/.test(one)));
    writeFileSync(join(base, 'notunnel'), '');
    const before_ = made;
    const cut = await copy();
    assert.match(cut.detail, /AllowTcpForwarding/, JSON.stringify(cut));
    assert.equal(made, before_);
    assert.doesNotMatch(wsl(`cat ${root}/seen.conf`), /agora-broker|token_url/);
  } finally {
    rmSync(join(base, 'notunnel'), { force: true });
    wsl(`rm -f ${root}/google`);
    relay.stop();
  }
});

test('a key the data node refuses for a moment is tried once more; refused twice it is written down and waits', { skip }, async () => {
  const hostLine = readFileSync(join(dataDir, 'hpc', 'known_hosts'), 'utf8').split('\n')[0];
  const [host, port] = env.ACM_HPC_SFTP.split(':');
  let state;
  const good = { key: readFileSync(key), cert: readFileSync(`${key}-cert.pub`) };
  const from = { host, port, user: 'tester', known: `${hostLine}\n`, stamp: 's' };
  const relay = createUploadRelay({
    dir: join(base, 'again'), env, beatMs: 1500, getConfig: () => ({ ...validateRelayInput(VPS), enabled: true }), setConfig: () => undefined, getState: () => state, setState: (next) => { state = next; },
    source: async () => from, drive: async () => ({ lines: ['type = alias', `remote = ${toWsl(driveDir)}`] }),
  });
  try {
    const wrong = { key: readFileSync(vpsKey), cert: undefined };
    wsl(`mkdir -p ${root}/home/agora/data/again && echo 5,6 > ${root}/home/agora/data/again/t.csv`);
    const copy = () => relay.upload({ place: 'pi@tester', there: `${root}/home/agora/data/again`, to: 'again' });
    Object.assign(from, wrong);
    const before_ = visits();
    const first = copy();
    await until(async () => visits() > before_, 'the first try');
    Object.assign(from, good);
    const done = await first;
    assert.deepEqual([done.code, visits() - before_, state?.hpc_probes?.['pi@tester']?.refused], [0, 2, undefined], JSON.stringify([done, state]));
    Object.assign(from, wrong);
    const twice = await copy();
    assert.match(twice.detail, NOT_LET_IN, JSON.stringify(twice));
    assert.equal(visits() - before_, 4);
    assert.equal(state.hpc_probes['pi@tester'].why, 'refused');
    await assert.rejects(copy(), (error) => error.code === 'RELAY_HELD' && NOT_LET_IN.test(error.message));
    assert.equal(visits() - before_, 4);
  } finally {
    relay.stop();
  }
});

test('an account with a password works as well: sent once, refused once, never written down', { skip }, async () => {
  // The supercomputer's side of it is the stand-in; what counts is the login made from the server.
  let password = 'wrong';
  let state;
  const hostLine = readFileSync(join(dataDir, 'hpc', 'known_hosts'), 'utf8').split('\n')[0];
  const [host, port] = env.ACM_HPC_SFTP.split(':');
  const relay = createUploadRelay({
    dir: join(base, 'by-password'), env, getConfig: () => ({ ...validateRelayInput(VPS), enabled: true }), setConfig: () => undefined, getState: () => state, setState: (next) => { state = next; },
    source: async () => ({ host, port, user: 'student', known: `${hostLine}\n`, stamp: password, password }),
    drive: async () => ({ lines: ['type = alias', 'remote = here'] }),
  });
  try {
    const copy = () => relay.upload({ place: 'pi@student', there: `${root}/home/agora/data/in`, to: 'student' });
    // Two at once: the password is sent for the first, and what the platform said holds for the second.
    const [one, two] = await Promise.allSettled([copy(), copy()]);
    assert.equal(two.reason?.code, 'RELAY_HELD', JSON.stringify(two));
    const refused = one.value;
    assert.match(refused.detail, /Permission denied.*\(\d+ s\)/, JSON.stringify(refused));
    assert.equal(state.hpc_probes['pi@student'].why, 'refused');
    const before_ = visits();
    await assert.rejects(copy(), { code: 'RELAY_HELD' });
    assert.equal(visits(), before_, 'the refused one is not sent again');
    password = HPC_PASSWORD;
    assert.equal((await copy()).code, 0);
    assert.ok(existsSync(join(driveDir, 'student', '子', 'r.bin')));
    assert.ok(wsl(`cat ${root}/copies`).trim().split('\n').at(-1).includes('--transfers 4'), 'one login carries them all');
    assert.doesNotMatch(wsl(`cat ${root}/seen.modes`), /hpc_pass/, 'the password is gone once it was sent');
    assert.equal(wsl("pgrep -fc '[a]gora-relay.*ssh.conf' || true").trim(), '0', 'the login ends with the copy');
    assert.doesNotMatch(wsl(`cat ${root}/seen.conf ${root}/copies`) + readFileSync(join(base, 'vps.log'), 'utf8'), /hpc\$pw/);
    assert.equal(inMemory(), 0);
    // The same copy still runs there, over a connection that broke: it ends before it begins anew.
    const left = `/dev/shm/agora-relay.${id}`;
    const stale = spawn('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', `mkdir -m 700 ${left}; printf %s '${Buffer.from('same').toString('base64')}' > ${left}/copy; (exec -a 'rclone copy --config ${left}/rclone.conf' sleep 300) & bash -c 'sleep 300; :' relay upload & echo $! > ${left}/pid; wait`], { windowsHide: true, stdio: 'ignore' });
    servers.push(stale);
    await until(() => inMemory() === 1, 'the older copy');
    await pause(500);
    assert.equal((await relay.upload({ id: 'same', place: 'pi@student', there: `${root}/home/agora/data/in`, to: 'again' })).code, 0);
    assert.equal(wsl(`pgrep -fc '[c]onfig ${left}/' || true`).trim(), '0', 'what it had started is gone');
    assert.equal(inMemory(), 0);
  } finally {
    relay.stop();
  }
  // The platform asks for it as a question, not as "password": rclone answers that too.
  const sshd = await miniSshd({ password: HPC_PASSWORD, shell: () => undefined, sftp: () => spawn(rclone, ['serve', 'sftp', driveDir, '--stdio'], { windowsHide: true }) });
  const hidden = spawnSync(rclone, ['obscure', '-'], { input: HPC_PASSWORD, encoding: 'utf8' }).stdout.trim();
  const child = spawn(rclone, ['lsf', `:sftp,host=127.0.0.1,port=${sshd.port},user=student,shell_type=none,pass=${hidden}:`, '--retries', '1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let listed = '';
  child.stdout.on('data', (data) => { listed += data; });
  assert.equal(await new Promise((done) => { child.on('close', done); }), 0);
  assert.match(listed, /student\//);
  assert.deepEqual(sshd.seen, [{ ok: true }]);
  sshd.close();
  // One lent by Tabby has nothing to log in with.
  ok(await ui('POST', '/accounts', { user: 'lent', via: 'tabby', clusters: { pi: true, siyuan: false } }));
  ok(await ui('POST', '/relay', { ...VPS, mode: 'always' }));
  ok(await ui('POST', '/relay/toggle', { enabled: true }));
  await checked();
  const home = JSON.parse(readFileSync(join(dataDir, 'hpc', 'state.json'), 'utf8'))['pi@tester'].seen.home;
  const lent = await drive({ account: 'lent', action: 'copy', direction: 'to_drive', path: `${home}/x`, drive: 'x' });
  assert.ok(['RELAY_NEEDS_LOGIN', 'LOGIN_HELD'].includes(lent.error.code), JSON.stringify(lent));
});

test('what the supercomputer asks of the server is answered with the password only where it is asked for', { skip }, async () => {
  let allow = async () => undefined;
  const sshd = await miniSshd({ password: HPC_PASSWORD, approve: () => allow(), shell: () => undefined, sftp: () => spawn(rclone, ['serve', 'sftp', base, '--stdio', '--read-only'], { windowsHide: true }) });
  mkdirSync(join(base, 'asked'), { recursive: true });
  writeFileSync(join(base, 'asked', 's.bin'), randomBytes(300_000));
  // The server reaches this computer only through the tunnel of the stand-in.
  let there = 50100;
  let password = HPC_PASSWORD;
  const probe = async (adopt = () => undefined) => {
    there += 1;
    const b64 = (text) => Buffer.from(text).toString('base64');
    const conf = { 'rclone.conf': '[HPCSFTP]\ntype = sftp\nssh = ssh -F @DIR@/ssh.conf -o BatchMode=yes hpc\nshell_type = none\n', known_hosts: `[127.0.0.1]:${there} ${sshd.hostKey}\n`, hpc_pass: password,
      'ssh.conf': `Host hpc\nHostName 127.0.0.1\nPort ${there}\nUser student\nUserKnownHostsFile @DIR@/known_hosts\nPubkeyAuthentication no\nPreferredAuthentications keyboard-interactive,password\nNumberOfPasswordPrompts 1\nControlPath @DIR@/ctl\nControlPersist 120\n` };
    const child = spawn(process.execPath, [env.ACM_HPC_RELAY_SSH, '-R', `127.0.0.1:${there}:127.0.0.1:${sshd.port}`, 'bash', '-s', '--', 'probe', b64('asked/s.bin')], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (data) => { out += data; });
    adopt(child);
    child.stdin.write(`${readFileSync(join(repoRoot, 'scripts', 'hpc', 'relay.sh'), 'utf8').replaceAll('\r', '')}\n${Object.entries(conf).map(([name, text]) => `FILE ${name} ${b64(text)}\n`).join('')}END\n`);
    await new Promise((done) => { child.on('close', done); });
    return out;
  };
  try {
    // As the platform asks from off campus, in December 2026.
    sshd.asks = 'Enter your jAccount password, then authorize this login from your JiaoWoBan(交我办) APP: ';
    assert.match(await probe(), /^HPC_PROBE=OK 299999 \d+$/m);
    assert.deepEqual([sshd.answers, sshd.seen], [[HPC_PASSWORD], [{ ok: true }]], 'one login');
    sshd.answers = [];
    sshd.then = 'Dynamic password (1 app, 2 mail): ';
    sshd.seen = [];
    assert.match(await probe(), /^HPC_LOGIN=FAIL \d+ it asks: .*Dynamic password \(1 app, 2 mail\):.*Approve it in the app\./m);
    assert.deepEqual([sshd.answers, sshd.seen], [[HPC_PASSWORD], []], 'the password is no answer to it');
    sshd.then = undefined;
    sshd.answers = [];
    password = 'wrong';
    const out = await probe();
    assert.match(out, /^HPC_LOGIN=FAIL \d+ .*Off campus: approve this login in the app\..*Permission denied/m);
    assert.deepEqual(sshd.answers, ['wrong'], 'sent once');
    assert.equal(inMemory(), 0);
    // Nobody allows it, and the connection of this computer breaks meanwhile.
    password = HPC_PASSWORD;
    let child;
    await new Promise((waits) => {
      allow = () => { waits(); return new Promise(() => undefined); };
      void probe((one) => { child = one; });
    });
    assert.equal(inMemory(), 1);
    child.kill();
    // With real ssh the far side sees the connection end at once. The stand-in here (wsl.exe) does not always pass the
    // end of its input on: then the run ends by its own watch, which waits 120 s for a line from AGORA and then
    // takes 30 s at most to end. Waited for that long: the keys go either way.
    await until(() => inMemory() === 0, 'the end of what was lent', 680);
  } finally {
    sshd.close();
  }
});

test('its own login, with the real ssh: by password, by key and by a locked key', { skip }, async () => {
  const bash = (command) => spawn('wsl', ['-d', 'Ubuntu', '-e', 'env', `HOME=${root}/vps/home`, `PATH=${root}/vps/bin:/usr/bin:/bin`, ...command.split(' ')], { windowsHide: true });
  const publicKeys = ['id_vps.pub', 'id_locked.pub'].map((name) => readFileSync(join(base, 'keys', name), 'utf8').split(' ')[1]);
  const sshd = await miniSshd({ password: VPS_PASSWORD, publicKeys, shell: bash });
  sshd.plain = true;
  await exec.stop();
  await hpc.stop();
  Object.assign(env, { ACM_HPC_RELAY_SSH: process.env.HPC_SPEC_SSH ?? 'ssh', ACM_HPC_RELAY_SSH_AT: `127.0.0.1:${sshd.port}` });
  start();
  const save = async (given) => {
    ok(await ui('POST', '/relay', given));
    return (await checked()).status.state;
  };
  const secretsFile = join(dataDir, 'hpc', 'relay-secrets.json');
  try {
    assert.equal((await ui('POST', '/relay', { ...VPS, via: 'password' })).body.error.code, 'PASSWORD_NEEDED');
    assert.equal(await save({ ...VPS, via: 'password', password: 'wrong' }), 'denied');
    assert.deepEqual(sshd.seen, [{ ok: false }], 'a wrong one is sent once');
    assert.equal(await save({ via: 'password', password: VPS_PASSWORD }), 'ok', JSON.stringify(await relayView()));
    assert.equal((await relayView()).status.tunnel_ok, false, 'this server allows no tunnel: said, and no failure');
    // One that only asks back.
    sshd.plain = false;
    assert.equal(await save({ via: 'password', password: VPS_PASSWORD }), 'ok');
    assert.equal(sshd.seen.length, 3);
    const view = await relayView();
    assert.deepEqual([view.password_saved, view.password], [true, undefined]);
    // Kept encrypted, apart from the supercomputer's and out of Tabby's reach; in no file in the clear.
    assert.deepEqual(Object.entries(JSON.parse(readFileSync(secretsFile, 'utf8'))).map(([name, one]) => [name, one.by]), [['password', 'dpapi']]);
    assert.ok(!existsSync(join(dataDir, 'hpc', 'passwords.json')));
    const disk = readdirSync(join(dataDir, 'hpc'), { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => readFileSync(join(one.parentPath, one.name), 'utf8')).join() + JSON.stringify(ok(await ui('GET', '')));
    for (const text of [VPS_PASSWORD, JSON.stringify(VPS_PASSWORD).slice(1, -1), Buffer.from(VPS_PASSWORD).toString('base64')]) assert.ok(!disk.includes(text));
    // It opens again after a restart, and does not follow to another server.
    await exec.stop();
    await hpc.stop();
    start();
    ok(await ui('POST', '/relay/check'));
    assert.equal((await checked()).status.state, 'ok');
    assert.equal((await ui('POST', '/relay', { host: 'other.example.test' })).body.error.code, 'PASSWORD_NEEDED');
    assert.equal(await save({ via: 'key', key_file: vpsKey }), 'ok', JSON.stringify(await relayView()));
    assert.ok(!existsSync(secretsFile), 'the password goes with the way of logging in');
    const locked = join(base, 'keys', 'id_locked');
    assert.notEqual(await save({ key_file: locked }), 'ok');
    assert.equal(await save({ key_file: locked, passphrase: 'pass phrase' }), 'ok', JSON.stringify(await relayView()));
    assert.equal((await relayView()).passphrase_saved, true);
    ok(await ui('POST', '/relay/remove'));
    assert.deepEqual([await relayView(), existsSync(secretsFile), JSON.parse(readFileSync(join(dataDir, 'hpc', 'state.json'), 'utf8')).relay_vps], [null, false, undefined]);
  } finally {
    sshd.close();
  }
});
