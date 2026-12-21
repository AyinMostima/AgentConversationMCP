// Work on a Colab runtime or a Thunder instance, the same way on both (compute_exec): run a
// command, move small files, start a long job and follow it. Paths are Colab's on both:
// /content/work, /content/envs, /content/drive/MyDrive.
//
// On the supercomputer (hpc:<cluster>) the same operations go through its queue: a job is handed
// to Slurm with the cores, memory and hours it needs, the folders are under <home>/agora (there
// is no /content there), results stay on the cluster, which copies them to Drive itself when the job ends,
// and the code travels over the SSH login, so that no GitHub token is put there.
//
// With a scope (the project or paper), AGORA itself, so that nothing depends on a model
// remembering it:
//   1. resolves the commit (code_version resolve: commit, else the project's pin, else the branch);
//   2. checks the code out at that commit in /content/envs/code/<source>/<commit12> and verifies
//      HEAD. Thunder fetches from the repository, the GitHub token passed in that one shell's
//      environment over SSH stdin (never argv, file or log). Colab gets no token: Colab
//      Playground shows the code it runs, so the exact commit travels as an archive through
//      Drive and is rebuilt there into a checkout whose HEAD is that commit;
//   3. records the run (kind run) when it starts;
//   4. for a job with results, checks them on Drive once it ends and says how large the work
//      folder is. It removes nothing by itself: a session decides that with op clean, which shows
//      what would be lost, checks Drive anew, takes only what is at least clean_over_gb and
//      records it (kind remove).
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { proxyFor } from './wake.mjs';
import { driveUsable } from './thunder-setup.mjs';

export const EXEC_TOOLS = new Set(['compute_exec']);
const OPS = ['exec', 'upload', 'download', 'job', 'poll', 'stop', 'clean'];
// What one answer carries of a program's output; the whole log stays on the machine.
const OUT_BYTES = 6000;
// The most one upload or download moves: Drive is the way for anything larger.
const HPC_POLL_MS = 120_000;
const MOVE_BYTES = { thunder: 32 * 1024 * 1024, colab: 8 * 1024 * 1024 };
// Base64 characters per Colab call (run_code takes 256 KiB of code).
const CHUNK = 180_000;
const MAX_FILES = 500;
const MAX_JOBS_KEPT = 100;
// Attributes that make git take and give files byte for byte (archive here, add on the machine).
const NEUTRAL = '* -text -eol -filter -ident -export-subst -export-ignore -working-tree-encoding';
const GOOGLE = 'https://www.googleapis.com';

