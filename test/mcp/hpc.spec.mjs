// The supercomputer (hpc_call, and compute_exec on hpc:<cluster>) against a stand-in: a shell in
// WSL Ubuntu with a small Slurm and a small rclone, a certificate really signed, and a folder that
// stands in for Drive. The way through this computer is tried with the real rclone against a real
// SFTP server. Neither the platform nor Google is ever asked.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { startExec } from '../../src/mcp/exec.mjs';
import { monthStart, placeFor, readCertificate, remoteLines, startHpc } from '../../src/mcp/hpc.mjs';
import { choicesFor, placeJob, roomOn, CLUSTERS, fullTime, homeOfQueue, judgeState, longRun, parseArray, parseAssoc, parseQuota, parseSinfo, parseWaiting, PRESETS, roomNow, arrayHoursLeft, planHours, planJob, planMb, planTotals, slurmHours, slurmOptions, slurmTime, usageBetween, usageUnsettled } from '../../src/mcp/hpc-plan.mjs';
import { classify, shellPool } from '../../src/mcp/hpc-shell.mjs';
import { passwordKeeper } from '../../src/mcp/hpc-secrets.mjs';
import { createRequire } from 'node:module';
import { freePort } from '../support/service.mjs';
import { parseAccount, parsePortal, portalPrice, portalReader, renewAfter } from '../../src/mcp/hpc-portal.mjs';
import { createServer } from 'node:http';
import { miniSshd } from '../support/mini-sshd.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const wslOk = process.platform === 'win32' && spawnSync('wsl', ['-d', 'Ubuntu', '-e', 'true'], { timeout: 30000 }).status === 0;
const skip = wslOk ? false : 'needs WSL Ubuntu as the stand-in cluster';
const rclone = [process.env.ACM_RCLONE, join(homedir(), '.acm', 'thunder', 'bin', 'rclone.exe')].find((path) => path && existsSync(path));
const skipCopies = skip || (rclone ? false : 'needs rclone');
const id = randomBytes(3).toString('hex');
const base = resolve(here, '..', '..', '..', 'tmp', `hpc-spec-${id}`);
const root = `/tmp/acm-hpc-${id}`;
const unc = `\\\\wsl.localhost\\Ubuntu${root.replaceAll('/', '\\')}`;
const toWsl = (path) => `/mnt/${path[0].toLowerCase()}${path.slice(2).replaceAll('\\', '/')}`;
const wsl = (script) => execFileSync('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', script], { encoding: 'utf8' });
const dataDir = join(base, 'data');
const key = join(base, 'keys', 'id_hpc');
const driveDir = join(base, 'drive');
const repo = join(base, 'repo');
const notices = [];
const told = [];
const records = [];
let session = 'ses_a';
let allowed = true;
let hpc;
let exec;
let sftp;
let commit;
const env = { ...process.env };

const callCore = async (token, tool, args) => (allowed ? { ok: true, result: { session_id: session, label: 'tester', window: `w-${session}`, conversation_id: 'cnv_1', asked: { tool, args } } } : { status: 403, ok: false, error: { code: 'HPC_LOCKED', message: 'locked', details: {} } });
let driveLook = 'ok';
const setup = { state: async () => ({ drive: { state: driveLook, remote: 'gdrive' }, tools: { rclone: { path: rclone } } }) };
const fetchImpl = async (url, options = {}) => {
  if (options.method === 'POST') told.push(JSON.parse(options.body));
  return { json: async () => ({ ok: true, result: { settings: { hpc_sessions: true } } }) };
};
const code = {
  resolveRun: async () => ({ source: 'core', url: `file:///${repo.replaceAll('\\', '/')}`, commit, chosen_by: 'ref', cache: `core/${commit.slice(0, 12)}`, clean_over_gb: 1 }),
  record: async (by, entry) => {
    records.push(entry);
    return { recorded: `ver_${records.length}` };
  },
};
const call = (op, args) => hpc.handle('t', 'hpc_call', { op, args });
const run = (op, args, target = 'hpc:pi') => exec.handle('t', 'compute_exec', { target, op, args });
const ui = (method, path, body) => hpc.console({ method, path: `/connectors/hpc${path}`, body });
const ok = (answer) => {
  assert.ok(answer.ok ?? answer.body?.ok !== false, JSON.stringify(answer.error ?? answer.body));
  return answer.result ?? answer.body;
};
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const logins = () => (existsSync(join(base, 'logins.log')) ? readFileSync(join(base, 'logins.log'), 'utf8').trim().split('\n').length : 0);
async function settled(runId) {
  let seen;
  for (let n = 0; n < 100; n += 1) {
    seen = ok(await run('poll', { run_id: runId }));
    if (seen.state !== 'running') return seen;
    await pause(400);
  }
  throw new Error(`${runId} did not end: ${JSON.stringify(seen)}`);
}
function start(tickMs = 3600_000, more = {}) {
  const say = (line) => { if (process.env.HPC_SPEC_LOG) console.log(line); };
  hpc = startHpc({ coreUrl: 'http://core', adminToken: () => 'x', dataDir, setup, callCore, env, fetchImpl, tickMs, copyPollMs: 400, ...more, say, notifyUser: (notice) => notices.push(notice.text) });
  exec = startExec({ dataDir, callCore, coreUrl: 'http://core', adminToken: () => 'x', hpc: hpc.exec, code, github: { state: () => ({ state: 'ok' }), value: () => 'ghp_SECRET', gitEnv: () => ({}) }, setup, env, fetchImpl, say, tickMs: 300, pollMs: 300 });
}

before(async () => {
  if (!wslOk) return;
  for (const path of [dataDir, dirname(key), driveDir, repo, join(dataDir, 'thunder')]) mkdirSync(path, { recursive: true });
  const fake = toWsl(join(here, '..', 'support', 'fake-hpc', 'slurm.py'));
  wsl(`mkdir -p ${root}/bin ${root}/home; sed 's/\\r$//' ${fake} > ${root}/bin/slurm.py; chmod +x ${root}/bin/slurm.py; cd ${root}/bin; for t in sbatch squeue sacct sstat scancel scontrol sinfo srun sacctmgr sshare; do ln -s slurm.py $t; done; printf '[safe]\\n\\tdirectory = *\\n' > ${root}/home/.gitconfig`);
  // rclone there copies to the same folder; curl says whether Google answers.
  writeFileSync(join(base, 'rclone'), `#!/bin/bash
[ "$1" = copy ] || exit 3
CONF=$5; cp "$CONF" ${root}/seen.conf; stat -c %a "$CONF" > ${root}/seen.mode
A=\${2/#gdrive:/${toWsl(driveDir)}/}; B=\${3/#gdrive:/${toWsl(driveDir)}/}
[ ! -e ${root}/slow ] || exec sleep 30
if [ -e ${root}/textonly ] && find "$A" -name '*.bin' | grep -q .; then printf '2026/12/20 10:00:00 ERROR : x.bin: Failed to copy: googleapi: got HTTP response code 403 with body: <!doctype html>\\n</html>\\n' >&2; exit 1; fi
mkdir -p "$B" && cp -r "$A/." "$B/"
`);
  writeFileSync(join(base, 'curl'), `#!/bin/bash
case "$*" in
  *quota_type=account*) echo '{"acct-test":{"instorage":{"space_limit":10485760,"space_usage":0},"lustre":{"space_limit":5368709120,"space_usage":2342838116,"files_limit":0,"files_usage":1968858,"update_time":"2026-12-20T17:13:32+08:00"},"gpfs":{"space_limit":5368709120,"space_usage":30910720,"files_limit":4000000,"files_usage":186016,"update_time":"2026-12-20T17:11:46+08:00"}}}'; exit ;;
  *quota_type=user*) echo '{"tester":{"lustre":{"space_limit":0,"space_usage":1048576,"files_usage":7,"update_time":"0001-01-01T00:00:00Z"}}}'; exit ;;
esac
if [ -e ${root}/opened ] && [ -n "$SSL_CERT_FILE" ]; then
  case "$*" in *www.googleapis.com*) grep -q PLATFORM "$SSL_CERT_FILE"; exit ;; *) exit 28 ;; esac
fi
[ -z "$SSL_CERT_FILE" ] || exit 77
# A node that trusts the platform's certificate by itself: all looks well but for who issued it.
if [ -e ${root}/trusting ]; then
  case "$*" in *www.googleapis.com*) echo '*  issuer: O=Platform; CN=proxy' >&2; exit ;; *) exit 28 ;; esac
fi
echo '*  issuer: C=US; O=Google Trust Services; CN=WR2' >&2
[ ! -e ${root}/opened ] || exit 60
[ ! -e ${root}/nonet ]
`);
  wsl(`for t in rclone curl; do cp ${toWsl(base)}/$t ${root}/bin/$t; chmod +x ${root}/bin/$t; done`);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(base, 'keys', 'ca')]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  execFileSync('ssh-keygen', ['-q', '-s', join(base, 'keys', 'ca'), '-I', 'test', '-n', 'tester', '-V', '+2d', `${key}.pub`]);
  writeFileSync(join(dataDir, 'thunder', 'rclone.conf'), `[other]\ntype = local\n\n[gdrive]\ntype = alias\nremote = ${driveDir}\n`);
  Object.assign(env, { ACM_HPC_SSH: join(here, '..', 'support', 'fake-hpc', 'ssh.mjs') });
  process.env.FAKE_HPC_DIR = base;
  process.env.FAKE_HPC_ROOT = root;
  if (rclone) {
    // What the cluster's data host would serve, under the same paths.
    mkdirSync(join(base, 'srv', root, 'home', 'agora', 'data', 'in'), { recursive: true });
    writeFileSync(join(base, 'srv', root, 'home', 'agora', 'data', 'in', 'b.txt'), 'x\n');
    const port = await freePort();
    copyFileSync(`${key}-cert.pub`, join(base, 'keys', 'authorized'));
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(base, 'keys', 'host')]);
    sftp = spawn(rclone, ['serve', 'sftp', join(base, 'srv'), '--addr', `127.0.0.1:${port}`, '--authorized-keys', join(base, 'keys', 'authorized'), '--key', join(base, 'keys', 'host'), '--dir-cache-time', '100ms'], { windowsHide: true, stdio: process.env.HPC_SPEC_LOG ? 'inherit' : 'ignore' });
    env.ACM_HPC_SFTP = `127.0.0.1:${port}`;
    mkdirSync(join(dataDir, 'hpc'), { recursive: true });
    writeFileSync(join(dataDir, 'hpc', 'known_hosts'), `[127.0.0.1]:${port} ${readFileSync(join(base, 'keys', 'host.pub'), 'utf8')}`);
  }
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'hello.txt'), 'hello from the commit\n');
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'one'], { cwd: repo });
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  start();
});

