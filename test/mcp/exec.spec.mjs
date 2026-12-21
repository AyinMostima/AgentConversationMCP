// compute_exec against a real shell: WSL Ubuntu stands in for the Colab runtime and the Thunder
// instance (their /content lives under a test folder), git repositories stand in for the code
// source, and a folder stands in for Drive. What is checked: code arrives at the exact commit
// (fetched with the token kept out of argv and output on Thunder, rebuilt from an archive on
// Colab), runs are recorded, job results are checked on Drive, and only large work folders are
// removed, recorded. Skipped where WSL Ubuntu is not installed.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { parseTarget, remoteOf, startExec } from '../../src/mcp/exec.mjs';
import { TOOLS } from '../../src/mcp/tools.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const wslOk = process.platform === 'win32' && spawnSync('wsl', ['-d', 'Ubuntu', '-e', 'true'], { timeout: 30000 }).status === 0;
const skip = wslOk ? false : 'needs WSL Ubuntu as the stand-in machine';
// On F:, as test files must be; the machine sees the same folder under /mnt.
const base = resolve(here, '..', '..', '..', 'tmp', `exec-spec-${randomBytes(3).toString('hex')}`);
const toWsl = (path) => `/mnt/${path[0].toLowerCase()}${path.slice(2).replaceAll('\\', '/')}`;
const machine = join(base, 'machine');
const root = toWsl(machine);
const home = `/tmp/acm-exec-home-${randomBytes(3).toString('hex')}`;
const drive = join(machine, 'content', 'drive', 'MyDrive');
const repo = join(base, 'repo');
const TOKEN = 'ghp_exectestSECRET0123456789';
const commits = {};
const calls = [];

const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();

// One shell on the stand-in machine: what Thunder's SSH (stdin) or Colab's run_code gets.
function wsl(text) {
  return new Promise((done) => {
    const child = spawn('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-s'], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('close', (code) => done({ code: code ?? 1, out }));
    child.stdin.end(`export HOME=${home} PATH=${root}/bin:$PATH\n${text}`);
  });
}

const thunder = {
  instance: (key) => ({ name: key }),
  async sh(instance, script, { input = '' } = {}) {
    calls.push({ kind: 'thunder', script, input });
    const starts = stall !== undefined && script.includes('.agora/command.sh');
    if (starts && stall === 'before') return new Promise(() => undefined);
    const result = await wsl(`${input}${script}\n`);
    if (starts) return new Promise(() => undefined);
    return { code: result.code, stdout: result.out, stderr: '' };
  },
  ensureDrive: async () => ({ state: 'fuse', path: `${root}/content/drive/MyDrive`, remote: 'gdrive:' }),
  secrets: () => [],
  jobsOn() {},
};
const colab = {
  async sh(name, script) {
    // As Colab Playground answers for a runtime the colab command line started.
    if (name === 'cli-rt') throw Object.assign(new Error('cli-rt has no session name this app can reach it by'), { code: 'COLAB_REFUSED', status: 409, details: { code: 'unnamed_runtime' } });
    calls.push({ kind: 'colab', script });
    return wsl(script);
  },
};
let cliDown = 0;
const colabCli = {
  async sh(name, script) {
    if (cliDown > 0) {
      cliDown -= 1;
      return { code: 255, out: 'SSLError: EOF occurred in violation of protocol' };
    }
    calls.push({ kind: 'cli', name, script });
    return wsl(script);
  },
};

const records = [];
let cleanOver = 1;
let failRecord = false;
let session = 'ses_exec';
// Where the code is fetched from: the machine's view of the repository, or (Colab: archived here) this computer's.
let url;
const code = {
  async resolveRun(args) {
    const commit = args.commit ?? commits.two;
    return { source: 'core', url: url ?? `file://${toWsl(repo)}`, commit, chosen_by: args.commit ? 'commit' : 'ref', cache: `core/${commit.slice(0, 12)}`, clean_over_gb: cleanOver };
  },
  async record(by, entry) {
    if (failRecord) throw Object.assign(new Error('ledger is down'), { code: 'LEDGER_DOWN' });
    records.push({ by, entry });
    return { recorded: `ver_${records.length}` };
  },
};
const github = { state: () => ({ state: 'ok' }), value: () => TOKEN, gitEnv: () => ({}) };
const callCore = async (token, tool, args) => ({ ok: true, result: { session_id: session, label: 'tester', window: 'claude-test', conversation_id: null, asked: { tool, args } } });

