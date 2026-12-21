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
import { after, before, test } from 'node:test';
import { startExec } from '../../src/mcp/exec.mjs';
import { startHpc } from '../../src/mcp/hpc.mjs';
import { createUploadRelay, relayDriveLines, startTokenBroker, validateRelayInput } from '../../src/mcp/hpc-relay.mjs';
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
function start() {
  const say = (line) => { if (process.env.HPC_SPEC_LOG) console.log(line); };
  hpc = startHpc({ coreUrl: 'http://core', adminToken: () => 'x', dataDir, setup, callCore, env, fetchImpl, tickMs: 3600_000, copyPollMs: 400, say, notifyUser: () => undefined });
  exec = startExec({ dataDir, callCore, coreUrl: 'http://core', adminToken: () => 'x', hpc: hpc.exec, code: codeSource, github: { state: () => ({ state: 'ok' }), value: () => '', gitEnv: () => ({}) }, setup, env, fetchImpl, say, tickMs: 300, pollMs: 300 });
}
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
[ "$1" != copy ] || { echo "$*" >> ${root}/copies; sed -i 's#^remote = .*#remote = ${toWsl(driveDir)}#' "$5"; cp "$5" ${root}/seen.conf; stat -c '%a %n' "\${5%/*}"/* > ${root}/seen.modes; }
[ ! -e ${root}/slow ] || export RCLONE_BWLIMIT=1M
[ ! -e ${root}/google ] || . ${root}/google
exec ${root}/rclone "$@"
`);
  // The cluster's own rclone and curl: the platform's proxy lets nothing but text out.
  writeFileSync(join(base, 'rclone-there'), `#!/bin/bash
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
  const sftp = spawn('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', `cp ${keys}/host ${root}/hostkey; chmod 600 ${root}/hostkey; exec ${root}/rclone serve sftp ${root}/srv -L --addr 127.0.0.1:${port} --authorized-keys ${keys}/id_hpc-cert.pub --user student --pass "$(cat ${keys}/pw)" --key ${root}/hostkey --dir-cache-time 0s`], { windowsHide: true, stdio: 'ignore' });
  writeFileSync(join(base, 'keys', 'pw'), HPC_PASSWORD);
  servers.push(sftp);
  writeFileSync(join(dataDir, 'hpc', 'known_hosts'), `[127.0.0.1]:${port} ${readFileSync(join(base, 'keys', 'host.pub'), 'utf8')}elsewhere ssh-ed25519 AAAA\n`);
  writeFileSync(join(dataDir, 'thunder', 'rclone.conf'), `[gdrive]\ntype = alias\nremote = ${driveDir}\n`);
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
  const asked = { command: 'head -c 5000000 /dev/urandom > "$RESULTS_DIR/r.bin"; echo 1,2 > "$RESULTS_DIR/t.csv"', name: 'bin', results: 'runs/vps-bin' };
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
    assert.deepEqual([job.code?.checkout, job.code?.brought], ['fetched', 'by the upload server'], JSON.stringify(job));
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
  await until(() => inMemory() === 0, 'the end of it there', 40);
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
    await until(() => inMemory() === 0, 'the end of what was lent');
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