after(async () => {
  await exec?.stop();
  await hpc?.stop();
  sftp?.kill();
  if (wslOk) {
    wsl(`pkill -f ${root}/bin/slurm.p[y]; rm -rf ${root}; true`);
    await pause(300);
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('a run that left no results waits for nothing: its folder in the bucket is not held up by it', async () => {
  const mine = join(base, 'held-data');
  mkdirSync(join(mine, 'hpc'), { recursive: true });
  const held = (id, more) => ({ id: `run_${id}`, kind: 'results', state: 'kept', held_at: `pi@lab:/work/${id}/results`, for_drive: 'MyDrive/10_RAW/era5', ...more });
  // None, and the whole folder was read; none, as far as could be counted; some; not counted, as the node did not answer; and a copy that waits for Drive and has not been counted yet.
  writeFileSync(join(mine, 'hpc', 'held.json'), JSON.stringify([held('none', { files: 0, bytes: 0, manifest: createHash('sha256').update('').digest('hex') }), held('unsure', { files: 0, bytes: 0 }), held('some', { files: 2, bytes: 9 }), held('unknown', {}), { ...held('copy', { files: 0, bytes: 0 }), kind: 'copy', state: 'waiting' }]));
  const one = startHpc({ coreUrl: 'http://core', adminToken: () => 'x', dataDir: mine, setup, callCore, env, fetchImpl, tickMs: 3600_000, say: () => undefined, notifyUser: () => undefined });
  try {
    for (const path of ['10_RAW/era5', '10_RAW', '10_RAW/era5/2020']) assert.deepEqual(one.waitsIn(path).map((each) => each.id), ['run_unsure', 'run_some', 'run_unknown', 'run_copy'], path);
    assert.deepEqual(one.whereHeld('10_RAW/era5').map((each) => each.id), ['run_unsure', 'run_some', 'run_unknown', 'run_copy']);
  } finally { await one.stop(); }
});

test('what Slurm prints is read, and a job is completed to what its queue gives', () => {
  assert.equal(slurmHours('7-00:00:00'), 168);
  assert.equal(slurmTime(36.5), '1-12:30:00');
  // Slurm counts minutes: what is asked for and what is counted are the same.
  assert.equal(planJob('pi', { hours: 1.001 }).hours, 1.017);
  const queues = parseSinfo('dgx2|up|3-00:00:00|8|mixed|96|1474560|gpu:tesla:16(S:0-1)|300/468/0/768\n', 'dgx2 gpu:tesla:16 gpu:tesla:5(IDX:0-4)\n');
  assert.deepEqual([queues.dgx2.idle_cpus, queues.dgx2.idle_gpus, queues.dgx2.total_gpus], [468, 11, 16]);
  // Nodes that take no work have no free cards; of unlike nodes the fullest says what a job may ask.
  const worn = parseSinfo('a100|up|3-00:00:00|1|mixed-|64|512000|gpu:NVlink_A100_40GB:2(S:0-1)|40/24/0/64\na100|up|3-00:00:00|2|drained*|64|512000|gpu:NVlink_A100_40GB:4|0/0/128/128\n', 'a100 gpu:NVlink_A100_40GB:2(S:0-1) gpu:NVlink_A100_40GB:1(IDX:0) mix\na100 gpu:NVlink_A100_40GB:4 gpu:NVlink_A100_40GB:0 drain*\n').a100;
  assert.deepEqual([worn.gpus, worn.idle_gpus, worn.total_gpus, worn.states], [4, 1, 6, { mixed: 1, out: 2 }]);
  // One Slurm for both platforms: each queue is at home on one.
  assert.deepEqual(['cpu', 'a100', 'small', '64c512g*', 'someday'].map(homeOfQueue), ['pi', 'siyuan', 'siyuan', 'siyuan', 'pi']);
  assert.throws(() => planJob('pi', { queue: 'a100', gpus: 1 }), { code: 'OTHER_PLATFORM' });
  // Slurm gives a core 8000 MB there: the documented 8 GB must not make it two cores.
  const share = planJob('siyuan', { mem_gb: 8 });
  assert.equal(share.cpus, 1);
  assert.ok(slurmOptions(share).includes('--mem=8000M'));
  // What Slurm says of the running time goes before the documents.
  assert.equal(planJob('pi', { queue: 'debug', hours: 1 }, { debug: { hours: 1.5 } }).hours, 1);
  assert.deepEqual([planJob('pi', { cpus: 64 }).queue, planJob('pi', { cpus: 100 }).queue], ['huge', '192c6t']);
  // Where cost is no criterion: a whole node unless a size is named, never of the test queues or the few large machines.
  const best = (cluster, given) => planJob(cluster, given, {}, { best: true }).cpus;
  assert.deepEqual([best('pi', {}), best('siyuan', {}), best('pi', { cpus: 2 }), best('pi', { array: '1-9' }), best('pi', { queue: 'debug' }), best('pi', { mem_gb: 500 }), best('siyuan', { gpus: 1 })], [40, 64, 2, 1, 1, 15, 16]);
  const choices = (cluster, given, lives) => choicesFor(planJob(cluster, given), lives).map((one) => [one.queue, one.gpus || one.cpus]);
  assert.deepEqual(choices('pi', { gpus: 2 }), [['a800', 2], ['a100', 2]]);
  assert.deepEqual(choices('pi', { gpus: 8 }), [], 'no other node has eight cards');
  assert.deepEqual(choices('pi', { cpus: 40 }), [['192c6t', 192], ['huge', 80], ['64c512g', 64]], 'a whole node is a whole node elsewhere');
  assert.deepEqual(choicesFor(planJob('siyuan', { gpus: 1 })).map((one) => one.cluster), ['pi', 'siyuan'], 'pi comes first, then the stronger cards of siyuan');
  assert.deepEqual(choices('siyuan', { gpus: 1 }, { siyuan: { a800: { up: false } } }), [['dgx2', 1]]);
  // Every ready-made size is one its queue takes, and gives way to what is asked.
  for (const cluster of Object.keys(CLUSTERS)) for (const preset of Object.keys(PRESETS[cluster])) planJob(cluster, { preset });
  const gpu = planJob('siyuan', { preset: 'gpu', gpus: 2, hours: 3 });
  assert.deepEqual([gpu.queue, gpu.gpus, gpu.cpus, gpu.mem_gb, gpu.hours], ['a100', 2, 32, 256, 3]);
  assert.ok(slurmOptions(planJob('siyuan', { preset: 'test-gpu' })).includes('--qos=debug'));
  assert.equal(planJob('pi', { preset: 'mine' }, {}, { presets: { pi: { mine: { queue: 'cpu', cpus: 3 } } } }).cpus, 3);
  for (const preset of ['nope', 'constructor']) assert.throws(() => planJob('pi', { preset }), { code: 'UNKNOWN_PRESET' });
  assert.match(roomNow(planJob('pi', { cpus: 8 }), { pi: { cpu: { up: true, idle_cpus: 2 } }, siyuan: { '64c512g': { up: true, idle_cpus: 900 } } }), /cpu has 2 idle cores now.*siyuan\/64c512g has 900/);
  assert.equal(roomNow(planJob('pi', { cpus: 8 }), { pi: { cpu: { up: true, idle_cpus: 20 } } }), undefined);

  // What each node has free, not the sum: 394 idle cores of cpu are no idle node of it.
  const sum = 'cpu|up|7-00:00:00|3|mixed|40|190000|(null)|50/30/40/120\nhuge|up|2-00:00:00|2|mixed|80|2900000|(null)|150/10/0/160\n192c6t|up|2-00:00:00|1|mixed|192|6045000|(null)|128/64/0/192\n';
  const nodes = 'cpu 10 60000 (null) gpu:0 mix\ncpu 20 100000 (null) gpu:0 mix-\ncpu 40 190000 (null) gpu:0 drain\nhuge 10 400000 (null) gpu:0 mix\n192c6t 64 2000000 (null) gpu:0 mix\n';
  const live = parseSinfo(sum, nodes);
  assert.deepEqual([live.cpu.free, live.cpu.idle_nodes, live.cpu.idle_cpus], [[[20, 100000, 0, 0], [10, 60000, 0, 0]], 0, 30], 'a drained node gives nothing');
  assert.deepEqual([roomOn(planJob('pi', { cpus: 16 }), live.cpu), roomOn(planJob('pi', { cpus: 24 }), live.cpu), roomOn(planJob('pi', { cpus: 8, exclusive: true }), live.cpu)], [1, 0, 0]);
  const place = (given) => placeJob('pi', given, live, { best: true });
  assert.deepEqual([place({ mem_gb: 1536 }).queue, place({ mem_gb: 1536 }).cpus, place({ mem_gb: 1536 }).notes.at(-1)], ['192c6t', 50, '192c6t: room now on 1 node, huge has none'], 'the strongest machine with room now');
  // 192c6t refuses fewer than 20 cores and less than 1.5 TB: work of fewer cores goes elsewhere, and
  // work of 20 or more is given its 1.5 TB (50 cores), cost being no criterion there.
  assert.equal(place({ cpus: 16 }).queue, 'cpu');
  assert.deepEqual([place({ cpus: 24 }).queue, place({ cpus: 24 }).cpus, place({ cpus: 24 }).mem_gb], ['192c6t', 50, 1550]);
  assert.throws(() => planJob('pi', { queue: '192c6t', cpus: 4 }), { code: 'TOO_SMALL' });
  const raised = planJob('pi', { queue: '192c6t', cpus: 24, mem_gb: 100 });
  assert.deepEqual([raised.cpus, raised.mem_gb, planMb(raised) >= 1536 * 1024], [50, 1550, true]);
  assert.match(raised.notes.join(' '), /raised from 24 cores and 100 GB to 50 cores and 1550 GB/);
  assert.equal(planJob('pi', { queue: '192c6t', cpus: 24, tasks: 12 }).cpus, 60, 'a whole number of cores per task');
  assert.equal(place({ cpus: 64 }).queue, 'huge', 'no node has 64 free: the usual queue, which waits');
  assert.match(roomNow(place({ cpus: 64 }), { pi: live }), /no node of huge has room for it now/);
  assert.deepEqual([place({}).queue, place({}).cpus, place({}).notes.at(-1)], ['192c6t', 63, 'no node idle now: 192c6t has 63 cores free on one node, taken'], 'no size: the most a node gives, cores with their memory');
  assert.deepEqual([place({ queue: 'cpu', cpus: 16 }).queue, placeJob('pi', { cpus: 16 }, live).queue], ['cpu', 'cpu'], 'a queue named, or cost counted: as asked');
  const idle = parseSinfo('64c512g|up|7-00:00:00|2|mixed|64|512000|(null)|64/64/0/128\n', '64c512g 64 512000 (null) gpu:0 idle\n64c512g 8 64000 (null) gpu:0 mix\n');
  assert.deepEqual([placeJob('siyuan', {}, idle, { best: true }).cpus, placeJob('siyuan', {}, idle, { best: true }).notes.at(-1)], [64, '64c512g: a whole node idle now (1 such)']);
  assert.deepEqual(parseWaiting('  3 cpu\n 2 64c512g,small\n'), { cpu: 3, '64c512g': 2, small: 2 });
  assert.equal(parseQuota({ account: 'no', user: '' }, 'lustre'), undefined);
  assert.equal(parseAssoc('acct-x|debug,normal|500|500|gres/gpu=8', '|node=0\nme|').arrears, true);
  assert.deepEqual(parseAssoc('acct-x|debug|500||gres/gpu=8', '|node=10\nme|', 'acct-x|me|1|0.5|251|0|1|0.6|0.5||'), { account: 'acct-x', qos: ['debug'], max_jobs: 500, max_submit: null, max_gpus: 8, arrears: false, fair_share: 0.6 });
  const small = planJob('pi', {});
  assert.deepEqual([small.queue, small.cpus, small.mem_gb, small.hours], ['cpu', 1, 4, 24]);
  const memory = planJob('pi', { mem_gb: 64 });
  assert.equal(memory.cpus, 16);
  assert.ok(slurmOptions(memory).includes('--mem=65536M'));
  assert.equal(planJob('pi', { mem_gb: 500 }).queue, 'huge');
  assert.deepEqual([planJob('siyuan', { gpus: 2 }).queue, planJob('siyuan', { gpus: 2 }).cpus], ['a100', 32]);
  assert.throws(() => planJob('pi', { hours: 200 }), { code: 'TOO_LONG' });
  assert.throws(() => planJob('pi', { queue: 'nope' }), { code: 'UNKNOWN_QUEUE' });
  const sweep = planJob('pi', { array: '1-10%4', hours: 2, cpus: 2, after: ['1234', 'afterany:99'], options: { constraint: 'x' } });
  assert.deepEqual([planTotals(sweep).cpus, planHours(sweep)], [8, 5]);
  for (const option of ['--array=1-10%4', '--dependency=afterok:1234,afterany:99', '--constraint=x']) assert.ok(slurmOptions(sweep).includes(option), option);
  assert.deepEqual([parseArray('1,3,10-20:5').count, parseArray('0-9').at_once], [5, 10]);
  // "1-4%2" of 1 h, one part ended after an hour: three hours are still promised, whatever the clock says.
  const four = planJob('pi', { array: '1-4%2', hours: 1 });
  assert.equal(arrayHoursLeft(four, [{ start: 0, end: 3600_000 }], 3600_000), 3);
  assert.equal(arrayHoursLeft(four, [{ start: 0, end: 3600_000 }, { start: 0, end: null }], 1800_000), 2.5);
  assert.throws(() => parseArray('1-10%2%extra'), { code: 'INVALID_ARGUMENT' });
  assert.equal(planJob('pi', { exclusive: true }).cpus, 40);
  const wide = planJob('siyuan', { nodes: 2, cpus: 2 });
  assert.deepEqual([wide.cpus, slurmOptions(wide).includes('--exclusive'), wide.notes.some((one) => /taken whole/.test(one))], [64, true, true]);
  assert.equal(slurmOptions(planJob('pi', { nodes: 2, gpus: 1 })).includes('--exclusive'), false);
  assert.throws(() => planJob('pi', { options: { output: '/x' } }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => planJob('pi', { options: { qos: 'a\n#SBATCH --x' } }), { code: 'INVALID_ARGUMENT' });
  const killed = judgeState({ accounted: { state: 'OUT_OF_MEMORY', exit: 0 }, exitFile: 0 });
  assert.deepEqual([killed.phase, killed.how, killed.exit], ['ended', 'OUT_OF_MEMORY', 137]);
  assert.equal(judgeState({}).phase, 'unknown');
  const now = Date.UTC(2026, 11, 20, 12);
  const used = usageBetween([
    { cluster: 'pi', queue: 'cpu', cpus: 40, gpus: 0, seconds: 7200, start: now - 2 * 3600_000, end: now },
    { cluster: 'pi', queue: 'dgx2', cpus: 12, gpus: 2, seconds: 3600, start: now - 3600_000, end: null },
  ], now - 3600_000, now, { 'pi/cpu': 0.05 });
  assert.deepEqual([used.core_hours, used.gpu_hours, used.yuan, used.unpriced], [40, 2, 2, ['pi/dgx2']]);
  assert.equal(monthStart(Date.UTC(2026, 10, 30, 17)), Date.UTC(2026, 10, 30, 16));
  assert.deepEqual(remoteLines('[a]\nx = 1\n[gdrive]\ntype = drive\ntoken = {"a":"b"}\n\n[z]\ny = 2\n', 'gdrive'), ['type = drive', 'token = {"a":"b"}']);
  assert.equal(classify('Permission denied (publickey).', false), 'denied');
  assert.equal(readCertificate('nothing').state, 'unreadable');
});

test('a job gets all the time its queue gives, what was asked stays as what is expected', () => {
  const short = fullTime(planJob('pi', { hours: 6 }));
  assert.deepEqual([short.hours, short.expected_hours, short.full], [168, 6, true]);
  assert.ok(slurmOptions(short).includes('--time=7-00:00:00'));
  const open = fullTime(planJob('siyuan', { preset: 'gpu' }, {}, { defaultHours: Infinity }));
  assert.deepEqual([open.hours, open.expected_hours, open.full], [72, undefined, true]);
  // What Slurm says now counts before the documents, the operator's own limit before both.
  assert.equal(fullTime(planJob('pi', { hours: 6 }), { cpu: { hours: 100 } }).hours, 100);
  assert.equal(fullTime(planJob('pi', { hours: 6 }), {}, 10).hours, 10);
  assert.equal(fullTime(planJob('pi', { hours: 20 }), {}, 10).hours, 20, 'over the limit stays so, to be refused');
  assert.deepEqual([[short, 5.9, 0], [short, 6.1, 0], [short, 6.1, 1], [short, 31, 1], [open, 71, 0], [open, 73, 0], [planJob('pi', { hours: 6 }), 9, 0]].map((one) => longRun(...one)), [false, true, false, true, false, true, false]);
});

test('nothing is asked of the platform before the account is entered, and the key needs its certificate', { skip }, async () => {
  assert.equal((await call('status')).error.code, 'SETUP_INCOMPLETE');
  assert.equal(ok(await ui('GET', '')).accounts.length, 0);
  assert.equal(logins(), 0);
  assert.equal((await ui('POST', '/accounts', { user: 'tester', via: 'certificate', key_file: join(base, 'keys', 'ca') })).body.error.code, 'CERT_NOT_FOUND');
  const view = ok(await ui('POST', '/accounts', { user: 'tester', via: 'certificate', key_file: key }));
  assert.deepEqual([view.accounts[0].key_file, view.accounts[0].cert_file], [key, `${key}-cert.pub`], 'where they came from is shown');
  assert.deepEqual(readFileSync(join(view.keys_folder, 'tester', 'id_sjtu')), readFileSync(key));
  assert.deepEqual(view.accounts.map((one) => [one.id, one.certificate.state, one.certificate.principals]), [['tester', 'ok', ['tester']]]);
  assert.deepEqual(view.platforms.map((one) => [one.name, one.accounts[0].login.state]), [['pi', 'ok'], ['siyuan', 'ok']]);
  const pi = view.platforms[0];
  // Nothing is capped until the operator says so.
  for (const one of view.platforms) assert.ok(Object.values(one.limits).every((limit) => limit === null), JSON.stringify(one.limits));
  assert.equal(pi.accounts[0].home, `${root}/home`);
  assert.equal(pi.queues.find((one) => one.queue === 'dgx2').idle_gpus, 11);
  // One login per cluster carries every question.
  assert.equal(logins(), 2);
  const argv = JSON.parse(readFileSync(join(base, 'logins.log'), 'utf8').split('\n')[0]);
  assert.ok(argv.includes('BatchMode=yes') && argv.includes('tester@pilogin.hpc.sjtu.edu.cn') && argv.includes(`CertificateFile="${join(view.keys_folder, 'tester', 'id_sjtu-cert.pub')}"`), 'logins use the copy');
});

test('a job is previewed with its cost, waits, runs at the commit and its results reach Drive', { skip }, async () => {
  ok(await ui('POST', '/settings', { prices: { 'pi/cpu': 0.1 } }));
  const asked = { command: 'cat "$CODE_DIR/hello.txt" > "$RESULTS_DIR/out.txt"; echo "$http_proxy"; echo done', name: 'first', queue: 'cpu', mem_gb: 12, hours: 2, results: 'runs/first', important: true, scope: 'core' };
  const preview = ok(await run('job', asked)).preview;
  assert.deepEqual([preview.plan.queue, preview.plan.cpus, preview.plan.hours, preview.at_most.expected.yuan], ['cpu', 3, 168, 0.6]);
  const started = ok(await run('job', { ...asked, yes: true }));
  const seen = await settled(started.run_id);
  assert.equal(seen.state, 'done', JSON.stringify(seen));
  assert.equal(seen.exit, 0, JSON.stringify(seen));
  assert.equal(seen.check?.verified, true, JSON.stringify(seen));
  assert.match(seen.log_tail, /proxy\.pi\.sjtu/);
  assert.equal(readFileSync(join(driveDir, 'runs', 'first', 'out.txt'), 'utf8'), 'hello from the commit\n');
  assert.ok(existsSync(join(driveDir, 'runs', 'first', 'run.log')));
  assert.ok(told.some((message) => /ended with exit 0/.test(message.body)), JSON.stringify(told));
  // The cluster itself copied, with the Drive remote alone, readable by the account alone, gone afterwards.
  assert.doesNotMatch(wsl(`cat ${root}/seen.conf`), /other/);
  assert.equal(wsl(`cat ${root}/seen.mode`).trim(), '600');
  assert.deepEqual(readdirSync(join(unc, 'home', 'agora', '.rclone')), []);
  assert.equal(ok(await ui('GET', '')).platforms[0].used.jobs, 0);
  const usage = ok(await call('usage')).pi;
  assert.equal(usage.month.by_queue[0]?.queue, 'pi/cpu', JSON.stringify(usage));
  // This computer's last look at Drive did not get through: the platform's own way is not stopped by it.
  try {
    driveLook = 'unreachable';
    const through = ok(await run('job', { command: 'true', queue: 'cpu', cpus: 1, hours: 1, name: 'look-failed-here', results: 'runs/look-failed-here', important: true, yes: true }));
    assert.doesNotMatch(JSON.stringify(await settled(through.run_id)), /DRIVE_UNAVAILABLE/);
    driveLook = 'reauthorise';
    const lapsed = ok(await run('job', { command: 'true', queue: 'cpu', cpus: 1, hours: 1, name: 'grant-lapsed', results: 'runs/grant-lapsed', important: true, yes: true }));
    assert.match(JSON.stringify(await settled(lapsed.run_id)), /DRIVE_UNAVAILABLE.*not set up/, 'a lapsed grant does');
  } finally {
    driveLook = 'ok';
  }
});

test('a trial that said its folder goes leaves nothing behind, and no record says it is still held', { skip }, async () => {
  const drops = [];
  exec.registerWith({
    lifeOf: (args) => ({ keep: args.keep ?? 'trial', said: args.keep !== undefined, ...(args.clean_when_done ? { clean: true } : {}) }),
    started: async () => undefined,
    ended: async (entry, { drop }) => {
      if (!entry.life.clean) return '';
      drops.push(await drop({ by: 'claude-test' }));
      return drops.at(-1).removed ? 'Its work folder was removed.' : `It stays: ${drops.at(-1).why}.`;
    },
    againstSending: () => undefined,
  });
  try {
    const held = async () => ok(await call('drive', { action: 'status' })).held.items;
    const asked = { command: 'echo small > "$RESULTS_DIR/out.txt"', queue: 'cpu', cpus: 1, hours: 1, keep: 'trial' };
    const stays = ok(await run('job', { ...asked, name: 'trial-stays', results: 'runs/trial-stays', yes: true }));
    assert.equal((await settled(stays.run_id)).check.kept, true);
    assert.equal((await held()).find((one) => one.id === `run_${stays.run_id}`).state, 'kept');
    const goes = ok(await run('job', { ...asked, name: 'trial-goes', results: 'runs/trial-goes', clean_when_done: true, yes: true }));
    const seen = await settled(goes.run_id);
    for (let n = 0; n < 40 && !told.some((one) => one.body.includes(goes.run_id)); n += 1) await pause(250);
    const now = ok(await run('poll', { run_id: goes.run_id }));
    assert.deepEqual([seen.exit, now.cleanup.removed, now.check.kept, now.check.kept_at], [0, true, false, undefined], JSON.stringify([drops, now]));
    assert.equal(wsl(`[ -e ${goes.run_dir} ] && echo there || echo gone`).trim(), 'gone');
    assert.equal(wsl(`[ -e ${stays.run_dir} ] && echo there || echo gone`).trim(), 'there', 'another run keeps its own');
    assert.equal((await held()).find((one) => one.id === `run_${goes.run_id}`).state, 'removed');
    assert.equal((await held()).find((one) => one.id === `run_${stays.run_id}`).state, 'kept');
    const body = told.find((one) => one.body.includes(goes.run_id)).body;
    assert.match(body, /they went with it. Its work folder was removed/);
    assert.doesNotMatch(body, /listed under held/);
    // A disk that is not there for a moment is not a folder that went: nothing is said to be gone.
    const work = stays.run_dir.slice(0, stays.run_dir.lastIndexOf('/'));
    wsl(`mv ${work} ${work}.away`);
    try {
      const unseen = await exec.dropRun(stays.run_id, { by: 'claude-test' });
      assert.deepEqual([unseen.removed, unseen.why], [false, 'its folder could not be read']);
    } finally { wsl(`mv ${work}.away ${work}`); }
    assert.equal((await held()).find((one) => one.id === `run_${stays.run_id}`).state, 'kept');
    // With a plan, later: the same.
    assert.equal((await exec.dropRun(stays.run_id, { by: 'claude-test' })).removed, true);
    assert.equal((await held()).find((one) => one.id === `run_${stays.run_id}`).state, 'removed');
  } finally { exec.registerWith(undefined); }
});

test('both platforms are read once each: queues, quotas, the account, sizes, and a look by hand', { skip }, async () => {
  const seen = ok(await ui('POST', '/refresh'));
  const [pi, siyuan] = seen.platforms;
  const names = (one) => one.queues.filter((queue) => queue.idle_cpus !== null).map((queue) => queue.queue).sort();
  assert.deepEqual([names(pi), names(siyuan)], [['cpu', 'dgx2', 'huge'], ['64c512g', 'a100']]);
  assert.deepEqual([pi.queues.find((one) => one.queue === 'cpu').waiting, siyuan.queues.find((one) => one.queue === 'a100').states], [2, { full: 1, out: 2 }]);
  const [place] = pi.accounts;
  assert.deepEqual([place.quota.group.limit_gb, place.quota.user.files, place.quota.cold.limit_gb, place.assoc.max_gpus, place.assoc.fair_share, place.assoc.arrears], [5120, 7, 10, 8, 0.617, false]);
  assert.equal(siyuan.accounts[0].quota.group.max_files, 4000000);
  // A job is in one platform's books only.
  const job = ok(await run('job', { command: 'echo "$RESULTS_DIR"; echo ok > "$RESULTS_DIR/out.txt"', name: 'plain', preset: 'test', yes: true }));
  assert.match((await settled(job.run_id)).log_tail, /\/results/, 'without results named, the folder is there all the same');
  const told = ok(await call('status', { fresh: true }));
  assert.match(told.platforms.siyuan.presets.gpu, /^a100: 1 x A100 40G, 16 cores, 128 GB, 72 h$/);
  assert.match(told.platforms.pi.accounts[0].storage, /^group 2234.3 of 5120 GB, this user 1 GB, 7 files$/);
  const rows = ok(await call('jobs', { days: 100 }));
  assert.deepEqual([rows.ended.filter((one) => one.job.endsWith(`:${job.job_id}`)).length, rows.not_read], [1, undefined]);
  // Slurm itself says when it would start, or why it never would.
  const { preview } = ok(await run('job', { command: 'true' }));
  // Free nodes say it starts now; Slurm's guess only where nothing is known of them.
  assert.deepEqual([preview.starts, preview.slurm_would_start_at, preview.plan.queue, preview.plan.cpus], ['now: room on 1 node', undefined, 'cpu', 40], JSON.stringify(preview));
  assert.deepEqual(preview.choices.map((one) => [one.target.split('@')[0], one.queue, one.size, one.starts_at ?? one.starts]), [['hpc:pi', '192c6t', '192 cores', '2026-12-20T10:00:11.000Z'], ['hpc:pi', 'huge', '80 cores', 'now: room on 1 node'], ['hpc:siyuan', '64c512g', '64 cores', 'now: room on 1 node']]);
  ok(await ui('POST', '/settings', { prefer_best: false }));
  const little = ok(await run('job', { command: 'true' })).preview;
  assert.deepEqual([little.plan.cpus, little.choices], [1, undefined]);
  ok(await ui('POST', '/settings', { prefer_best: true }));
  wsl(`touch ${root}/full`);
  assert.match(ok(await run('job', { command: 'true' })).preview.slurm_refuses, /not available/);
  wsl(`rm ${root}/full`);
  // The operator's own size, and a job from the console; what no queue takes is not kept.
  assert.equal((await ui('POST', '/settings', { presets: { pi: { bad: { queue: 'cpu', cpus: 400 } } } })).status, 400);
  assert.ok(ok(await ui('POST', '/settings', { refresh_minutes: 30, presets: { pi: { 'my size': { queue: 'cpu', cpus: 3, hours: 1 } } } })).platforms[0].presets.some((one) => one.name === 'my size' && one.own && !one.builtin && one.cpus === 3));
  assert.equal(ok(await ui('POST', '/submit', { place: pi.accounts[0].place, command: 'true', preset: 'my size' })).preview.plan.cpus, 3);
  const coded = ok(await ui('POST', '/submit', { place: pi.accounts[0].place, command: 'cat "$CODE_DIR/hello.txt"', preset: 'my size', scope: 'core', yes: true }));
  assert.ok(coded.recorded?.id && /^[0-9a-f]{40}$/.test(coded.code?.commit), `by hand, with the code of a project: ${JSON.stringify(coded)}`);
  const mine = ok(await ui('POST', '/submit', { place: pi.accounts[0].place, command: 'echo from the console', preset: 'my size', name: 'by hand', yes: true }));
  let detail;
  for (let n = 0; n < 60 && detail?.state !== 'COMPLETED'; n += 1) {
    await pause(250);
    detail = ok(await ui('POST', `/jobs/${encodeURIComponent(`${pi.accounts[0].place}:${mine.job_id}`)}/detail`));
  }
  assert.deepEqual([detail.state, detail.node_list, detail.qos, detail.by, detail.log_tail], ['COMPLETED', 'cas001', 'normal', 'operator', 'from the console\n']);
  for (let n = 0; n < 60 && exec.jobs().some((one) => one.state === 'running'); n += 1) await pause(250);
  ok(await ui('POST', '/settings', { presets: { pi: { 'my size': null } } }));
  // Unpaid bills, as the platform marks them, are said once and shown.
  notices.length = 0;
  wsl(`touch ${root}/arrears`);
  // A look already under way when the mark came may answer the first refresh.
  const arrears = async () => ok(await ui('POST', '/refresh', { platform: 'pi' })).platforms[0].accounts[0].assoc.arrears;
  let marked = false;
  for (let n = 0; n < 5 && !marked; n += 1) marked = await arrears();
  assert.equal(marked, true);
  assert.equal(await arrears(), true);
  assert.equal(notices.filter((text) => /欠费/.test(text)).length, 1);
  wsl(`rm ${root}/arrears`);
  ok(await ui('POST', '/refresh', { platform: 'pi' }));
});

// The account page, as its text reads; the browser and the profile are real.
const PAGE = `主账户：\nacct-test\n账户余额：\n￥1,234.56\n账单\n已用存储：\n1.50 TB\n账户状态：\n正常\n作业计费\n唯一标识\t对象名称\t类型\t单价\t计量策略\t状态
正常计费-pi\tpi\t集群\t0.0200 元/核时\tCPU（核时）\t启用\n正常计费-sy\tsy\t集群\t0.0300 元/核时\tCPU（核时）\t启用\n正常计费-arm\tarm\t集群\t0.0100 元/核时\tCPU（核时）\t启用
正常计费-ai\tai\t集群\t2.5000 元/卡时\tGPU（卡时）\t启用\n正常计费-ai.dgx2\tai.dgx2\t分区\t2.0000 元/卡时\tGPU（卡时）\t启用\n联合计费-在线存储\tpi.lustre|sy.dssg\t存储组\t0.2800 元/TB\t2 段计费\t启用`;

test('what the site has not billed yet: jobs that ended since it settled, whole, and what runs', () => {
  const hour = 3600_000;
  const settled = 1000 * hour;
  const row = (start, end, more = {}) => ({ id: '1', cluster: 'siyuan', queue: 'win32', cpus: 10, gpus: 0, start, end, seconds: ((end ?? settled + 5 * hour) - start) / 1000, ...more });
  const rows = [row(settled - 9 * hour, settled - hour), row(settled - 2 * hour, settled + hour), row(settled + hour, null), row(null, null, { seconds: 0 })];
  const left = usageUnsettled(rows, settled, settled + 5 * hour, { 'siyuan/win32': 0.03 });
  assert.deepEqual([left.core_hours, left.yuan, left.unpriced], [70, 2.1, []]);
});

test('the account page says balance and prices, each queue getting its own', () => {
  const told = parsePortal(PAGE);
  assert.deepEqual([told.account, told.balance, told.status, Math.round(told.storage_gb), told.storage], ['acct-test', 1234.56, '正常', 1536, { 'pi.lustre|sy.dssg': 0.28 }]);
  const price = (cluster, queue) => portalPrice(told.prices, cluster, queue, CLUSTERS[cluster].queues[queue]);
  assert.deepEqual([price('pi', 'cpu'), price('pi', 'arm128c256g'), price('pi', 'dgx2'), price('siyuan', '64c512g'), price('siyuan', 'a100'), price('siyuan', 'a800')], [0.02, 0.01, 2, 0.03, 2.5, null]);
  assert.equal(parsePortal('主账户：acct-test 账户余额：-12.5 账户状态：欠费').balance, -12.5);
  assert.equal(parsePortal('请登录 jAccount'), undefined);
  // Queues the documents leave out are billed as their cluster; whose price is not known stays without one.
  assert.deepEqual([price('siyuan', 'win32'), price('siyuan', 'small'), price('pi', 'scnet_arm')], [0.03, 0.03, null]);
  const answer = (data) => parseAccount({ code: 1, data: { name: 'acct-test', balance: '800.25', update_datetime: '2026-12-26 00:42:11', ...data } });
  assert.deepEqual(answer({}), { account: 'acct-test', balance: 800.25, settled_until: '2026-12-24T16:00:00.000Z' });
  assert.deepEqual([answer({ balance: null }), answer({ update_datetime: null }), parseAccount(undefined)], [undefined, undefined, undefined]);
});

const browser = ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome'].find((path) => existsSync(path));
test('the account page: signed in by hand once, read again without a window, and told when that is over', { skip: browser ? false : 'needs Chrome' }, async () => {
  let balance = '1,234.56';
  let present;
  let valid = true;
  const visits = [];
  const page = createServer((request, response) => {
    const signed = valid && /sid=1/.test(request.headers.cookie ?? '');
    if (request.url === '/api/auth/accounts/current') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ code: 1, data: { name: 'acct-test', balance: present, update_datetime: '2026-12-26 00:42:11' } }));
      return;
    }
    visits.push(`${signed ? 'in' : 'out'} ${request.url}`);
    // The sign-in itself stands for the operator's: the page goes there and back by itself, once.
    if (request.url === '/login' && valid) response.setHeader('set-cookie', 'sid=1; Path=/; HttpOnly');
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(signed ? `<pre>${PAGE.replace('1,234.56', balance)}</pre>${present === undefined ? '' : '<script>fetch("/api/auth/accounts/current")</script>'}` : request.url === '/login' ? '<p>login</p><script>setTimeout(() => { location.href = "/home"; }, 500)</script>' : '<a href="/login">login</a>');
  });
  await new Promise((done) => page.listen(0, '127.0.0.1', done));
  const base_ = `http://127.0.0.1:${page.address().port}`;
  const where = join(base, 'portal-test');
  const said = [];
  const make = (path, lookMs) => portalReader({ dir: where, lookMs, env: { ...process.env, ACM_HPC_PORTAL_URL: `${base_}${path}`, ACM_HPC_PORTAL_HIDDEN: '1' }, notifyUser: (one) => said.push(one.text) });
  const until = async (reader, state) => {
    for (let n = 0; n < 160 && (reader.view().state !== state || reader.view().reading); n += 1) await pause(250);
    assert.equal(reader.view().state, state, JSON.stringify([reader.view(), visits]));
  };
  try {
    const first = make('/login');
    first.signIn();
    await until(first, 'ok');
    assert.equal(first.read().balance, 1234.56);
    await first.stop();
    balance = '7,000.00';
    // A service that starts anew, a browser that was closed: the sign-in is still there.
    const later = make('/home');
    await later.refresh(0);
    assert.deepEqual([later.view().state, later.read().balance], ['ok', 7000], JSON.stringify(visits));
    const count = visits.length;
    await later.refresh(60_000);
    assert.equal(visits.length, count, 'not oftener than asked');
    const kept = readFileSync(join(where, 'portal', 'session.json'), 'utf8');
    assert.ok(process.platform !== 'win32' || !Buffer.from(JSON.parse(kept).session.data, 'base64').toString('latin1').includes('sid'));
    assert.ok(!JSON.stringify(later.view()).includes('sid'));
    // The page's text can be days old: what the site answers it counts, also when it is not heard the next time.
    present = '6500.10';
    await later.refresh(0);
    assert.deepEqual([later.read().balance, later.read().settled_until], [6500.1, '2026-12-24T16:00:00.000Z']);
    present = undefined;
    await later.refresh(0);
    assert.equal(later.read().balance, 6500.1);
    await later.stop();
    // The platform ends the sign-in: one empty look is not enough to say so, the second is.
    valid = false;
    const last = make('/home', 3000);
    await last.refresh(0);
    assert.deepEqual([last.view().state, said.length], ['ok', 0]);
    await last.refresh(0);
    assert.deepEqual([last.view().state, said.length, last.read().balance], ['signed_out', 1, 6500.1]);
    await last.forget();
    assert.deepEqual([last.view().state, last.read(), existsSync(join(where, 'portal'))], ['none', undefined, false]);
  } finally {
    page.close();
    page.closeAllConnections();
  }
});

