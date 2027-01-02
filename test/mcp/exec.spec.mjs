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
import { archiveScript, copyScript, fetchScript, listing, parseTarget, remoteOf, startExec } from '../../src/mcp/exec.mjs';
import { judgeSums } from '../../src/mcp/b2.mjs';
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
    // A checkout that takes its time, until the test lets it go on.
    if (held !== undefined && script.includes('CODE_HEAD=')) await held;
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
let cliGone = false;
const colabCli = {
  async sh(name, script) {
    if (cliGone) return { code: 255, out: `[colab] Session '${name}' not found.\n` };
    if (cliDown > 0) {
      cliDown -= 1;
      return { code: 255, out: 'SSLError: EOF occurred in violation of protocol' };
    }
    calls.push({ kind: 'cli', name, script });
    return wsl(script);
  },
};

// Backblaze B2 as compute_exec sees it: keys lent as lines of a remote, the bucket a folder.
const bucket = { on: false, lent: new Map(), asked: [], uploads: [] };
const b2 = {
  set: () => bucket.on,
  bucket: () => 'labdata',
  lend: async (asked) => {
    const id = `lent-${bucket.asked.length + 1}`;
    bucket.asked.push(asked);
    bucket.lent.set(id, asked);
    return { id, lines: [`[${asked.name}]`, 'type = b2', `account = ${id}`, `key = ${id}-secret`, ''] };
  },
  giveBack: async (id) => bucket.lent.delete(id),
  list: async (path) => {
    const at = join(machine, 'b2store', 'labdata', path);
    const items = !existsSync(at) ? [] : readdirSync(at, { recursive: true }).map((name) => ({ name, info: statSync(join(at, name)) })).filter(({ info }) => info.isFile())
      .map(({ name, info }) => ({ path: name.replaceAll('\\', '/'), dir: false, size: info.size, sha1: createHash('sha1').update(readFileSync(join(at, name))).digest('hex') }));
    return { path, count: items.length, items };
  },
  read: async (path) => readFileSync(join(machine, 'b2store', 'labdata', path), 'utf8'),
  verify: async (path, made) => (made === undefined || made.size === 0 ? { on_b2: `labdata/${path}`, files: 0, bytes: 0, verified: false, checked_by: 'b2', why: 'no list' } : judgeSums(`labdata/${path}`, made, (await b2.list(path)).items)),
  noteUpload: (one) => bucket.uploads.push(one),
};
// The way from the bucket to Drive (the supercomputer's upload server): a copy between two folders.
const relay = { on: false, capped: false, resent: undefined };
const hpcSide = {
  resentWith(fn) { relay.resent = fn; },
  fromB2: async (path) => {
    if (!relay.on) return undefined;
    if (relay.capped) return { code: 7, detail: 'googleapi: Error 403: User rate limit exceeded', resend: 'cp_test' };
    const from = join(machine, 'b2store', 'labdata', path);
    for (const name of readdirSync(from, { recursive: true })) {
      if (!statSync(join(from, name)).isFile()) continue;
      mkdirSync(dirname(join(drive, path, name)), { recursive: true });
      copyFileSync(join(from, name), join(drive, path, name));
    }
    return { code: 0, detail: '' };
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
// What the service says of its jobs (the same words it sends to their sessions).
const told = [];
const callCore = async (token, tool, args) => ({ ok: true, result: { session_id: session, label: 'tester', window: 'claude-test', conversation_id: null, asked: { tool, args } } });

let exec;
let options;
// The start of a job whose answer never comes: after the machine did it, or before.
let stall;
let held;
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
  # Backblaze B2 as a folder: a key of the run's own must be there, in its file.
  copy|copyto)
    [ "$4" = --config ] && grep -q '^key = lent-' "$5" || { echo "ERROR : no key for the bucket" >&2; exit 3; }
    [ ! -e ${root}/b2-refuses ] || { echo "ERROR : b2 refuses" >&2; exit 5; }
    T="${root}/b2store/\${3#AGORAB2:}"
    if [ "$1" = copy ]; then mkdir -p "$T" && tar -C "$2" --exclude='*.agora-secret' -cf - . | tar -C "$T" -xf -; else mkdir -p "\${T%/*}" && cp "$2" "$T"; fi
    echo "$1 \${3#AGORAB2:}" >> ${root}/b2-calls ;;
  # What a job reads from the bucket: rclone --config <file> copy B2IN:<bucket/path> <to>, with a key that may only read.
  --config)
    grep -q '^key = lent-' "$2" || { echo "ERROR : no key for the bucket" >&2; exit 3; }
    [ "$3" = copy ] || exit 2
    mkdir -p "$5" && cp -r "${root}/b2store/\${4#B2IN*:}/." "$5/" ;;