let exec;
let options;
// The start of a job whose answer never comes: after the machine did it, or before.
let stall;
let dropReceipt = 0;
const call = (target, op, args) => exec.handle('t', 'compute_exec', { target, op, args });
const local = (path) => join(machine, ...path.slice(root.length).split('/').filter(Boolean));

before(() => {
  if (!wslOk) return;
  mkdirSync(join(machine, 'bin'), { recursive: true });
  mkdirSync(drive, { recursive: true });
  // Drive's own side, as rclone on a Thunder instance would list it.
  writeFileSync(join(machine, 'bin', 'rclone'), `#!/usr/bin/env bash
D=${root}/content/drive/MyDrive
case "$1" in
  rc) echo '{"diskCache":{"uploadsInProgress":0,"uploadsQueued":0}}' ;;
  lsjson) P="\${@: -1}"; python3 -c 'import hashlib,json,os,sys,datetime
r=sys.argv[1]
out=[]
for d,_,fs in os.walk(r):
    for f in fs:
        p=os.path.join(d,f); st=os.stat(p)
        out.append({"Path":os.path.relpath(p,r),"Size":st.st_size,"ModTime":datetime.datetime.fromtimestamp(st.st_mtime,datetime.timezone.utc).isoformat(),"Hashes":{"sha256":hashlib.sha256(open(p,"rb").read()).hexdigest()}})
print(json.dumps(out))' "$D/\${P#*:}" ;;
  cat) P="\${2#*:}"; cat "$D/$P" ;;
esac
`.replaceAll('\r', ''));
  execFileSync('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', `chmod +x ${root}/bin/rclone; mkdir -p ${home}; printf '[safe]\\n\\tdirectory = *\\n' > ${home}/.gitconfig`]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const commit = (file, text) => {
    writeFileSync(join(repo, file), text);
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', text);
    return git('rev-parse', 'HEAD');
  };
  commits.one = commit('one.txt', 'one');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'run.sh'), 'echo "ran at $(git rev-parse HEAD)"\n');
  commits.two = commit('two.txt', 'two');
  // A repository whose own attributes would rewrite files on archive or add, and a script.
  writeFileSync(join(repo, '.gitattributes'), '* text=auto\n*.txt text eol=crlf\nlogo.bin -text\n');
  writeFileSync(join(repo, 'unix.txt'), 'a\nb\n');
  writeFileSync(join(repo, 'dos.sh'), 'echo dos\r\n');
  writeFileSync(join(repo, 'logo.bin'), Buffer.from([0, 13, 10, 255]));
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'attributes'], { cwd: repo });
  commits.three = git('rev-parse', 'HEAD');
  options = {
    dataDir: join(base, 'data'),
    callCore,
    thunder,
    colab,
    colabCli,
    code,
    github,
    root,
    tickMs: 3600_000,
    retryMs: 10,
    // Drive as this computer sees it: the folder the machine mounts.
    putFile: async (file, drivePath) => {
      mkdirSync(dirname(join(drive, drivePath)), { recursive: true });
      copyFileSync(file, join(drive, drivePath));
      return { code: 0, stderr: '' };
    },
    listFiles: async (path) => {
      const at = join(drive, path);
      if (!existsSync(at)) return { entries: [] };
      const entries = readdirSync(at, { recursive: true }).map((name) => ({ name, info: statSync(join(at, name)) })).filter(({ info }) => info.isFile())
        .map(({ name, info }) => ({ Path: name.replaceAll('\\', '/'), Size: info.size, ModTime: info.mtime.toISOString(), Hashes: { sha256: createHash('sha256').update(readFileSync(join(at, name))).digest('hex') } }));
      if (dropReceipt > 0) {
        dropReceipt -= 1;
        return { entries };
      }
      return { entries, ...(existsSync(join(at, 'RECEIPT.json')) ? { receipt: readFileSync(join(at, 'RECEIPT.json'), 'utf8') } : {}) };
    },
  };
  exec = startExec(options);
});