// The way the real page does it: nothing in a cookie, an access and a renewal in the tab, the renewal good once.
test('the account page: a sign-in kept in the tab outlives the browser and is renewed; no network is not the end of it', { skip: browser ? false : 'needs Chrome' }, async () => {
  let serial = 1;
  let ends = false;
  let down = false;
  let odd = false;
  const renewals = [];
  const page = createServer((request, response) => {
    if (down) { request.socket.destroy(); return; }
    response.setHeader('content-type', request.url.startsWith('/api') ? 'application/json' : 'text/html; charset=utf-8');
    if (request.url.startsWith('/api/renew/')) {
      const good = !ends && request.url === `/api/renew/r${serial}`;
      renewals.push(good);
      if (good) serial += 1;
      response.statusCode = good ? 200 : 401;
      response.end(JSON.stringify(good ? { token: `t${serial}`, refresh: `r${serial}` } : {}));
      return;
    }
    const script = request.url.startsWith('/login')
      ? `if (${request.url === '/login'}) setTimeout(() => { sessionStorage.setItem('auth', JSON.stringify({ token: 't1', refresh: 'r1' })); location.href = '/home'; }, 500)`
      : `const kept = JSON.parse(sessionStorage.getItem('auth') ?? 'null');
         if (!kept) location.href = '/login?redirect=home';
         else fetch('/api/renew/' + kept.refresh).then((a) => a.ok ? a.json() : null).then((next) => {
           if (!next) { sessionStorage.setItem('auth', ''); location.href = '/login?redirect=home'; return; }
           sessionStorage.setItem('auth', JSON.stringify(next));
           document.body.innerHTML = ${JSON.stringify(odd ? '<p>maintenance</p>' : `<pre>${PAGE}</pre>`)};
         });`;
    response.end(`<body><p>page</p><script>${script}</script></body>`);
  });
  await new Promise((done) => page.listen(0, '127.0.0.1', done));
  const site = `http://127.0.0.1:${page.address().port}`;
  const where = join(base, 'portal-tab');
  const said = [];
  const make = (path, lookMs = 15_000) => portalReader({ dir: where, lookMs, env: { ...process.env, ACM_HPC_PORTAL_URL: `${site}${path}`, ACM_HPC_PORTAL_HIDDEN: '1' }, notifyUser: (one) => said.push(one.text) });
  try {
    const first = make('/login');
    first.signIn();
    for (let n = 0; n < 160 && first.view().reading; n += 1) await pause(250);
    assert.equal(first.view().state, 'ok', JSON.stringify(first.view()));
    await first.stop();
    // Each visit is a browser of its own that gets what the one before left behind.
    const later = make('/home');
    for (let n = 0; n < 3; n += 1) {
      const before = later.view().at;
      await later.refresh(0);
      assert.deepEqual([later.view().state, later.view().at !== before, renewals.includes(false)], ['ok', true, false], `visit ${n} ${renewals}`);
    }
    await later.stop();
    const kept = JSON.parse(readFileSync(join(where, 'portal', 'session.json'), 'utf8'));
    assert.ok(process.platform !== 'win32' || !Buffer.from(kept.session.data, 'base64').toString('latin1').includes('refresh'));
    // The sign-in is renewed and the page shows no figures: the renewed one is kept all the same.
    const strange = make('/home', 4000);
    odd = true;
    const many = renewals.length;
    await strange.refresh(0);
    assert.ok(renewals.length > many);
    odd = false;
    await strange.refresh(0);
    assert.deepEqual([strange.view().state, renewals.includes(false)], ['ok', false], `${renewals}`);
    // Asked to sign in while the page is being read: the window comes right after, not never.
    const reading = strange.refresh(0);
    strange.signIn();
    assert.equal(strange.view().state, 'signing_in');
    await reading;
    await pause(1000);
    assert.deepEqual([strange.view().state, strange.view().reading], ['signing_in', true]);
    await strange.stop();
    const off = make('/home', 3000);
    down = true;
    for (let n = 0; n < 3; n += 1) await off.refresh(0);
    assert.deepEqual([off.view().state, said.length], ['ok', 0], 'the network was away, not the sign-in');
    down = false;
    await off.stop();
    const back = make('/home');
    await back.refresh(0);
    assert.deepEqual([back.view().state, renewals.includes(false)], ['ok', false]);
    ends = true;
    await back.refresh(0);
    await back.refresh(0);
    assert.deepEqual([back.view().state, said.length], ['signed_out', 1]);
  } finally {
    page.close();
    page.closeAllConnections();
  }
});