// The shell's status as the colab command line hands it back; CLI_UNREACHED: the code never ran.
export const CLI_UNREACHED = 255;
export function cliWrapper(script) {
  return `import base64, subprocess, sys
s = base64.b64decode(${JSON.stringify(Buffer.from(script, 'utf8').toString('base64'))}).decode('utf-8')
p = subprocess.run(['bash', '-c', s], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
sys.stdout.write(p.stdout.decode('utf-8', 'replace')[-400000:])
sys.stdout.write('\\n__SH_EXIT=%d\\n' % p.returncode)
sys.stdout.flush()
`;
}
export function cliResult(stdout, stderr, error) {
  const plain = String(stdout).replace(/\x1b\[[0-9;]*m/g, '');
  const mark = [...plain.matchAll(/__SH_EXIT=(\d+)/g)].at(-1);
  if (mark) return { code: Number(mark[1]), out: plain.slice(0, mark.index).replace(/\n$/, '') };
  return { code: CLI_UNREACHED, out: `${plain}\n${String(stderr).replace(/\x1b\[[0-9;]*m/g, '').slice(-2000)}${error?.killed ? '\n(timed out)' : ''}` };
}

export class ExecRefusal extends Error {
  constructor(code, message, details = {}, status = 400) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

const q = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const b64 = (text) => Buffer.from(String(text), 'utf8').toString('base64');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const tail = (text, bytes = OUT_BYTES) => {
  const value = String(text ?? '');
  return value.length > bytes ? value.slice(value.length - bytes) : value;
};
const short = (text, n) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
// A folder under the mounted remote, as rclone names it ("gdrive:" + "a/b", "gdrive:work" + "/a/b").
export const remoteOf = (remote, path) => (remote.endsWith(':') ? `${remote}${path}` : `${remote}/${path}`);
const stamp = (at = new Date()) => at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');

/** "colab:<runtime>", "thunder:<instance>" or "hpc:<cluster>". */
export function parseTarget(value) {
  const match = /^(colab|thunder|hpc):(.{1,120})$/.exec(String(value ?? '').trim());
  if (!match) {
    throw new ExecRefusal('INVALID_ARGUMENT', 'target is "colab:<runtime>", "thunder:<instance>" or "hpc:pi|siyuan|any"');
  }
  return { kind: match[1], name: match[2] };
}

/** The shell that checks code out on a machine that may fetch it (GT: the token, if any, set before). */
export function fetchScript({ dir, url, commit }) {
  return `set -u
D=${q(dir)}; C=${q(commit)}; U=${q(url)}
SUDO=$([ "$(id -u)" = 0 ] || echo sudo)
if [ -d "$D/.git" ] && [ "$(git -C "$D" rev-parse HEAD 2>/dev/null)" = "$C" ]; then
  unset GT
  # Reused only as committed: a changed or added file means another copy for this run.
  ST=$(git -C "$D" status --porcelain --untracked-files=all 2>/dev/null) && [ -z "$ST" ] || { echo CODE=DIRTY; exit 3; }
  echo CODE=REUSED; echo "CODE_HEAD=$C"; exit 0
fi
command -v git >/dev/null 2>&1 || { DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -qq git >/dev/null 2>&1; }
T="$D.part.$$"; rm -rf "$T"; mkdir -p "$T" && git -C "$T" init -q || { echo CODE=NO_DIR; exit 1; }
if [ -n "\${GT:-}" ]; then
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader
  export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GT" | base64 -w0)"
fi
unset GT
ok=0
for n in 1 2 3; do git -C "$T" fetch -q --depth 1 "$U" "$C" && { ok=1; break; }; sleep $((n * 5)); done
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
[ "$ok" = 1 ] || { rm -rf "$T"; echo CODE=FETCH_FAILED; exit 1; }
git -C "$T" -c advice.detachedHead=false checkout -q --detach FETCH_HEAD || { echo CODE=CHECKOUT_FAILED; exit 1; }
H=$(git -C "$T" rev-parse HEAD)
[ "$H" = "$C" ] || { rm -rf "$T"; echo "CODE=MISMATCH $H"; exit 1; }
rm -rf "$D"; mkdir -p "$(dirname "$D")" && mv "$T" "$D" || { rm -rf "$T"; echo CODE=PUBLISH_FAILED; exit 1; }
[ "$(git -C "$D" rev-parse HEAD 2>/dev/null)" = "$C" ] || { echo CODE=PUBLISH_FAILED; exit 1; }
echo CODE=FETCHED; echo "CODE_HEAD=$H"
`;
}

/**
 * The shell that rebuilds a checkout from an archive of the commit's tree plus the commit object
 * itself: the tree written from the files must be the commit's tree, and the commit object's hash
 * the commit, so HEAD is exactly that commit (a shallow history of one).
 */
export function archiveScript({ dir, archive, archiveSha, commit, commitObject }) {
  return `set -u
# Low priority: on a shared node this must not stand out.
renice -n 15 -p $$ >/dev/null 2>&1; ionice -c3 -p $$ >/dev/null 2>&1
D=${q(dir)}; C=${q(commit)}; A=${q(archive)}; S=${q(archiveSha)}
if [ -d "$D/.git" ] && [ "$(git -C "$D" rev-parse HEAD 2>/dev/null)" = "$C" ]; then
  ST=$(git -C "$D" status --porcelain --untracked-files=all 2>/dev/null) && [ -z "$ST" ] || { echo CODE=DIRTY; exit 3; }
  echo CODE=REUSED; echo "CODE_HEAD=$C"; exit 0
fi
[ -f "$A" ] || { echo "CODE=NO_ARCHIVE: $A is not there (is Drive mounted at /content/drive?)"; exit 1; }
T="$D.part.$$"; rm -rf "$T" "$T.tgz"; mkdir -p "$T"
cp "$A" "$T.tgz" || { echo CODE=COPY_FAILED; exit 1; }
[ "$(sha256sum "$T.tgz" | cut -c1-64)" = "$S" ] || { rm -rf "$T" "$T.tgz"; echo CODE=ARCHIVE_SHA_MISMATCH; exit 1; }
tar -xzf "$T.tgz" -C "$T" && rm -f "$T.tgz" || { echo CODE=EXTRACT_FAILED; exit 1; }
cd "$T" && git init -q && mkdir -p .git/info && echo ${q(NEUTRAL)} > .git/info/attributes || { echo CODE=GIT_FAILED; exit 1; }
git -c core.autocrlf=false add -A -f >/dev/null 2>&1 || { echo CODE=GIT_FAILED; exit 1; }
printf '%s' ${q(commitObject)} | base64 -d > .git/acm-commit
TREE=$(git write-tree); rm -f .git/info/attributes; WANT=$(sed -n '1s/^tree //p' .git/acm-commit)
[ "$TREE" = "$WANT" ] || { echo "CODE=TREE_MISMATCH $TREE"; exit 1; }
H=$(git hash-object -t commit -w .git/acm-commit); rm -f .git/acm-commit
[ "$H" = "$C" ] || { echo "CODE=MISMATCH $H"; exit 1; }
echo "$C" > .git/shallow
git update-ref refs/heads/acm "$C" && git symbolic-ref HEAD refs/heads/acm
H=$(git rev-parse HEAD)
[ "$H" = "$C" ] || { echo "CODE=MISMATCH $H"; exit 1; }
cd / && rm -rf "$D" && mkdir -p "$(dirname "$D")" && mv "$T" "$D" || { rm -rf "$T"; echo CODE=PUBLISH_FAILED; exit 1; }
[ "$(git -C "$D" rev-parse HEAD 2>/dev/null)" = "$C" ] || { echo CODE=PUBLISH_FAILED; exit 1; }
echo CODE=FETCHED; echo "CODE_HEAD=$H"
`;
}

/**
 * A clean checkout made on the machine itself from another checkout of the same commit there: git
 * fetches only the commit's objects (and checks their hashes), the files are written as committed,
 * and the result must be that commit and clean. Anything else says NO_ARCHIVE, and the archive is sent.
 */
export function copyScript({ dir, from, commit }) {
  return `set -u
# Low priority: on a shared node this must not stand out.
renice -n 15 -p $$ >/dev/null 2>&1; ionice -c3 -p $$ >/dev/null 2>&1
D=${q(dir)}; F=${q(from)}; C=${q(commit)}
if [ -d "$D/.git" ] && [ "$(git -C "$D" rev-parse HEAD 2>/dev/null)" = "$C" ]; then
  ST=$(git -C "$D" status --porcelain --untracked-files=all 2>/dev/null) && [ -z "$ST" ] || { echo CODE=DIRTY; exit 3; }
  echo CODE=REUSED; echo "CODE_HEAD=$C"; exit 0
fi
[ "$(git -C "$F" rev-parse HEAD 2>/dev/null)" = "$C" ] || { echo "CODE=NO_ARCHIVE: no checkout of it here"; exit 1; }
T="$D.part.$$"; rm -rf "$T"; mkdir -p "$T"
no() { cd /; rm -rf "$T"; echo "CODE=NO_ARCHIVE: $1"; exit 1; }
cd "$T" && git init -q && mkdir -p .git/info && echo ${q(NEUTRAL)} > .git/info/attributes || no "git init"
git fetch -q --depth 1 "$F" HEAD 2>/dev/null && [ "$(git rev-parse FETCH_HEAD)" = "$C" ] || no "the commit could not be taken from the checkout here"
git -c core.autocrlf=false -c advice.detachedHead=false checkout -q "$C" 2>/dev/null || no "checkout"
git update-ref refs/heads/acm "$C" && git symbolic-ref HEAD refs/heads/acm || no "refs"
rm -f .git/info/attributes .git/FETCH_HEAD
H=$(git rev-parse HEAD)
[ "$H" = "$C" ] || no "another commit"
ST=$(git status --porcelain --untracked-files=all) && [ -z "$ST" ] || no "not clean"
cd / && rm -rf "$D" && mkdir -p "$(dirname "$D")" && mv "$T" "$D" || { rm -rf "$T"; echo CODE=PUBLISH_FAILED; exit 1; }
[ "$(git -C "$D" rev-parse HEAD 2>/dev/null)" = "$C" ] || { echo CODE=PUBLISH_FAILED; exit 1; }
echo CODE=FETCHED; echo "CODE_HEAD=$H"
`;
}

/** The job runner: the command in its own session, its log, its state, the log copied to Drive. */
export function jobScript({ drive, runDir, cwd, env, results, everySeconds = 300, before = '', after = '', array = false }) {
  const exports = Object.entries(env).map(([key, value]) => `export ${key}=${q(value)}`).join('\n');
  // A part of an array has its own state and log; the command is the same for all.
  const part = array ? '/$SLURM_ARRAY_TASK_ID' : '';
  const log = array ? 'run-$SLURM_ARRAY_TASK_ID.log' : 'run.log';
  return `#!/usr/bin/env bash
R=${q(runDir)}; A="$R/.agora${part}"; L="$R/logs/${log}"; RES=${q(results ?? '')}; DRIVE=${q(drive ?? '')}
mkdir -p "$A" "$R/logs"
echo $$ > "$A/pid"; echo running > "$A/phase"; date -u +%FT%TZ > "$A/started"
# A log open the whole run is never closed, so a mount would not upload it: copy it now and then.
push_log() {
  [ -n "$RES" ] || return 0
  if [ -d "$DRIVE" ]; then mkdir -p "$RES" 2>/dev/null && cp -f "$L" "$RES/${log}" 2>/dev/null; fi
  return 0
}
stopped=0
trap 'stopped=1; [ -n "\${C:-}" ] && kill -TERM "$C" 2>/dev/null' TERM INT HUP
( while sleep ${Number(everySeconds)}; do push_log; done ) & LOOP=$!
${exports}
${before ? `${before}\n` : ''}cd ${q(cwd)} 2>/dev/null || cd "$R"
bash "$R/.agora/command.sh" >>"$L" 2>&1 & C=$!
wait "$C"; E=$?
while [ "$stopped" = 1 ] && kill -0 "$C" 2>/dev/null; do wait "$C"; E=$?; done
kill "$LOOP" 2>/dev/null
${after ? `${after}\n` : ''}push_log
echo "$E" > "$A/exit"
if [ "$stopped" = 1 ]; then echo stopped > "$A/phase"; else echo ended > "$A/phase"; fi
date -u +%FT%TZ > "$A/ended"
exit 0
`;
}

export function startExec({
  dataDir,
  callCore,
  thunder,
  colab,
  hpc,
  code,
  github,
  setup,
  coreUrl,
  adminToken,
  fetchImpl = fetch,
  env = process.env,
  say = () => undefined,
  tickMs = 30_000,
  pollMs = 60_000,
  root = env.ACM_EXEC_ROOT ?? '',
  putFile,
  listFiles,
  retryMs = 30_000,
  colabCli,
}) {
  const DRIVE = `${root}/content/drive/MyDrive`;
  // Where things are on a machine: Colab's folders, unless it has its own.
  const COLAB_PATHS = { work: `${root}/content/work`, code: `${root}/content/envs/code`, drive: DRIVE };
  const dir = join(dataDir, 'exec');
  const jobsFile = join(dir, 'jobs.json');
  const shippedFile = join(dir, 'shipped.json');
  let jobs = [];
  let shipped = {};
  let stopped = false;
  let ticking = false;
  try {
    jobs = existsSync(jobsFile) ? JSON.parse(readFileSync(jobsFile, 'utf8')) : [];
    shipped = existsSync(shippedFile) ? JSON.parse(readFileSync(shippedFile, 'utf8')) : {};
  } catch (error) {
    say(`[WARN] compute_exec state could not be read: ${short(error.message, 200)}`);
  }
  // A removal cut short by a stop can be asked for again.
  for (const entry of jobs) delete entry.cleaning;
  // A job this service was still preparing when it stopped never started.
  for (const entry of jobs.filter((one) => one.preparing)) {
    // On the supercomputer it may have been handed in just before: then it is followed.
    const handed = entry.target?.startsWith('hpc:') ? hpc?.handed(entry.run_id) : undefined;
    if (handed !== undefined) {
      Object.assign(entry, { slurm_id: handed, phase: 'pending', next_at: Date.now() });
      delete entry.preparing;
      continue;
    }
    delete entry.preparing;
    // Elsewhere it may run as well, if it was being started: its machine is asked (see follow).
    if (entry.phase === 'starting' && !entry.target?.startsWith('hpc:')) {
      Object.assign(entry, { unsure: 0, next_at: Date.now() });
      continue;
    }
    Object.assign(entry, { state: 'failed', phase: 'failed', error: 'the service restarted before the job started' });
  }
  const save = () => {
    mkdirSync(dir, { recursive: true });
    const ended = jobs.filter((job) => job.state !== 'running');
    const drop = new Set(ended.slice(0, Math.max(0, ended.length - MAX_JOBS_KEPT)));
    jobs = jobs.filter((job) => !drop.has(job));
    writeFileSync(`${jobsFile}.tmp`, JSON.stringify(jobs, null, 1));
    renameSync(`${jobsFile}.tmp`, jobsFile);
    writeFileSync(`${shippedFile}.tmp`, JSON.stringify(shipped, null, 1));
    renameSync(`${shippedFile}.tmp`, shippedFile);
  };
  const token = () => (['ok', 'unreachable'].includes(github?.state?.().state) ? github.value() : undefined);
  const secrets = () => [token(), ...(thunder?.secrets?.() ?? [])].filter((value) => typeof value === 'string' && value.length >= 6);
  const clean = (text) => {
    let out = String(text ?? '');
    for (const secret of secrets()) {
      out = out.split(secret).join('***');
    }
    return out;
  };
  thunder?.jobsOn?.((instance) => jobs.filter((job) => job.state === 'running' && job.target === `thunder:${instance.name}`).map((job) => job.run_id));

  hpc?.forOperator?.(async (place, args) => {
    const box = await hpc.box(place);
    return job(box, args, { label: 'operator' }, `hpc:${box.name}`);
  });
  hpc?.followed?.(() => jobs.filter((job) => job.state === 'running').map((job) => job.run_id));

  // ---- the kinds of machine, behind one shell -----------------------------------------------

  // The colab command line (in WSL here): bash run through the runtime's Python kernel.
  const cliRuntimes = new Set();
  const cli = colabCli ?? (process.platform === 'win32' || env.ACM_COLAB_CLI ? {
    async sh(name, script, { timeoutMs }) {
      const folder = join(dir, 'cli');
      mkdirSync(folder, { recursive: true });
      const file = join(folder, `${randomBytes(6).toString('hex')}.py`);
      writeFileSync(file, cliWrapper(script));
      try {
        const posix = process.platform === 'win32' ? `/mnt/${file[0].toLowerCase()}${file.slice(2).replaceAll('\\', '/')}` : file;
        const command = `colab exec -s ${q(name)} --timeout 0 -f ${q(posix)}`;
        const [exe, ...pre] = process.platform === 'win32' ? ['wsl', '-d', env.ACM_COLAB_WSL ?? 'Ubuntu', '-e', 'bash', '-lc'] : ['bash', '-lc'];
        return await new Promise((done) => {
          execFile(exe, [...pre, command], { timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
            done(cliResult(`${stdout}`, `${stderr}`, error));
          });
        });
      } finally {
        rmSync(file, { force: true });
      }
    },
  } : undefined);

  // hpc:any: the platform where the job starts now on the strongest machine, chosen for each job.
  const anywhere = async (place, args) => (place.kind === 'hpc' && hpc !== undefined && /^any(@|$)/.test(place.name) ? { ...place, name: await hpc.pick(place.name, args) } : place);

  async function machine(target, who) {
    if (target.kind === 'hpc') {
      if (hpc === undefined) {
        throw new ExecRefusal('HPC_UNAVAILABLE', 'the supercomputer is not served by this service', {}, 503);
      }
      return hpc.box(target.name);
    }
    if (target.kind === 'thunder') {
      if (thunder === undefined) {
        throw new ExecRefusal('THUNDER_UNAVAILABLE', 'Thunder is not served by this service', {}, 503);
      }
      const instance = thunder.instance(target.name, who);
      return {
        kind: 'thunder',
        paths: COLAB_PATHS,
        name: instance.name,
        limit: MOVE_BYTES.thunder,
        canTakeSecret: true,
        sh: async (script, { input = '', timeoutMs = 15 * 60_000 } = {}) => {
          const result = await thunder.sh(instance, script, { input, timeoutMs });
          // stderr only where the shell itself failed: markers in stdout stay last.
          return { code: result.code, out: `${result.stdout ?? ''}${result.code !== 0 && result.stderr ? `\n${result.stderr}` : ''}` };
        },
        ensureDrive: () => thunder.ensureDrive(instance),
      };
    }
    if (colab === undefined) {
      throw new ExecRefusal('COLAB_UNAVAILABLE', 'Colab is not served by this service', {}, 503);
    }
    // Colab Playground runs code only on runtimes it started; the others (started with the colab
    // command line, where Drive can be mounted) are reached through the command line's own exec.
    const viaCli = async (script, timeoutMs, retry) => {
      for (let attempt = 0; ; attempt += 1) {
        const result = await cli.sh(target.name, script, { timeoutMs });
        if (result.code !== CLI_UNREACHED || !retry || attempt >= 3) return result;
        await new Promise((done) => setTimeout(done, Math.min(retryMs, 20_000)));
      }
    };
    const sh = async (script, { timeoutMs = 15 * 60_000, retry = false } = {}) => {
      if (cliRuntimes.has(target.name)) return viaCli(script, timeoutMs, retry);
      try {
        return await colab.sh(target.name, script, { timeoutMs, account: target.account });
      } catch (error) {
        if (!['unnamed_runtime', 'no_such_runtime', 'unknown_runtime'].includes(error.details?.code) || cli === undefined) throw error;
        cliRuntimes.add(target.name);
        return viaCli(script, timeoutMs, retry);
      }
    };
    return {
      kind: 'colab',
      paths: COLAB_PATHS,
      name: target.name,
      limit: MOVE_BYTES.colab,
      canTakeSecret: false,
      sh,
      // Colab mounts Drive itself (drive mount at /content/drive); only whether it is there is asked.
      ensureDrive: async () => {
        const seen = await sh(`[ -d ${q(DRIVE)} ] && echo DRIVE=YES || echo DRIVE=NO`, { timeoutMs: 180_000, retry: true });
        return /DRIVE=YES/.test(seen.out) ? { state: 'colab', path: DRIVE } : { state: 'none', why: 'Drive is not mounted on that runtime: mount it there first (drive.mount in Colab, or colab drivemount)' };
      },
    };
  }

  // ---- code at the exact commit ---------------------------------------------------------------

  function runGit(args, cwd, timeout = 20 * 60_000) {
    return new Promise((done) => {
      execFile('git', args, { cwd, timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...(token() ? github.gitEnv() : {}) } }, (error, stdout, stderr) => {
        done({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: clean(String(stderr)) });
      });
    });
  }
  // Puts one file of this computer on Drive (Colab code arrives that way): rclone with the
  // console's Drive setup, through the proxy Google needs here.
  async function rcloneCopy(file, drivePath) {
    const state = (await setup?.state?.()) ?? {};
    if (!driveUsable(state.drive)) {
      throw new ExecRefusal('SETUP_INCOMPLETE', 'Drive is not set up at the console (Thunder > Drive), so code cannot be sent to Colab', {}, 409);
    }
    const exe = state.tools?.rclone?.path ?? env.ACM_RCLONE ?? 'rclone';
    const conf = join(dataDir, 'thunder', 'rclone.conf');
    const proxy = proxyFor(GOOGLE, env);
    return new Promise((done) => {
      execFile(exe, ['copyto', file, `${state.drive.remote ?? 'gdrive'}:${drivePath}`, '--config', conf, '--retries', '5', '--low-level-retries', '20'], {
        timeout: 60 * 60_000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...env, ...(proxy ? { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href, NO_PROXY: 'localhost,127.0.0.1,::1' } : {}) },
      }, (error, stdout, stderr) => done({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stderr: String(stderr) }));
    });
  }
  const putOnDrive = putFile ?? rcloneCopy;
  // What Drive itself holds under a folder of MyDrive, read from this computer: each file with
  // size, time and sha256, and the text of RECEIPT.json if there is one.
  async function rcloneList(path) {
    const state = (await setup?.state?.()) ?? {};
    if (!driveUsable(state.drive)) return undefined;
    const exe = state.tools?.rclone?.path ?? env.ACM_RCLONE ?? 'rclone';
    const proxy = proxyFor(GOOGLE, env);
    const remote = remoteOf(`${state.drive.remote ?? 'gdrive'}:`, path);
    const run = (args) => new Promise((done) => {
      execFile(exe, [...args, '--config', join(dataDir, 'thunder', 'rclone.conf'), '--retries', '3'], {
        timeout: 5 * 60_000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...env, ...(proxy ? { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href, NO_PROXY: 'localhost,127.0.0.1,::1' } : {}) },
      }, (error, stdout) => done(error ? undefined : String(stdout)));
    });
    const listed = await run(['lsjson', '-R', '--files-only', '--hash', '--hash-type', 'sha256', remote]);
    if (listed === undefined) return undefined;
    let entries;
    try {
      entries = JSON.parse(listed || '[]');
    } catch {
      return undefined;
    }
    const receipt = entries.some((file) => file.Path === 'RECEIPT.json') ? await run(['cat', `${remote}/RECEIPT.json`]) : undefined;
    return { entries, ...(receipt ? { receipt } : {}) };
  }
  const listOnDrive = listFiles ?? rcloneList;

  /** For Colab: the commit's tree as an archive on Drive (made once per commit), and its commit object. */
  // With `put` the archive goes there instead (put(file, sha256)), and nothing is remembered.
  async function ship(resolved, put) {
    const key = `${resolved.source}/${resolved.commit.slice(0, 12)}`;
    const drivePath = `.agora/code/${key}.tar.gz`;
    const work = join(dir, 'ship', `${resolved.commit.slice(0, 12)}-${randomBytes(3).toString('hex')}`);
    mkdirSync(work, { recursive: true });
    try {
      const init = await runGit(['init', '-q', '--bare', work], dataDir);
      if (init.code !== 0) throw new ExecRefusal('CODE_SHIP_FAILED', `git init: ${short(init.stderr, 200)}`, {}, 502);
      const fetched = await runGit(['fetch', '-q', '--depth', '1', resolved.url, resolved.commit], work);
      if (fetched.code !== 0) throw new ExecRefusal('CODE_SHIP_FAILED', `the commit could not be fetched here: ${short(fetched.stderr, 200)}`, {}, 502);
      const object = await runGit(['cat-file', 'commit', resolved.commit], work);
      if (object.code !== 0) throw new ExecRefusal('CODE_SHIP_FAILED', 'the commit object could not be read', {}, 502);
      const commitObject = Buffer.from(object.stdout, 'utf8').toString('base64');
      if (put === undefined && shipped[key]?.sha256) {
        return { drivePath, sha256: shipped[key].sha256, commitObject };
      }
      const file = join(work, 'code.tar.gz');
      // The files exactly as committed: no line-ending conversion, filters or export rules.
      mkdirSync(join(work, 'info'), { recursive: true });
      writeFileSync(join(work, 'info', 'attributes'), `${NEUTRAL}\n`);
      const archived = await runGit(['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar.gz', '-o', file, resolved.commit], work);
      if (archived.code !== 0) throw new ExecRefusal('CODE_SHIP_FAILED', `git archive: ${short(archived.stderr, 200)}`, {}, 502);
      const digest = await new Promise((done, fail) => {
        const hash = createHash('sha256');
        createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('end', () => done(hash.digest('hex'))).on('error', fail);
      });
      if (put !== undefined) {
        await put(file, digest);
        return { sha256: digest, commitObject };
      }
      const sent = await putOnDrive(file, drivePath);
      if (sent.code !== 0) throw new ExecRefusal('CODE_SHIP_FAILED', `the archive could not be put on Drive: ${short(sent.stderr, 200)}`, {}, 502);
      shipped[key] = { sha256: digest, at: new Date().toISOString(), bytes: statSync(file).size };
      save();
      return { drivePath, sha256: digest, commitObject };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // Which commit: quick, and what is refused (a scope bound to another source, an unknown commit) is said at once.
  async function resolveCode(args) {
    if (code === undefined) throw new ExecRefusal('CODE_UNAVAILABLE', 'code sources are not served here', {}, 503);
    try {
      return await code.resolveRun({ scope: args.scope, source: args.source, ref: args.ref, commit: args.commit });
    } catch (error) {
      throw new ExecRefusal(error.code ?? 'CODE_UNRESOLVED', error.message, error.details ?? {}, error.status ?? 409);
    }
  }

  // The checkout at that commit: may take long (a first archive of a large repository). The
  // shared one per commit is used as committed; if a run changed it, this run gets its own copy
  // (the shared one is left as it is: another run may be using it).
  // Runs that start together at one commit on one machine share one checkout of it: two
  // uploads to the same place would spoil each other.
  const checkingOut = new Map();
  async function checkout(box, resolved, runId) {
    const shared = `${box.paths.code}/${resolved.cache}`;
    const key = `${box.kind}:${box.name}|${shared}`;
    if (!checkingOut.has(key)) checkingOut.set(key, checkoutAt(box, resolved, shared).finally(() => checkingOut.delete(key)));
    const first = await checkingOut.get(key);
    if (first.dirty) {
      // Copied there from the shared one, which is at the commit: nothing to send again.
      const own = await checkoutAt(box, resolved, `${shared}.${runId}`, shared);
      return { ...own, checkout: 'own copy (the shared checkout was modified)', own_dir: true };
    }
    return first;
  }

  async function checkoutAt(box, resolved, where, from = undefined) {
    let result;
    let brought;
    if (box.kind === 'hpc') {
      // On the data node, which is there for such work (the login node is not: the platform cuts an
      // account down for git there), and only when that commit is not there yet.
      const run = box.mover ?? box.heavy ?? box.sh;
      const archive = `${where}.upload-${randomBytes(4).toString('hex')}.tgz`;
      const unpack = (sent) => run(archiveScript({ dir: where, archive, archiveSha: sent.sha256, commit: resolved.commit, commitObject: sent.commitObject }), { timeoutMs: 20 * 60_000, retry: true });
      result = from === undefined ? await unpack({ sha256: '', commitObject: '' }) : await run(copyScript({ dir: where, from, commit: resolved.commit }), { timeoutMs: 20 * 60_000, retry: true });
      // Sent anew once if it did not arrive whole.
      for (let attempt = 0; attempt < 2 && /CODE=NO_ARCHIVE|CODE=ARCHIVE_SHA_MISMATCH/.test(result.out); attempt += 1) {
        try {
          const viaServer = box.shipCode?.();
          if (viaServer) brought = 'by the upload server';
          const fromServer = async () => {
            try {
              if (!/^(https?|git):\/\//.test(resolved.url)) throw new ExecRefusal('CODE_SHIP_FAILED', 'the upload server fetches code from https:// (or git://) addresses only: give the code source such an address', {}, 409);
              return await viaServer({ url: resolved.url, commit: resolved.commit, to: archive, secret: token() });
            } catch (error) {
              // Not sent from this computer instead: the operator's server carries this way.
              throw new ExecRefusal(error.code ?? 'CODE_SHIP_FAILED', error.message, {}, error.status ?? 502);
            }
          };
          result = await unpack(viaServer ? await fromServer() : await ship(resolved, (file) => putFileThere(box, file, archive)));
        } finally {
          await run(`rm -f ${q(archive)}`, { retry: true }).catch(() => undefined);
        }
      }
    } else if (box.canTakeSecret) {
      const secret = token();
      // The token is a shell variable of this one call: stdin, never argv, file or log.
      result = await box.sh(fetchScript({ dir: where, url: resolved.url, commit: resolved.commit }), { input: secret ? `GT=${q(secret)}\n` : '', timeoutMs: 20 * 60_000, retry: true });
    } else {
      const drive = await box.ensureDrive();
      if (drive.state === 'none') throw new ExecRefusal('DRIVE_UNAVAILABLE', `the code reaches Colab through Drive: ${drive.why}`, {}, 409);
      const shippedCode = await ship(resolved);
      result = await box.sh(archiveScript({ dir: where, archive: `${DRIVE}/${shippedCode.drivePath}`, archiveSha: shippedCode.sha256, commit: resolved.commit, commitObject: shippedCode.commitObject }), { timeoutMs: 20 * 60_000, retry: true });
      if (/CODE=ARCHIVE_SHA_MISMATCH|CODE=NO_ARCHIVE/.test(result.out)) {
        delete shipped[`${resolved.source}/${resolved.commit.slice(0, 12)}`];
        save();
      }
    }
    if (result.code === 3 && /CODE=DIRTY/.test(result.out)) {
      return { dirty: true };
    }
    const head = /CODE_HEAD=([0-9a-f]{40})/.exec(result.out)?.[1];
    if (result.code !== 0 || head !== resolved.commit) {
      throw new ExecRefusal('CODE_CHECKOUT_FAILED', `the code could not be checked out at ${resolved.commit.slice(0, 12)}: ${short(clean(tail(result.out, 400)), 400)}`, {}, 502);
    }
    return {
      source: resolved.source,
      commit: resolved.commit,
      chosen_by: resolved.chosen_by,
      dir: where,
      checkout: /CODE=REUSED/.test(result.out) ? 'reused' : 'fetched',
      ...(brought && !/CODE=REUSED/.test(result.out) ? { brought } : {}),
      clean_over_gb: resolved.clean_over_gb,
    };
  }

  // A file of this computer to the supercomputer, in pieces; the archive's own sha256 is checked there.
  async function putFileThere(box, file, path) {
    const size = statSync(file).size;
    const step = 12 * 1024 * 1024;
    const handle = await open(file, 'r');
    try {
      for (let at = 0; at < Math.max(size, 1); at += step) {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(step), 0, step, at);
        const marker = `AGORA_${randomBytes(6).toString('hex')}`;
        // Written at its place, so that a piece sent twice changes nothing.
        const sent = await (box.mover ?? box.heavy ?? box.sh)(`set -e -o pipefail\nmkdir -p "$(dirname ${q(path)})"\n[ ${at} != 0 ] || : > ${q(path)}\nbase64 -d <<'${marker}' | dd of=${q(path)} bs=1M seek=${at / 1048576} conv=notrunc iflag=fullblock status=none\n${buffer.subarray(0, bytesRead).toString('base64')}\n${marker}\n[ "$(stat -c %s ${q(path)})" -ge ${at + bytesRead} ] && echo PIECE_OK\n`, { timeoutMs: 20 * 60_000, retry: true });
        if (sent.code !== 0 || !/PIECE_OK/.test(sent.out)) throw new ExecRefusal('CODE_SHIP_FAILED', `the code could not be sent: ${short(sent.out, 200)}`, {}, 502);
      }
    } finally {
      await handle.close();
    }
  }

  async function record(who, entry) {
    try {
      const done = await code.record({ window: typeof who.window === 'string' ? who.window : who.window?.name ?? who.label ?? 'agora', session_id: who.session_id }, entry);
      return { id: done.recorded };
    } catch (error) {
      // Nothing scoped runs unrecorded: a run that cannot be written down does not start.
      throw new ExecRefusal('RECORD_FAILED', `the run could not be recorded, so it was not started: ${short(`${error.code ?? ''} ${error.message}`, 200)}`, {}, 502);
    }
  }

  // ---- the operations -------------------------------------------------------------------------

  // A results folder is a folder under MyDrive, never MyDrive itself or a way out of it.
  function resultsOf(args) {
    if (args.results === undefined) return undefined;
    const parts = String(args.results).replaceAll('\\', '/').split('/').filter((part) => part !== '');
    if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) {
      throw new ExecRefusal('INVALID_ARGUMENT', 'results must be a folder path under MyDrive for this run, e.g. runs/2026-12/<run>');
    }
    // Given as the path it has on a Colab machine, it is the same folder.
    const folder = parts.join('/').replace(/^(?:content\/drive\/)?MyDrive(?:\/|$)/, '');
    if (folder === '') throw new ExecRefusal('INVALID_ARGUMENT', 'results must be a folder under MyDrive, not MyDrive itself');
    return folder;
  }
  const runIdFor = (scope) => `${scope ?? 'exec'}-${stamp()}-${randomBytes(2).toString('hex')}`;
  const timeoutOf = (args, fallback, max) => Math.round(Math.min(max, Math.max(5, Number(args.timeout_sec ?? fallback))));

  async function exec(box, args, who, target) {
    if (typeof args.command !== 'string' || args.command.trim() === '') {
      throw new ExecRefusal('INVALID_ARGUMENT', 'command is the shell (or with python true, Python) to run');
    }
    // On the supercomputer: where it runs, and for how long at most.
    const launch = box.launch?.(args, timeoutOf(args, 100, 3600));
    if (launch?.plan && args.yes === true) {
      await box.fresh();
      box.ensureRoom(launch.plan);
    }
    const seconds = launch?.seconds ?? timeoutOf(args, 600, 3600);
    const results = resultsOf(args);
    if (box.kind === 'hpc' && results) throw new ExecRefusal('INVALID_ARGUMENT', 'results need a job there: use op job');
    if (args.yes !== true) {
      return { preview: { target, op: 'exec', timeout_sec: seconds, ...(launch ? { runs_on: launch.where } : {}), ...(args.scope ? { scope: args.scope, code: 'resolved, checked out and recorded as a run when yes' } : {}), ...(results ? { results: `${DRIVE}/${results}` } : {}) } };
    }
    const runId = runIdFor(args.scope);
    const startedAt = new Date().toISOString();
    const drive = results ? await box.ensureDrive() : undefined;
    if (drive?.state === 'none') {
      throw new ExecRefusal('DRIVE_UNAVAILABLE', `results go to Drive, which is not mounted there: ${drive.why ?? 'unknown'}`, {}, 409);
    }
    const resultsDir = results ? `${drive.path ?? DRIVE}/${results}` : undefined;
    const codeInfo = args.scope ? await checkout(box, await resolveCode(args), runId) : undefined;
    const run = `${box.paths.work}/${runId}`;
    const recorded = codeInfo ? await record(who, { kind: 'run', source: codeInfo.source, commit: codeInfo.commit, scope: args.scope, run_id: runId, target, ...(results ? { receipt: `drive:${results}` } : {}) }) : undefined;
    const file = args.python === true ? 'command.py' : 'command.sh';
    const script = `set -u
R=${q(run)}; mkdir -p "$R/logs" "$R/.agora"
printf '%s' ${q(b64(args.command))} | base64 -d > "$R/.agora/${file}"
export RUN_ID=${q(runId)} RUN_DIR="$R"${resultsDir ? ` RESULTS_DIR=${q(resultsDir)}` : ''}${codeInfo ? ` CODE_DIR=${q(codeInfo.dir)} CODE_COMMIT=${q(codeInfo.commit)}` : ''}
cd ${q(args.cwd ?? codeInfo?.dir ?? run)} 2>/dev/null || cd "$R"
${launch ? `${launch.before}\n` : ''}timeout ${seconds + (launch?.wait ?? 0)} ${launch?.prefix ?? ''}${args.python === true ? 'python3' : 'bash'} "$R/.agora/${file}" > "$R/logs/exec.log" 2>&1; E=$?
tail -c ${OUT_BYTES} "$R/logs/exec.log"
printf '\\n__EXIT=%s\\n' "$E"
`;
    const release = launch?.plan ? box.hold(launch.plan) : () => undefined;
    const result = await (box[launch?.on] ?? box.sh)(script, { timeoutMs: (seconds + (launch?.wait ?? 0) + 120) * 1000 }).finally(release);
    // The last marker is the command's own status; without one the shell itself broke off.
    const marks = [...result.out.matchAll(/__EXIT=(\d+)/g)];
    const mark = marks.at(-1);
    const exit = mark ? Number(mark[1]) : null;
    const output = mark ? result.out.slice(0, mark.index).replace(/\n$/, '') + result.out.slice(mark.index + mark[0].length).replace(/^\n/, '') : result.out;
    const answer = {
      run_id: runId,
      exit,
      ...(exit === null ? { error: `the shell ended before the command did (exit ${result.code})` } : {}),
      ...(exit === 124 ? { timed_out: true } : {}),
      ...(launch ? { ran_on: launch.where } : {}),
      ...(launch?.plan && exit !== 0 && /Unable to allocate|Requested nodes are busy|allocation.*(?:revoked|cancel)/i.test(output) ? { note: 'no free place within two minutes: hand it in as a job, which waits its turn' } : {}),
      output: clean(tail(output)),
      log: `${run}/logs/exec.log`,
      ...(codeInfo ? { code: { source: codeInfo.source, commit: codeInfo.commit, dir: codeInfo.dir, checkout: codeInfo.checkout, ...(codeInfo.brought ? { brought: codeInfo.brought } : {}) }, recorded } : {}),
    };
    if (results) {
      // Like a job: checked on Drive; what is large can be removed later (op clean).
      const entry = { run_id: runId, target, started_at: startedAt, run_dir: run, results, results_dir: resultsDir, ...(drive.remote ? { drive_remote: drive.remote } : {}), ...(codeInfo ? { scope: args.scope, source: codeInfo.source, commit: codeInfo.commit, clean_over_gb: codeInfo.clean_over_gb, ...(codeInfo.own_dir ? { code_dir: codeInfo.dir } : {}) } : {}), owner: { session_id: who.session_id, window: who.window } };
      await finish(box, entry);
      answer.check = entry.check;
      answer.cleanup = entry.cleanup;
      if (entry.cleanup?.folders) {
        jobs.push({ name: 'exec', state: 'done', phase: 'verified', ended_at: new Date().toISOString(), ...entry });
        save();
      }
    }
    return answer;
  }

  function localFiles(from, limit) {
    if (typeof from !== 'string' || !isAbsolute(from) || !existsSync(from)) {
      throw new ExecRefusal('INVALID_ARGUMENT', 'from is an absolute path of a file or folder on this computer');
    }
    const files = [];
    let bytes = 0;
    const walk = (path) => {
      const info = statSync(path);
      if (info.isDirectory()) {
        for (const name of readdirSync(path)) {
          if (name !== '.git' && name !== 'node_modules' && name !== '__pycache__') walk(join(path, name));
        }
        return;
      }
      files.push({ path, rel: statSync(from).isDirectory() ? relative(from, path).split('\\').join('/') : basename(path), bytes: info.size });
      bytes += info.size;
      if (files.length > MAX_FILES || bytes > limit) {
        throw new ExecRefusal('TOO_LARGE', `more than ${MAX_FILES} files or ${Math.round(limit / 1048576)} MB: put large data on Drive instead`);
      }
    };
    walk(from);
    return { files, bytes };
  }

  async function upload(box, args, target) {
    const { files, bytes } = localFiles(args.from, box.limit);
    const to = String(args.to ?? `${box.paths.work}/uploads`);
    if (!to.startsWith('/')) throw new ExecRefusal('INVALID_ARGUMENT', 'to is an absolute path on the machine');
    if (args.yes !== true) {
      return { preview: { target, op: 'upload', files: files.length, bytes, to } };
    }
    const placed = [];
    for (const file of files) {
      const data = readFileSync(file.path);
      const local = sha256(data);
      const path = `${to}/${file.rel}`;
      const text = data.toString('base64');
      if (box.kind !== 'colab') {
        const marker = `AGORA_${randomBytes(6).toString('hex')}`;
        // On the supercomputer the data node writes and checks it: the login node is for light work.
        const result = await (box.mover ?? box.heavy ?? box.sh)(`set -e\nmkdir -p "$(dirname ${q(path)})"\nbase64 -d > ${q(path)} <<'${marker}'\n${text}\n${marker}\nsha256sum ${q(path)} | cut -c1-64\n`, { timeoutMs: 10 * 60_000 });
        if (result.code !== 0) throw new ExecRefusal('UPLOAD_FAILED', short(result.out, 300), {}, 502);
        placed.push({ path, bytes: data.length, sha256: result.out.trim().split('\n').pop(), local });
      } else {
        for (let at = 0, first = true; at < text.length || first; at += CHUNK, first = false) {
          const piece = text.slice(at, at + CHUNK);
          const result = await box.sh(`set -e\nmkdir -p "$(dirname ${q(path)})"\nprintf '%s' ${q(piece)} | base64 -d ${first ? '>' : '>>'} ${q(path)}\n`, { timeoutMs: 5 * 60_000 });
          if (result.code !== 0) throw new ExecRefusal('UPLOAD_FAILED', short(result.out, 300), {}, 502);
        }
        const check = await box.sh(`sha256sum ${q(path)} | cut -c1-64`, { timeoutMs: 120_000 });
        placed.push({ path, bytes: data.length, sha256: check.out.trim().split('\n').pop(), local });
      }
    }
    const bad = placed.filter((file) => file.sha256 !== file.local);
    if (bad.length > 0) {
      throw new ExecRefusal('UPLOAD_MISMATCH', `${bad.length} file(s) arrived different: ${bad.slice(0, 3).map((file) => file.path).join(', ')}`, {}, 502);
    }
    return { uploaded: placed.length, bytes, files: placed.slice(0, 50).map(({ path, bytes: size, sha256: digest }) => ({ path, bytes: size, sha256: digest })), ...(placed.length > 50 ? { more: placed.length - 50 } : {}) };
  }

  async function download(box, args, target) {
    const from = String(args.from ?? '');
    const to = String(args.to ?? '');
    if (!from.startsWith('/') || !isAbsolute(to)) {
      throw new ExecRefusal('INVALID_ARGUMENT', 'from is an absolute path on the machine, to an absolute path on this computer');
    }
    if (!existsSync(dirname(to))) throw new ExecRefusal('INVALID_ARGUMENT', `the folder ${dirname(to)} does not exist here`);
    if (existsSync(to) && args.overwrite !== true) throw new ExecRefusal('EXISTS', `${to} exists: pass overwrite true to replace it`, {}, 409);
    // Its size first: a file that is too large is not read through for nothing.
    // On the supercomputer read and checked on the data node: the login node is for light work.
    const near = box.mover ?? box.heavy ?? box.sh;
    const info = await near(`[ -f ${q(from)} ] && stat -L -c %s ${q(from)}`, { timeoutMs: 180_000, retry: true });
    const size = Number(info.out.trim().split('\n').at(-1) || NaN);
    if (info.code !== 0 || !Number.isFinite(size)) throw new ExecRefusal('NOT_FOUND', `${from} is not a file there`, {}, 404);
    if (size > box.limit) throw new ExecRefusal('TOO_LARGE', `${from} is ${Math.round(size / 1048576)} MB: put it on Drive instead`);
    if (args.yes !== true) return { preview: { target, op: 'download', from, to, bytes: size } };
    const hashed = await near(`sha256sum ${q(from)} | cut -c1-64`, { timeoutMs: 180_000, retry: true });
    const remoteSha = hashed.out.trim().split('\n').at(-1);
    const parts = [];
    const step = box.kind !== 'colab' ? box.limit : 135_000;
    for (let index = 0; index * step < Math.max(size, 1); index += 1) {
      const result = await near(`dd if=${q(from)} bs=${step} skip=${index} count=1 2>/dev/null | base64 -w0; echo`, { timeoutMs: 10 * 60_000, retry: true });
      if (result.code !== 0) throw new ExecRefusal('DOWNLOAD_FAILED', short(result.out, 300), {}, 502);
      parts.push(Buffer.from(result.out.trim().split('\n').pop(), 'base64'));
    }
    const data = Buffer.concat(parts).subarray(0, size);
    if (sha256(data) !== remoteSha) throw new ExecRefusal('DOWNLOAD_MISMATCH', 'the file arrived different from the one there', {}, 502);
    writeFileSync(to, data);
    return { downloaded: to, bytes: data.length, sha256: remoteSha };
  }

  async function job(box, args, who, target) {
    if (typeof args.command !== 'string' || args.command.trim() === '') {
      throw new ExecRefusal('INVALID_ARGUMENT', 'command is the shell to run as the job');
    }
    const results = resultsOf(args);
    const planned = box.plan?.(args);
    if (planned) {
      const folder = args.drive?.folder;
      if (![undefined, 'mount'].includes(args.drive) && (args.drive === null || typeof args.drive !== 'object' || Array.isArray(args.drive) || (folder !== undefined && (typeof folder !== 'string' || folder.split(/[\\/]/).includes('..'))))) throw new ExecRefusal('INVALID_ARGUMENT', 'drive is "mount" or {folder?, read_only?}: Drive, or that folder of it, at $DRIVE_DIR while the job runs');
      // Said with the preview as well, so that nobody prepares what will be refused.
      await box.fresh();
      box.ensureRoom(planned.plan);
    }
    if (args.yes !== true) {
      return { preview: { target, op: 'job', ...(planned ? { plan: planned.plan, at_most: planned.cost, ...(await box.estimate?.(planned.plan).catch(() => ({}))), ...(box.driveNote?.(args) ? { drive_note: box.driveNote(args) } : {}) } : {}), ...(results ? { results: box.kind === 'hpc' ? `MyDrive/${results}, copied when the job ends` : `${DRIVE}/${results}` } : { note: 'without results nothing is checked on Drive and the work folder is kept' }), ...(args.scope ? { scope: args.scope } : {}) } };
    }
    const runId = runIdFor(args.scope);
    const resolved = args.scope ? await resolveCode(args) : undefined;
    const run = `${box.paths.work}/${runId}`;
    let drivePath = DRIVE;
    // On the supercomputer the job writes its results beside it, and AGORA copies them to Drive.
    let resultsDir = results ? (box.kind === 'hpc' ? `${run}/results` : `${drivePath}/${results}`) : undefined;
    const entry = {
      run_id: runId,
      target,
      name: short(args.name ?? runId, 80),
      state: 'running',
      phase: resolved ? 'preparing code' : 'starting',
      preparing: true,
      started_at: new Date().toISOString(),
      run_dir: run,
      ...(results ? { results, results_dir: resultsDir } : {}),
      ...(resolved ? { scope: args.scope, source: resolved.source, commit: resolved.commit, clean_over_gb: resolved.clean_over_gb } : {}),
      owner: { session_id: who.session_id, label: who.label, window: who.window, conversation_id: who.conversation_id },
      next_at: Date.now() + pollMs,
      ...(planned ? { plan: planned.plan, at_most: planned.cost } : {}),
      // Left to AGORA: the job may be moved to a queue with room when it waits.
      ...(box.kind === 'hpc' && ['queue', 'partition', 'preset'].every((key) => args[key] === undefined) ? { free: true } : {}),
    };
    jobs.push(entry);
    save();
    // The code, the start and the run record happen here; a long checkout does not hold the call.
    const begun = (async () => {
      try {
        // Drive first (Thunder mounts it where Colab has it); a job with results needs it.
        const drive = results !== undefined || box.kind !== 'hpc' ? await box.ensureDrive() : { state: 'none' };
        if (results !== undefined && drive.state === 'none') {
          throw new ExecRefusal('DRIVE_UNAVAILABLE', `results go to Drive, which is not mounted there: ${drive.why ?? 'unknown'}`, {}, 409);
        }
        drivePath = drive.path ?? DRIVE;
        if (results && box.kind !== 'hpc') {
          resultsDir = `${drivePath}/${results}`;
          entry.results_dir = resultsDir;
          if (drive.remote) entry.drive_remote = drive.remote;
        }
        const codeInfo = resolved ? await checkout(box, resolved, runId) : undefined;
        if (codeInfo) {
          entry.code = { source: codeInfo.source, commit: codeInfo.commit, dir: codeInfo.dir, checkout: codeInfo.checkout, ...(codeInfo.brought ? { brought: codeInfo.brought } : {}) };
          if (codeInfo.own_dir) entry.code_dir = codeInfo.dir;
          // Written down before it runs: a run that cannot be recorded does not start.
          entry.recorded = await record(who, { kind: 'run', source: codeInfo.source, commit: codeInfo.commit, scope: args.scope, run_id: runId, target, ...(results ? { receipt: `drive:${results}` } : {}) });
        }
        entry.phase = 'starting';
        const hooks = args.drive !== undefined ? await box.driveHooks?.(run, args.drive, entry.plan?.array !== undefined) : undefined;
        const runner = jobScript({
          drive: box.kind === 'hpc' ? run : drivePath,
          array: entry.plan?.array !== undefined,
          before: [box.before, hooks?.before].filter(Boolean).join('\n'),
          after: hooks?.after,
          runDir: run,
          cwd: args.cwd ?? codeInfo?.dir ?? run,
          results: resultsDir,
          env: { ...box.env, ...(hooks ? { DRIVE_DIR: hooks.path } : {}), RUN_ID: runId, RUN_DIR: run, ...(resultsDir ? { RESULTS_DIR: resultsDir } : box.kind === 'hpc' ? { RESULTS_DIR: `${run}/results` } : {}), ...(codeInfo ? { CODE_DIR: codeInfo.dir, CODE_COMMIT: codeInfo.commit } : {}) },
        });
        if (box.submit) {
          await handIn(box, entry, { command: args.command, runner, driveMode: args.drive });
          return;
        }
        // Written down before it is started: a service that stops now asks for it when it is back.
        save();
        const started = await box.sh(`set -e
R=${q(run)}; mkdir -p "$R/.agora" "$R/logs"
printf '%s' ${q(b64(args.command))} | base64 -d > "$R/.agora/command.sh"
printf '%s' ${q(b64(runner))} | base64 -d > "$R/.agora/job.sh"
setsid nohup bash "$R/.agora/job.sh" </dev/null >/dev/null 2>&1 &
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -f "$R/.agora/pid" ] && break; sleep 0.5; done
echo "JOB_STARTED=$(cat "$R/.agora/pid" 2>/dev/null)"
`, { timeoutMs: 120_000 });
        if (!/JOB_STARTED=\d+/.test(started.out)) {
          throw new ExecRefusal('JOB_NOT_STARTED', short(clean(started.out), 300), {}, 502);
        }
        entry.phase = 'running';
      } catch (error) {
        entry.state = 'failed';
        entry.phase = 'failed';
        entry.ended_at = new Date().toISOString();
        entry.error = short(clean(`${error.code ?? 'FAILED'}: ${error.message}`), 300);
        await tell(entry, `${entry.name} (${runId}) on ${target} did not start: ${entry.error}`);
      } finally {
        delete entry.preparing;
        save();
      }
    })();
    // A start without a checkout is quick: answer with how it went. With one, answer within 20 s either way.
    await Promise.race([begun, new Promise((done) => setTimeout(done, 20_000).unref?.())]);
    return {
      ...view(entry),
      run_dir: run,
      ...(resultsDir ? { results: resultsDir } : {}),
      ...(entry.code ? { code: entry.code } : resolved ? { code: { source: resolved.source, commit: resolved.commit } } : {}),
      ...(entry.recorded ? { recorded: entry.recorded } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      note: entry.state === 'failed' ? undefined : `AGORA follows it and writes to you when it ends: results ${box.kind === 'hpc' ? 'copied to and ' : ''}checked on Drive; the work folder stays until somebody decides to clean it. poll shows it meanwhile${box.kind === 'hpc' ? '; do not wait for it' : ''}.`,
    };
  }

  const view = (entry) => ({
    run_id: entry.run_id,
    target: entry.target,
    name: entry.name,
    state: entry.state,
    phase: entry.phase,
    started_at: entry.started_at,
    ...(entry.ended_at ? { ended_at: entry.ended_at } : {}),
    ...(entry.exit !== undefined ? { exit: entry.exit } : {}),
    ...(entry.results ? { results: entry.results } : {}),
    ...(entry.check ? { check: entry.check } : {}),
    ...(entry.cleanup ? { cleanup: entry.cleanup } : {}),
    ...(entry.commit ? { commit: entry.commit.slice(0, 12) } : {}),
    ...(entry.recorded ? { recorded: entry.recorded } : {}),
    ...(entry.slurm_id ? { job_id: entry.slurm_id } : {}),
    ...(entry.plan ? { asked: { queue: entry.plan.queue, nodes: entry.plan.nodes, cpus: entry.plan.cpus, gpus: entry.plan.gpus, mem_gb: entry.plan.mem_gb, hours: entry.plan.hours, ...(entry.plan.array ? { array: entry.plan.array.text } : {}) } } : {}),
    ...(entry.use && Object.keys(entry.use).length > 0 ? { used: entry.use } : {}),
    ...(entry.how && entry.how !== 'COMPLETED' ? { slurm: entry.how } : {}),
    ...(entry.parts ? { parts: entry.parts } : {}),
    ...(entry.waiting_for ? { waiting_for: entry.waiting_for } : {}),
    ...(entry.error ? { error: entry.error } : {}),
  });

  async function look(box, entry) {
    if (box.look) {
      const seen = await box.look(entry);
      entry.use = seen.use;
      entry.how = seen.how;
      if (seen.phase === 'pending' && seen.reason) entry.waiting_for = seen.reason;
      else delete entry.waiting_for;
      if (seen.advice) entry.advice = seen.advice;
      if (seen.parts) entry.parts = seen.parts;
      return { phase: seen.phase, exit: seen.exit, cap: false, log: clean(seen.log) };
    }
    const result = await box.sh(`A=${q(`${entry.run_dir}/.agora`)}
echo "PHASE=$(cat "$A/phase" 2>/dev/null || echo unknown)"
echo "EXIT=$(cat "$A/exit" 2>/dev/null)"
P=$(cat "$A/pid" 2>/dev/null); if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then echo ALIVE=1; else echo ALIVE=0; fi
grep -qi "upload limit\\|uploadLimitExceeded" "$HOME/.cache/agora-rclone-mount.log" 2>/dev/null && echo UPLOAD_CAP=1
echo ---LOG---
tail -c 3000 ${q(`${entry.run_dir}/logs/run.log`)} 2>/dev/null
`, { timeoutMs: 120_000, retry: true });
    const phase = /PHASE=(\S+)/.exec(result.out)?.[1] ?? 'unknown';
    const alive = /ALIVE=1/.test(result.out);
    return {
      phase: phase === 'running' && !alive ? 'lost' : phase,
      exit: /EXIT=(\d+)/.exec(result.out)?.[1],
      cap: /UPLOAD_CAP=1/.test(result.out),
      log: clean(result.out.split('---LOG---\n')[1] ?? ''),
    };
  }

  // What Drive itself holds in a results folder: each file with its size, time and sha256, and
  // the text of RECEIPT.json, read from Drive's side, never through a mount's cache.
  async function driveView(box, entry) {
    if (box.kind !== 'thunder') {
      return listOnDrive(entry.results);
    }
    const remote = remoteOf(entry.drive_remote ?? 'gdrive:', entry.results);
    const seen = await box.sh(`# the mount uploads what was written; wait until it has nothing left to upload
for _ in $(seq 1 180); do
  S=$(rclone rc vfs/stats --url http://127.0.0.1:5572 2>/dev/null | python3 -c 'import json,sys; c=json.load(sys.stdin)["diskCache"]; print(int(c["uploadsInProgress"])+int(c["uploadsQueued"]))' 2>/dev/null)
  [ "$S" = 0 ] && break; sleep 5
done
L=$(rclone lsjson -R --files-only --hash --hash-type sha256 ${q(remote)} 2>/dev/null | head -c 8000000) && echo LIST=OK
echo ---LIST---; printf '%s\\n' "$L"
echo ---RECEIPT---; rclone cat ${q(`${remote}/RECEIPT.json`)} 2>/dev/null | head -c 2000000`, { timeoutMs: 20 * 60_000 });
    if (!/LIST=OK/.test(seen.out)) return undefined;
    const listed = seen.out.split('---LIST---\n')[1]?.split('---RECEIPT---')[0] ?? '';
    const receipt = (seen.out.split('---RECEIPT---\n')[1] ?? '').trim();
    try {
      return { entries: JSON.parse(listed.trim() || '[]'), ...(receipt ? { receipt } : {}) };
    } catch {
      return undefined;
    }
  }

  // A receipt that is there and did not come is not "no receipt".
  const unread = (view) => view.receipt === undefined && view.entries.some((file) => file.Path === 'RECEIPT.json');
  /** Whether Drive holds this run's results: new files, and a receipt whose sha256s Drive confirms. */
  function judge(entry, view) {
    const since = Date.parse(entry.started_at) - 120_000;
    const byPath = new Map(view.entries.map((file) => [String(file.Path), file]));
    const fresh = view.entries.filter((file) => Number(file.Size) > 0 && !/^run(-\d+)?\.log$/.test(String(file.Path)) && !String(file.Path).startsWith('.agora') && Date.parse(file.ModTime) >= since);
    const check = {
      on_drive: entry.results,
      files: view.entries.length,
      bytes: view.entries.reduce((sum, file) => sum + Number(file.Size ?? 0), 0),
      new_files: fresh.length,
      checked_by: 'drive',
    };
    let receiptOk = true;
    if (unread(view)) {
      receiptOk = false;
      check.receipt = 'is there and could not be read';
    } else if (view.receipt !== undefined) {
      let pairs = [];
      try {
        const doc = JSON.parse(view.receipt);
        // The list of files under one of the names receipts use, else the receipt itself: a list of
        // {path|file|name, sha256}, or a map of path to sha256.
        const files = ['files', 'artifacts', 'outputs', 'results'].map((key) => doc?.[key]).find((one) => one !== null && typeof one === 'object') ?? doc;
        pairs = Array.isArray(files) ? files.map((file) => [file?.path ?? file?.file ?? file?.name ?? file?.relative_path, file?.sha256]) : Object.entries(files);
      } catch {
        pairs = undefined;
      }
      const inside = (rel) => typeof rel === 'string' && rel !== '' && !rel.startsWith('/') && !/^[A-Za-z]:/.test(rel) && !rel.replaceAll('\\', '/').split('/').includes('..');
      const good = (pairs ?? []).filter(([rel, sum]) => inside(rel) && typeof sum === 'string' && byPath.get(rel.replaceAll('\\', '/'))?.Hashes?.sha256?.toLowerCase() === sum.toLowerCase()).length;
      const total = pairs?.length ?? 0;
      receiptOk = pairs !== undefined && total > 0 && good === total;
      check.receipt = pairs === undefined ? 'unreadable' : `${receiptOk ? 'ok' : 'bad'} (${good} of ${total} confirmed by Drive's sha256)`;
    }
    check.verified = fresh.length > 0 && receiptOk;
    return check;
  }

  /** After a run with results: checked on Drive, and how large what is left on the machine is. Nothing is removed. */
  async function finish(box, entry) {
    let verified = false;
    if (entry.results && box.toDrive) {
      const copied = await box.toDrive(entry.results_dir, entry.results, entry.run_id);
      if (copied.code !== 0) {
        entry.check = { on_drive: entry.results, verified: false, why: `the results could not be copied to Drive (${short(clean(copied.detail), 200)}); they are still at ${entry.results_dir}: hpc_call drive copy` };
        entry.cleanup = { removed: false, why: 'results not confirmed on Drive: everything is kept' };
        return;
      }
    }
    if (entry.results) {
      let view;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        view = await driveView(box, entry).catch(() => undefined);
        // Colab writes to Drive a little after the program, and Drive gives a sha256 a little after the upload.
        const pending = view === undefined || view.entries.length === 0 || view.entries.some((file) => !file.Hashes?.sha256) || unread(view);
        if (!pending) break;
        await new Promise((done) => setTimeout(done, retryMs));
      }
      entry.check = view === undefined
        ? { on_drive: entry.results, verified: false, why: 'Drive could not be read from its side' }
        : judge(entry, view);
      verified = entry.check.verified;
    }
    if (!verified) {
      entry.cleanup = { removed: false, why: entry.results ? 'results not confirmed on Drive: everything is kept' : 'no results were named: the work folder is kept' };
      return;
    }
    const { large, small } = await leftOf(box, entry);
    const list = (items) => items.map((one) => `${one.path} (${one.size_gb} GB)`).join(', ');
    entry.cleanup = {
      removed: false,
      ...(large.length ? { folders: large } : {}),
      why: large.length ? `still there: ${list(large)}; when it is certain that nobody needs it, compute_exec clean {run_id} shows what would go` : `kept below ${entry.clean_over_gb ?? 1} GB: ${list(small)}`,
    };
  }

  /** The folders of a run on its machine, by the size rule. */
  async function leftOf(box, entry) {
    const large = [];
    const small = [];
    for (const path of [entry.run_dir, entry.code_dir].filter(Boolean)) {
      const sized = await (box.mover ?? box.heavy ?? box.sh)(`[ -d ${q(path)} ] && du -sk ${q(path)} 2>/dev/null | cut -f1`, { timeoutMs: 10 * 60_000, retry: true });
      const size_gb = Math.round((Number(sized.out.trim().split('\n').pop()) / 1048576) * 100) / 100;
      if (sized.out.trim() !== '') (size_gb >= (entry.clean_over_gb ?? 1) ? large : small).push({ path, size_gb });
    }
    return { large, small };
  }

  /** Whether Drive holds the results at this moment, as it did when the run was checked. */
  async function stillOnDrive(box, entry) {
    const seen = await driveView(box, entry).catch(() => undefined);
    if (seen === undefined) return 'Drive could not be read now';
    const now = judge(entry, seen);
    return now.verified && now.new_files >= entry.check.new_files ? undefined : `Drive no longer holds at ${entry.results} what was checked there (${now.new_files} of ${entry.check.new_files} files)`;
  }

  // Deleting is a decision of whoever ran the work or hands it out: never AGORA's own.
  async function cleanRun(box, args, who, name) {
    const entry = jobs.find((one) => one.run_id === args.run_id);
    if (!entry) throw new ExecRefusal('UNKNOWN_RUN', `no job ${short(args.run_id, 100)}`, {}, 404);
    if (entry.target !== name) throw new ExecRefusal('INVALID_ARGUMENT', `${entry.run_id} ran on ${entry.target}`);
    if (entry.state === 'running' || entry.cleaning) throw new ExecRefusal('JOB_RUNNING', `${entry.run_id} is not over`, {}, 409);
    if (!entry.check?.verified) throw new ExecRefusal('NOT_VERIFIED', 'its results were not confirmed on Drive, so nothing of it is removed', { run_dir: entry.run_dir }, 409);
    const { large, small } = await leftOf(box, entry);
    if (large.length === 0) return { run_id: entry.run_id, removed: false, why: small.length ? `below ${entry.clean_over_gb ?? 1} GB: ${small.map((one) => `${one.path} (${one.size_gb} GB)`).join(', ')}` : 'nothing of it is there any more' };
    const missing = await stillOnDrive(box, entry);
    if (missing !== undefined) throw new ExecRefusal('NOT_VERIFIED', `${missing}: nothing is removed`, {}, 409);
    if (args.yes !== true) {
      // What is in there and not among the results has no other copy that AGORA knows of.
      const inside = entry.results_dir?.startsWith(`${entry.run_dir}/`) ? ` -not -path ${q(`${entry.results_dir}/*`)}` : '';
      const found = await (box.mover ?? box.heavy ?? box.sh)(`cd ${q(entry.run_dir)} && find ${q(entry.run_dir)} -type f -not -path '*/.agora/*' -not -path '*/logs/*'${inside} -printf '%s %P\\n' | sort -rn | awk '{ n += 1; s += $1 } n <= 8 { print } END { printf "TOTAL %d %.0f\\n", n, s }'`, { timeoutMs: 10 * 60_000, retry: true });
      const [, files = '0', bytes = '0'] = /TOTAL (\d+) (\d+)/.exec(found.out) ?? [];
      const largest = found.out.split('\n').flatMap((line) => { const one = /^(\d+) (.+)$/.exec(line.trim()); return one ? [`${one[2]} (${Math.round(Number(one[1]) / 1048576)} MB)`] : []; });
      return { preview: {
        run_id: entry.run_id, target: entry.target, ran_by: entry.owner?.window ?? 'operator', would_remove: large, results: `on Drive at ${entry.results}, confirmed now`,
        not_in_results: Number(files) > 0 ? { files: Number(files), mb: Math.round(Number(bytes) / 1048576), largest } : 'nothing',
        note: 'cannot be undone; what is not in the results is lost. With yes it is removed and recorded under your name',
      } };
    }
    const unsent = box.kind === 'hpc'
      // What a job wrote into its mount of Drive and what did not get there is only in the cache in its folder.
      ? await box.heavy(`[ ! -d ${q(`${entry.run_dir}/.agora`)} ] || find ${q(`${entry.run_dir}/.agora`)} -path '*/vfsMeta/*' -type f -exec grep -lE '"Dirty": *true' {} + | wc -l; echo LOOKED`, { timeoutMs: 10 * 60_000, retry: true }) : undefined;
    if (unsent !== undefined && (!/LOOKED/.test(unsent.out) || Number(/^\s*(\d+)\s*$/m.exec(unsent.out)?.[1] ?? 0) > 0)) {
      throw new ExecRefusal('UNSENT_FILES', `${entry.run_dir} holds files that its mount of Drive did not send: their only copy`, {}, 409);
    }
    const by = who.window ?? who.label ?? 'agora';
    entry.cleaning = true;
    const work = (async () => {
      const removed = [];
      const kept = [];
      for (const { path, size_gb } of large) {
        const gone = await (box.mover ?? box.heavy ?? box.sh)(`rm -rf ${q(path)} && echo REMOVED`, { timeoutMs: 20 * 60_000 });
        if (!/REMOVED/.test(gone.out)) {
          kept.push(`${path} (${size_gb} GB, could not be removed)`);
          continue;
        }
        const item = { path, size_gb };
        if (entry.source) {
          try {
            item.recorded = await record({ window: by, session_id: who.session_id }, {
              kind: 'remove', source: entry.source, target: entry.target, size_gb,
              note: short(`${path}, results checked at ${entry.results}`, 300),
              scope: entry.scope, run_id: entry.run_id, commit: entry.commit,
            });
          } catch (error) {
            item.record_error = short(error.message, 200);
          }
        }
        removed.push(item);
      }
      entry.cleanup = {
        removed: removed.length > 0, by,
        ...(removed.length ? { items: removed, size_gb: Math.round(removed.reduce((sum, item) => sum + item.size_gb, 0) * 100) / 100 } : {}),
        ...(kept.length ? { why: kept.join(', ') } : {}),
      };
    })().finally(() => {
      delete entry.cleaning;
      save();
    });
    const told = () => (entry.cleanup.removed ? `${entry.name} (${entry.run_id}) on ${entry.target}: ${by} removed ${entry.cleanup.size_gb} GB of its work folder${entry.source ? ', recorded' : ''}.` : `${entry.run_id}: ${entry.cleanup.why}`);
    const quick = await Promise.race([work.then(() => true), new Promise((done) => setTimeout(() => done(false), 25_000).unref?.())]);
    if (!quick) void work.then(() => tell(entry, told(), 'cleaned'), () => undefined);
    // Whoever ran it hears of it when somebody else decided.
    else if (entry.owner?.session_id !== undefined && entry.owner.session_id !== who.session_id) void tell(entry, told(), 'cleaned');
    return quick ? { run_id: entry.run_id, ...entry.cleanup } : { run_id: entry.run_id, note: 'being removed: AGORA writes when that is done' };
  }

  // Waiting for room holds nobody up: after a while the job is moved where there is room, or the
  // one who handed it in hears what to do meanwhile.
  async function waited(box, entry) {
    const waitMs = Number(env.ACM_HPC_WAIT_SEC ?? 600) * 1000;
    if (Date.now() - Date.parse(entry.started_at) < waitMs || Date.now() < (entry.wait_look_at ?? 0)) return;
    entry.wait_look_at = Date.now() + Math.max(waitMs / 2, 1000);
    const said = await box.waiting(entry, { move: entry.free === true }).catch(() => undefined);
    if (said === undefined) return;
    if (said.plan) {
      entry.plan = said.plan;
      entry.moves = (entry.moves ?? 0) + 1;
      delete entry.told_waiting;
      save();
      await tell(entry, said.text, `moved-${entry.moves}`);
      return;
    }
    if (entry.told_waiting) return;
    entry.told_waiting = true;
    save();
    await tell(entry, said.text, 'waiting');
  }

  async function tell(entry, text, about = entry.state) {
    const owner = entry.owner;
    say(`[compute] ${text}`);
    if (!owner?.conversation_id || typeof adminToken !== 'function' || !coreUrl) return;
    const send = (extra) => fetchImpl(`${coreUrl}/api/v1/conversations/${encodeURIComponent(owner.conversation_id)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() },
      body: JSON.stringify({ body: `[compute] ${text}`.slice(0, 1800), recipient_session_ids: [owner.session_id], idempotency_key: `compute-${entry.run_id}-${about}`, ...extra }),
    }).then((response) => response.json()).catch(() => ({ ok: false }));
    const first = owner.window ? await send({ to_windows: [owner.window] }) : { ok: false };
    if (!first.ok) await send({});
  }

  // One finishing per run, whether a poll or the round gets there first.
  const finishing = new Set();
  /**
   * Hands a job to Slurm. Where the account has as many jobs there as the platform takes, it waits
   * here (phase "waiting to hand in") and is handed in by the follow-up once others have ended:
   * work is not lost for the queue being full, and its session is told once.
   */
  const handInMs = () => Number(env.ACM_HPC_HAND_IN_SEC ?? 60) * 1000;
  async function handIn(box, entry, given) {
    try {
      const handed = await box.submit(entry, given);
      entry.slurm_id = handed.job_id;
      entry.phase = 'pending';
      entry.next_at = Date.now() + Math.min(pollMs, 20_000);
      delete entry.hand_in;
      return true;
    } catch (error) {
      if (error.code !== 'SUBMIT_FULL') throw error;
      entry.hand_in = given;
      entry.phase = 'waiting to hand in';
      entry.next_at = Date.now() + handInMs();
      if (entry.waiting_since === undefined) {
        entry.waiting_since = new Date().toISOString();
        await tell(entry, `${entry.name} (${entry.run_id}) on ${entry.target} waits here to be handed in: ${error.message}. AGORA hands it in as soon as jobs of the account end; stop withdraws it.`);
      }
      save();
      return false;
    }
  }

  async function follow(entry) {
    if (finishing.has(entry.run_id) || entry.state !== 'running') return;
    const target = parseTarget(entry.target);
    let box;
    try {
      box = await machine(target, 'operator');
    } catch (error) {
      // A login that does not work just now says nothing about the job.
      if (target.kind === 'hpc') throw error;
      entry.phase = 'machine gone';
      entry.state = 'lost';
      entry.ended_at = new Date().toISOString();
      await tell(entry, `${entry.name} (${entry.run_id}): ${target.name} is gone (${short(error.message, 120)}).`);
      return;
    }
    if (entry.hand_in !== undefined) {
      try {
        await handIn(box, entry, entry.hand_in);
      } catch (error) {
        Object.assign(entry, { state: 'failed', phase: 'failed', ended_at: new Date().toISOString(), error: short(clean(`${error.code ?? 'FAILED'}: ${error.message}`), 300) });
        delete entry.hand_in;
        await tell(entry, `${entry.name} (${entry.run_id}) on ${entry.target} did not start: ${entry.error}`);
      }
      return;
    }
    const seen = await look(box, entry);
    if (entry.unsure !== undefined) {
      // Was it started before this service stopped? Asked for a while, for the start may take a moment.
      entry.unsure ||= Date.now();
      if (seen.phase === 'unknown' && Date.now() - entry.unsure < 3 * pollMs) return;
      delete entry.unsure;
      if (seen.phase === 'unknown') {
        Object.assign(entry, { state: 'failed', phase: 'failed', ended_at: new Date().toISOString(), error: 'the service restarted before the job started' });
        await tell(entry, `${entry.name} (${entry.run_id}) on ${entry.target} did not start: ${entry.error}`);
        return;
      }
    }
    entry.phase = seen.cap ? 'push blocked: daily upload cap' : seen.phase;
    entry.log_tail = seen.log;
    if (target.kind === 'hpc') entry.next_at = Date.now() + Math.max(pollMs, HPC_POLL_MS * (pollMs < 1000 ? 0 : 1));
    if (seen.phase === 'pending' && box.waiting) await waited(box, entry);
    if (!['ended', 'stopped', 'lost'].includes(seen.phase)) return;
    if (finishing.has(entry.run_id) || entry.state !== 'running') return;
    finishing.add(entry.run_id);
    entry.exit = seen.exit === undefined ? undefined : Number(seen.exit);
    entry.ended_at = new Date().toISOString();
    entry.phase = 'checking results';
    save();
    try {
      await finish(box, entry);
    } catch (error) {
      entry.check = { verified: false, error: short(clean(error.message), 200) };
    } finally {
      finishing.delete(entry.run_id);
    }
    // Cut short by the service stopping: gone over again after the restart.
    if (stopped && target.kind === 'hpc') return;
    entry.state = seen.phase === 'ended' ? 'done' : seen.phase;
    entry.phase = entry.check?.verified ? 'verified' : entry.state;
    const outcome = `${entry.name} (${entry.run_id}) on ${entry.target} ${seen.phase === 'ended' ? `ended with exit ${entry.exit}${entry.how && !['COMPLETED', 'FAILED'].includes(entry.how) ? ` (${entry.how})` : ''}` : seen.phase}.${entry.advice ? ` ${entry.advice}.` : ''}`;
    const checked = entry.check
      ? entry.check.verified
        ? ` Results on Drive: ${entry.check.on_drive} (${entry.check.files} files, ${Math.round(entry.check.bytes / 1048576)} MB).`
        : entry.check.files > 0 && entry.check.new_files === 0
          ? ` The job wrote no results of its own to ${entry.results} (run.log only), so nothing is confirmed.`
          : ` ${entry.check.why && target.kind === 'hpc' ? entry.check.why : `Results not found on Drive at ${entry.results}`}.`
      : '';
    const cleaned = entry.cleanup ? ` ${entry.cleanup.why}.` : '';
    await tell(entry, `${outcome}${checked}${cleaned}${target.kind === 'thunder' ? ' The instance still bills until it is deleted: delete it now (thunder_call delete) unless more work is waiting; AGORA deletes it after 30 idle minutes.' : ''}`);
  }

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      for (const entry of jobs.filter((one) => one.state === 'running' && !one.preparing && one.next_at <= Date.now())) {
        entry.next_at = Date.now() + pollMs;
        const followed = follow(entry).catch((error) => say(`[WARN] compute job ${entry.run_id}: ${short(clean(error.message), 200)}`));
        // Copying a job's results from the supercomputer may take hours: the others are not held up.
        if (entry.target.startsWith('hpc:')) void followed.then(() => save());
        else await followed;
      }
      save();
    } finally {
      ticking = false;
    }
  }

  // Runs are their owner's: another session neither sees nor stops them.
  function ownRun(args, who) {
    const entry = jobs.find((one) => one.run_id === args.run_id && one.owner?.session_id === who.session_id);
    if (!entry) throw new ExecRefusal('UNKNOWN_RUN', `you have no job ${short(args.run_id, 100)}`, { yours: jobs.filter((one) => one.owner?.session_id === who.session_id).slice(-10).map((one) => one.run_id) }, 404);
    return entry;
  }

  async function poll(box, args, who) {
    const entry = ownRun(args, who);
    if (entry.state === 'running' && !entry.preparing) {
      const followed = follow(entry).then(() => save());
      if (box.kind === 'hpc') await Promise.race([followed, new Promise((done) => setTimeout(done, 25_000).unref?.())]);
      else await followed;
    }
    return { ...view(entry), ...(entry.log_tail ? { log_tail: tail(entry.log_tail, 3000) } : {}) };
  }

  async function stopJob(box, args, who) {
    const entry = ownRun(args, who);
    if (entry.state !== 'running') return view(entry);
    if (entry.preparing) throw new ExecRefusal('PREPARING', `${entry.run_id} is still ${entry.phase}; stop it once poll shows it running`, {}, 409);
    if (args.yes !== true) return { preview: { run_id: entry.run_id, target: entry.target, note: 'stops the job; its log is still copied to Drive and its results checked' } };
    // Not handed in yet: withdrawn here, nothing runs.
    if (entry.hand_in !== undefined) {
      Object.assign(entry, { state: 'stopped', phase: 'withdrawn', ended_at: new Date().toISOString() });
      delete entry.hand_in;
      save();
      return view(entry);
    }
    if (box.stop) await box.stop(entry, who.window ?? who.label);
    else await box.sh(`P=$(cat ${q(`${entry.run_dir}/.agora/pid`)} 2>/dev/null); [ -n "$P" ] && kill -TERM -- "-$P" 2>/dev/null; kill -TERM "$P" 2>/dev/null; echo SENT`, { timeoutMs: 60_000 });
    entry.next_at = Date.now() + 5000;
    save();
    return { ...view(entry), note: 'stopping: AGORA checks the results and writes to you once it has ended' };
  }

  // Several jobs in one call, on any queues and either platform: previewed together, handed in at
  // once. Each is an ordinary job; what fails is said for it alone.
  const MANY = 64;
  const scopeOk = (scope) => scope === undefined || (typeof scope === 'string' && /^[A-Za-z0-9._-]{1,60}$/.test(scope));
  const SCOPE_TEXT = 'scope is the project or paper id as a string (letters, digits, ".", "_", "-", at most 60); source, ref and commit are fields of args beside it';
  async function manyJobs(rawTarget, given, who) {
    const { jobs: list, ...shared } = given;
    if (!Array.isArray(list) || list.length === 0 || list.length > MANY) {
      throw new ExecRefusal('INVALID_ARGUMENT', `jobs is a list of 1 to ${MANY} jobs, each with the fields of one job (and target? to put it elsewhere); the other fields of args are shared`);
    }
    const kind = parseTarget(rawTarget).kind;
    const items = list.map((own, index) => {
      if (own === null || typeof own !== 'object' || Array.isArray(own)) return { refused: { name: `#${index + 1}`, error: { code: 'INVALID_ARGUMENT', message: 'a job is an object with the fields of one job' } } };
      const name = own.name ?? (shared.name ? `${shared.name}-${index + 1}` : undefined);
      const results = own.results ?? (shared.results && typeof name === 'string' ? `${String(shared.results).replace(/\/+$/, '')}/${name}` : undefined);
      const { target: where, ...rest } = own;
      const args = { ...shared, ...rest, ...(name !== undefined ? { name } : {}), ...(results !== undefined ? { results } : {}), yes: given.yes === true };
      return { where: where ?? rawTarget, args };
    });
    // What can be told of each alone is told for it alone; the others go on.
    const named = (one) => one.args?.name;
    const count = (key) => items.reduce((all, one) => (one.args && key(one) !== undefined ? all.set(key(one), (all.get(key(one)) ?? 0) + 1) : all), new Map());
    const names = count(named);
    const folders = count((one) => (one.args.results === undefined ? undefined : String(one.args.results).replace(/\/+$/, '')));
    for (const one of items) {
      if (one.refused) continue;
      const why = typeof one.args.name !== 'string' || one.args.name.trim() === '' ? 'each job needs a name (its own, or a shared name that gets -1, -2, ...)'
        : names.get(one.args.name) > 1 ? `the name ${one.args.name} is given to more than one job`
          : one.args.results !== undefined && folders.get(String(one.args.results).replace(/\/+$/, '')) > 1 ? `results ${one.args.results} is the folder of more than one job`
            : !scopeOk(one.args.scope) ? SCOPE_TEXT : undefined;
      if (why) one.refused = { name: typeof one.args.name === 'string' ? one.args.name : '(no name)', error: { code: 'INVALID_ARGUMENT', message: why } };
    }
    // A few at a time: each is a look at the platform's login.
    const answers = items.map((one) => one.refused);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        if (answers[index]) continue;
        const { where, args } = items[index];
        try {
          const place = parseTarget(where);
          if (place.kind !== kind) throw new ExecRefusal('INVALID_ARGUMENT', `${where}: the jobs of one call go to one kind of machine (${kind})`);
          // The account of the job itself, else the shared one, unless its target names one.
          if (place.kind === 'colab' && args.account !== undefined) place.account = String(args.account);
          if (place.kind === 'hpc' && args.account !== undefined && !place.name.includes('@')) place.name += `@${args.account}`;
          const box = await machine(await anywhere(place, args), who);
          answers[index] = await job(box, args, who, `${place.kind}:${box.name}`);
        } catch (error) {
          answers[index] = { name: args.name, error: { code: error.code ?? 'EXEC_FAILED', message: short(clean(error.message), 300) } };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker));
    const failed = answers.filter((one) => one.error).length;
    if (given.yes !== true) {
      return { preview: { jobs: answers.map((one, index) => (one.error ? one : { name: items[index].args.name, ...one.preview })), refused: failed, note: failed ? 'those refused would not be handed in; the others would' : 'yes hands them all in at once' } };
    }
    const pick = (one) => Object.fromEntries(['run_id', 'target', 'state', 'phase', 'job_id', 'asked', 'commit', 'code', 'recorded'].filter((key) => one[key] !== undefined).map((key) => [key, one[key]]));
    return { jobs: answers.map((one, index) => (one.error ? one : { name: items[index].args.name, ...pick(one) })), started: answers.length - failed, refused: failed, note: 'each is followed and you are told as each ends; phase "preparing code" goes on to Slurm by itself; poll {run_id} shows one' };
  }

  // ---- the gateway entry --------------------------------------------------------------------

  async function handle(tokenArg, tool, args = {}, origin = {}) {
    if (tool !== 'compute_exec') {
      return { status: 404, ok: false, error: { code: 'UNKNOWN_TOOL', message: `tool ${tool} is not available`, details: {} } };
    }
    let target;
    try {
      target = parseTarget(args.target);
      if (!OPS.includes(args.op)) throw new ExecRefusal('INVALID_ARGUMENT', `op is one of ${OPS.join(', ')}`);
    } catch (error) {
      return { status: error.status ?? 400, ok: false, error: { code: error.code, message: error.message, details: {} } };
    }
    const given = args.args !== null && typeof args.args === 'object' && !Array.isArray(args.args) ? args.args : {};
    if (!scopeOk(given.scope)) {
      return { status: 400, ok: false, error: { code: 'INVALID_ARGUMENT', message: 'scope is the project or paper id as a string (letters, digits, ".", "_", "-", at most 60); source, ref and commit are fields of args beside it', details: {} } };
    }
    if (target.kind === 'colab' && given.account !== undefined) target.account = String(given.account);
    if (target.kind === 'hpc' && given.account !== undefined && !target.name.includes('@')) target.name += `@${given.account}`;
    const changes = given.yes === true && args.op !== 'poll';
    // Whether sessions may use that kind of machine at all, and who asks: the control service says.
    const who = await callCore(tokenArg, { thunder: 'thunder_use', hpc: 'hpc_use' }[target.kind] ?? 'colab_use', { tool: `compute_exec:${args.op}`, changes, detail: short(`${args.target} ${given.scope ?? ''}`, 120) }, origin);
    if (!who.ok) return who;
    try {
      // A run is asked about and stopped where it is, whichever account is the default by now.
      const run = target.kind === 'hpc' && ['poll', 'stop', 'clean'].includes(args.op) ? jobs.find((one) => one.run_id === given.run_id && one.target.startsWith('hpc:')) : undefined;
      if (target.kind === 'hpc' && /^any(@|$)/.test(target.name) && !['job', 'poll', 'stop', 'clean'].includes(args.op)) throw new ExecRefusal('INVALID_ARGUMENT', 'hpc:any is for op job: give hpc:pi or hpc:siyuan here');
      const anyHpc = args.op === 'job' && given.jobs === undefined && target.kind === 'hpc' && /^any(@|$)/.test(target.name);
      const box = await machine(run ? parseTarget(run.target) : anyHpc ? await anywhere(target, given) : target, who.result);
      const name = `${target.kind}:${box.name}`;
      const result = args.op === 'exec' ? await exec(box, given, who.result, name)
        : args.op === 'upload' ? await upload(box, given, name)
          : args.op === 'download' ? await download(box, given, name)
            : args.op === 'job' ? (given.jobs !== undefined ? await manyJobs(String(args.target).trim(), given, who.result) : await job(box, given, who.result, name))
              : args.op === 'poll' ? await poll(box, given, who.result)
              : args.op === 'clean' ? await cleanRun(box, given, who.result, name)
                : await stopJob(box, given, who.result);
      if (anyHpc && result?.preview) result.preview.chosen = `${name}: where it starts soonest on the strongest machine; files under ~/agora of the other platform are not there (code by scope and Drive are)`;
      return { status: 200, ok: true, result };
    } catch (error) {
      if (error instanceof ExecRefusal || (typeof error.code === 'string' && typeof error.status === 'number')) {
        return { status: error.status, ok: false, error: { code: error.code, message: clean(error.message), details: error.details ?? {} } };
      }
      return { status: 502, ok: false, error: { code: 'EXEC_FAILED', message: short(clean(error.message), 300), details: {} } };
    }
  }

  const timer = setInterval(() => void tick(), tickMs);
  timer.unref();
  return {
    handle,
    jobs: () => jobs.map(view),
    async stop() {
      stopped = true;
      clearInterval(timer);
      save();
    },
  };
}