after(async () => {
  await exec?.stop();
  if (wslOk) spawnSync('wsl', ['-d', 'Ubuntu', '-e', 'rm', '-rf', home]);
  rmSync(base, { recursive: true, force: true });
});

async function until(run_target, run_id, state = 'running') {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const answer = await call(run_target, 'poll', { run_id });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    if (answer.result.state !== state) return answer.result;
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error(`${run_id} stayed ${state}`);
}

test('targets and Drive folders are read as written', () => {
  assert.deepEqual(parseTarget('colab:rt-par-1'), { kind: 'colab', name: 'rt-par-1' });
  assert.deepEqual(parseTarget('thunder:agora-a100'), { kind: 'thunder', name: 'agora-a100' });
  assert.throws(() => parseTarget('aws:x'), /colab:<runtime>/);
  assert.equal(remoteOf('gdrive:', 'WORK_DRIVE/40_RUNS/x'), 'gdrive:WORK_DRIVE/40_RUNS/x');
  assert.equal(remoteOf('gdrive:work', 'a/b'), 'gdrive:work/a/b');
});

test('compute_exec is one gateway tool whose description stays short', () => {
  const tool = TOOLS.find((entry) => entry.name === 'compute_exec');
  assert.ok(tool);
  assert.equal(tool.gateway, true);
  assert.ok(tool.description.length < 1000, `description is ${tool.description.length} bytes`);
});

test('without yes nothing runs and nothing is recorded', { skip }, async () => {
  const before = calls.length;
  const answer = await call('thunder:box', 'exec', { command: 'touch /should-not-exist', scope: 'paper-x' });
  assert.equal(answer.ok, true);
  assert.ok(answer.result.preview);
  assert.equal(calls.length, before);
  assert.equal(records.length, 0);
});

test('Thunder fetches the exact commit with the token only on stdin, records the run, hides the token', { skip }, async () => {
  const answer = await call('thunder:box', 'exec', { command: `bash src/run.sh; echo ${TOKEN}`, scope: 'paper-x', yes: true });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const result = answer.result;
  assert.equal(result.exit, 0);
  assert.equal(result.code.commit, commits.two);
  assert.equal(result.code.checkout, 'fetched');
  assert.equal(result.code.dir, `${root}/content/envs/code/core/${commits.two.slice(0, 12)}`);
  assert.match(result.output, new RegExp(`ran at ${commits.two}`));
  assert.ok(!JSON.stringify(answer).includes(TOKEN), 'the token never comes back');
  assert.match(result.output, /\*\*\*/);
  const fetch = calls.find((entry) => entry.kind === 'thunder' && entry.script.includes('CODE=FETCHED'));
  assert.ok(fetch.input.includes(TOKEN), 'the token goes over stdin');
  assert.ok(!fetch.script.includes(TOKEN), 'never in the script itself');
  assert.equal(records.at(-1).entry.kind, 'run');
  assert.equal(records.at(-1).entry.run_id, result.run_id);
  assert.equal(records.at(-1).entry.commit, commits.two);
  assert.equal(records.at(-1).entry.target, 'thunder:box');
  assert.deepEqual(result.recorded, { id: `ver_${records.length}` });
  // The same commit again is reused, verified, not fetched.
  const again = await call('thunder:box', 'exec', { command: 'git rev-parse HEAD', scope: 'paper-x', yes: true });
  assert.equal(again.result.code.checkout, 'reused');
  assert.equal(again.result.output.trim(), commits.two);
});

test('Colab gets no token: the commit arrives as an archive through Drive and HEAD is that commit', { skip }, async () => {
  const before = calls.length;
  url = repo;
  const answer = await call('colab:rt', 'exec', { command: 'git rev-parse HEAD; git status --porcelain | wc -l; cat one.txt', scope: 'paper-x', commit: commits.one, yes: true });
  url = undefined;
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const [head, dirty, one] = answer.result.output.trim().split('\n');
  assert.equal(head, commits.one);
  assert.equal(dirty, '0', 'the checkout is clean at that commit');
  assert.equal(one, 'one');
  assert.ok(existsSync(join(drive, '.agora', 'code', 'core', `${commits.one.slice(0, 12)}.tar.gz`)));
  assert.ok(calls.slice(before).every((entry) => !entry.script.includes(TOKEN)), 'no token reaches Colab');
  // Files whose attributes would change them still arrive as committed.
  url = repo;
  const third = await call('colab:rt', 'exec', { command: 'git rev-parse HEAD; git ls-tree -r HEAD | git hash-object --stdin >/dev/null && echo tree-ok; bash src/run.sh', scope: 'paper-x', commit: commits.three, yes: true });
  url = undefined;
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.equal(third.result.code.commit, commits.three);
  assert.match(third.result.output, new RegExp(`ran at ${commits.three}`));
});