test('the account page is looked at before the tokens in its tab run out', () => {
  const now = 1_800_000_000_000;
  const token = (hours) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ exp: now / 1000 + hours * 3600 })).toString('base64url')}.c2lnbmF0dXJl`;
  const tab = (...hours) => ({ auth: JSON.stringify(Object.fromEntries(hours.map((one, n) => [`t${n}`, token(one)]))), 'ham:other': '1' });
  assert.equal(renewAfter(tab(0.5, 2), now), 3600_000);
  assert.equal(renewAfter(tab(0.01), now), 180_000);
  assert.equal(renewAfter({ auth: '{"token":"opaque"}' }, now), 1200_000);
});

// The site's own form, with the names its page gives it; the sign-in waits until the user allows it in the app.
test('the account page: signs in anew by itself with the account left for it, once, and not again with a wrong password', { skip: browser ? false : 'needs Chrome' }, async () => {
  let password = 'right one';
  let allowed = true;
  let valid = 0;
  let flagOnly = false;
  const tries = [];
  const page = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://x');
    if (pathname === '/api/login') {
      tries.push(searchParams.get('user'));
      const answer = (good) => { if (good) valid += 1; response.end(JSON.stringify({ good, token: `t${valid}` })); };
      if (searchParams.get('password') !== password) answer(false);
      else if (allowed) setTimeout(() => answer(true), 500);
      return;
    }
    if (pathname === '/api/me') { response.end(JSON.stringify(searchParams.get('token') === `t${valid}`)); return; }
    response.setHeader('content-type', 'text/html; charset=utf-8');
    // Like the real page: whether somebody is signed in is written down for good, beside the tab.
    response.end(pathname === '/login' ? `<body><form><input type="checkbox"><input type="text" class="n"><input type="password"><button type="button" class="el-button el-button--primary">go</button><button type="button">other</button></form><script>
      const held = {}; for (const [k, i] of [['user', document.querySelector('.n')], ['password', document.querySelector('[type=password]')]]) i.addEventListener('input', () => { held[k] = i.value; });
      const b = document.querySelector('.el-button--primary'); b.onclick = async () => { b.classList.add('is-loading'); const a = await (await fetch('/api/login?' + new URLSearchParams(held))).json(); b.classList.remove('is-loading');
        if (!a.good) { const m = document.createElement('div'); m.className = 'el-message'; m.innerText = '账号或密码错误'; document.body.append(m); return; }
        sessionStorage.setItem('auth', JSON.stringify({ token: a.token })); localStorage.setItem('auth', 'user'); location.href = '/home'; };</script></body>`
      : `<body><script>const kept = JSON.parse(sessionStorage.getItem('auth') ?? 'null'); const out = () => { sessionStorage.setItem('auth', '{}'); localStorage.setItem('auth', ''); location.href = '/login'; };
      if (${flagOnly}) { localStorage.setItem('auth', ''); location.href = '/login'; } else if (!kept?.token || !localStorage.getItem('auth')) out(); else fetch('/api/me?token=' + kept.token).then((a) => a.json()).then((good) => { if (!good) return out(); document.body.innerHTML = ${JSON.stringify(`<pre>${PAGE}</pre>`)}; });</script></body>`);
  });
  await new Promise((done) => page.listen(0, '127.0.0.1', done));
  const where = join(base, 'portal-auto');
  const said = [];
  const make = (more = {}) => portalReader({ dir: where, lookMs: 20_000, env: { ...process.env, ACM_HPC_PORTAL_URL: `http://127.0.0.1:${page.address().port}/home`, ACM_HPC_PORTAL_HIDDEN: '1' }, notifyUser: (one) => said.push(one.text), passwordOf: async (user) => (user === 'student' ? 'right one' : undefined), ...more });
  const file = (name) => join(where, 'portal', name);
  const turnBack = (name, part) => writeFileSync(file(name), JSON.stringify({ ...JSON.parse(readFileSync(file(name), 'utf8')), ...part }));
  const DAY_AGO = new Date(Date.now() - 24 * 3600_000).toISOString();
  try {
    const first = make();
    await assert.rejects(first.setLogin({ user: 'someone' }), { code: 'PASSWORD_NEEDED' });
    // The password saved for the logins of this account is the one the page takes.
    await first.setLogin({ user: 'student' });
    for (let n = 0; n < 160 && first.view().state === 'signing_in'; n += 1) await pause(250);
    assert.deepEqual([first.view().state, first.view().auto, tries], ['ok', { user: 'student', held: false, said: null }, ['student']]);
    // The site forgot beside the tab that somebody is signed in: the tab is as good as before.
    flagOnly = true;
    await first.refresh(0);
    flagOnly = false;
    await first.refresh(0);
    assert.deepEqual([first.view().state, tries.length], ['ok', 1]);
    // Signed out over there: signed in anew, without a word of it being over. Soon after, not again.
    const end = async (reader) => { valid += 1; await reader.refresh(0); await reader.refresh(0); };
    await first.stop();
    turnBack('auto.json', { tried_at: DAY_AGO });
    const second = make();
    await end(second);
    assert.deepEqual([second.view().state, tries.length, said.length], ['ok', 2, 0], JSON.stringify(second.view()));
    await end(second);
    assert.deepEqual([second.view().state, tries.length, said.length], ['signed_out', 2, 1]);
    await second.refresh(0);
    assert.equal(tries.length, 2);
    await second.stop();
    // Not allowed in the app: asked for once, then told as over.
    allowed = false;
    turnBack('auto.json', { tried_at: DAY_AGO });
    turnBack('state.json', { tried_at: DAY_AGO });
    const third = make({ loginMs: 12_000 });
    const going = third.refresh(0);
    for (let n = 0; n < 120 && !third.view().allow; n += 1) await pause(250);
    assert.deepEqual([third.view().state, third.view().allow], ['signing_in', true]);
    await going;
    assert.deepEqual([third.view().state, tries.length, third.view().auto.held, said.length], ['signed_out', 3, false, 2]);
    assert.match(said[1], /交我办/);
    await third.stop();
    // A wrong password is sent once, however long ago that was.
    allowed = true;
    password = 'another one';
    for (let n = 0; n < 2; n += 1) {
      turnBack('auto.json', { tried_at: DAY_AGO });
      turnBack('state.json', { tried_at: DAY_AGO });
      const reader = make();
      await reader.refresh(0);
      assert.deepEqual([reader.view().state, reader.view().auto, tries.length], ['signed_out', { user: 'student', held: true, said: '账号或密码错误' }, 4]);
      await reader.stop();
    }
    const last = make();
    await last.setLogin({ user: 'student', password: 'another one' });
    for (let n = 0; n < 160 && last.view().state === 'signing_in'; n += 1) await pause(250);
    assert.deepEqual([last.view().state, tries.length], ['ok', 5]);
    const files = ['auto.json', 'session.json', 'state.json'].map((name) => readFileSync(file(name), 'utf8')).join();
    assert.ok(!files.includes('another one') && !JSON.stringify(last.view()).includes('another'));
    last.dropLogin();
    assert.deepEqual([last.view().auto, existsSync(file('auto.json')), last.view().state], [null, false, 'ok']);
    await last.forget();
  } finally {
    page.close();
    page.closeAllConnections();
  }
});

test('limits hold, a waiting job can be given other memory, and cancelling stops it', { skip }, async () => {
  wsl(`touch ${root}/hold`);
  ok(await ui('POST', '/settings', { platforms: { pi: { limits: { max_jobs: 1, max_hours: 10 } } } }));
  assert.equal((await run('job', { command: 'true', hours: 20, yes: true })).error.code, 'OVER_LIMIT');
  // Two at once: only one finds room.
  const both = await Promise.all([1, 2].map((n) => run('job', { command: 'sleep 60', name: `n${n}`, mem_gb: 4, hours: 1, yes: true })));
  await pause(3000);
  const states = await Promise.all(both.filter((one) => one.ok).map(async (one) => ok(await run('poll', { run_id: one.result.run_id }))));
  assert.equal(states.filter((one) => one.state === 'running').length, 1, JSON.stringify([both, states]));
  const job = states.find((one) => one.state === 'running');
  assert.equal(job.waiting_for, 'Priority');
  assert.equal(ok(await call('status')).yours[0].job, `pi@tester:${job.job_id}`);
  assert.equal((await call('set', { job_id: job.job_id, mem_gb: 64, yes: true })).error.code, 'NEEDS_CORES');
  ok(await call('set', { job_id: job.job_id, mem_gb: 3, hours: 2, hold: true, yes: true }));
  assert.equal(JSON.parse(wsl(`cat ${root}/slurm/${job.job_id}.json`)).mem, '3072M');
  session = 'ses_b';
  assert.equal((await call('cancel', { job_id: job.job_id, yes: true })).error.code, 'UNKNOWN_JOB');
  assert.equal(ok(await call('cancel', { job_id: job.job_id, any: true })).preview.whose, 'w-ses_a');
  session = 'ses_a';
  wsl(`rm ${root}/hold`);
  ok(await call('set', { job_id: job.job_id, hold: false, yes: true }));
  await pause(1500);
  assert.equal(ok(await call('job', { job_id: job.job_id })).state, 'RUNNING');
  assert.ok(ok(await call('cancel', { job_id: job.job_id })).preview);
  ok(await call('cancel', { job_id: job.job_id, yes: true }));
  assert.equal((await settled(job.run_id)).state, 'stopped');
  ok(await ui('POST', '/settings', { platforms: { pi: { limits: { max_jobs: null, max_hours: null } } } }));
  wsl(`touch ${root}/full`);
  const refused = await settled(ok(await run('job', { command: 'true', yes: true })).run_id);
  wsl(`rm ${root}/full`);
  assert.equal(refused.state, 'failed');
  assert.match(refused.error, /node configuration/);
  assert.equal(ok(await ui('GET', '')).platforms[0].used.jobs, 0);
  const all = ok(await call('jobs', {}));
  assert.ok(all.ended.some((one) => one.job === `pi@tester:${job.job_id}` && one.state === 'CANCELLED' && one.name === job.name), JSON.stringify(all));
});

test('only what is known to be light is given to a login node', () => {
  const where = (command) => placeFor(command);
  for (const command of ['ls -la; cat a | head -3', 'squeue -u $USER', 'git -C "$CODE_DIR" rev-parse --short HEAD', 'for f in *.txt; do wc -l $f; done', 'rm a.txt', 'echo $(date)', 'if [ -f x ]; then cat x; fi']) assert.equal(where(command), 'login', command);
  for (const command of ['git status', 'git log -p', 'tar xzf a.tgz', 'sha256sum big', 'pip install x', 'python -m pip install x', 'python3 -c "print(1)"', 'rm -rf work', 'grep -r foo .', './run.sh', 'bash run.sh', '/usr/bin/git fetch', 'du -sh .', 'find . -name x', 'cp a b', 'sed -i s/a/b/ f']) assert.equal(where(command), 'data', command);
  for (const command of ['python3 run.py', 'Rscript a.R', 'make -j8', 'cd src && mpirun -np 4 ./a']) assert.equal(where(command), 'compute', command);
});