esac
`.replaceAll('\r', ''));
  execFileSync('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', `chmod +x ${root}/bin/rclone; ln -sf rclone ${root}/bin/agora-b2; mkdir -p ${home}; printf '[safe]\\n\\tdirectory = *\\n' > ${home}/.gitconfig`]);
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
    say: (line) => told.push({ body: String(line) }),
    callCore,
    thunder,
    colab,
    colabCli,
    hpc: hpcSide,
    b2,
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

test('a listing of Drive is read as it comes, however long, and one that is not whole is none', async () => {
  const says = (program, timeout = 20_000) => listing(process.execPath, ['-e', program], { windowsHide: true }, timeout);
  const line = (name) => `{"Path":"${name}","Name":"x","Size":5,"ModTime":"2027-01-01T00:00:00Z","Hashes":{"sha1":"${'a'.repeat(40)}"},"ID":"${'i'.repeat(200)}"}`;
  // More than 16 MB of it: that was the most a listing could hold.
  const many = await says(`process.stdout.write('[\\n'); let out = []; for (let at = 0; at < 60000; at += 1) out.push(${JSON.stringify(line('NAME'))}.replace('NAME', 'é/' + at)); process.stdout.write(out.join(',\\n') + '\\n]\\n');`);
  assert.deepEqual([many.entries?.length, many.entries?.[59999]], [60000, { Path: 'é/59999', Size: 5, ModTime: '2027-01-01T00:00:00Z', Hashes: { sha1: 'a'.repeat(40) } }], many.why);
  assert.deepEqual([(await says("console.log('[]')")).entries, (await says("console.log('[\\n]')")).entries, (await says(`console.log('[' + ${JSON.stringify(line('b'))} + ']')`)).entries.length], [[], [], 1]);
  const cut = await says(`console.log('[\\n' + ${JSON.stringify(line('b'))} + ',')`);
  assert.deepEqual([cut.entries, /cut short/.test(cut.why)], [undefined, true], 'what it leaves out would count as not there');
  assert.match((await says("console.log('[\\n{\"Path\":')")).why, /could not be read/);
  // Nothing at all, an entry outside a list, two lists one after the other: of a file that is gone by the second the first would still speak.
  for (const odd of ["''", JSON.stringify(line('b')), `'[' + ${JSON.stringify(line('b'))} + ']\\n[]'`, `'[\\n' + ${JSON.stringify(line('b'))} + '\\n[\\n]'`]) assert.equal((await says(`console.log(${odd})`)).entries, undefined, odd);
  const refused = await says(`console.log('[\\n' + ${JSON.stringify(line('b'))} + '\\n]'); console.error('rate limit'); process.exitCode = 5`);
  assert.deepEqual([refused.entries, refused.code, refused.why], [undefined, 5, 'rate limit']);
  assert.match((await says('setTimeout(() => {}, 60000)', 300)).why, /no whole answer/);
  assert.match((await listing(join(here, 'no-such-program'), [], {}, 5000)).why, /ENOENT/);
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
  // Small in bytes, and yet large: on a cluster it is the number of files that runs out first.
  assert.equal((await call('colab:rt', 'clean', { run_id: started.result.run_id })).result.removed, false);
  assert.equal((await wsl(`mkdir -p ${started.result.run_dir}/many && cd ${started.result.run_dir}/many && seq 1 5000 | xargs touch`)).code, 0);
  const many = (await call('colab:rt', 'clean', { run_id: started.result.run_id })).result.preview;
  assert.deepEqual(many.would_remove.map((one) => [one.path, one.files > 5000]), [[started.result.run_dir, true]]);
  assert.ok(existsSync(local(started.result.run_dir)), 'a preview removes nothing');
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

test('a receipt that names no files (a status, some figures) is nothing to compare: the results count as they are on Drive', { skip }, async () => {
  const started = await call('thunder:box', 'job', { command: `mkdir -p "$RESULTS_DIR"; echo x > "$RESULTS_DIR/a.txt"; echo '{"status": "PASS", "run": "t3s", "n_files": 1, "elapsed_s": 2.5, "note": "fine"}' > "$RESULTS_DIR/RECEIPT.json"`, scope: 'paper-x', results: 'WORK_DRIVE/40_RUNS/t3s', yes: true });
  const done = await until('thunder:box', started.result.run_id);
  assert.equal(done.check.receipt, 'names no files (nothing of it to compare)');
  assert.equal(done.check.verified, true, JSON.stringify(done.check));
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
  // A run that changed the shared checkout leaves it; the next runs share another one made beside it,
  // and do not each copy all of the code.
  const clean0 = await call('thunder:box', 'exec', { command: 'true', scope: 'paper-x', yes: true });
  assert.equal(clean0.result.code.wrote, undefined, 'a run that wrote nothing there is told nothing');
  const dirty = await call('thunder:box', 'exec', { command: 'echo changed >> two.txt; echo new > made.txt', scope: 'paper-x', yes: true });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  // The run is told what is in the shared checkout now that is not the commit's; nothing of it is removed.
  assert.match(dirty.result.code.wrote, /^2 file\(s\) that are not the commit's are in the shared checkout \S+ now \((?:two\.txt, made\.txt|made\.txt, two\.txt)\): this run wrote them, or one that ran beside it\. Move what matters to the results/);
  const second = await call('thunder:box', 'exec', { command: 'git status --porcelain | wc -l; cat two.txt', scope: 'paper-x', yes: true });
  const base = `${root}/content/envs/code/core/${commits.two.slice(0, 12)}`;
  assert.equal(second.result.code.dir, `${base}.s2`);
  assert.match(second.result.code.checkout, /^another shared checkout \(a run wrote into .*: its owner/);
  assert.equal(second.result.code.copy, undefined, 'a shared checkout stays');
  assert.equal(second.result.output.trim(), '0\ntwo');
  assert.equal((await call('thunder:box', 'exec', { command: 'true', scope: 'paper-x', yes: true })).result.code.dir, `${base}.s2`, 'and is used again');
  // Three shared ones at most: with all of them written into, a run gets a copy of its own.
  for (const dir of [`${base}.s2`, `${base}.s3`]) assert.equal((await call('thunder:box', 'exec', { command: 'echo changed >> two.txt; pwd', scope: 'paper-x', yes: true })).result.output.trim(), dir);
  const next = await call('thunder:box', 'exec', { command: 'git status --porcelain | wc -l; cat two.txt', scope: 'paper-x', yes: true });
  assert.equal(next.result.code.dir, `${base}.${next.result.run_id}`);
  assert.match(next.result.code.checkout, /own copy/);
  assert.equal(next.result.output.trim(), '0\ntwo');
  // Its own copy went with the run, as it was still the commit and nothing else: such copies do not pile up.
  assert.match(next.result.code.copy, /^removed/);
  assert.equal((await wsl(`ls -d ${next.result.code.dir} 2>/dev/null | wc -l`)).out.trim(), '0');
  // One the run wrote into stays, and is said.
  const wrote = await call('thunder:box', 'exec', { command: 'echo made > made-here.txt', scope: 'paper-x', yes: true });
  assert.match(wrote.result.code.copy, /^kept at .*: the run wrote or changed 1 file\(s\) in it/);
  assert.equal((await wsl(`cat ${wrote.result.code.dir}/made-here.txt`)).out.trim(), 'made');
  // No half-made unpack beside the checkouts, and their objects are packed.
  assert.equal((await wsl(`ls ${root}/content/envs/code/core | grep -c '\\.part\\.' || true`)).out.trim(), '0');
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
  // A runtime Colab took back: no session of that name any more. The job is not "running" for ever: after three
  // looks it is lost, and said so.
  const long = await call('colab:cli-rt', 'job', { command: 'sleep 300', name: 'outlives-its-runtime', yes: true });
  assert.equal(long.ok, true, JSON.stringify(long));
  cliGone = true;
  try {
    let seen;
    for (let n = 0; n < 200; n += 1) {
      seen = (await call('colab:cli-rt', 'poll', { run_id: long.result.run_id })).result;
      if (seen.state !== 'running') break;
      await new Promise((done) => setTimeout(done, 250));
    }
    assert.deepEqual([seen.state, seen.phase], ['lost', 'machine gone'], JSON.stringify(seen));
    assert.match(told.find((said) => said.body.includes(long.result.run_id))?.body ?? '', /cli-rt is gone \(Colab has no such runtime any more\)/);
  } finally {
    cliGone = false;
    await wsl('pkill -f "sleep 300" || true');
  }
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

test('a command whose work folder cannot be made says so and why, instead of ending with nothing', { skip }, async () => {
  // As where an account has no files left to make: nothing new can be written below the work folder.
  await wsl(`mkdir -p ${root}/content/work && mv ${root}/content/work ${root}/content/work.aside && : > ${root}/content/work`);
  try {
    const answer = await call('thunder:box', 'exec', { command: 'echo never', yes: true });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.result.exit, 122);
    assert.match(answer.result.error, /the command did not run: its work folder could not be made there \(.*Not a directory.*\)\. The disk or its number of files is at the limit/);
    assert.ok(!answer.result.output.includes('never'));
  } finally {
    await wsl(`rm -f ${root}/content/work && mv ${root}/content/work.aside ${root}/content/work`);
  }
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

test('a job that is still being prepared can be stopped: the step under way ends, and nothing starts', { skip }, async () => {
  const mark = `${root}/content/ran-withdrawn`;
  let go;
  held = new Promise((done) => { go = done; });
  const asked = call('thunder:box', 'job', { command: `echo ran >> ${mark}`, name: 'withdrawn-one', scope: 'paper-x', results: 'WORK_DRIVE/40_RUNS/withdrawn', yes: true });
  const file = join(base, 'data', 'exec', 'jobs.json');
  const entry = () => JSON.parse(readFileSync(file, 'utf8')).find((one) => one.name === 'withdrawn-one');
  try {
    for (let n = 0; n < 80 && entry()?.phase !== 'preparing code'; n += 1) await new Promise((done) => setTimeout(done, 250));
    const { run_id } = entry();
    // Shown first; then taken back at once, while the checkout still goes on.
    assert.match((await call('thunder:box', 'stop', { run_id })).result.preview.note, /withdraws the job: it is still preparing code/);
    const from = calls.length;
    const stopped = await call('thunder:box', 'stop', { run_id, yes: true });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.match(stopped.result.note, /withdrawn: the step under way \(preparing code\) ends first and nothing starts after it/);
    go();
    await asked;
    const seen = await until('thunder:box', run_id);
    assert.deepEqual([seen.state, seen.phase, seen.error], ['stopped', 'withdrawn', undefined], JSON.stringify(seen));
    assert.equal(existsSync(join(machine, 'content', 'ran-withdrawn')), false, 'it never ran');
    assert.ok(!calls.slice(from).some((one) => one.script.includes('.agora/command.sh')), 'and was never started');
  } finally {
    go();
    held = undefined;
  }
});

test('a preparation that never answers is given up: the job fails with what to do, and nothing starts late', { skip }, async () => {
  const mark = `${root}/content/ran-given-up`;
  let go;
  held = new Promise((done) => { go = done; });
  await exec.stop();
  exec = startExec({ ...options, tickMs: 300, pollMs: 300, prepareMs: 4000 });
  try {
    const asked = call('thunder:box', 'job', { command: `echo ran >> ${mark}`, name: 'given-up', scope: 'paper-x', results: 'WORK_DRIVE/40_RUNS/given-up', yes: true });
    const file = join(base, 'data', 'exec', 'jobs.json');
    const entry = () => JSON.parse(readFileSync(file, 'utf8')).find((one) => one.name === 'given-up');
    for (let n = 0; n < 80 && entry()?.state !== 'failed'; n += 1) await new Promise((done) => setTimeout(done, 250));
    const seen = entry();
    assert.deepEqual([seen.state, seen.phase, seen.preparing], ['failed', 'failed', undefined], JSON.stringify(seen));
    assert.match(seen.error, /PREPARE_TIMED_OUT: its code was not ready after \d+ minutes and the machine no longer answered: nothing was started; hand it in again/);
    const from = calls.length;
    // The step answers after all: the job stays as it was told, and is not started.
    go();
    await asked;
    await new Promise((done) => setTimeout(done, 1500));
    assert.deepEqual([entry().state, entry().error], [seen.state, seen.error]);
    assert.equal(existsSync(join(machine, 'content', 'ran-given-up')), false, 'it never ran');
    assert.ok(!calls.slice(from).some((one) => one.script.includes('.agora/command.sh')), 'and was never started');
  } finally {
    go();
    held = undefined;
    await exec.stop();
    exec = startExec({ ...options, tickMs: 300, pollMs: 300 });
  }
});

test('runs whose record was lost are followed again from what is handed over', { skip }, async () => {
  const file = join(base, 'data', 'exec', 'jobs.json');
  const adopt = join(base, 'data', 'exec', 'adopt.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const job = await call('thunder:box', 'job', { command: 'sleep 3; echo over', name: 'lost-one', yes: true });
  assert.equal(job.ok, true, JSON.stringify(job));
  const { run_id } = job.result;
  await exec.stop();
  const mine = read().find((one) => one.run_id === run_id);
  const { target, name, run_dir, owner, started_at } = mine;
  const others = read().filter((one) => one.run_id !== run_id);
  writeFileSync(file, JSON.stringify(others));
  writeFileSync(adopt, JSON.stringify([{ run_id, target, name, state: 'running', phase: 'running', started_at, run_dir, owner, next_at: 0 }, others[0]]));
  exec = startExec({ ...options, tickMs: 300, pollMs: 300 });
  const seen = await until('thunder:box', run_id);
  assert.deepEqual([seen.state, seen.exit], ['done', 0], JSON.stringify(seen));
  assert.deepEqual([read().filter((one) => one.run_id === others[0].run_id).length, existsSync(adopt)], [1, false], 'one that is known is not taken twice');
});

test('a job withdrawn just before the service stopped is not started by the next service', { skip }, async () => {
  const mark = `${root}/content/ran-withdrawn-2`;
  let go;
  held = new Promise((done) => { go = done; });
  void call('thunder:box', 'job', { command: `echo ran >> ${mark}`, name: 'withdrawn-two', scope: 'paper-x', results: 'WORK_DRIVE/40_RUNS/withdrawn-2', yes: true });
  const file = join(base, 'data', 'exec', 'jobs.json');
  const entry = () => JSON.parse(readFileSync(file, 'utf8')).find((one) => one.name === 'withdrawn-two');
  try {
    for (let n = 0; n < 80 && entry()?.phase !== 'preparing code'; n += 1) await new Promise((done) => setTimeout(done, 250));
    const { run_id } = entry();
    assert.equal((await call('thunder:box', 'stop', { run_id, yes: true })).ok, true);
    assert.ok(entry().withdrawn, 'written down at once');
    await exec.stop();
    go();
    held = undefined;
    const from = calls.length;
    exec = startExec({ ...options, tickMs: 300, pollMs: 300 });
    const seen = await until('thunder:box', run_id);
    assert.deepEqual([seen.state, seen.phase, seen.error], ['stopped', 'withdrawn', undefined], JSON.stringify(seen));
    await new Promise((done) => setTimeout(done, 1500));
    assert.ok(!calls.slice(from).some((one) => one.script.includes('.agora/command.sh')), 'never started');
    assert.equal(existsSync(join(machine, 'content', 'ran-withdrawn-2')), false);
  } finally {
    go();
    held = undefined;
  }
});

test('a folder at the place of a checkout that is no checkout of the commit is left as it is', { skip }, async () => {
  const dir = `${root}/content/envs/code/core/not-a-checkout`;
  const commit = 'a'.repeat(40);
  const ways = [
    fetchScript({ dir, url: 'https://example.invalid/none.git', commit }),
    archiveScript({ dir, archive: `${root}/none.tar`, archiveSha: '0'.repeat(64), commit, commitObject: 'x' }),
    copyScript({ dir, from: `${root}/content/envs/code/core/none`, commit }),
  ];
  for (const script of ways) {
    await wsl(`mkdir -p ${dir}/kept && echo theirs > ${dir}/kept/theirs.txt`);
    const got = await wsl(script);
    assert.equal(got.code, 3, got.out);
    assert.match(got.out, /CODE=DIRTY/);
    assert.equal((await wsl(`cat ${dir}/kept/theirs.txt`)).out.trim(), 'theirs', 'nothing of it was removed');
  }
  await wsl(`rm -rf ${dir}`);
});

test('a key a command printed is cut out of what is shown, also where the end of the log begins in the middle of one', { skip }, async () => {
  // 31 characters, as a B2 application key; the end that is fetched begins 15 characters into the first.
  const first = 'K004abcdefghijklmnopqrstuvwxyzA';
  const second = 'K004ABCDEFGHIJKLMNOPQRSTUVWXYZa';
  const got = await call('thunder:box', 'exec', { command: `printf '${first}'; head -c 6012 /dev/zero | tr '\\0' x; printf ' ${second} end'`, yes: true });
  assert.equal(got.ok, true, JSON.stringify(got).slice(0, 300));
  const shown = got.result.output;
  assert.ok(shown.endsWith(' *** end'), shown.slice(-40));
  assert.ok(!shown.includes('ABCDEFGHIJ') && !shown.includes('uvwxyzA') && !shown.includes('pqrst'), shown.slice(0, 80));
  assert.ok(shown.length <= 6000 && shown.length > 5900, String(shown.length));
  // A short answer is shown whole.
  assert.equal((await call('thunder:box', 'exec', { command: 'echo short', yes: true })).result.output.trim(), 'short');
});

test('a check that failed on its receipt alone is made again from the bucket, by the list of SHA-1 the run left there', { skip }, async () => {
  const was = bucket.on;
  bucket.on = true;
  try {
    const started = await call('thunder:box', 'job', { command: 'mkdir -p "$RESULTS_DIR"; echo y > "$RESULTS_DIR/y.txt"', name: 'rejudged', results: 'WORK_DRIVE/40_RUNS/b2-again', scope: 'core', yes: true });
    const done = await until('thunder:box', started.result.run_id);
    assert.equal(done.check.verified, true, JSON.stringify(done.check));
    // As a service before left it: every file in the bucket by SHA-1, and a receipt of five keys read as five missing files.
    await exec.stop();
    const file = join(base, 'data', 'exec', 'jobs.json');
    const all = JSON.parse(readFileSync(file, 'utf8'));
    const entry = all.find((one) => one.run_id === started.result.run_id);
    const bad = 'bad (0 of 5 files it names are in the bucket)';
    Object.assign(entry, { phase: 'done', b2: { ...entry.b2, verified: false }, check: { ...entry.check, verified: false, receipt: bad, why: `the receipt of the run does not hold: ${bad}` } });
    writeFileSync(file, JSON.stringify(all));
    exec = startExec({ ...options, tickMs: 300, pollMs: 300 });
    let again;
    for (let attempt = 0; attempt < 60 && again?.check?.verified !== true; attempt += 1) {
      await new Promise((done) => setTimeout(done, 500));
      again = (await call('thunder:box', 'poll', { run_id: started.result.run_id })).result;
    }
    assert.deepEqual([again.check.verified, again.check.where, again.phase, again.check.why], [true, 'b2', 'verified', undefined], JSON.stringify(again));
    assert.match(again.check.judged, /^judged again from the bucket/);
    assert.match(told.findLast((said) => said.body.includes(started.result.run_id)).body, /its results are on B2 at labdata\/WORK_DRIVE\/40_RUNS\/b2-again \(\d+ files, checked by SHA-1; judged again from the bucket/);
    // With a file gone from the bucket it is not: one look, and the record stays as it was.
    await exec.stop();
    const next = JSON.parse(readFileSync(file, 'utf8'));
    const other = next.find((one) => one.run_id === started.result.run_id);
    delete other.rejudged_at;
    Object.assign(other, { phase: 'done', b2: { ...other.b2, verified: false }, check: { ...other.check, verified: false, receipt: bad, why: `the receipt of the run does not hold: ${bad}` } });
    writeFileSync(file, JSON.stringify(next));
    rmSync(join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '40_RUNS', 'b2-again', 'y.txt'));
    exec = startExec({ ...options, tickMs: 300, pollMs: 300 });
    await new Promise((done) => setTimeout(done, 2500));
    const still = (await call('thunder:box', 'poll', { run_id: started.result.run_id })).result;
    assert.equal(still.check.verified, false, JSON.stringify(still.check));
  } finally {
    bucket.on = was;
  }
});

test('unknown runs and ops are refused plainly', { skip }, async () => {
  assert.equal((await call('colab:rt', 'poll', { run_id: 'nope' })).error.code, 'UNKNOWN_RUN');
  assert.equal((await exec.handle('t', 'compute_exec', { target: 'colab:rt', op: 'rm' })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await exec.handle('t', 'compute_exec', { target: 'gcp:x', op: 'exec' })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await call('colab:rt', 'exec', { command: 'true', scope: '../x', yes: true })).error.code, 'INVALID_ARGUMENT');
});

test('with B2 set up, a job writes beside itself, the results go to the bucket while it runs and when it ends, checked by SHA-1, with keys of its own that are taken back', { skip }, async () => {
  bucket.on = true;
  cleanOver = 1;
  process.env.ACM_B2_SYNC_SEC = '1';
  try {
    const asked = { command: 'mkdir -p "$RESULTS_DIR/sub"; echo first > "$RESULTS_DIR/a.txt"; sleep 4; head -c 4096 /dev/urandom > "$RESULTS_DIR/sub/r.bin"; echo logged', name: 'to-b2', results: 'WORK_DRIVE/40_RUNS/b2-1' };
    const shown = await call('thunder:box', 'job', asked);
    assert.match(shown.result.preview.results, /^B2 labdata\/WORK_DRIVE\/40_RUNS\/b2-1, .*not to Drive/);
    const started = await call('thunder:box', 'job', { ...asked, yes: true });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.match(started.result.results, /\/results$/, 'beside the job, not in the mounted Drive');
    // While it runs: what is written already reaches the bucket.
    const early = join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '40_RUNS', 'b2-1', 'a.txt');
    for (let n = 0; n < 30 && !existsSync(early); n += 1) await new Promise((done) => setTimeout(done, 250));
    assert.ok(existsSync(early), 'sent while the job runs');
    const done = await until('thunder:box', started.result.run_id);
    assert.deepEqual([done.state, done.check.where, done.check.verified, done.check.by_sha1], ['done', 'b2', true, 3], JSON.stringify(done.check));
    assert.equal(done.check.on_b2, 'labdata/WORK_DRIVE/40_RUNS/b2-1');
    assert.equal(done.check.drive, undefined);
    assert.ok(!existsSync(join(drive, 'WORK_DRIVE', '40_RUNS', 'b2-1')), 'not on Drive: it is not important');
    // The list of SHA-1 lies beside the results; the keys were for that folder only and are gone.
    assert.ok(existsSync(join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '40_RUNS', 'b2-1', `.agora-manifest-${started.result.run_id}.sha1`)));
    assert.deepEqual(bucket.asked.slice(-2).map((one) => [one.prefix, one.name, one.hours]), [['WORK_DRIVE/40_RUNS/b2-1', 'AGORAB2', 168], ['WORK_DRIVE/40_RUNS/b2-1', 'AGORAB2', 48]]);
    assert.equal(bucket.lent.size, 0, 'both keys taken back');
    assert.equal(spawnSync('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', `ls ${started.result.run_dir}/.agora/b2.conf ${started.result.run_dir}/.agora/b2-end.conf 2>/dev/null | wc -l`], { encoding: 'utf8' }).stdout.trim(), '0', 'no key file stays on the machine');
    assert.deepEqual([bucket.uploads.at(-1).state, bucket.uploads.at(-1).files, bucket.uploads.at(-1).path], ['verified', 3, 'WORK_DRIVE/40_RUNS/b2-1']);
    assert.ok(!JSON.stringify(done).includes('-secret'));
  } finally {
    bucket.on = false;
    delete process.env.ACM_B2_SYNC_SEC;
  }
});

test('a job reads folders of the bucket with keys of its own that may only read, and they go when it ends; the supercomputer is shown its own way', { skip }, async () => {
  bucket.on = true;
  try {
    const raw = join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '10_RAW');
    mkdirSync(join(raw, 'set-a'), { recursive: true });
    mkdirSync(join(raw, 'set-b'), { recursive: true });
    writeFileSync(join(raw, 'set-a', 'in.csv'), '1,2\n');
    writeFileSync(join(raw, 'set-b', 'b.txt'), 'bee\n');
    const asked = { command: 'b2_in copy "$B2_IN" in-a && "$B2_RCLONE" --config "$B2_CONF" copy "$B2_IN_2" in-b && cat in-a/in.csv in-b/b.txt', name: 'reads-b2', b2_in: ['MyDrive/WORK_DRIVE/10_RAW/set-a', 'WORK_DRIVE/10_RAW/set-b'] };
    const shown = await call('thunder:box', 'job', asked);
    assert.deepEqual(shown.result.preview.b2_in, { B2_IN: 'labdata/WORK_DRIVE/10_RAW/set-a', B2_IN_2: 'labdata/WORK_DRIVE/10_RAW/set-b' }, JSON.stringify(shown));
    assert.match(shown.result.preview.b2_in_note, /read only, by rclone with a key of the run's own/);
    const before = bucket.asked.length;
    const started = await call('thunder:box', 'job', { ...asked, yes: true });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.result.b2_in.B2_IN, 'labdata/WORK_DRIVE/10_RAW/set-a');
    const done = await until('thunder:box', started.result.run_id);
    assert.deepEqual([done.state, done.exit], ['done', 0], JSON.stringify(done));
    assert.match(done.log_tail, /1,2\nbee/);
    // A key for each folder, for reading only; gone as soon as the run has ended, with their file.
    assert.deepEqual(bucket.asked.slice(before).map((one) => [one.prefix, one.name, one.readOnly, one.hours]), [['WORK_DRIVE/10_RAW/set-a', 'B2IN', true, 168], ['WORK_DRIVE/10_RAW/set-b', 'B2IN2', true, 168]]);
    assert.equal(bucket.lent.size, 0, 'the keys are taken back');
    assert.equal(spawnSync('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-c', `ls ${started.result.run_dir}/.agora/b2in.conf 2>/dev/null | wc -l`], { encoding: 'utf8' }).stdout.trim(), '0', 'no key file stays on the machine');
    assert.ok(!JSON.stringify([started, done]).includes('-secret'));
    // Never the whole bucket, never more than four; and nothing without the bucket.
    for (const bad of ['', 'MyDrive', ['a', 'b', 'c', 'd', 'e'], [7]]) assert.equal((await call('thunder:box', 'job', { command: 'true', name: 'bad-in', b2_in: bad })).error.code, 'INVALID_ARGUMENT', JSON.stringify(bad));
    // What it reads is not where it writes: the key for its results would let it change its own input.
    for (const results of ['WORK_DRIVE/10_RAW/set-a', 'WORK_DRIVE/10_RAW', 'MyDrive/WORK_DRIVE/10_RAW/set-a/out']) {
      const clash = await call('thunder:box', 'job', { command: 'true', name: 'in-is-out', b2_in: 'WORK_DRIVE/10_RAW/set-a', results });
      assert.equal(clash.error.code, 'INVALID_ARGUMENT', results);
      assert.match(clash.error.message, /give the results a folder of their own/);
    }
    assert.ok((await call('thunder:box', 'job', { command: 'true', name: 'beside', b2_in: 'WORK_DRIVE/10_RAW/set-a', results: 'WORK_DRIVE/10_RAW/set-a2' })).result.preview);
    assert.equal((await call('thunder:box', 'job', { command: 'true', name: 'long-in', b2_in: `WORK_DRIVE/${'x'.repeat(400)}` })).error.code, 'INVALID_ARGUMENT');
    bucket.on = false;
    assert.equal((await call('thunder:box', 'job', { command: 'true', name: 'no-bucket', b2_in: 'WORK_DRIVE/10_RAW/set-a' })).error.code, 'B2_NOT_SET_UP');
  } finally {
    bucket.on = false;
  }
});

test('on Colab the bucket is reached by AGORA\'s own program and never by rclone, which Colab takes a runtime back for', { skip }, async () => {
  bucket.on = true;
  try {
    const raw = join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '10_RAW', 'set-c');
    mkdirSync(raw, { recursive: true });
    writeFileSync(join(raw, 'in.csv'), '3,4\n');
    const asked = { command: 'mkdir -p "$RESULTS_DIR" && b2_in copy "$B2_IN" in-c && cp in-c/in.csv "$RESULTS_DIR/out.csv" && basename "$B2_RCLONE"', name: 'colab-b2', b2_in: 'WORK_DRIVE/10_RAW/set-c', results: 'WORK_DRIVE/40_RUNS/colab-b2' };
    const shown = await call('colab:rt', 'job', asked);
    assert.match(shown.result.preview.b2_in_note, /No mount on Colab, which takes back a runtime that runs rclone/);
    const from = calls.length;
    const started = await call('colab:rt', 'job', { ...asked, yes: true });
    assert.equal(started.ok, true, JSON.stringify(started));
    const done = await until('colab:rt', started.result.run_id);
    assert.deepEqual([done.state, done.check.where, done.check.verified], ['done', 'b2', true], JSON.stringify(done));
    assert.match(done.log_tail, /agora-b2/);
    assert.equal(readFileSync(join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '40_RUNS', 'colab-b2', 'out.csv'), 'utf8'), '3,4\n');
    // What went to the runtime: the program itself (written where none is installed), and no fetching of rclone.
    const sent = calls.slice(from).filter((one) => one.kind === 'colab').map((one) => one.script);
    assert.ok(sent.filter((script) => script.includes('command -v agora-b2') && script.includes('base64 -d > "$RC.py"')).length >= 3, 'for the results, for what it reads, and for the last copy');
    assert.ok(!sent.some((script) => script.includes('downloads.rclone.org') || script.includes('command -v rclone')));
    assert.equal(bucket.lent.size, 0, 'the keys are taken back');
    // On a Thunder instance it stays rclone.
    const there = await call('thunder:box', 'job', { command: 'true', name: 'thunder-b2', results: 'WORK_DRIVE/40_RUNS/thunder-b2', yes: true });
    await until('thunder:box', there.result.run_id);
    assert.ok(calls.some((one) => one.kind === 'thunder' && one.script.includes('downloads.rclone.org') && !one.script.includes('agora-b2')));
  } finally {
    bucket.on = false;
  }
});

test('important results are kept in both: from the bucket to Drive, and when Drive refuses uploads they wait and are confirmed later', { skip }, async () => {
  bucket.on = true;
  relay.on = true;
  try {
    const first = await call('colab:rt', 'job', { command: 'mkdir -p "$RESULTS_DIR"; echo final > "$RESULTS_DIR/final.csv"', name: 'core', results: 'WORK_DRIVE/40_RUNS/core-1', important: true, yes: true });
    assert.equal(first.ok, true, JSON.stringify(first));
    const done = await until('colab:rt', first.result.run_id);
    assert.deepEqual([done.check.where, done.check.verified], ['b2', true], JSON.stringify(done.check));
    assert.match(done.check.drive, /^also on Drive: MyDrive\/WORK_DRIVE\/40_RUNS\/core-1 \(3 files, as on B2\)$/);
    assert.equal(readFileSync(join(drive, 'WORK_DRIVE', '40_RUNS', 'core-1', 'final.csv'), 'utf8'), 'final\n');
    // Drive at its daily limit: on B2 and checked, the copy to Drive waits and is made from the bucket.
    relay.capped = true;
    const second = await call('colab:rt', 'job', { command: 'mkdir -p "$RESULTS_DIR"; echo late > "$RESULTS_DIR/late.csv"', name: 'core-late', results: 'WORK_DRIVE/40_RUNS/core-2', important: true, yes: true });
    const waits = await until('colab:rt', second.result.run_id);
    assert.deepEqual([waits.check.verified, waits.check.by_sha1 > 0, waits.phase], [false, true, 'done'], JSON.stringify(waits.check));
    assert.match(waits.check.why, /^important: on B2 \(checked\), not on Drive yet/);
    assert.match(waits.check.drive, /^not on Drive yet: .*copy cp_test/);
    assert.match(waits.cleanup.why, /not yet confirmed in both, B2 and Drive/);
    assert.equal((await call('colab:rt', 'clean', { run_id: second.result.run_id, yes: true })).error.code, 'NOT_VERIFIED');
    assert.match(told.find((said) => said.body.includes(second.result.run_id))?.body ?? '', /Results on B2: labdata\/WORK_DRIVE\/40_RUNS\/core-2 \(\d+ files, checked\)\. Important, and not on Drive yet/);
    relay.capped = false;
    await hpcSide.fromB2('WORK_DRIVE/40_RUNS/core-2');
    assert.deepEqual(await relay.resent(second.result.run_id), { verified: true, why: undefined });
    const after = (await call('colab:rt', 'poll', { run_id: second.result.run_id })).result;
    assert.match(after.check.drive, /^also on Drive: /);
    assert.deepEqual([after.check.verified, after.check.why, after.phase], [true, undefined, 'verified']);
    // Another run wrote over it in the bucket meanwhile: what Drive got is not this run's, and is not confirmed as such.
    writeFileSync(join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '40_RUNS', 'core-2', 'late.csv'), 'of another run\n');
    assert.match((await relay.resent(second.result.run_id)).why, /the bucket no longer holds this run's files \(1 of \d+ files are not in the bucket as made: late\.csv/);
    // Without that server the machine itself copies into its mounted Drive.
    relay.on = false;
    const third = await call('thunder:box', 'job', { command: 'mkdir -p "$RESULTS_DIR"; echo own > "$RESULTS_DIR/own.csv"; echo k > "$RESULTS_DIR/token.agora-secret"', name: 'core-own', results: 'WORK_DRIVE/40_RUNS/core-3', important: true, yes: true });
    const own = await until('thunder:box', third.result.run_id);
    assert.match(own.check.drive, /^also on Drive: /, JSON.stringify(own.check));
    assert.equal(readFileSync(join(drive, 'WORK_DRIVE', '40_RUNS', 'core-3', 'own.csv'), 'utf8'), 'own\n');
    assert.ok(!existsSync(join(drive, 'WORK_DRIVE', '40_RUNS', 'core-3', 'token.agora-secret')), 'what is secret goes neither to the bucket nor to Drive');
    assert.ok(!existsSync(join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '40_RUNS', 'core-3', 'token.agora-secret')));
    // A command that waits follows the same rule: the bucket, not Drive.
    relay.on = true;
    const waited = await call('thunder:box', 'exec', { command: 'echo r > "$RESULTS_DIR/r.txt"', results: 'WORK_DRIVE/40_RUNS/sync-1', yes: true });
    assert.deepEqual([waited.result.exit, waited.result.check?.where, waited.result.check?.verified], [0, 'b2', true], JSON.stringify(waited));
    assert.equal(readFileSync(join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '40_RUNS', 'sync-1', 'r.txt'), 'utf8'), 'r\n');
    assert.ok(!existsSync(join(drive, 'WORK_DRIVE', '40_RUNS', 'sync-1')), 'not important: not on Drive');
    assert.match((await call('thunder:box', 'exec', { command: 'true', results: 'MyDrive/MyDrive/x', yes: true })).error.message, /a folder called MyDrive in MyDrive is not taken/);
    assert.match((await call('thunder:box', 'exec', { command: 'true', results: 'MyDrive/content/drive/MyDrive/x', yes: true })).error.message, /names MyDrive twice/);
  } finally {
    bucket.on = false;
    relay.on = false;
    relay.capped = false;
  }
});

test('a run that said at its start that its folder goes, loses it when it ended well and its results are confirmed', { skip }, async () => {
  const ended = [];
  const dropped = [];
  exec.registerWith({
    lifeOf: (args) => ({ keep: args.keep ?? 'trial', said: args.keep !== undefined, ...(args.clean_when_done ? { clean: true } : {}) }),
    started: async (entry) => { ended.push(['started', entry.run_id]); },
    ended: async (entry, { drop }) => { const gone = entry.life.clean ? await drop({ by: 'claude-test' }) : undefined; dropped.push(gone); return gone?.removed ? 'Its work folder was removed.' : gone === undefined ? '' : `It stays: ${gone.why}.`; },
    againstSending: (files) => (files.some((file) => file.rel === 'id_rsa') ? 'keys are not sent' : undefined),
  });
  try {
    bucket.on = true;
    const over = (id) => until('thunder:box', id);
    const shown = await call('thunder:box', 'job', { command: 'true', results: 'WORK/runs/gone', clean_when_done: true });
    assert.match(shown.result.preview.when_done, /removed when it ends with exit 0 and its results are confirmed/);
    const run = (await call('thunder:box', 'job', { command: 'mkdir -p "$RESULTS_DIR"; echo ok > "$RESULTS_DIR/a.txt"; echo half > "$RUN_DIR/half.nc"', results: 'WORK/runs/gone', clean_when_done: true, yes: true })).result;
    assert.ok(existsSync(local(run.run_dir)));
    assert.equal((await over(run.run_id)).state, 'done');
    for (let at = 0; at < 40 && dropped.length === 0; at += 1) await new Promise((done) => setTimeout(done, 250));
    assert.equal(dropped[0].removed, true, JSON.stringify(dropped));
    assert.equal(existsSync(local(run.run_dir)), false);
    assert.ok(existsSync(join(machine, 'b2store', 'labdata', 'WORK', 'runs', 'gone', 'a.txt')));
    assert.match(told.filter((one) => one.body.includes(run.run_id)).at(-1).body, /Its work folder was removed/);
    // What could not be confirmed stays whatever was said; so does a folder something is mounted in or writes to.
    const kept = (await call('thunder:box', 'job', { command: 'echo alone > "$RUN_DIR/only.txt"', results: 'WORK/runs/none', clean_when_done: true, yes: true })).result;
    await over(kept.run_id);
    for (let at = 0; at < 40 && dropped.length < 2; at += 1) await new Promise((done) => setTimeout(done, 250));
    assert.equal(dropped[1].removed, false);
    assert.ok(existsSync(join(local(kept.run_dir), 'only.txt')));
    assert.deepEqual(await exec.dropRun('../../etc', { by: 'x' }).then((one) => one.removed), false);
    // Asked for a folder in it: the run's own folder does not go for that.
    assert.match((await exec.dropRun(kept.run_id, { by: 'x', key: `${kept.target}:${kept.run_dir}/results` })).why, /not the folder of that run/);
    assert.ok(existsSync(join(local(kept.run_dir), 'only.txt')));
    const key = join(base, 'send', 'id_rsa');
    mkdirSync(dirname(key), { recursive: true });
    writeFileSync(key, 'x');
    assert.equal((await call('thunder:box', 'upload', { from: dirname(key), yes: true })).error.code, 'HOLDS_SECRETS');
    // Of a list each job is looked at by itself.
    exec.registerWith({ lifeOf: () => undefined, before: async (tool, { target, op, args }) => (args.results.startsWith('NEW') ? { code: 'CLOUD_ROOT', message: `${tool} ${target} ${op}` } : undefined) });
    const many = (await call('thunder:box', 'job', { command: 'true', jobs: [{ name: 'good', results: 'WORK/runs/good' }, { name: 'bad', results: 'NEW/bad' }] })).result.preview;
    assert.deepEqual([many.refused, many.jobs[0].name, many.jobs[1].error], [1, 'good', { code: 'CLOUD_ROOT', message: 'compute_exec thunder:box job' }]);
  } finally {
    exec.registerWith(undefined);
    bucket.on = false;
  }
});
test('results that did not reach the bucket are said so, and nothing is removed', { skip }, async () => {
  bucket.on = true;
  cleanOver = 0;
  writeFileSync(join(machine, 'b2-refuses'), '');
  try {
    const started = await call('thunder:box', 'job', { command: 'mkdir -p "$RESULTS_DIR"; echo x > "$RESULTS_DIR/x.txt"', name: 'refused', results: 'WORK_DRIVE/40_RUNS/b2-no', scope: 'core', yes: true });
    const done = await until('thunder:box', started.result.run_id);
    assert.deepEqual([done.check.verified, done.check.where], [false, 'b2'], JSON.stringify(done.check));
    assert.match(done.check.why, /b2 refuses/);
    assert.equal(done.cleanup.removed, false);
    assert.match(done.cleanup.why, /not confirmed on B2/);
    // A key of the job before may still be on its way back (given back at the next round): waited for, a few seconds at most.
    for (let n = 0; n < 20 && bucket.lent.size > 0; n += 1) await new Promise((done) => setTimeout(done, 250));
    assert.equal(bucket.lent.size, 0, JSON.stringify([...bucket.lent.values()]));
    assert.equal(bucket.uploads.at(-1).state, 'failed');
    const refused = await call('thunder:box', 'clean', { run_id: started.result.run_id, yes: true });
    assert.equal(refused.error.code, 'NOT_VERIFIED');
    // The bucket's panel is told: this run is tried again, and when.
    const waits = exec.storage().retrying.find((one) => one.run_id === started.result.run_id);
    assert.deepEqual([waits.target, waits.path, waits.tries, Date.parse(waits.next_try_at) > Date.now()], ['thunder:box', 'WORK_DRIVE/40_RUNS/b2-no', 0, true], JSON.stringify(waits));
    assert.match(told.find((said) => said.body.includes(started.result.run_id))?.body ?? '', /their only place: AGORA tries the copy again by itself and keeps the instance from idle deletion for 24 h\. .*Do not delete the instance yet/);
    // The bucket takes uploads again: AGORA tries by itself, and says so.
    rmSync(join(machine, 'b2-refuses'), { force: true });
    process.env.ACM_B2_RETRY_MIN = '0';
    await exec.stop();
    exec = startExec({ ...options, tickMs: 300, pollMs: 300 });
    let again;
    for (let attempt = 0; attempt < 120 && again?.phase !== 'verified'; attempt += 1) {
      await new Promise((done) => setTimeout(done, 500));
      again = (await call('thunder:box', 'poll', { run_id: started.result.run_id })).result;
    }
    assert.deepEqual([again.check.verified, again.check.where, again.phase], [true, 'b2', 'verified'], JSON.stringify([again, told.slice(-6)]));
    assert.match(told.findLast((said) => said.body.includes(started.result.run_id)).body, /its results are now on B2 at labdata\/WORK_DRIVE\/40_RUNS\/b2-no/);
    assert.equal(bucket.lent.size, 0);
    // Before anything goes, the bucket is compared file by file with what is here: as many files is not enough.
    const kept = join(machine, 'b2store', 'labdata', 'WORK_DRIVE', '40_RUNS', 'b2-no');
    rmSync(join(kept, 'x.txt'));
    writeFileSync(join(kept, 'other.txt'), 'x\n');
    const short_ = await call('thunder:box', 'clean', { run_id: started.result.run_id, yes: true });
    assert.equal(short_.error?.code, 'NOT_VERIFIED', JSON.stringify(short_));
    assert.match(short_.error.message, /B2 does not hold at labdata\/WORK_DRIVE\/40_RUNS\/b2-no what is here \(1 of \d+ files are not in the bucket as made: x\.txt \(missing\)/);
    // As made again: now it may go, by the decision of who ran it.
    writeFileSync(join(kept, 'x.txt'), 'x\n');
    const gone = await call('thunder:box', 'clean', { run_id: started.result.run_id, yes: true });
    assert.equal(gone.ok, true, JSON.stringify(gone));
  } finally {
    delete process.env.ACM_B2_RETRY_MIN;
    bucket.on = false;
    cleanOver = 1;
    rmSync(join(machine, 'b2-refuses'), { force: true });
  }
});

test('a job that wrote into the shared checkout is told so when it ends, and nothing is removed there', { skip }, async () => {
  // The first shared checkout as the commit again (earlier tests wrote into all of them).
  const base = `${root}/content/envs/code/core/${commits.two.slice(0, 12)}`;
  assert.equal((await wsl(`git -C ${base} checkout -q -- . && git -C ${base} clean -fdq && git -C ${base} status --porcelain | wc -l`)).out.trim(), '0');
  const started = await call('thunder:box', 'job', { command: 'echo j > job-wrote.txt', name: 'wrote-there', scope: 'core', yes: true });
  assert.equal(started.ok, true, JSON.stringify(started));
  const done = await until('thunder:box', started.result.run_id);
  assert.match(done.code.wrote, /^1 file\(s\) that are not the commit's are in the shared checkout \S+ now \(job-wrote\.txt\)/, JSON.stringify(done));
  assert.match(told.findLast((said) => said.body.includes(started.result.run_id)).body, /1 file\(s\) that are not the commit's are in the shared checkout .* never to \$CODE_DIR/);
  const dir = /shared checkout (\S+) now/.exec(done.code.wrote)[1];
  assert.equal((await wsl(`cat ${dir}/job-wrote.txt`)).out.trim(), 'j');
});