test('a job writes results to Drive, is checked there, and a small work folder is kept', { skip }, async () => {
  cleanOver = 1;
  url = repo;
  const started = await call('colab:rt', 'job', { command: 'sleep 1; mkdir -p "$RESULTS_DIR"; echo result > "$RESULTS_DIR/out.txt"; echo logged', scope: 'paper-x', results: 'WORK_DRIVE/40_RUNS/t1', yes: true });
  assert.equal(started.ok, true, JSON.stringify(started));
  url = undefined;
  const done = await until('colab:rt', started.result.run_id);
  assert.equal(done.state, 'done');
  assert.equal(done.exit, 0);
  assert.equal(done.check.verified, true);
  assert.equal(done.check.checked_by, 'drive');
  assert.ok(done.check.files >= 2, 'out.txt and the copied run.log');
  assert.equal(done.cleanup.removed, false);
  assert.match(done.cleanup.why, /kept below 1 GB/);
  assert.equal(done.check.new_files, 1, 'out.txt; the copied run.log is not evidence');
  assert.ok(existsSync(local(started.result.run_dir)), 'the work folder stays');
  assert.equal(readFileSync(join(drive, 'WORK_DRIVE', '40_RUNS', 't1', 'run.log'), 'utf8').trim(), 'logged');
});