test('a short command stays light on the login node, and asks for a compute node by what it needs', { skip }, async () => {
  const light = ok(await run('exec', { command: 'pwd; ulimit -t', yes: true }));
  assert.match(light.ran_on, /login node/);
  assert.match(JSON.stringify(light), new RegExp(`${root}/home/agora/work/`));
  const heavy = ok(await run('exec', { command: 'echo on the node', cpus: 4, yes: true }));
  assert.match(heavy.ran_on, /compute node of cpu/);
  assert.equal(heavy.exit, 0, JSON.stringify(heavy));
  assert.match(wsl(`cat ${root}/srun.log`), /--cpus-per-task=4/);
  assert.match(ok(await run('exec', { command: 'true', host: 'data', yes: true })).ran_on, /data node data\.hpc/);
  assert.equal((await run('exec', { command: 'cd x; sbatch y.sh', yes: true })).error.code, 'USE_JOB');
  assert.equal((await run('exec', { command: 'sbatch y.sh', host: 'data', yes: true })).error.code, 'USE_JOB', 'not by the data node either');
  // Slurm gives a job the limits of the shell that hands it in: the login node's cap stays there.
  const limits = await settled(ok(await run('job', { command: 'ulimit -t', cpus: 1, hours: 1, yes: true })).run_id);
  assert.equal(limits.log_tail?.trim(), 'unlimited', JSON.stringify(limits));
  // Heavy work, and any once AGORA's share of the login node is used up, goes to the data node.
  assert.match(light.output, /\n30\n?$/, 'a short CPU limit there');
  const packed = ok(await run('exec', { command: 'tar --version | head -1', yes: true }));
  assert.match(packed.ran_on, /data node data\.hpc.*not light/, JSON.stringify(packed));
  assert.match(ok(await run('exec', { command: 'tar --version | head -1', host: 'login', yes: true })).ran_on, /data node/, 'host login does not keep it there');
  const computed = ok(await run('exec', { command: 'python3 x.py || echo computed', yes: true }));
  assert.match(computed.ran_on, /compute node of \w+ \(computing/, JSON.stringify(computed));
  env.ACM_HPC_LOGIN_CPU = '0.3';
  try {
    const burnt = ok(await run('exec', { command: "awk 'BEGIN { for (i = 0; i < 4000000; i++) s += i; print \"burnt\" }'", yes: true }));
    assert.equal(burnt.output.trim(), 'burnt', JSON.stringify(burnt));
    assert.match(ok(await run('exec', { command: 'true', yes: true })).ran_on, /data node.*used up/);
    assert.match(JSON.stringify(ok(await call('status', {}))), /"login_cpu":"[\d.]+ of 0\.3 s in 10 min"/);
  } finally {
    delete env.ACM_HPC_LOGIN_CPU;
  }
  // The operator sets the share in the console.
  ok(await ui('POST', '/settings', { login_cpu_budget: 30 }));
  const shown = ok(await ui('GET', '')).settings;
  assert.equal(shown.login_cpu_budget, 30);
  assert.ok(shown.login_cpu_used > 0, JSON.stringify(shown));
  assert.match(JSON.stringify(ok(await call('status', {}))), /"login_cpu":"[\d.]+ of 30 s in 10 min"/);
  assert.equal((await ui('POST', '/settings', { login_cpu_budget: 3 })).body.error.code, 'INVALID_ARGUMENT');
  ok(await ui('POST', '/settings', { login_cpu_budget: 60 }));
  assert.equal((await run('exec', { command: 'true', cpus: 4000, yes: true })).error.code, 'INVALID_ARGUMENT');
});

test('files: sessions change only their folder, whatever a link says, and a delete says what goes', { skip }, async () => {
  wsl(`mkdir -p ${root}/home/agora/x ${root}/home/mine ${root}/home/.ssh; printf 'one\\ntwo\\n' > ${root}/home/agora/x/a.txt; echo keep > ${root}/home/mine/k; ln -s ${root}/home/mine ${root}/home/agora/link`);
  const list = ok(await call('files', { action: 'list', path: 'agora/x' }));
  assert.deepEqual(list.items.map((item) => [item.name, item.bytes]), [['a.txt', 8]]);
  assert.equal(ok(await call('files', { action: 'read', path: 'agora/x/a.txt', bytes: 4 })).text, 'two\n');
  // What is in the home folder, for the rule of the first level; `any` is whichever account there is.
  for (const target of ['pi', 'any']) { const names = await hpc.homeNames(target); assert.ok(names.includes('agora') && names.includes('mine') && names.includes('.ssh'), `${target}: ${names}`); }
  for (const path of ['mine/k', 'agora/link/k', 'agora', 'agora/../mine', '.ssh']) {
    assert.equal((await call('files', { action: 'delete', path, yes: true })).error?.code, 'OUTSIDE', path);
  }
  assert.equal((await ui('POST', '/files', { action: 'delete', path: '.ssh', yes: true })).body.error.code, 'OUTSIDE');
  assert.equal((await call('files', { action: 'copy', path: 'agora/x', to: 'mine/x', yes: true })).error.code, 'OUTSIDE');
  assert.equal(ok(await call('files', { action: 'delete', path: 'agora/x' })).preview.files, 1);
  // Asked before it goes, whoever orders it: by the path that was given and by the one it has behind a link.
  const asked = []; const ends = []; let refuse = true;
  hpc.beforeRemoving(async (what) => { asked.push(what); if (refuse) throw Object.assign(new Error('it is kept'), { code: 'STAYS', status: 409 }); return { over: (ended) => ends.push(ended) }; });
  wsl(`mkdir -p ${root}/home/agora/real; cp ${root}/home/agora/x/a.txt ${root}/home/agora/real/; ln -s ${root}/home/agora/real ${root}/home/agora/way`);
  for (const go of [() => call('files', { action: 'delete', path: 'agora/way/a.txt', yes: true }), async () => (await ui('POST', '/files', { action: 'delete', path: 'agora/way/a.txt', yes: true })).body, () => call('files', { action: 'delete', path: 'agora/way/a.txt' })]) assert.equal((await go()).error.code, 'STAYS');
  assert.deepEqual(asked[0].paths.map((path) => path.split('/').slice(-3).join('/')), ['agora/way/a.txt', 'agora/real/a.txt']);
  assert.deepEqual(asked.map((each) => each.yes), [true, true, false]);
  refuse = false;
  ok(await call('files', { action: 'delete', path: 'agora/way/a.txt', yes: true })); assert.deepEqual(ends, [true]);
  hpc.beforeRemoving(undefined);
  ok(await call('files', { action: 'move', path: 'agora/x', to: 'agora/y', yes: true }));
  ok(await call('files', { action: 'delete', path: 'agora/y', yes: true }));
  assert.equal((await call('files', { action: 'list', path: 'agora/y' })).error.code, 'NOT_FOUND');
  assert.equal(wsl(`cat ${root}/home/mine/k`), 'keep\n');
  // Said outright, the whole home folder; never the keys.
  ok(await call('files', { action: 'copy', path: 'mine/k', to: 'mine/k2', any: true, yes: true }));
  assert.equal((await call('files', { action: 'delete', path: '.ssh', any: true, yes: true })).error.code, 'OUTSIDE');
});

async function copied(id) {
  let seen;
  for (let n = 0; n < 60; n += 1) {
    seen = ok(await call('drive', { action: 'status' })).copies.find((one) => one.id === id);
    if (seen.state !== 'running') break;
    await pause(400);
  }
  return seen;
}

test('Drive: the cluster copies by itself, also while the service is away, and a copy can be stopped', { skip }, async () => {
  mkdirSync(join(driveDir, 'in'), { recursive: true });
  writeFileSync(join(driveDir, 'in', 'data.bin'), Buffer.alloc(300_000, 7));
  const asked = { action: 'copy', direction: 'from_drive', drive: 'in', path: 'data/in', yes: true };
  assert.match(ok(await call('drive', { ...asked, yes: undefined })).preview.note, /nothing passes/);
  assert.equal(ok(await call('drive', { ...asked, path: '~/agora/data/in', yes: undefined })).preview.path, `${root}/home/agora/data/in`);
  assert.equal((await call('drive', { ...asked, path: '~/data' })).error.code, 'INVALID_ARGUMENT');
  const copy = await copied(ok(await call('drive', asked)).id);
  assert.equal(copy.state, 'done', JSON.stringify(copy));
  assert.equal(copy.through, undefined);
  assert.equal(wsl(`stat -c %s ${root}/home/agora/data/in/data.bin`).trim(), '300000');
  assert.equal((await call('drive', { ...asked, path: '/etc' })).error.code, 'INVALID_ARGUMENT');
  wsl(`touch ${root}/slow`);
  const slow = ok(await call('drive', { ...asked, path: 'data/slow' }));
  await pause(1500);
  // The service goes and comes back: the same copy is followed, not begun again.
  await exec.stop();
  await hpc.stop();
  start();
  await pause(1500);
  assert.equal(ok(await call('drive', { action: 'status' })).copies.find((one) => one.id === slow.id).state, 'running');
  assert.equal(ok(await call('drive', { action: 'stop', id: slow.id })).state, 'stopped');
  await pause(4000);
  wsl(`rm ${root}/slow`);
  assert.deepEqual(readdirSync(join(unc, 'home', 'agora', '.rclone')), []);
  // No FUSE for this account in the stand-in or no way to mount: said, not hung.
  const mount = await call('drive', { action: 'mount', yes: true });
  assert.ok(!mount.ok && /^DRIVE_/.test(mount.error.code), JSON.stringify(mount));
});

test('without a way to Google nothing passes this computer unless the operator says so', { skip: skipCopies }, async () => {
  wsl(`touch ${root}/nonet`);
  const asked = { action: 'copy', direction: 'to_drive', drive: 'out', path: 'data/in', yes: true };
  const refused = await copied(ok(await call('drive', asked)).id);
  assert.match(refused.error, /no way to Google/);
  // A proxy that opens the encryption is no way either, and the token never goes there.
  wsl(`rm ${root}/nonet; touch ${root}/opened; rm -f ${root}/seen.conf`);
  ok(await ui('POST', '/check', { place: 'pi@tester' }));
  for (let n = 0; n < 40 && ok(await ui('GET', '')).platforms[0].accounts[0].drive_reach !== 'intercepted'; n += 1) await pause(250);
  assert.match((await copied(ok(await call('drive', asked)).id)).error, /opens the encryption/);
  assert.equal((await call('drive', { action: 'mount', yes: true })).error.code, 'DRIVE_UNREACHABLE');
  assert.ok(!existsSync(`${unc}\\seen.conf`));
  wsl(`rm ${root}/opened; touch ${root}/trusting`);
  assert.equal(ok(await ui('POST', '/drive-check', { place: 'pi@tester' })).way, 'intercepted');
  wsl(`rm ${root}/trusting; touch ${root}/opened`);
  // The operator's switch: that proxy is used, with the certificates the platform's login node names.
  wsl(`echo PLATFORM > ${root}/ca.crt`);
  process.env.FAKE_HPC_CERT = `${root}/ca.crt`;
  await exec.stop();
  await hpc.stop();
  start();
  const switched = ok(await ui('POST', '/settings', { drive_opened: true }));
  assert.deepEqual([switched.settings.drive_opened, switched.platforms[0].accounts[0].drive_reach], [true, null]);
  const opened = await copied(ok(await call('drive', { ...asked, drive: 'opened' })).id);
  assert.deepEqual([opened.state, opened.through], ['done', undefined], JSON.stringify(opened));
  assert.equal(ok(await ui('GET', '')).platforms[0].accounts[0].drive_reach, 'opened');
  const checked = ok(await ui('POST', '/drive-check', { place: 'pi@tester' }));
  assert.equal(checked.way, 'opened');
  // That proxy lets text through and refuses the rest: said, and not taken for a fault of Drive.
  wsl(`touch ${root}/textonly; echo x > ${root}/home/agora/data/in/y.bin`);
  assert.match((await copied(ok(await call('drive', { ...asked, drive: 'binary' })).id)).error, /files that are not text/);
  assert.match(ok(await run('job', { command: 'true', results: 'runs/x', important: true })).preview.drive_note, /files that are not text/);
  wsl(`rm ${root}/textonly ${root}/home/agora/data/in/y.bin`);
  // A mount hides no files, goes nowhere near what AGORA keeps, and a session's stays in its folder.
  wsl(`mkdir -p ${root}/home/agora/full; touch ${root}/home/agora/full/x`);
  const mount = (more) => call('drive', { action: 'mount', ...more });
  assert.deepEqual(ok(await mount({ at: 'my/spot', drive: 'a/b', read_only: true })).preview.at, `${root}/home/agora/my/spot`);
  for (const at of ['../x', '.rclone', '.rclone/x', 'bin', 'work/y', `${root}/home/other`, '/etc', 'a b']) assert.equal((await mount({ at, yes: true })).error.code, 'INVALID_ARGUMENT', at);
  assert.equal((await mount({ at: 'x', drive: '../y' })).error.code, 'INVALID_ARGUMENT');
  assert.ok(['NOT_EMPTY', 'DRIVE_NO_FUSE'].includes((await mount({ at: 'full', yes: true })).error.code));
  assert.equal((await run('job', { command: 'true', drive: { folder: '../x' } })).error.code, 'INVALID_ARGUMENT');
  ok(await run('job', { command: 'true', drive: { folder: 'data', read_only: true } }));
  assert.ok(checked.works === false && ['fuse', 'mount'].includes(checked.step), JSON.stringify(checked));
  // Written there and not yet in Drive: an unmount keeps it and says so; all sent, the cache goes.
  wsl(`cp ${toWsl(join(here, '..', '..', 'scripts', 'hpc', 'drive.sh'))} ${root}/d.sh; sed -i 's/\\r$//' ${root}/d.sh; mkdir -p ${root}/w/cache-$(hostname -s)/vfsMeta/g; echo '{ "Dirty": true }' > ${root}/w/cache-$(hostname -s)/vfsMeta/g/f`);
  const taken = () => wsl(`bash ${root}/d.sh unmount ${root}/m ${root}/w/c ${root}/w; echo "code=$? left=$(ls ${root}/w | wc -l)"`);
  assert.match(taken(), /unsent=1\ncode=48 left=1/);
  wsl(`echo '{ "Dirty": false }' > ${root}/w/cache-$(hostname -s)/vfsMeta/g/f`);
  assert.match(taken(), /DRIVE_MOUNT=NONE\ncode=0 left=0/);
  // Compute nodes have no rclone of their own: the one found is copied to the shared folder.
  assert.match(wsl(`PATH=${root}/bin:$PATH bash ${root}/d.sh install ${root}/shared; ls ${root}/shared`), /RCLONE=\S+\nrclone\n$/);
  ok(await ui('POST', '/settings', { drive_opened: false }));
  const off = ok(await ui('POST', '/drive-check', { place: 'pi@tester' }));
  assert.deepEqual([off.works, off.step, off.way], [false, 'way', 'intercepted']);
  delete process.env.FAKE_HPC_CERT;
  await exec.stop();
  await hpc.stop();
  start();
  wsl(`rm ${root}/opened; touch ${root}/nonet`);
  ok(await ui('POST', '/check', { place: 'pi@tester' }));
  for (let n = 0; n < 40 && ok(await ui('GET', '')).platforms[0].accounts[0].drive_reach !== 'none'; n += 1) await pause(250);
  assert.match((await settled(ok(await run('job', { command: 'true', results: 'runs/none', important: true, yes: true })).run_id)).error, /no way to Google/);
  ok(await ui('POST', '/settings', { relay_here: true }));
  const through = await copied(ok(await call('drive', asked)).id);
  assert.equal(through.state, 'done', JSON.stringify(through));
  assert.equal(through.through, 'this computer');
  assert.equal(readFileSync(join(driveDir, 'out', 'b.txt'), 'utf8'), 'x\n');
  ok(await ui('POST', '/settings', { relay_here: false }));
  wsl(`rm ${root}/nonet`);
  // A cluster found without a way is asked again at a check, or ten minutes later.
  ok(await ui('POST', '/check', { place: 'pi@tester' }));
});

test('an array runs its parts, each with its own state and log, and its results reach Drive together', { skip }, async () => {
  const started = ok(await run('job', { command: 'echo "part $SLURM_ARRAY_TASK_ID" | tee "$RESULTS_DIR/$SLURM_ARRAY_TASK_ID.txt"; [ "$SLURM_ARRAY_TASK_ID" != 2 ]', name: 'sweep', array: '1-3', hours: 1, results: 'runs/sweep', important: true, yes: true }));
  const seen = await settled(started.run_id);
  assert.deepEqual([seen.state, seen.slurm, seen.parts], ['done', 'FAILED', { asked: 3, failed: 1, completed: 2 }], JSON.stringify(seen));
  assert.deepEqual(readdirSync(join(driveDir, 'runs', 'sweep')).sort(), ['1.txt', '2.txt', '3.txt', 'run-1.log', 'run-2.log', 'run-3.log']);
});

test('a job that waits for room is moved to a queue that has it, or its owner hears what to do', { skip }, async () => {
  wsl(`touch ${root}/hold`);
  let free;
  let named;
  try {
    free = ok(await run('job', { command: 'true', name: 'free-to-move', cpus: 4, mem_gb: 8, hours: 1, yes: true }));
    assert.equal(free.asked.queue, 'huge', JSON.stringify(free));
    named = ok(await run('job', { command: 'true', name: 'named-queue', queue: 'huge', cpus: 4, mem_gb: 8, hours: 1, yes: true }));
    wsl(`touch ${root}/crowded`);
    ok(await ui('POST', '/refresh', { platform: 'pi' }));
    env.ACM_HPC_WAIT_SEC = '1';
    let moved;
    let waiting;
    for (let n = 0; n < 80 && !(moved && waiting); n += 1) {
      await pause(300);
      moved = told.find((message) => message.body.includes('free-to-move') && /moved to cpu/.test(message.body));
      waiting = told.find((message) => message.body.includes('named-queue') && /has waited/.test(message.body));
    }
    assert.ok(moved && waiting, JSON.stringify(told.slice(-4)));
    assert.equal(ok(await run('poll', { run_id: free.run_id })).asked.queue, 'cpu');
    assert.equal(ok(await run('poll', { run_id: free.run_id })).asked.expected_hours, 1);
    assert.match(waiting.body, /the queue was named.*Do not wait for it/);
    assert.equal(told.filter((message) => message.body.includes('named-queue') && /has waited/.test(message.body)).length, 1, 'said once');
  } finally {
    delete env.ACM_HPC_WAIT_SEC;
    wsl(`rm -f ${root}/hold ${root}/crowded`);
  }
  assert.equal((await settled(free.run_id)).state, 'done');
  assert.equal((await settled(named.run_id)).state, 'done');
});

test('a job may run as long as its queue lets it, unless that puts its start off by hours', { skip }, async () => {
  const see = async (args) => ok(await run('job', { command: 'true', queue: 'cpu', cpus: 1, ...args })).preview.plan;
  const plain = await see({ hours: 6 });
  assert.deepEqual([plain.hours, plain.expected_hours], [168, 6], JSON.stringify(plain));
  assert.match(plain.notes.join(), /6 h expected, may run 168 h/);
  assert.equal((await see({})).hours, 168);
  // The platform goes down in some days: what would still run then does not start before.
  const chinaTime = (hours) => new Date(Date.now() + (hours + 8) * 3600_000).toISOString().slice(0, 19);
  wsl(`printf '%s\\n' 'cpu:long ${chinaTime(90)}' 'cpu ${chinaTime(0.1)}' > ${root}/starts`);
  try {
    const cut = await see({ hours: 7 });
    assert.deepEqual([cut.hours, cut.expected_hours], [72, 7], JSON.stringify(cut));
    assert.match(cut.notes.join(), /asked for 72 h instead of 168/);
    assert.equal((await see({ hours: 100 })).hours, 168, 'never less than expected');
  } finally {
    wsl(`rm -f ${root}/starts`);
  }
  // The operator's own number, and a monthly budget, keep to what was asked.
  ok(await ui('POST', '/settings', { platforms: { pi: { default_hours: 24 } } }));
  assert.deepEqual([(await see({ hours: 6 })).hours, (await see({})).hours], [6, 24]);
  ok(await ui('POST', '/settings', { platforms: { pi: { default_hours: null, limits: { month_core_hours: 1e6 } } } }));
  assert.deepEqual([(await see({ hours: 6 })).hours, (await see({})).hours], [6, 24]);
  ok(await ui('POST', '/settings', { platforms: { pi: { limits: { month_core_hours: null } } } }));
  assert.equal((await see({ hours: 6 })).hours, 168);
});

test('a job past the account\'s submit limit waits here and is handed in once others end', { skip }, async () => {
  wsl(`touch ${root}/hold; echo 1 > ${root}/submit_max`);
  ok(await call('status', { fresh: true }));
  env.ACM_HPC_HAND_IN_SEC = '1';
  try {
    const first = ok(await run('job', { command: 'true', name: 'fills-it', cpus: 1, hours: 1, yes: true }));
    assert.ok(first.job_id, JSON.stringify(first));
    const second = ok(await run('job', { command: 'true', name: 'waits-here', cpus: 1, hours: 1, yes: true }));
    let said;
    for (let n = 0; n < 60 && !said; n += 1) {
      await pause(300);
      said = told.find((message) => message.body.includes('waits-here') && /waits here to be handed in/.test(message.body));
    }
    assert.ok(said, JSON.stringify(told.slice(-3)));
    assert.equal(ok(await run('poll', { run_id: second.run_id })).phase, 'waiting to hand in');
    // Larger than the platform takes at all: refused, not kept waiting.
    const tooMany = ok(await run('job', { command: 'true', name: 'too-many', array: '1-3', cpus: 1, hours: 1, yes: true }));
    assert.match((await settled(tooMany.run_id)).error ?? '', /TOO_MANY/);
    wsl(`rm -f ${root}/hold`);
    assert.equal((await settled(first.run_id)).state, 'done');
    const handed = await settled(second.run_id);
    assert.equal(handed.state, 'done', JSON.stringify(handed));
    assert.ok(handed.job_id, 'handed in once the first had ended');
    assert.equal(told.filter((message) => message.body.includes('waits-here') && /waits here/.test(message.body)).length, 1, 'said once');
  } finally {
    delete env.ACM_HPC_HAND_IN_SEC;
    wsl(`rm -f ${root}/hold ${root}/submit_max`);
    ok(await call('status', { fresh: true }));
  }
});

test('jobs started together at a new commit share one upload of it, sent in pieces, and all run at it', { skip }, async () => {
  const big = randomBytes(30 * 1024 * 1024);
  writeFileSync(join(repo, 'big.bin'), big);
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'big'], { cwd: repo });
  const first = commit;
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  try {
  const want = createHash('md5').update(big).digest('hex');
  const started = await Promise.all([1, 2, 3].map((n) => run('job', { command: 'md5sum "$CODE_DIR/big.bin" | cut -c1-32; echo "$CODE_DIR" > "$RUN_DIR/code_dir"', name: `together-${n}`, scope: 'core', hours: 1, yes: true })));
  const seen = await Promise.all(started.map((answer) => settled(ok(answer).run_id)));
  for (const one of seen) assert.deepEqual([one.state, one.exit, one.log_tail?.trim()], ['done', 0, want], JSON.stringify(one));
  // The answer may come before the code is there: each job says where it found it.
  const dirs = started.map((answer) => wsl(`cat ${ok(answer).run_dir}/code_dir`).trim());
  assert.equal(new Set(dirs).size, 1, `one checkout: ${dirs}`);
  assert.ok(dirs[0], JSON.stringify(seen[0]));
  assert.equal(wsl(`find ${root} -name '*.upload*' | wc -l`).trim(), '0', 'no upload left');
  // A run left a file in the shared checkout: the next runs share a clean one made there from it,
  // without the archive (here the repository is out of reach).
  const shared = dirs[0];
  wsl(`touch ${shared}/left-by-a-run.json`);
  const away = `${repo}-away`;
  renameSync(repo, away);
  try {
    const own = ok(await run('job', { command: 'md5sum "$CODE_DIR/big.bin" | cut -c1-32; git -C "$CODE_DIR" status --porcelain | wc -l', name: 'own-copy', scope: 'core', hours: 1, yes: true }));
    assert.match(own.code?.checkout ?? '', /^another shared checkout/, JSON.stringify(own));
    assert.equal(own.code.dir, `${shared}.s2`);
    const done = await settled(own.run_id);
    assert.deepEqual([done.state, done.log_tail?.trim()], ['done', `${want}\n0`], JSON.stringify(done));
  } finally {
    renameSync(away, repo);
  }
  } finally {
    commit = first;
  }
});

test('several jobs in one call: on other queues and the other platform, previewed together, handed in at once', { skip }, async () => {
  const asked = { command: 'echo done > "$RESULTS_DIR/q.txt"', name: 'many', results: 'runs/many', important: true, hours: 1, jobs: [{ queue: 'cpu', cpus: 2 }, { queue: 'huge', cpus: 4 }, { target: 'hpc:siyuan', cpus: 2 }, { name: 'bad', queue: 'nosuch' }] };
  const { preview } = ok(await run('job', asked));
  assert.deepEqual(preview.jobs.map((one) => [one.name, one.plan?.queue ?? one.error?.code]), [['many-1', 'cpu'], ['many-2', 'huge'], ['many-3', '64c512g'], ['bad', 'UNKNOWN_QUEUE']], JSON.stringify(preview));
  assert.equal(preview.refused, 1);
  const handed = ok(await run('job', { ...asked, jobs: asked.jobs.slice(0, 3), yes: true }));
  assert.deepEqual([handed.started, handed.refused], [3, 0], JSON.stringify(handed));
  const seen = await Promise.all(handed.jobs.map((one) => settled(one.run_id)));
  assert.deepEqual(seen.map((one) => [one.state, one.target.split('@')[0]]), [['done', 'hpc:pi'], ['done', 'hpc:pi'], ['done', 'hpc:siyuan']], JSON.stringify(seen));
  assert.deepEqual(handed.jobs.map((one) => one.asked?.queue), ['cpu', 'huge', '64c512g']);
  for (const n of [1, 2, 3]) assert.equal(readFileSync(join(driveDir, 'runs', 'many', `many-${n}`, 'q.txt'), 'utf8').trim(), 'done');
  // Names are each job's own.
  const odd = ok(await run('job', { command: 'true', hours: 1, jobs: [{ name: 'x' }, { name: 'x' }, { name: 'y', results: 'runs/same' }, { name: 'z', results: 'runs/same/' }, { name: 'w', scope: { id: 'core' } }, 'text', { name: 'fine' }] })).preview;
  assert.deepEqual(odd.jobs.map((one) => [one.name, one.error?.code ?? one.plan?.queue]), [['x', 'INVALID_ARGUMENT'], ['x', 'INVALID_ARGUMENT'], ['y', 'INVALID_ARGUMENT'], ['z', 'INVALID_ARGUMENT'], ['w', 'INVALID_ARGUMENT'], ['#6', 'INVALID_ARGUMENT'], ['fine', 'cpu']], JSON.stringify(odd));
  assert.equal((await run('job', { command: 'true', jobs: { name: 'x' } })).error?.code, 'INVALID_ARGUMENT', 'jobs that is no list is refused, not taken for one job');
  // hpc:any: the platform too: pi first where it has room now, though a node of siyuan is free; said in the preview.
  const anyWhere = ok(await run('job', { command: 'true', name: 'any-1', hours: 1 }, 'hpc:any')).preview;
  assert.deepEqual([anyWhere.target.split('@')[0], anyWhere.plan.queue, anyWhere.plan.cpus, anyWhere.starts], ['hpc:pi', 'cpu', 40, 'now: room on 1 node'], JSON.stringify(anyWhere));
  assert.match(anyWhere.chosen, /^hpc:pi@tester: .*~\/agora of the other platform/);
  assert.equal(ok(await run('job', { command: 'true', name: 'any-2', queue: 'huge', cpus: 8, hours: 1 }, 'hpc:any')).preview.target.split('@')[0], 'hpc:pi', 'a queue named says the platform');
  const anyMany = ok(await run('job', { command: 'true', name: 'any-many', hours: 1, jobs: [{ target: 'hpc:any' }, { target: 'hpc:any', gpus: 1 }] })).preview.jobs;
  assert.deepEqual(anyMany.map((one) => one.target?.split('@')[0] ?? one.error?.code), ['hpc:pi', 'hpc:pi'], JSON.stringify(anyMany));
  // Of several, those pi has no room for go to siyuan, and what neither has room for waits on pi.
  const spread = ok(await run('job', { command: 'true', name: 'any-spread', hours: 1, jobs: [{}, {}, {}] }, 'hpc:any')).preview.jobs;
  assert.deepEqual(spread.map((one) => one.target?.split('@')[0]).sort(), ['hpc:pi', 'hpc:pi', 'hpc:siyuan'], JSON.stringify(spread));
  // Neither has room: pi, unless it is hours away there and siyuan starts it sooner.
  const chinaTime = (hours) => new Date(Date.now() + (hours + 8) * 3600_000).toISOString().slice(0, 19);
  const startsAt = (pi, siyuan) => wsl(`printf '%s\\n' ${['cpu', 'huge', '192c6t'].map((one) => `'${one} ${chinaTime(pi)}'`).join(' ')} '64c512g ${chinaTime(siyuan)}' > ${root}/starts`);
  const fourth = async () => ok(await run('job', { command: 'true', name: 'any-full', hours: 1, jobs: [{}, {}, {}, {}] }, 'hpc:any')).preview.jobs.map((one) => one.target?.split('@')[0] ?? one.error?.code).filter((one) => one === 'hpc:siyuan').length;
  startsAt(72, 5);
  assert.equal(await fourth(), 3, 'one has room on pi, one on siyuan; the other two: days on pi, hours on siyuan, so siyuan');
  startsAt(1, 0.1);
  assert.equal(await fourth(), 1, 'an hour on pi is no reason to leave it');
  startsAt(5, 72);
  assert.equal(await fourth(), 1, 'siyuan is later still');
  wsl(`rm -f ${root}/starts`);
  // Siyuan by name while pi has room: said.
  const named = ok(await run('job', { command: 'true', name: 'any-named', hours: 1 }, 'hpc:siyuan')).preview;
  assert.match(JSON.stringify(named), /pi comes first and has room for this now \(huge\)/);
  assert.doesNotMatch(JSON.stringify(anyWhere), /has room for this now/);
  assert.equal((await run('exec', { command: 'true' }, 'hpc:any')).error?.code, 'INVALID_ARGUMENT', 'hpc:any is for jobs');
});