test('a large work folder stays until a session decides: shown first, checked on Drive anew, recorded under its name', { skip }, async () => {
  cleanOver = 0;
  const started = await call('thunder:box', 'job', { command: 'mkdir -p "$RESULTS_DIR"; head -c 2048 /dev/urandom > "$RESULTS_DIR/r.bin"; cd "$RESULTS_DIR" && python3 -c "import hashlib,json; json.dump({\'files\': {\'r.bin\': hashlib.sha256(open(\'r.bin\',\'rb\').read()).hexdigest()}}, open(\'RECEIPT.json\',\'w\'))"', scope: 'paper-x', results: 'WORK_DRIVE/40_RUNS/t2', yes: true });
  assert.equal(started.ok, true, JSON.stringify(started));
  const done = await until('thunder:box', started.result.run_id);
  assert.equal(done.check.verified, true, JSON.stringify(done));
  assert.equal(done.check.checked_by, 'drive');
  assert.match(done.check.receipt, /^ok \(1 of 1 confirmed by Drive's sha256\)/);
  assert.equal(done.cleanup.removed, false);
  assert.match(done.cleanup.why, /still there: .*compute_exec clean/);
  const asked = { run_id: started.result.run_id };
  writeFileSync(join(local(started.result.run_dir), 'only here.tmp'), 'x'.repeat(5000));
  const { preview } = (await call('thunder:box', 'clean', asked)).result;
  assert.deepEqual([preview.would_remove.map((one) => one.path), preview.not_in_results.files, preview.not_in_results.largest], [[started.result.run_dir], 1, ['only here.tmp (0 MB)']]);
  assert.ok(existsSync(local(started.result.run_dir)), 'a preview removes nothing');
  assert.equal((await call('colab:rt', 'clean', { ...asked, yes: true })).error.code, 'INVALID_ARGUMENT');
  // Gone from Drive meanwhile: the copy on the machine is the last one.
  const there = join(drive, 'WORK_DRIVE', '40_RUNS', 't2');
  renameSync(there, `${there}-away`);
  assert.equal((await call('thunder:box', 'clean', { ...asked, yes: true })).error.code, 'NOT_VERIFIED');
  assert.ok(existsSync(local(started.result.run_dir)));
  renameSync(`${there}-away`, there);
  const gone = await call('thunder:box', 'clean', { ...asked, yes: true });
  assert.equal(gone.result?.removed, true, JSON.stringify(gone));
  assert.ok(!existsSync(local(started.result.run_dir)));
  assert.match((await call('thunder:box', 'clean', asked)).result.why, /nothing of it is there/);
  const removal = records.at(-1).entry;
  assert.equal(removal.kind, 'remove');
  assert.equal(removal.run_id, started.result.run_id);
  assert.match(removal.note, /results checked at WORK_DRIVE\/40_RUNS\/t2/);
  cleanOver = 1;
});

test('a receipt that lists its files under artifacts, by name, beside other records, is read', { skip }, async () => {
  cleanOver = 0;
  const started = await call('thunder:box', 'job', { command: 'mkdir -p "$RESULTS_DIR/sub"; cd "$RESULTS_DIR" && echo x > sub/a.txt && python3 -c "import hashlib,json; s=hashlib.sha256(open(\'sub/a.txt\',\'rb\').read()).hexdigest(); json.dump({\'identity\': {\'run\': 1}, \'dependencies\': [{\'name\': \'in.csv\', \'sha256\': \'0\' * 64}], \'artifacts\': [{\'name\': \'sub/a.txt\', \'bytes\': 2, \'sha256\': s}]}, open(\'RECEIPT.json\', \'w\'))"', scope: 'paper-x', results: 'WORK_DRIVE/40_RUNS/t-art', yes: true });
  assert.equal(started.ok, true, JSON.stringify(started));
  const done = await until('thunder:box', started.result.run_id);
  assert.match(done.check.receipt, /^ok \(1 of 1 confirmed by Drive's sha256\)/, JSON.stringify(done.check));
  assert.equal(done.check.verified, true);
});

test('a receipt that does not match keeps everything', { skip }, async () => {
  cleanOver = 0;
  const started = await call('thunder:box', 'job', { command: `mkdir -p "$RESULTS_DIR"; echo x > "$RESULTS_DIR/a.txt"; echo '{"files": {"a.txt": "${'0'.repeat(64)}"}}' > "$RESULTS_DIR/RECEIPT.json"`, scope: 'paper-x', results: 'WORK_DRIVE/40_RUNS/t3', yes: true });
  const done = await until('thunder:box', started.result.run_id);
  assert.equal(done.check.verified, false);
  assert.match(done.check.receipt, /^bad \(0 of 1/);
  assert.equal(done.cleanup.removed, false);
  assert.equal((await call('thunder:box', 'clean', { run_id: started.result.run_id, yes: true })).error.code, 'NOT_VERIFIED');
  assert.ok(existsSync(local(started.result.run_dir)));
  cleanOver = 1;
});

test('stop ends a running job, which is then followed to its end', { skip }, async () => {
  const started = await call('colab:rt', 'job', { command: 'sleep 120', yes: true });
  assert.equal(started.ok, true, JSON.stringify(started));
  const preview = await call('colab:rt', 'stop', { run_id: started.result.run_id });
  assert.ok(preview.result.preview);
  const stopping = await call('colab:rt', 'stop', { run_id: started.result.run_id, yes: true });
  assert.equal(stopping.ok, true);
  const done = await until('colab:rt', started.result.run_id);
  assert.equal(done.state, 'stopped');
  assert.match(done.cleanup.why, /no results were named/);
});

test('review fixes: no unrecorded run, own copy of a changed checkout, receipts stay inside, runs stay their owner\'s', { skip }, async () => {
  // A run that cannot be recorded does not start.
  failRecord = true;
  const before = calls.length;
  const refused = await call('thunder:box', 'exec', { command: 'touch /tmp/should-not-run', scope: 'paper-x', yes: true });
  failRecord = false;
  assert.equal(refused.error.code, 'RECORD_FAILED');
  assert.ok(!calls.slice(before).some((entry) => entry.script.includes('should-not-run')));
  // A run that changed the shared checkout leaves it; the next run gets its own copy.
  const dirty = await call('thunder:box', 'exec', { command: 'echo changed >> two.txt', scope: 'paper-x', yes: true });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  const next = await call('thunder:box', 'exec', { command: 'git status --porcelain | wc -l; cat two.txt', scope: 'paper-x', yes: true });
  assert.equal(next.result.code.dir, `${root}/content/envs/code/core/${commits.two.slice(0, 12)}.${next.result.run_id}`);
  assert.match(next.result.code.checkout, /own copy/);
  assert.equal(next.result.output.trim(), '0\ntwo');
  // Receipts naming files outside the results, and results that are only old files, verify nothing.
  mkdirSync(join(drive, 'WORK_DRIVE', 'old'), { recursive: true });
  writeFileSync(join(drive, 'WORK_DRIVE', 'old', 'x.txt'), 'old');
  const old = Date.now() / 1000 - 86400;
  execFileSync('wsl', ['-d', 'Ubuntu', '-e', 'touch', '-d', '@' + Math.round(old), `${root}/content/drive/MyDrive/WORK_DRIVE/old/x.txt`]);
  const stale = await call('thunder:box', 'exec', { command: 'true', results: 'WORK_DRIVE/old', yes: true });
  assert.equal(stale.result.check.verified, false);
  assert.equal(stale.result.check.new_files, 0);
  const sneaky = await call('thunder:box', 'exec', { command: `mkdir -p "$RESULTS_DIR"; echo y > "$RESULTS_DIR/y.txt"; echo '{"files": {"../../../../etc/hostname": "${'a'.repeat(64)}"}}' > "$RESULTS_DIR/RECEIPT.json"`, results: 'WORK_DRIVE/sneaky', yes: true });
  assert.equal(sneaky.result.check.verified, false);
  assert.match(sneaky.result.check.receipt, /^bad/);
  assert.equal((await call('thunder:box', 'exec', { command: 'true', results: '.', yes: true })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await call('thunder:box', 'exec', { command: 'true', results: 'a/../..', yes: true })).error.code, 'INVALID_ARGUMENT');
  // Another session neither sees nor stops a job.
  const mine = await call('colab:rt', 'job', { command: 'sleep 30', yes: true });
  session = 'ses_other';
  assert.equal((await call('colab:rt', 'poll', { run_id: mine.result.run_id })).error.code, 'UNKNOWN_RUN');
  assert.equal((await call('colab:rt', 'stop', { run_id: mine.result.run_id, yes: true })).error.code, 'UNKNOWN_RUN');
  session = 'ses_exec';
  await call('colab:rt', 'stop', { run_id: mine.result.run_id, yes: true });
  await until('colab:rt', mine.result.run_id);
});

test('exec with results is checked on Drive like a job', { skip }, async () => {
  const answer = await call('thunder:box', 'exec', { command: 'mkdir -p "$RESULTS_DIR"; echo r > "$RESULTS_DIR/r.txt"; echo done', scope: 'paper-x', results: 'WORK_DRIVE/exec-results', yes: true });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.result.exit, 0);
  assert.equal(answer.result.output.trim(), 'done');
  assert.equal(answer.result.check.verified, true);
  assert.equal(answer.result.check.checked_by, 'drive');
  assert.equal(answer.result.cleanup.removed, false);
});

test('upload and download move a file whole, checked by sha256, in chunks on Colab', { skip }, async () => {
  const file = join(base, 'blob.bin');
  writeFileSync(file, randomBytes(300_000));
  for (const target of ['colab:rt', 'thunder:box']) {
    const sent = await call(target, 'upload', { from: file, to: `${root}/content/work/up`, yes: true });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.equal(sent.result.uploaded, 1);
    const back = join(base, `back-${target.split(':')[0]}.bin`);
    const got = await call(target, 'download', { from: `${root}/content/work/up/blob.bin`, to: back, yes: true });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.deepEqual(readFileSync(back), readFileSync(file));
  }
  const tooBig = await call('colab:rt', 'upload', { from: 'relative/path' });
  assert.equal(tooBig.error.code, 'INVALID_ARGUMENT');
});

test('a runtime Playground cannot reach is worked through the colab command line, retrying only what may repeat', { skip }, async () => {
  const answer = await call('colab:cli-rt', 'exec', { command: 'echo via-cli', yes: true });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.result.output.trim(), 'via-cli');
  assert.equal(calls.at(-1).kind, 'cli');
  assert.equal(calls.at(-1).name, 'cli-rt');
  // A dropped connection on a step that may repeat (the Drive check) is tried again.
  cliDown = 1;
  const job = await call('colab:cli-rt', 'job', { command: 'mkdir -p "$RESULTS_DIR"; echo z > "$RESULTS_DIR/z.txt"', results: 'WORK_DRIVE/cli', yes: true });
  assert.equal(job.ok, true, JSON.stringify(job));
  const done = await until('colab:cli-rt', job.result.run_id);
  assert.equal(done.check.verified, true);
  // A command that may not repeat is not tried again: its failure is said.
  cliDown = 1;
  const once = await call('colab:cli-rt', 'exec', { command: 'echo once', yes: true });
  assert.equal(once.result.exit, null);
  assert.match(once.result.error, /shell ended before the command did/);
});

test('a receipt that is there and did not come is read again, and is never taken for none', { skip }, async () => {
  const command = 'mkdir -p "$RESULTS_DIR"; echo r > "$RESULTS_DIR/r.txt"; cd "$RESULTS_DIR" && python3 -c "import hashlib,json; json.dump({\'files\': {\'r.txt\': hashlib.sha256(open(\'r.txt\',\'rb\').read()).hexdigest()}}, open(\'RECEIPT.json\',\'w\'))"';
  dropReceipt = 2;
  const again = await call('colab:rt', 'exec', { command, results: 'WORK_DRIVE/receipt-1', yes: true });
  assert.equal(again.result.check.verified, true, JSON.stringify(again));
  assert.match(again.result.check.receipt, /^ok/);
  dropReceipt = 99;
  const never = await call('colab:rt', 'exec', { command, results: 'WORK_DRIVE/receipt-2', yes: true });
  dropReceipt = 0;
  assert.deepEqual([never.result.check.verified, never.result.check.receipt], [false, 'is there and could not be read']);
});

test('a file too large to bring here is not read through first', { skip }, async () => {
  await wsl(`truncate -s 3G ${root}/content/huge.bin`);
  const before = calls.length;
  const answer = await call('thunder:box', 'download', { from: `${root}/content/huge.bin`, to: join(base, 'huge.bin'), yes: true });
  await wsl(`rm -f ${root}/content/huge.bin`);
  assert.equal(answer.error.code, 'TOO_LARGE');
  assert.ok(!calls.slice(before).some((entry) => entry.script.includes('sha256sum')));
});

test('a job that was being started when the service stopped is asked for, not given up and not started again', { skip }, async () => {
  for (const when of ['after', 'before']) {
    const mark = `${root}/content/ran-${when}`;
    stall = when;
    void call('thunder:box', 'job', { command: `echo ran >> ${mark}; sleep 2`, name: `cut-${when}`, yes: true });
    const file = join(base, 'data', 'exec', 'jobs.json');
    const entry = () => JSON.parse(readFileSync(file, 'utf8')).find((one) => one.name === `cut-${when}`);
    const there = join(machine, 'content', `ran-${when}`);
    for (let n = 0; n < 60 && (entry()?.phase !== 'starting' || (when === 'after' && !existsSync(there))); n += 1) await new Promise((done) => setTimeout(done, 250));
    const { run_id } = entry();
    await exec.stop();
    stall = undefined;
    exec = startExec({ ...options, tickMs: 300, pollMs: 300 });
    const seen = await until('thunder:box', run_id);
    if (when === 'after') {
      assert.deepEqual([seen.state, seen.exit], ['done', 0], JSON.stringify(seen));
      assert.equal(readFileSync(there, 'utf8'), 'ran\n');
    } else {
      assert.equal(seen.state, 'failed', JSON.stringify(seen));
      assert.match(seen.error, /restarted before the job started/);
      assert.equal(existsSync(there), false);
    }
  }
});

test('unknown runs and ops are refused plainly', { skip }, async () => {
  assert.equal((await call('colab:rt', 'poll', { run_id: 'nope' })).error.code, 'UNKNOWN_RUN');
  assert.equal((await exec.handle('t', 'compute_exec', { target: 'colab:rt', op: 'rm' })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await exec.handle('t', 'compute_exec', { target: 'gcp:x', op: 'exec' })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await call('colab:rt', 'exec', { command: 'true', scope: '../x', yes: true })).error.code, 'INVALID_ARGUMENT');
});