// The plugin itself, on a pipe as in Tabby; only the SSH session behind the tab is a local shell.
test('an account lent by Tabby: no key, no password, only open logins, and the other account is kept apart', { skip }, async () => {
  const { serve } = createRequire(import.meta.url)('../../connectors/tabby-agora/index.js');
  const config = join(base, 'tabby-config');
  mkdirSync(config, { recursive: true });
  await exec.stop();
  await hpc.stop();
  env.TABBY_CONFIG_DIRECTORY = config;
  start();
  ok(await ui('POST', '/tabby/install'));
  const bridge = JSON.parse(readFileSync(join(config, 'plugins', 'node_modules', 'tabby-agora', 'bridge.json'), 'utf8'));
  const stream = () => {
    const readers = new Set();
    return { next: (value) => readers.forEach((one) => one(value)), subscribe: (one) => { const fn = typeof one === 'function' ? one : one.next; readers.add(fn); return { unsubscribe: () => readers.delete(fn) }; } };
  };
  const tab = (host, user) => ({ title: host, sshSession: { open: true, authUsername: user, profile: { options: { host } }, ssh: { openSessionChannel: async () => ({}), activateChannel: async () => {
    const channel = { data$: stream(), eof$: stream(), closed$: stream(), write: async (data) => { channel.child.stdin.write(Buffer.from(data)); }, eof: async () => channel.child.stdin.end(), close: async () => channel.child?.kill() };
    channel.requestExec = async () => {
      channel.child = spawn('wsl', ['-d', 'Ubuntu', '-e', 'env', `HOME=${root}/home`, `PATH=${root}/bin:/usr/bin:/bin`, 'bash', '--norc'], { windowsHide: true });
      channel.child.stdin.on('error', () => undefined);
      channel.child.stdout.on('data', (data) => channel.data$.next(data));
      channel.child.on('close', () => channel.closed$.next());
    };
    return channel;
  } } } });
  const app = { tabs: [] };
  const openedTabs = [];
  const profiles = { getProfiles: async () => [{ type: 'ssh', name: 'pi', options: { host: 'pilogin.hpc.sjtu.edu.cn', user: '' } }, { type: 'ssh', name: 'mine', options: { host: '10.0.0.1', user: 'root' } }], openNewTabForProfile: async (profile) => { openedTabs.push(profile); } };
  const server = serve({ app, profiles, bridge });
  try {
    const earlier = logins();
    const view = ok(await ui('POST', '/accounts', { user: 'student', via: 'tabby', clusters: { pi: true, siyuan: false } }));
    assert.equal(view.platforms[0].accounts.find((one) => one.id === 'student').login.state, 'no_session');
    assert.deepEqual(view.tabby.profiles.map((one) => one.name), ['pi']);
    // Asking for the login opens the tab with the user filled in, once.
    const asked = ok(await call('login', { account: 'student', yes: true }));
    assert.equal(asked.opened, true, JSON.stringify(asked));
    assert.equal(openedTabs[0].options.user, 'student');
    ok(await call('login', { account: 'student', yes: true }));
    assert.equal(openedTabs.length, 1);
    app.tabs.push({ getAllTabs: () => [tab('pilogin.hpc.sjtu.edu.cn', 'student')] }, tab('10.0.0.1', 'root'));
    const done = ok(await run('exec', { command: 'echo over tabby; cat >&2 <<< err; exit 4', yes: true }, 'hpc:pi@student'));
    assert.deepEqual([done.exit, done.output.trim().split('\n')[0]], [4, 'over tabby']);
    // Copies need the data node's own login; deleting makes do without.
    assert.equal((await run('exec', { command: 'true', host: 'data', yes: true }, 'hpc:pi@student')).error.code, 'DATA_LOGIN_NEEDED');
    const ran = ok(await run('job', { command: 'echo hi', cpus: 1, hours: 1, yes: true }, 'hpc:pi@student'));
    const seen = await settled(ran.run_id);
    assert.deepEqual([seen.target, seen.exit], ['hpc:pi@student', 0]);
    const now = ok(await ui('GET', ''));
    assert.deepEqual(now.platforms.map((one) => one.accounts.map((each) => each.id)), [['tester', 'student'], ['tester']]);
    // Limits are the platform's, whichever account.
    ok(await ui('POST', '/settings', { platforms: { pi: { limits: { max_jobs: 0 }, account: 'student' } } }));
    for (const target of ['hpc:pi', 'hpc:pi@tester']) assert.equal((await run('job', { command: 'true', yes: true }, target)).error.code, 'OVER_LIMIT');
    ok(await ui('POST', '/settings', { platforms: { pi: { limits: { max_jobs: null }, account: null } } }));
    assert.equal((await call('status', { account: 'nobody' })).error.code, 'UNKNOWN_ACCOUNT');
    const sent = ok(await ui('PUT', '/balance', { place: 'pi@student', yuan: 50 }));
    assert.deepEqual(sent.platforms[0].accounts.map((one) => one.balance?.entered_yuan ?? null), [50, 50], 'the money is the group\'s');
    ok(await ui('POST', '/accounts/student/remove'));
    assert.ok(logins() - earlier <= 3, 'the other account is asked no more than its looks need');
  } finally {
    server.close();
  }
});

// The real ssh of this computer, asked for the password by a real (small) SSH server.
test('shells: a dear login is made once, a second only for who waited long', { skip }, async () => {
  let made = 0;
  const pool = shellPool({ dear: () => true, patienceMs: 800, launch: () => { made += 1; return ['wsl', ['-d', 'Ubuntu', '-e', 'bash', '--norc']]; } });
  try {
    const short = await Promise.all(['1', '2', '3'].map((n) => pool.run('h', `echo ${n}`)));
    assert.deepEqual([short.map((one) => one.stdout.trim()), made], [['1', '2', '3'], 1]);
    let long = false;
    const slow = pool.run('h', 'sleep 6').then(() => { long = true; });
    await pause(50);
    assert.equal((await pool.run('h', 'echo past')).stdout.trim(), 'past');
    assert.deepEqual([long, made], [false, 2]);
    await slow;
    // Closed while it logs in: whoever waits hears of it, and nothing stays behind.
    const cut = pool.run('other', 'true');
    pool.close((host) => host === 'other');
    await assert.rejects(cut, { kind: 'lost' });
    assert.equal(pool.open('other'), 0);
    // Stopped under a command that would be run once more: no new login.
    const before = made;
    const last = pool.run('h', 'sleep 5', { retry: true });
    await pause(200);
    pool.stop();
    await assert.rejects(last, { kind: 'lost' });
    assert.equal(made, before);
  } finally {
    pool.stop();
  }
});

test('an account with a password: typed once, kept encrypted, given to ssh and to Tabby only', { skip }, async () => {
  await exec.stop();
  await hpc.stop();
  const PASSWORD = 'p@ss "w%rd\' 密';
  let approve = () => Promise.resolve();
  const sshd = await miniSshd({
    password: PASSWORD, approve: () => approve(),
    shell: () => spawn('wsl', ['-d', 'Ubuntu', '-e', 'env', `HOME=${root}/home`, `PATH=${root}/bin:/usr/bin:/bin`, 'bash', '--norc'], { windowsHide: true }),
    sftp: () => spawn(rclone, ['serve', 'sftp', join(base, 'srv'), '--stdio'], { windowsHide: true }),
  });
  const config = join(base, 'tabby-password');
  mkdirSync(config, { recursive: true });
  const kept = { ACM_HPC_SSH: env.ACM_HPC_SSH, TABBY_CONFIG_DIRECTORY: env.TABBY_CONFIG_DIRECTORY };
  Object.assign(env, { ACM_HPC_SSH: process.env.HPC_SPEC_SSH ?? 'ssh', ACM_HPC_SSH_AT: `127.0.0.1:${sshd.port}`, TABBY_CONFIG_DIRECTORY: config });
  start(3600_000, { waitingMs: 700 });
  const login = (view, n = 0) => view.platforms[n].accounts.find((one) => one.id === 'student').login.state;
  const until = async (state, n = 0) => {
    let view;
    for (let i = 0; i < 60 && login(view = ok(await ui('GET', '')), n) !== state; i += 1) await pause(250);
    assert.equal(login(view, n), state, JSON.stringify(view.platforms[n].accounts));
  };
  const account = (password) => ({ user: 'student', via: 'password', password, clusters: { pi: true, siyuan: true } });
  try {
    assert.equal((await ui('POST', '/accounts', account(''))).body.error.code, 'PASSWORD_NEEDED');
    // A wrong one is tried once, on one cluster, and then no more.
    ok(await ui('POST', '/accounts', account('wrong')));
    await until('denied');
    await until('denied', 1);
    assert.deepEqual(sshd.seen.map((one) => one.ok), [false], JSON.stringify(sshd.seen));
    assert.equal((await run('exec', { command: 'true', yes: true }, 'hpc:pi@student')).error.code, 'LOGIN_HELD');
    // Nor for another name of the account, nor because a session asks for it.
    ok(await ui('POST', '/accounts', { ...account(''), label: 'main' }));
    for (const data of [false, true]) assert.equal((await call('login', { cluster: 'pi', account: 'student', data, yes: true })).error.code, 'LOGIN_HELD');
    assert.equal(sshd.seen.length, 1);
    // Several asking at once, for both clusters: still sent once.
    const all = await Promise.all([ui('POST', '/accounts', account('wrong again')), ...['pi', 'siyuan', 'pi'].map((name) => pause(1500).then(() => run('exec', { command: 'true', yes: true }, `hpc:${name}@student`)))]);
    assert.deepEqual(all.slice(1).map((one) => one.error?.code), ['LOGIN_HELD', 'LOGIN_HELD', 'LOGIN_HELD']);
    await until('denied', 1);
    assert.equal(sshd.seen.length, 2, JSON.stringify(sshd.seen));

    // The line breaks off after the password was sent: it may have been wrong, so it waits for the operator.
    approve = () => { sshd.drop(); return new Promise(() => undefined); };
    ok(await ui('POST', '/accounts', account(PASSWORD)));
    for (let n = 0; n < 60 && sshd.seen.length < 3; n += 1) await pause(250);
    await pause(1500);
    for (const name of ['pi', 'siyuan']) assert.ok((await run('exec', { command: 'true', yes: true }, `hpc:${name}@student`)).error);
    assert.equal(sshd.seen.length, 3, JSON.stringify(sshd.seen));
    sshd.seen.length = 2;

    // The right one, which the user must approve first, as off campus: said, and shown meanwhile.
    let go;
    approve = () => new Promise((done) => { go = done; });
    notices.length = 0;
    ok(await ui('POST', '/accounts', account(PASSWORD)));
    await until('waiting');
    assert.match(notices.join(), /交我办/);
    assert.equal(sshd.seen.length, 3, 'one login waits, no second one beside it');
    approve = () => Promise.resolve();
    go();
    await until('ok');
    await until('ok', 1);
    const done = ok(await run('exec', { command: 'echo by password; exit 4', yes: true }, 'hpc:pi@student'));
    assert.deepEqual([done.exit, done.output.trim().split('\n')[0]], [4, 'by password']);
    assert.equal(sshd.seen.length, 4, 'one login a cluster, used again');
    ok(await ui('POST', '/accounts', { ...account(''), label: 'renamed' }));
    const renamed = ok(await ui('GET', ''));
    assert.deepEqual([renamed.accounts.find((one) => one.id === 'student').label, login(renamed), login(renamed, 1), sshd.seen.length], ['renamed', 'ok', 'ok', 4]);

    // The way through this computer, when the operator opens it: rclone logs in by itself, once or twice.
    if (rclone) {
      wsl(`touch ${root}/nonet`);
      ok(await ui('POST', '/settings', { relay_here: true }));
      const before = sshd.seen.length;
      const begun = ok(await call('drive', { cluster: 'pi', account: 'student', action: 'copy', direction: 'to_drive', drive: 'by-password', path: 'data/in', yes: true }));
      let copy;
      for (let n = 0; n < 80 && (copy = ok(await ui('GET', '')).platforms[0].copies.find((one) => one.id === begun.id)).state === 'running'; n += 1) await pause(250);
      assert.deepEqual([copy.state, copy.through], ['done', 'this computer'], JSON.stringify(copy));
      assert.equal(readFileSync(join(driveDir, 'by-password', 'b.txt'), 'utf8'), 'x\n');
      assert.ok(sshd.seen.length - before <= 3 && sshd.seen.slice(before).every((one) => one.ok), JSON.stringify(sshd.seen));
      ok(await ui('POST', '/settings', { relay_here: false }));
      wsl(`rm ${root}/nonet`);
    }

    // Nowhere in the clear: not on disk, not in what the console or a session is shown.
    const disk = readdirSync(join(dataDir, 'hpc'), { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => readFileSync(join(one.parentPath, one.name), 'utf8')).join();
    for (const secret of [PASSWORD, Buffer.from(PASSWORD).toString('base64')]) assert.ok(!`${disk}${JSON.stringify(await ui('GET', ''))}${JSON.stringify(await call('status', {}))}`.includes(secret));
    assert.equal(ok(await ui('GET', '')).accounts.find((one) => one.id === 'student').password_saved, true);

    // Tabby is told it for those hosts and that user, and asks its own store for the rest.
    ok(await ui('POST', '/tabby/install'));
    const { fillIn } = createRequire(import.meta.url)('../../connectors/tabby-agora/index.js');
    const bridge = JSON.parse(readFileSync(join(config, 'plugins', 'node_modules', 'tabby-agora', 'bridge.json'), 'utf8'));
    class Storage { async loadPassword() { return 'own'; } }
    fillIn(Storage, bridge);
    const load = (host, user, as) => new Storage().loadPassword({ options: { host, user } }, as);
    assert.equal(await load('pilogin.hpc.sjtu.edu.cn', 'student'), PASSWORD);
    assert.equal(await load('data.hpc.sjtu.edu.cn', '', 'student'), PASSWORD);
    assert.deepEqual(await Promise.all([load('pilogin.hpc.sjtu.edu.cn', 'tester'), load('10.0.0.1', 'student'), load('pilogin.hpc.sjtu.edu.cn', '')]), ['own', 'own', 'own']);
    class Stranger { async loadPassword() { return 'own'; } }
    fillIn(Stranger, { ...bridge, token: 'x'.repeat(64) });
    assert.equal(await new Stranger().loadPassword({ options: { host: 'pilogin.hpc.sjtu.edu.cn', user: 'student' } }), 'own');

    // Opened again by a service that starts anew; a host that asks the plain way; gone with the account.
    await exec.stop();
    await hpc.stop();
    sshd.plain = true;
    start();
    const again = await Promise.all(['pi', 'pi', 'siyuan'].map((name) => run('exec', { command: 'echo again', yes: true }, `hpc:${name}@student`)));
    assert.deepEqual(again.map((one) => ok(one).exit), [0, 0, 0]);
    await until('ok');
    await until('ok', 1);
    // The data node is a login of its own: nobody approves it, and the account is not left waiting.
    await exec.stop();
    await hpc.stop();
    start(3600_000, { waitingMs: 300, passwordLoginMs: 4000 });
    ok(await run('exec', { command: 'true', yes: true }, 'hpc:pi@student'));
    approve = () => new Promise(() => undefined);
    assert.equal((await call('login', { cluster: 'pi', account: 'student', data: true, yes: true })).error.code, 'DATA_LOGIN_NEEDED');
    assert.equal(login(ok(await ui('GET', ''))), 'ok');
    const tries = sshd.seen.length;
    assert.equal((await call('login', { cluster: 'pi', account: 'student', data: true, yes: true })).error.code, 'TOO_SOON');
    assert.equal(sshd.seen.length, tries);
    ok(await ui('POST', '/accounts/student/remove'));
    assert.equal(existsSync(join(dataDir, 'hpc', 'passwords.json')), false);
    // What it used still counts this month, and nothing else of it is kept.
    const left = JSON.parse(readFileSync(join(dataDir, 'hpc', 'state.json'), 'utf8'));
    assert.ok(left.removed.some((one) => one.id === 'student' && one.cluster === 'pi' && one.rows.length > 0));
    assert.equal(left['pi@student'], undefined);
  } finally {
    sshd.close();
    ok(await ui('POST', '/tabby/remove'));
    await exec.stop();
    await hpc.stop();
    delete env.ACM_HPC_SSH_AT;
    Object.assign(env, kept);
    if (kept.TABBY_CONFIG_DIRECTORY === undefined) delete env.TABBY_CONFIG_DIRECTORY;
    start();
  }
});

test('a job handed in while the connection broke is found again and cancelled', { skip }, async () => {
  await exec.stop();
  await hpc.stop();
  // As a service leaves it that was cut off between sbatch and its answer.
  wsl(`mkdir -p ${root}/lost/.agora; export HOME=${root}/home PATH=${root}/bin:$PATH; printf '#!/bin/bash\n#SBATCH --partition=cpu\n#SBATCH --job-name=lost\n#SBATCH --nodes=1\n#SBATCH --ntasks-per-node=1\n#SBATCH --cpus-per-task=1\n#SBATCH --time=1:00:00\n#SBATCH --output=${root}/lost/out\nsleep 60\n' > ${root}/lost/b; sbatch --parsable ${root}/lost/b > ${root}/lost/.agora/job_id`);
  const id = wsl(`cat ${root}/lost/.agora/job_id`).trim();
  const file = join(dataDir, 'hpc', 'jobs.json');
  const jobs = JSON.parse(readFileSync(file, 'utf8'));
  jobs['pi@tester:lost-1'] = { cluster: 'pi@tester', name: 'lost', run_id: 'lost-1', run_dir: `${root}/lost`, plan: planJob('pi', { hours: 1 }), submitted_at: new Date(Date.now() - 3600_000).toISOString() };
  writeFileSync(file, JSON.stringify(jobs));
  start(500);
  // Until it is settled it holds its room.
  for (let n = 0; n < 40 && JSON.parse(readFileSync(file, 'utf8'))['pi@tester:lost-1'] !== undefined; n += 1) await pause(300);
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))['pi@tester:lost-1'], undefined);
  assert.match(wsl(`export PATH=${root}/bin:$PATH; sacct -n -P -X -j ${id} -o State`), /CANCELLED/);
});

test('what the review found: cut-off hand-ins, links, several jobs of one number, budgets at once', { skip }, async () => {
  await exec.stop();
  await hpc.stop();
  start();
  // From here on jobs keep to the hours they name, which is what the budgets below are about.
  ok(await ui('POST', '/settings', { platforms: { pi: { default_hours: 24 } } }));
  // Slurm took it and the connection broke before its number was kept: asked again, it is one job.
  const before = Number(wsl(`ls ${root}/slurm | wc -l`));
  wsl(`touch ${root}/cutoff`);
  const run1 = ok(await run('job', { command: 'echo once', cpus: 1, hours: 1, yes: true }));
  const seen = await settled(run1.run_id);
  assert.equal(seen.exit, 0, JSON.stringify(seen));
  assert.equal(existsSync(`${unc}\\cutoff`), false);
  assert.equal(Number(wsl(`ls ${root}/slurm | wc -l`)) - before, 1);
  // A link goes, what it points to stays.
  wsl(`cd ${root}/home/agora && mkdir -p project && echo k > project/k && ln -s project link`);
  ok(await call('files', { action: 'delete', path: 'agora/link', yes: true }));
  assert.equal(wsl(`cd ${root}/home/agora; cat project/k; [ -L link ] || echo gone`), 'k\ngone\n');
  // A quoted constraint reaches srun whole.
  ok(await run('exec', { command: 'true', cpus: 1, options: { constraint: 'zen3|zen4' }, yes: true }));
  assert.match(wsl(`tail -1 ${root}/srun.log`), /--constraint=zen3\|zen4/);
  // Two jobs made longer at the same time do not both get the last of the budget.
  wsl(`touch ${root}/hold`);
  const two = [ok(await run('job', { command: 'true', cpus: 1, hours: 1, yes: true })), ok(await run('job', { command: 'true', cpus: 1, hours: 1, yes: true }))];
  const numbers = [];
  for (const one of two) {
    let state;
    for (let n = 0; n < 40 && !(state = ok(await run('poll', { run_id: one.run_id }))).job_id && !state.slurm_id; n += 1) await pause(250);
    numbers.push(state.job_id ?? state.slurm_id);
  }
  const used = ok(await ui('GET', '')).platforms[0].usage.month.core_hours;
  ok(await ui('POST', '/settings', { platforms: { pi: { limits: { month_core_hours: used + 10.5 } } } }));
  const both = await Promise.all(numbers.map((job) => call('set', { job_id: `pi@tester:${job}`, hours: 9, yes: true })));
  assert.deepEqual(both.map((one) => one.error?.code ?? 'ok').sort(), ['OVER_LIMIT', 'ok']);
  ok(await ui('POST', '/settings', { platforms: { pi: { limits: { month_core_hours: null } } } }));
  for (const job of numbers) ok(await call('cancel', { job_id: `pi@tester:${job}`, yes: true }));
  wsl(`rm ${root}/hold`);
});

test('what Slurm does not show yet is not handed in again, and a silent queue ends nothing', { skip }, async () => {
  await exec.stop();
  await hpc.stop();
  start();
  // Cut off after Slurm took it, which shows it only later, and it does not start yet.
  const before = Number(wsl(`ls ${root}/slurm | wc -l`));
  wsl(`touch ${root}/cutoff ${root}/late ${root}/hold`);
  const once = ok(await run('job', { command: 'echo once', cpus: 1, hours: 1, yes: true }));
  let handed;
  for (let n = 0; n < 80 && !(handed = ok(await run('poll', { run_id: once.run_id }))).slurm_id && !handed.job_id; n += 1) await pause(300);
  wsl(`rm ${root}/late`);
  assert.equal(existsSync(`${unc}\\cutoff`), false);
  assert.equal(Number(wsl(`ls ${root}/slurm | wc -l`)) - before, 1);
  // Two changes of it at once: both hold.
  const job = `pi@tester:${handed.job_id ?? handed.slurm_id}`;
  const both = await Promise.all([call('set', { job_id: job, mem_gb: 2, yes: true }), call('set', { job_id: job, hours: 5, yes: true })]);
  both.forEach(ok);
  const { plan } = JSON.parse(readFileSync(join(dataDir, 'hpc', 'jobs.json'), 'utf8'))[job];
  assert.deepEqual([plan.mem_gb, plan.hours], [2, 5]);
  // What is no part of an array is not taken for all of it.
  for (const part of ['_3x', '_']) assert.equal((await call('cancel', { job_id: `${job}${part}`, yes: true })).error.code, 'INVALID_ARGUMENT');
  wsl(`rm ${root}/hold`);
  assert.equal((await settled(once.run_id)).exit, 0);
  // One part is over, the other waits, and only accounting answers.
  wsl(`touch ${root}/hold`);
  const array = ok(await run('job', { command: 'true', array: '1-2', cpus: 1, hours: 1, yes: true }));
  let number;
  for (let n = 0; n < 60 && !number; n += 1) { const seen = ok(await run('poll', { run_id: array.run_id })); number = seen.job_id ?? seen.slurm_id; await pause(250); }
  wsl(`cd ${root}/slurm && sed -i 's/"PENDING"/"COMPLETED"/; s/"start": null/"start": 1790000000/; s/"end": null/"end": 1790000001/' ${number}_1.json && touch ${root}/mute`);
  await pause(2500);
  assert.equal(ok(await run('poll', { run_id: array.run_id })).state, 'running');
  wsl(`rm ${root}/mute ${root}/hold`);
  assert.equal((await settled(array.run_id)).parts.completed, 2);
});

test('a delete does not reach into Drive, and a budget counts accounts that are gone and stops at what is not known', { skip }, async () => {
  await exec.stop();
  await hpc.stop();
  const file = join(dataDir, 'hpc', 'state.json');
  const change = (fn) => { const state = JSON.parse(readFileSync(file, 'utf8')); fn(state); writeFileSync(file, JSON.stringify(state)); };
  wsl(`mkdir -p ${root}/home/agora/proj/gd ${root}/home/agora/other; echo k > ${root}/home/agora/proj/gd/k`);
  let seen;
  change((state) => {
    seen = structuredClone(state['pi@tester'].seen);
    // Mounted on another node, where this one does not see it.
    state['pi@tester'].node_mounts = { [`${root}/home/agora/proj/gd`]: { drive: 'x', read_only: true, since: new Date().toISOString(), node: 'elsewhere', operator: true } };
  });
  start();
  for (const path of ['agora/proj', 'agora/proj/gd', 'agora/proj/gd/k']) assert.equal((await call('files', { action: 'delete', path, yes: true })).error?.code, 'DRIVE_MOUNTED', path);
  assert.equal((await call('files', { action: 'move', path: 'agora/proj', to: 'agora/moved', yes: true })).error?.code, 'DRIVE_MOUNTED');
  ok(await call('files', { action: 'delete', path: 'agora/other', yes: true }));
  assert.equal(wsl(`cat ${root}/home/agora/proj/gd/k`), 'k\n');
  await exec.stop();
  await hpc.stop();
  // One account was removed and one is switched off: together they used 60 core-hours this month.
  const from = Math.max(monthStart(), Date.now() - 3600_000);
  const row = { id: '1', queue: 'cpu', cluster: 'pi', state: 'COMPLETED', cpus: Math.ceil(30 * 3600_000 / Math.max(1, Date.now() - from)), gpus: 0, seconds: (Date.now() - from) / 1000, start: from, end: Date.now() };
  change((state) => {
    delete state['pi@tester'].node_mounts;
    state['pi@tester'].seen = seen;
    state['pi@off'] = { login: { state: 'ok' }, seen: { accounting: { at: new Date().toISOString(), rows: [row] } } };
    state.removed = [{ cluster: 'pi', id: 'gone', rows: [{ ...row, id: '2' }] }];
  });
  start();
  const used = ok(await ui('GET', '')).platforms[0].usage.month.core_hours;
  ok(await ui('POST', '/settings', { platforms: { pi: { limits: { month_core_hours: used + 50 } } } }));
  assert.equal((await run('job', { command: 'true', cpus: 1, hours: 1 })).error?.code, 'OVER_LIMIT');
  ok(await ui('POST', '/settings', { platforms: { pi: { limits: { month_core_hours: used + 200 } } } }));
  ok(await run('job', { command: 'true', cpus: 1, hours: 1 }));
  await exec.stop();
  await hpc.stop();
  // Accounting gave only a part of the month.
  change((state) => {
    delete state['pi@off'];
    delete state.removed;
    state['pi@tester'].seen.accounting.cut = true;
  });
  start();
  assert.equal((await run('job', { command: 'true', cpus: 1, hours: 1 })).error?.code, 'USE_UNKNOWN');
  ok(await ui('POST', '/settings', { platforms: { pi: { limits: { month_core_hours: null } } } }));
  ok(await run('job', { command: 'true', cpus: 1, hours: 1 }));
  await exec.stop();
  await hpc.stop();
  change((state) => { state['pi@tester'].seen = seen; });
  start();
});

test('a login by key that works ends an old "confirmation needed": it is tried, and the record is cleared', { skip }, async () => {
  await exec.stop();
  await hpc.stop();
  const file = join(dataDir, 'hpc', 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  // Written down hours ago, when the login node did not answer in time; a key needs no confirmation in an app.
  state['pi@tester'].login = { ...state['pi@tester'].login, state: 'confirm', at: new Date(Date.now() - 5 * 3600_000).toISOString() };
  writeFileSync(file, JSON.stringify(state));
  start();
  const login = async () => ok(await ui('GET', '')).platforms.find((one) => one.name === 'pi').accounts.find((one) => one.id === 'tester').login.state;
  assert.equal(await login(), 'confirm', 'as it was written down');
  // Work is not refused for it: the connection is tried, and it works.
  const listed = await call('files', { action: 'list', path: 'agora' });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(await login(), 'ok', 'and the old record is gone');
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))['pi@tester'].login.state, 'ok', 'on disk too');
});

test('a copy that was stopped ends there though the service went away at that moment', { skip }, async () => {
  mkdirSync(join(driveDir, 'in'), { recursive: true });
  writeFileSync(join(driveDir, 'in', 'data.bin'), Buffer.alloc(1000, 7));
  wsl(`touch ${root}/slow`);
  const copy = ok(await call('drive', { action: 'copy', direction: 'from_drive', drive: 'in', path: 'data/halted', yes: true }));
  await pause(2000);
  // Stopped, and the service is gone before it could tell the copy there.
  await exec.stop();
  await hpc.stop();
  const file = join(dataDir, 'hpc', 'copies.json');
  const copies = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(copies.find((one) => one.id === copy.id), { state: 'stopped', stopping: true });
  writeFileSync(file, JSON.stringify(copies));
  start();
  const there = () => readdirSync(join(unc, 'home', 'agora', '.rclone')).filter((name) => name.startsWith(copy.id));
  for (let n = 0; n < 60 && there().length > 0; n += 1) await pause(300);
  wsl(`rm ${root}/slow`);
  assert.deepEqual(there(), []);
  const kept = JSON.parse(readFileSync(file, 'utf8')).find((one) => one.id === copy.id);
  assert.deepEqual([kept.state, kept.stopping], ['stopped', undefined]);
});

test('a script that did not arrive whole does not run, and a password that could not be written down is not used', { skip }, async () => {
  wsl(`printf '#!/bin/bash\n[ ! -e ${root}/full-tmp ] || { /usr/bin/base64 "$@" | head -c 20; exit 1; }\nexec /usr/bin/base64 "$@"\n' > ${root}/bin/base64; chmod +x ${root}/bin/base64`);
  const pool = shellPool({ launch: () => ['wsl', ['-d', 'Ubuntu', '-e', 'env', `PATH=${root}/bin:/usr/bin:/bin`, 'bash', '--norc']] });
  try {
    assert.equal((await pool.run('x', 'echo all; true')).stdout.trim(), 'all');
    wsl(`touch ${root}/full-tmp`);
    const half = await pool.run('x', `touch ${root}/ran-half      ; echo and the rest of it`);
    assert.equal(half.code, 125, JSON.stringify(half));
    assert.equal(wsl(`[ -e ${root}/ran-half ] || echo no`).trim(), 'no');
  } finally {
    pool.close(() => true);
    wsl(`rm -f ${root}/full-tmp ${root}/bin/base64`);
  }
  const dir = join(base, 'keeper');
  mkdirSync(join(dir, 'passwords.json.part'), { recursive: true });
  const keeper = passwordKeeper({ dir });
  await assert.rejects(keeper.set('student', 'x'));
  assert.equal(keeper.has('student'), false);
  // The same words as in drive.sh: files refused again and again are told from those still on their way.
  const script = readFileSync(join(here, '..', '..', 'scripts', 'hpc', 'drive.sh'), 'utf8');
  const program = /awk -F: '(\/\^"tries"[^']+)'/.exec(script)[1];
  const stuck = (text) => execFileSync('wsl', ['-d', 'Ubuntu', '-e', 'awk', '-F:', program], { input: text, encoding: 'utf8' }).trim();
  assert.deepEqual([stuck('"tries":4\n"tries":3\n'), stuck('"tries":4\n"tries":1\n'), stuck('"tries":4\n"uploading":true\n'), stuck('')], ['2', '0', '0', '0']);
});

test('a refused login is not tried again until the operator checks; a key is, after a while, and refused twice the user hears of it', { skip }, async () => {
  await exec.stop();
  await hpc.stop();
  start();
  writeFileSync(join(base, 'refuse'), 'tester@pilogin.hpc.sjtu.edu.cn: Permission denied (publickey).\n');
  const earlier = logins();
  notices.length = 0;
  for (let n = 0; n < 2; n += 1) assert.equal((await call('files', { action: 'list' })).error.code, 'LOGIN_HELD');
  assert.equal((await run('exec', { command: 'true', yes: true })).error.code, 'LOGIN_HELD');
  assert.equal(logins(), earlier + 1);
  assert.equal(notices.length, 0);
  env.ACM_HPC_KEY_WAIT_SEC = '1';
  try {
    await new Promise((on) => setTimeout(on, 1100));
    assert.equal((await call('files', { action: 'list' })).error.code, 'LOGIN_HELD');
    assert.deepEqual([logins(), notices.length], [earlier + 2, 1]);
    // The second wait is longer; then it is let in, with no check.
    await new Promise((on) => setTimeout(on, 1100));
    assert.equal((await call('files', { action: 'list' })).error.code, 'LOGIN_HELD');
    assert.equal(logins(), earlier + 2);
    rmSync(join(base, 'refuse'));
    await new Promise((on) => setTimeout(on, 1100));
    ok(await call('files', { action: 'list' }));
  } finally {
    delete env.ACM_HPC_KEY_WAIT_SEC;
    rmSync(join(base, 'refuse'), { force: true });
  }
  ok(await ui('POST', '/check', { place: 'pi@tester' }));
  ok(await call('files', { action: 'list' }));
  allowed = false;
  assert.equal((await call('status')).error.code, 'HPC_LOCKED');
  allowed = true;
});
