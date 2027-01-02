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
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { proxyFor } from './wake.mjs';
import { driveUsable } from './thunder-setup.mjs';
import { parseSums, receiptFiles, RECEIPT_NAMES_NONE, storePath, sumsScript } from './b2.mjs';
import { readSaved, writeSaved } from './durable.mjs';
import { NOT_LET_IN } from './hpc-relay.mjs';

// AGORA's own client for the bucket, for Colab (see b2Tool): sent with the script that needs it.
const B2_PY = readFileSync(new URL('../../scripts/exec/agora-b2.py', import.meta.url)).toString('base64');

export const EXEC_TOOLS = new Set(['compute_exec']);
const OPS = ['exec', 'upload', 'download', 'job', 'poll', 'stop', 'clean'];
// What one answer carries of a program's output; the whole log stays on the machine.
const OUT_BYTES = 6000;
// Fetched beyond what is shown of a log's end, and dropped again: a key cut in two at the start is in it (a key has 31 characters).
const LEAD = 64;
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
// The script may hold a key lent to the run: it is handed to the shell in its environment (which only the
// process's own user reads) and taken out of it at once, never as an argument, which every user of a machine can list.
export const CLI_UNREACHED = 255;
/**
 * What `rclone lsjson` says of a folder, read as it comes: {entries}, or {code, why} when that is no whole list. It writes
 * an entry a line, and of each only what is used here is kept: the names of some hundred thousand files would else be one
 * text of 60 MB. One that was cut short is no list: what it leaves out would count as not there.
 */
export function listing(exe, args, options, timeout) {
  return new Promise((done) => {
    const entries = [];
    let rest = '';
    // Before the list, in it, after it: what is not one whole list says nothing.
    let part = 'before';
    let fault;
    let why = '';
    const add = ({ Path, Size, ModTime, Hashes }) => entries.push({ Path, Size, ModTime, Hashes });
    const take = (line) => {
      const text = line.trim();
      if (text === '' || fault !== undefined) return;
      try {
        if (part === 'before' && text === '[') part = 'in';
        else if (part === 'before' && text.startsWith('[')) { JSON.parse(text).forEach(add); part = 'after'; } else if (part === 'in' && text === ']') part = 'after';
        else if (part === 'in') add(JSON.parse(text.replace(/,$/, '')));
        else throw new Error(part === 'before' ? 'it does not begin with a list' : 'something comes after the list');
      } catch (error) { fault = `its answer could not be read: ${error.message}`; }
    };
    const child = spawn(exe, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    const late = setTimeout(() => { fault = `no whole answer within ${Math.round(timeout / 60_000)} minutes`; child.kill(); }, timeout);
    child.stdout.setEncoding('utf8').on('data', (more) => { const lines = (rest + more).split('\n'); rest = lines.pop(); lines.forEach(take); }).on('error', (error) => { fault = error.message; child.kill(); });
    child.stderr.setEncoding('utf8').on('data', (more) => { why = (why + more).slice(-2000); }).on('error', () => undefined);
    child.on('error', (error) => { clearTimeout(late); done({ why: error.message }); });
    child.on('close', (code) => {
      clearTimeout(late);
      take(rest);
      if (code === 0 && fault === undefined && part === 'after') done({ entries });
      else done({ code, why: fault ?? (why.trim() || (code === 0 ? 'its answer was cut short' : `rclone ended with ${code}`)) });
    });
  });
}
/** What a listing with sharing says of the folders of one name: true when any of them is open to more than named people, undefined when there is none. */
export function openToAnyone(listed, name) {
  const found = JSON.parse(listed).filter((one) => one?.IsDir === true && one.Name === name);
  if (found.length === 0) return undefined;
  return found.some((one) => {
    if (one.Metadata?.permissions === undefined) throw new Error('Drive did not say who can open it');
    return JSON.parse(one.Metadata.permissions).some((each) => each.type === 'anyone' || each.type === 'domain');
  });
}
export function cliWrapper(script) {
  return `import base64, os, subprocess, sys
s = base64.b64decode(${JSON.stringify(Buffer.from(script, 'utf8').toString('base64'))}).decode('utf-8')
p = subprocess.run(['bash', '-c', 'AGORA_SH_="$AGORA_SH"; unset AGORA_SH; eval "$AGORA_SH_"'], env={**os.environ, 'AGORA_SH': s}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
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
# Something else stands there (no checkout of this commit): it is never removed here, another place is taken.
[ -e "$D" ] && [ -n "$(ls -A "$D" 2>/dev/null)" ] && { echo CODE=DIRTY; exit 3; }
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
renice -n 15 -p $$ >/dev/null 2>&1; ionice -c2 -n7 -p $$ >/dev/null 2>&1
D=${q(dir)}; C=${q(commit)}; A=${q(archive)}; S=${q(archiveSha)}
if [ -d "$D/.git" ] && [ "$(git -C "$D" rev-parse HEAD 2>/dev/null)" = "$C" ]; then
  ST=$(git -C "$D" status --porcelain --untracked-files=all 2>/dev/null) && [ -z "$ST" ] || { echo CODE=DIRTY; exit 3; }
  echo CODE=REUSED; echo "CODE_HEAD=$C"; exit 0
fi
# Something else stands there (no checkout of this commit): it is never removed here, another place is taken.
[ -e "$D" ] && [ -n "$(ls -A "$D" 2>/dev/null)" ] && { echo CODE=DIRTY; exit 3; }
[ -f "$A" ] || { echo "CODE=NO_ARCHIVE: $A is not there (is Drive mounted at /content/drive?)"; exit 1; }
T="$D.part.$$"; rm -rf "$T" "$T.tgz"
# What an unpack that broke off left of this checkout (the node went, or the account had no files left).
find "$(dirname "$D")" -maxdepth 1 -name "$(basename "$D").part.*" -mmin +360 -exec rm -rf {} + 2>/dev/null
trap 'rm -rf "$T" "$T.tgz" 2>/dev/null' EXIT
mkdir -p "$T"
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
# One pack for all objects: a file each doubles the number of files, which is what runs out on a cluster.
git repack -a -d -q >/dev/null 2>&1 && git prune-packed -q >/dev/null 2>&1
[ "$(git rev-parse HEAD 2>/dev/null)" = "$C" ] || { echo "CODE=MISMATCH after packing"; exit 1; }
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
renice -n 15 -p $$ >/dev/null 2>&1; ionice -c2 -n7 -p $$ >/dev/null 2>&1
D=${q(dir)}; F=${q(from)}; C=${q(commit)}
if [ -d "$D/.git" ] && [ "$(git -C "$D" rev-parse HEAD 2>/dev/null)" = "$C" ]; then
  ST=$(git -C "$D" status --porcelain --untracked-files=all 2>/dev/null) && [ -z "$ST" ] || { echo CODE=DIRTY; exit 3; }
  echo CODE=REUSED; echo "CODE_HEAD=$C"; exit 0
fi
# Something else stands there (no checkout of this commit): it is never removed here, another place is taken.
[ -e "$D" ] && [ -n "$(ls -A "$D" 2>/dev/null)" ] && { echo CODE=DIRTY; exit 3; }
[ "$(git -C "$F" rev-parse HEAD 2>/dev/null)" = "$C" ] || { echo "CODE=NO_ARCHIVE: no checkout of it here"; exit 1; }
T="$D.part.$$"; rm -rf "$T"
trap 'rm -rf "$T" 2>/dev/null' EXIT
mkdir -p "$T"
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
# The sleep outlives the loop it is in: it holds no file of the run open.
( while sleep ${Number(everySeconds)} >/dev/null 2>&1; do push_log; done ) & LOOP=$!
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
  // The code's checkout may take twice twenty minutes; past this nothing answers any more.
  prepareMs = Number(env.ACM_EXEC_PREPARE_MS) > 0 ? Number(env.ACM_EXEC_PREPARE_MS) : 50 * 60_000,
  root = env.ACM_EXEC_ROOT ?? '',
  putFile,
  listFiles,
  driveSide,
  retryMs = 30_000,
  colabCli,
  // Backblaze B2 (b2.mjs): where results go first.
  b2,
}) {
  // The register of working places, when it is served (see registerWith).
  let register;
  // Drive refused an upload somewhere: the supercomputer keeps that in its status.
  const capSeen = hpc?.capSeen;
  const DRIVE = `${root}/content/drive/MyDrive`;
  // Where things are on a machine: Colab's folders, unless it has its own.
  const COLAB_PATHS = { work: `${root}/content/work`, code: `${root}/content/envs/code`, drive: DRIVE };
  // An instance whose user is not root has no /content until Drive is mounted there: made once, the user's own.
  // Never asks for a password (sudo -n): where it cannot be made, the step that needs it says so.
  const CONTENT_READY = `[ -w ${q(`${root}/content`)} ] || { S=$([ "$(id -u)" = 0 ] || echo 'sudo -n'); $S mkdir -p ${q(`${root}/content/work`)} ${q(`${root}/content/envs`)} && $S chown "$(id -u):$(id -g)" ${q(`${root}/content`)} ${q(`${root}/content/work`)} ${q(`${root}/content/envs`)}; } >/dev/null 2>&1\n`;
  const dir = join(dataDir, 'exec');
  const jobsFile = join(dir, 'jobs.json');
  const shippedFile = join(dir, 'shipped.json');
  let jobs = [];
  let shipped = {};
  let stopped = false;
  let ticking = false;
  jobs = readSaved(jobsFile, [], say);
  shipped = readSaved(shippedFile, {}, say);
  // Runs whose record was lost, put together again from what the supercomputer's ledger still knows: followed from here on.
  const adoptFile = join(dir, 'adopt.json');
  const adopted = readSaved(adoptFile, [], say).filter((one) => one.run_id && !jobs.some((job) => job.run_id === one.run_id));
  if (adopted.length > 0) {
    jobs = [...adopted, ...jobs];
    writeSaved(jobsFile, JSON.stringify(jobs, null, 1), { earlier: true });
    say(`[INFO] compute_exec: ${adopted.length} runs without a record are followed again`);
  }
  rmSync(adoptFile, { force: true });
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
    Object.assign(entry, entry.withdrawn ? { state: 'stopped', phase: 'withdrawn', ended_at: new Date().toISOString() } : { state: 'failed', phase: 'failed', error: 'the service restarted before the job started' });
  }
  // Asked for twice a minute: what is as it was written last is not written again.
  const written = new Map();
  const save = () => {
    mkdirSync(dir, { recursive: true });
    const ended = jobs.filter((job) => job.state !== 'running');
    const drop = new Set(ended.slice(0, Math.max(0, ended.length - MAX_JOBS_KEPT)));
    jobs = jobs.filter((job) => !drop.has(job));
    for (const [file, value] of [[jobsFile, jobs], [shippedFile, shipped]]) {
      const text = JSON.stringify(value, null, 1);
      if (written.get(file) === text) continue;
      writeSaved(file, text, { earlier: true });
      written.set(file, text);
    }
  };
  const token = () => (['ok', 'unreachable'].includes(github?.state?.().state) ? github.value() : undefined);
  const secrets = () => [token(), ...(thunder?.secrets?.() ?? [])].filter((value) => typeof value === 'string' && value.length >= 6);
  // A key lent for the bucket that a job printed (its own settings, say): never passed on, in a log tail or an answer.
  const lentSecrets = new Set();
  const noteLent = (lent) => {
    for (const line of lent?.lines ?? []) {
      const key = /^key\s*=\s*(\S{12,})$/.exec(line)?.[1];
      if (key !== undefined) lentSecrets.add(key);
    }
    if (lentSecrets.size > 400) for (const old of [...lentSecrets].slice(0, lentSecrets.size - 400)) lentSecrets.delete(old);
    return lent;
  };
  const clean = (text) => {
    let out = String(text ?? '');
    for (const secret of [...secrets(), ...lentSecrets]) {
      out = out.split(secret).join('***');
    }
    // After a restart the keys lent before are not known here any more: a B2 application key is told by its form.
    return out.replace(/\bK00[0-9][A-Za-z0-9+\/]{27}(?![A-Za-z0-9+\/])/g, '***');
  };
  // The end of a file as it was fetched from a machine (`tail -c`, with LEAD bytes more than are shown): secrets
  // are cut out of all of it first, and then the start goes, where the cut may stand in the middle of a key that
  // no pattern tells any more. What is shown is clean; the file on the machine is as the command wrote it.
  const ending = (raw, bytes) => {
    const value = String(raw ?? '');
    const text = clean(value);
    return tail(Buffer.byteLength(value) > bytes ? text.slice(Math.min(LEAD, Math.max(0, text.length - 1))) : text, bytes);
  };
  // Results written beside a job that did not reach the bucket are on that machine alone.
  const onlyThere = (job) => job.via_b2 === true && Boolean(job.results) && job.state !== 'running' && job.check !== undefined && job.b2?.verified !== true && job.cleanup?.removed !== true
    && Date.now() - Date.parse(job.ended_at ?? job.started_at) < 24 * 3600_000;
  thunder?.jobsOn?.((instance) => jobs.filter((job) => job.target === `thunder:${instance.name}` && (job.state === 'running' || onlyThere(job))).map((job) => (job.state === 'running' ? job.run_id : `${job.run_id} (ended; its results are only on this instance)`)));

  hpc?.forOperator?.(async (place, args) => {
    const box = await hpc.box(place);
    return job(box, args, { label: 'operator' }, `hpc:${box.name}`);
  });
  hpc?.followed?.(() => jobs.filter((job) => job.state === 'running').map((job) => job.run_id));
  // Drive began to refuse uploads, or takes them again: each window with a job, running or ended within the hour, is told once.
  hpc?.capChanged?.((capped, since) => {
    const owners = new Map(jobs.filter((job) => (job.state === 'running' || Date.now() - Date.parse(job.ended_at) < 3600_000) && job.owner?.conversation_id).map((job) => [job.owner.window ?? job.owner.session_id, job.owner]));
    for (const [name, owner] of owners) {
      void tell({ run_id: 'drive-cap', owner }, capped ? hpc.capNote?.() ?? 'Drive refuses uploads now (750 GB a day): send to B2 only.' : 'Drive takes uploads again: what waited for it is being sent. Only what is important goes there; the rest stays on B2.', `${Date.parse(since)}-${capped ? 'on' : 'off'}-${name}`).catch(() => undefined);
    }
  });
  // Results that Drive refused for its daily limit, sent later from the supercomputer: checked as
  // results of a run are, and the run's record says so.
  hpc?.resentWith?.(async (runId) => {
    const entry = jobs.find((job) => job.run_id === runId);
    if (entry === undefined || !entry.results) return { verified: false, why: 'the run is no longer listed' };
    // Sent from the bucket: Drive is compared with the bucket, and the machine is not asked.
    if (entry.via_b2 === true) {
      const mine = await ownInBucket(entry);
      const seen = mine.ok ? await driveMatchesB2(entry) : mine;
      entry.drive_copy = seen.ok ? { state: 'checked', text: `also on Drive: MyDrive/${entry.results} (${seen.files} files, as on B2)` } : { state: 'unchecked', text: `copied to Drive, not confirmed there: ${seen.why}` };
      if (entry.check) {
        entry.check.drive = entry.drive_copy.text;
        if (seen.ok && entry.b2?.verified === true) {
          entry.check.verified = true;
          delete entry.check.why;
          entry.phase = 'verified';
        }
      }
      save();
      return { verified: seen.ok, why: seen.why };
    }
    const box = await hpc.box(parseTarget(entry.target).name);
    await finish({ ...box, toDrive: undefined }, entry);
    if (entry.check?.verified && entry.state !== 'running') entry.phase = 'verified';
    save();
    return { verified: entry.check?.verified === true, why: entry.check?.why ?? entry.check?.receipt };
  });

  // ---- the kinds of machine, behind one shell -----------------------------------------------

  // The colab command line (in WSL here): bash run through the runtime's Python kernel.
  const cliRuntimes = new Set();
  const cli = colabCli ?? (process.platform === 'win32' || env.ACM_COLAB_CLI ? {
    async sh(name, script, { timeoutMs }) {
      const folder = join(dir, 'cli');
      mkdirSync(folder, { recursive: true });
      const file = join(folder, `${randomBytes(6).toString('hex')}.py`);
      writeFileSync(file, cliWrapper(script), { mode: 0o600 });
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

  // hpc:any: pi, or siyuan where pi has no room now, chosen for each job.
  const anywhere = async (place, args, taken) => (place.kind === 'hpc' && hpc !== undefined && /^any(@|$)/.test(place.name) ? { ...place, name: await hpc.pick(place.name, args, taken) } : place);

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
          const result = await thunder.sh(instance, `${CONTENT_READY}${script}`, { input, timeoutMs });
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
        // Playground does not know it and the command line has no such session: the runtime is no more
        // (Colab took it back, or it was stopped). Trying again does not bring it back.
        if (result.code === CLI_UNREACHED && /Session '[^']*' not found/.test(result.out)) {
          // Not the command line's either: asked of Playground again next time (a runtime that was still starting is its own).
          cliRuntimes.delete(target.name);
          return { ...result, gone: true };
        }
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
  async function rcloneList(path, hash = 'sha256', timeout = 5 * 60_000) {
    const state = (await setup?.state?.()) ?? {};
    if (!driveUsable(state.drive)) return undefined;
    const exe = state.tools?.rclone?.path ?? env.ACM_RCLONE ?? 'rclone';
    const proxy = proxyFor(GOOGLE, env);
    const remote = remoteOf(`${state.drive.remote ?? 'gdrive'}:`, path);
    const given = (args) => [exe, [...args, '--config', join(dataDir, 'thunder', 'rclone.conf'), '--retries', '3'], {
      windowsHide: true,
      env: { ...env, ...(proxy ? { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href, NO_PROXY: 'localhost,127.0.0.1,::1' } : {}) },
    }];
    const { entries, code, why } = await listing(...given(['lsjson', '-R', '--files-only', '--no-mimetype', '--hash', '--hash-type', hash, remote]), timeout);
    // 3 is rclone's word for a folder that is not there; anything else says nothing of it.
    if (code === 3) return { entries: [], gone: true };
    if (entries === undefined) {
      say(`[WARN] Drive: ${short(path, 160)} could not be listed: ${short(clean(why), 200)}`);
      return undefined;
    }
    const receipt = entries.some((file) => file.Path === 'RECEIPT.json') ? await new Promise((done) => {
      const [program, args, options] = given(['cat', `${remote}/RECEIPT.json`]);
      execFile(program, args, { ...options, timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => done(error ? undefined : String(stdout)));
    }) : undefined;
    return { entries, ...(typeof receipt === 'string' && receipt !== '' ? { receipt } : {}) };
  }
  const askDrive = listFiles ?? rcloneList;
  /** For results that were sent there: a folder that is not there is no list of them. */
  const listOnDrive = async (...given) => { const one = await askDrive(...given); return one?.gone === true ? undefined : one; };

  // Where the archives of code lie on Drive: with everything else of the standard's folders. The
  // ones from before lie in Drive's root, where nothing belongs.
  const BEFORE = '.agora/code';
  const codeFolder = () => register?.codeFolder?.() ?? BEFORE;
  const pathOf = (key) => shipped[key]?.path ?? `${BEFORE}/${key}.tar.gz`;
  // Not right at the start: the service is started often, and then has other things to do.
  let codeTidied = Date.now() - 86_400_000 + 10 * 60_000;
  /** Archives of code nothing asked for in a month, and those in the old place: into Drive's trash. They are made again from git. */
  async function tidyArchives() {
    if (Date.now() - codeTidied < 86_400_000 || jobs.some((entry) => entry.preparing)) return;
    codeTidied = Date.now();
    for (const [key, one] of Object.entries(shipped)) {
      const at = pathOf(key);
      // Nothing but an archive of this layer's own making, by its name: what the list names besides is not its to remove.
      if (!/^[\w.-]+\/[0-9a-f]{12}$/.test(key) || !at.endsWith(`/${key}.tar.gz`) || at.split('/').includes('..')) continue;
      if (at.startsWith(`${codeFolder()}/`) && Date.now() - Date.parse(one.used ?? one.at) < 30 * 86_400_000) continue;
      const done = await onDriveSide((remote) => ['deletefile', `${remote}${at}`, '--drive-use-trash=true'], 5 * 60_000);
      if (done === undefined) return;
      // One that is not there any more is as good as taken away.
      if (done.code !== 0 && !/not found|object not found|directory not found/i.test(String(done.stderr))) continue;
      delete shipped[key];
      save();
      say(`compute: the code archive ${at} went into Drive's trash`);
    }
    if (codeFolder() === BEFORE || Object.keys(shipped).some((key) => pathOf(key).startsWith('.agora/'))) return;
    const left = await onDriveSide((remote) => ['lsf', `${remote}.agora`, '-R', '--files-only'], 60_000);
    if (left?.code === 0 && left.stdout.trim() === '') await onDriveSide((remote) => ['rmdirs', `${remote}.agora`], 60_000);
  }
  /** For Colab: the commit's tree as an archive on Drive (made once per commit), and its commit object. */
  // With `put` the archive goes there instead (put(file, sha256)), and nothing is remembered.
  async function ship(resolved, put) {
    const key = `${resolved.source}/${resolved.commit.slice(0, 12)}`;
    const drivePath = `${codeFolder()}/${key}.tar.gz`;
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
      if (put === undefined && shipped[key]?.sha256 && pathOf(key) === drivePath) {
        shipped[key].used = new Date().toISOString();
        save();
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
      shipped[key] = { sha256: digest, at: new Date().toISOString(), path: drivePath, bytes: statSync(file).size };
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
    const base = `${box.paths.code}/${resolved.cache}`;
    // A run that wrote into the shared checkout spoils it for the next ones. Another shared one is then
    // made beside it (three at most), so that not every later run copies all of the code for itself.
    const spoiled = [];
    for (const shared of [base, `${base}.s2`, `${base}.s3`]) {
      const key = `${box.kind}:${box.name}|${shared}`;
      // Copied there from the first one, which is at the commit: nothing to send again.
      if (!checkingOut.has(key)) checkingOut.set(key, checkoutAt(box, resolved, shared, shared === base ? undefined : base).finally(() => checkingOut.delete(key)));
      const got = await checkingOut.get(key);
      if (!got.dirty) return spoiled.length === 0 ? got : { ...got, checkout: `another shared checkout (a run wrote into ${spoiled.join(' and ')}: its owner moves what matters to the results and removes the rest)` };
      spoiled.push(shared);
    }
    const own = await checkoutAt(box, resolved, `${base}.${runId}`, base);
    if (own.dirty) throw new ExecRefusal('CODE_CHECKOUT_FAILED', `${base}.${runId} holds something that is no checkout of ${resolved.commit.slice(0, 12)}: nothing is removed there, look at it on the machine`, {}, 409);
    return { ...own, checkout: 'own copy (runs wrote into every shared checkout)', own_dir: true };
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
      const said = short(tail(clean(result.out), 400), 400);
      throw new ExecRefusal('CODE_CHECKOUT_FAILED', `the code could not be checked out at ${resolved.commit.slice(0, 12)}: ${said !== '' ? said : result.timed_out || result.code === 124 ? 'the machine did not finish unpacking it in 20 minutes (it is busy, or its disk is slow): try again, or on another platform' : `it ended with ${result.code} and said nothing`}`, {}, 502);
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
    // Written twice it would have one name in the register and another in the bucket.
    if (/^content\/drive\/MyDrive(?:\/|$)/.test(folder)) throw new ExecRefusal('INVALID_ARGUMENT', 'results names MyDrive twice: give the path below it once');
    if (folder === '') throw new ExecRefusal('INVALID_ARGUMENT', 'results must be a folder under MyDrive, not MyDrive itself');
    // The bucket has the same paths as below MyDrive: a folder called MyDrive there would be another place in it.
    if (/^MyDrive(?:\/|$)/.test(folder)) throw new ExecRefusal('INVALID_ARGUMENT', 'results is a path below MyDrive; a folder called MyDrive in MyDrive is not taken');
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
      return { preview: { target, op: 'exec', timeout_sec: seconds, ...(launch ? { runs_on: launch.where } : {}), ...(args.scope ? { scope: args.scope, code: 'resolved, checked out and recorded as a run when yes' } : {}), ...(results ? { results: b2?.set() ? `B2 ${b2.bucket()}/${storePath(results)}, copied from $RESULTS_DIR when the command ends, checked by SHA-1${args.important === true ? `; important: also MyDrive/${results}` : '; not to Drive (important: true for core results and final data)'}` : `${DRIVE}/${results}` } : {}) } };
    }
    const runId = runIdFor(args.scope);
    const startedAt = new Date().toISOString();
    const viaB2 = results !== undefined && b2?.set() === true;
    const drive = results && !viaB2 ? await box.ensureDrive() : undefined;
    if (drive?.state === 'none') {
      throw new ExecRefusal('DRIVE_UNAVAILABLE', `results go to Drive, which is not mounted there: ${drive.why ?? 'unknown'}`, {}, 409);
    }
    const resultsDir = results ? (viaB2 ? `${box.paths.work}/${runId}/results` : `${drive.path ?? DRIVE}/${results}`) : undefined;
    const codeInfo = args.scope ? await checkout(box, await resolveCode(args), runId) : undefined;
    const run = `${box.paths.work}/${runId}`;
    const recorded = codeInfo ? await record(who, { kind: 'run', source: codeInfo.source, commit: codeInfo.commit, scope: args.scope, run_id: runId, target, ...(results ? { receipt: `${viaB2 ? 'b2' : 'drive'}:${results}` } : {}) }) : undefined;
    const file = args.python === true ? 'command.py' : 'command.sh';
    const script = `set -u
R=${q(run)}
W=$( { mkdir -p "$R/logs" "$R/.agora"${viaB2 ? ' "$R/results"' : ''} && : > "$R/logs/exec.log"; } 2>&1 ) || { printf 'AGORA_NO_WORK_FOLDER %s\n__EXIT=122\n' "$(printf '%s' "$W" | tail -1)"; exit 0; }
printf '%s' ${q(b64(args.command))} | base64 -d > "$R/.agora/${file}"
export RUN_ID=${q(runId)} RUN_DIR="$R"${resultsDir ? ` RESULTS_DIR=${q(resultsDir)}` : ''}${codeInfo ? ` CODE_DIR=${q(codeInfo.dir)} CODE_COMMIT=${q(codeInfo.commit)}` : ''}
cd ${q(args.cwd ?? codeInfo?.dir ?? run)} 2>/dev/null || cd "$R"
${launch ? `${launch.before}\n` : ''}timeout ${seconds + (launch?.wait ?? 0)} ${launch?.prefix ?? ''}${args.python === true ? 'python3' : 'bash'} "$R/.agora/${file}" > "$R/logs/exec.log" 2>&1; E=$?
tail -c ${OUT_BYTES + LEAD} "$R/logs/exec.log"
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
      // No folder for it: the disk is full, or (more often) the account has no files left to make.
      ...(/^AGORA_NO_WORK_FOLDER /m.test(output) ? { error: `the command did not run: its work folder could not be made there (${short(clean(/^AGORA_NO_WORK_FOLDER (.*)$/m.exec(output)[1]), 160) || 'no reason given'}). The disk or its number of files is at the limit${target.startsWith('hpc:') ? ': hpc_call status shows both' : ''}; files have to go first (compute_exec clean, or hpc_call files delete, each after its preview)` } : {}),
      ...(exit === 124 ? { timed_out: true } : {}),
      ...(launch ? { ran_on: launch.where } : {}),
      ...(launch?.plan && exit !== 0 && /Unable to allocate|Requested nodes are busy|allocation.*(?:revoked|cancel)/i.test(output) ? { note: 'no free place within two minutes: hand it in as a job, which waits its turn' } : {}),
      output: ending(output, OUT_BYTES),
      log: `${run}/logs/exec.log`,
      ...(codeInfo ? { code: { source: codeInfo.source, commit: codeInfo.commit, dir: codeInfo.dir, checkout: codeInfo.checkout, ...(codeInfo.brought ? { brought: codeInfo.brought } : {}) }, recorded } : {}),
    };
    if (codeInfo?.own_dir) {
      const own = { code_dir: codeInfo.dir };
      await tidyCode(box, own).catch(() => undefined);
      if (own.code_copy) answer.code.copy = own.code_copy;
    } else if (codeInfo) {
      const wrote = await sharedWrote(box, codeInfo.dir).catch(() => undefined);
      if (wrote) answer.code.wrote = wrote;
    }
    if (results) {
      // Like a job: checked on Drive; what is large can be removed later (op clean).
      const entry = { run_id: runId, target, started_at: startedAt, run_dir: run, results, results_dir: resultsDir, ...(drive?.remote ? { drive_remote: drive.remote } : {}), ...(viaB2 ? { via_b2: true } : {}), ...(args.important === true ? { important: true } : {}), owner: { session_id: who.session_id, label: who.label, window: who.window, conversation_id: who.conversation_id }, ...(codeInfo ? { scope: args.scope, source: codeInfo.source, commit: codeInfo.commit, clean_over_gb: codeInfo.clean_over_gb, ...(codeInfo.own_dir ? { code_dir: codeInfo.dir } : {}) } : {}), owner: { session_id: who.session_id, window: who.window } };
      await finish(box, entry);
      answer.check = entry.check;
      answer.cleanup = entry.cleanup;
      // Listed when something of it is left to decide on: folders to clean, or results that are in one place only.
      if (entry.cleanup?.folders || entry.check?.verified !== true) {
        jobs.push({ name: 'exec', state: 'done', phase: entry.check?.verified ? 'verified' : 'done', ended_at: new Date().toISOString(), ...entry });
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
    const against = register?.againstSending(files);
    if (against !== undefined) throw new ExecRefusal('HOLDS_SECRETS', against, {}, 409);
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
    const inputs = b2Inputs(args, box);
    // What a job reads is not where it writes: its key for the results would let it change its own input.
    if (results !== undefined && inputs.length > 0) {
      const out = storePath(results);
      const clash = inputs.find((one) => `${one}/`.startsWith(`${out}/`) || `${out}/`.startsWith(`${one}/`));
      if (clash !== undefined) throw new ExecRefusal('INVALID_ARGUMENT', `results (${out}) and b2_in (${clash}) are the same folder or one inside the other: give the results a folder of their own`);
    }
    // Who it is for, what its results are, and whether its folder goes at the end: see place-cloud.mjs.
    const life = register?.lifeOf(args, results);
    // What is to stay is kept in two places, unless the one who hands it in says otherwise.
    if (life?.said && life.keep !== 'trial' && args.important === undefined) args = { ...args, important: true };
    const planned = box.plan?.(args);
    if (planned) {
      const folder = args.drive?.folder;
      if (![undefined, 'mount'].includes(args.drive) && (args.drive === null || typeof args.drive !== 'object' || Array.isArray(args.drive) || (folder !== undefined && (typeof folder !== 'string' || folder.split(/[\\/]/).includes('..'))))) throw new ExecRefusal('INVALID_ARGUMENT', 'drive is "mount" or {folder?, read_only?}: Drive, or that folder of it, at $DRIVE_DIR while the job runs');
      // Said with the preview as well, so that nobody prepares what will be refused.
      await box.fresh();
      box.ensureRoom(planned.plan);
    }
    if (args.yes !== true) {
      return { preview: { target, op: 'job', ...(inputs.length > 0 ? { b2_in: b2InNames(inputs), b2_in_note: b2InNote(box) } : {}), ...(planned ? { plan: planned.plan, at_most: planned.cost, ...(await box.estimate?.(planned.plan).catch(() => ({}))), ...(box.driveNote?.(args) ? { drive_note: box.driveNote(args) } : {}) } : {}), ...(results ? (box.kind === 'hpc' ? { results: args.important === true ? `important: copied from $RESULTS_DIR when the job ends, to ${b2?.set() ? `B2 ${b2.bucket()}/${storePath(results)} and ` : ''}MyDrive/${results}, and checked there` : 'kept on the supercomputer at $RESULTS_DIR, recorded under held; not sent to B2 or Drive (important: true for core results and final data)' } : b2?.set() ? { results: `B2 ${b2.bucket()}/${storePath(results)}, copied from $RESULTS_DIR every 10 min and when the job ends, checked by SHA-1${args.important === true ? `; important: also MyDrive/${results}` : '; not to Drive (important: true for core results and final data, kept in both)'}` } : { results: `${DRIVE}/${results}` }) : { note: 'without results nothing is checked on B2 or Drive and the work folder is kept' }), ...(args.scope ? { scope: args.scope } : {}), ...(life === undefined ? {} : { keep: life.keep, ...(life.note ? { path_note: life.note } : {}), ...(life.clean ? { when_done: `its work folder is removed when it ends with exit 0${results === undefined ? ', with everything in it' : life.said && life.keep === 'trial' ? ' (results are a trial’s: those kept only in it go with it)' : ' and its results are confirmed elsewhere'}` } : {}) }) } };
    }
    const runId = runIdFor(args.scope);
    const resolved = args.scope ? await resolveCode(args) : undefined;
    const run = `${box.paths.work}/${runId}`;
    let drivePath = DRIVE;
    // On the supercomputer the job writes its results beside it, and AGORA copies them to Drive.
    // With B2 the same holds on every machine: written beside the job, sent to the bucket from there.
    const viaB2 = results !== undefined && box.kind !== 'hpc' && b2?.set() === true;
    let resultsDir = results ? (box.kind === 'hpc' || viaB2 ? `${run}/results` : `${drivePath}/${results}`) : undefined;
    const entry = {
      run_id: runId,
      target,
      name: short(args.name ?? runId, 80),
      state: 'running',
      phase: resolved ? 'preparing code' : 'starting',
      preparing: true,
      started_at: new Date().toISOString(),
      run_dir: run,
      ...(results ? { results, results_dir: resultsDir, ...(args.important === true ? { important: true } : {}), ...(viaB2 ? { via_b2: true } : {}) } : {}),
      ...(resolved ? { scope: args.scope, source: resolved.source, commit: resolved.commit, clean_over_gb: resolved.clean_over_gb } : {}),
      owner: { session_id: who.session_id, label: who.label, window: who.window, conversation_id: who.conversation_id },
      next_at: Date.now() + pollMs,
      ...(planned ? { plan: planned.plan, at_most: planned.cost } : {}),
      ...(life === undefined ? {} : { life }),
      // Left to AGORA: the job may be moved to a queue with room when it waits.
      ...(box.kind === 'hpc' && ['queue', 'partition', 'preset'].every((key) => args[key] === undefined) ? { free: true } : {}),
    };
    jobs.push(entry);
    save();
    if (life !== undefined) await register.started(entry).catch((error) => say(`[WARN] exec ${runId}: not in the register of places: ${short(error.message, 160)}`));
    // The code, the start and the run record happen here; a long checkout does not hold the call.
    // Stopped while it was being prepared: nothing more is done for it.
    // A step that never answers (a connection that hangs without closing) would keep the job
    // "preparing" for ever, and with it every restart that waits for jobs being prepared. Its
    // preparation ends then: said to its owner, who hands it in again. Should the step answer after
    // all, nothing is started.
    let gaveUp = false;
    const wanted = () => {
      if (gaveUp) throw new ExecRefusal('PREPARE_TIMED_OUT', 'given up before it started', {}, 504);
      if (entry.withdrawn) throw new ExecRefusal('WITHDRAWN', 'stopped before it started', {}, 409);
    };
    const patience = setTimeout(() => {
      // Being handed in or started already: those steps have their own limits, and may have taken effect.
      if (entry.preparing !== true || entry.phase !== 'preparing code') return;
      gaveUp = true;
      const withdrawn = entry.withdrawn !== undefined;
      Object.assign(entry, { state: withdrawn ? 'stopped' : 'failed', phase: withdrawn ? 'withdrawn' : 'failed', ended_at: new Date().toISOString() });
      if (!withdrawn) entry.error = `PREPARE_TIMED_OUT: its code was not ready after ${Math.round(prepareMs / 60_000)} minutes and the machine no longer answered: nothing was started; hand it in again`;
      delete entry.preparing;
      save();
      say(`[WARN] exec ${runId}: the preparation (${resolved ? 'code' : 'start'}) on ${target} did not end in ${Math.round(prepareMs / 60_000)} minutes: given up`);
      void tell(entry, withdrawn ? `${entry.name} (${runId}) on ${target} was stopped before it started.` : `${entry.name} (${runId}) on ${target} did not start: ${entry.error}`).catch(() => undefined);
    }, prepareMs);
    patience.unref?.();
    const begun = (async () => {
      try {
        // Drive first (Thunder mounts it where Colab has it); a job with results needs it.
        const keptThere = box.kind === 'hpc' && args.important !== true;
        const drive = (results !== undefined && !keptThere) || box.kind !== 'hpc' ? await box.ensureDrive() : { state: 'none' };
        if (results !== undefined && drive.state === 'none' && !viaB2 && !keptThere) {
          throw new ExecRefusal('DRIVE_UNAVAILABLE', `results go to Drive, which is not mounted there: ${drive.why ?? 'unknown'}`, {}, 409);
        }
        drivePath = drive.path ?? DRIVE;
        if (results && box.kind !== 'hpc' && !viaB2) {
          resultsDir = `${drivePath}/${results}`;
          entry.results_dir = resultsDir;
          if (drive.remote) entry.drive_remote = drive.remote;
        }
        wanted();
        const codeInfo = resolved ? await checkout(box, resolved, runId) : undefined;
        if (codeInfo?.own_dir) entry.code_dir = codeInfo.dir;
        wanted();
        if (codeInfo) {
          entry.code = { source: codeInfo.source, commit: codeInfo.commit, dir: codeInfo.dir, checkout: codeInfo.checkout, ...(codeInfo.brought ? { brought: codeInfo.brought } : {}) };
          if (codeInfo.own_dir) entry.code_dir = codeInfo.dir;
          // Written down before it runs: a run that cannot be recorded does not start.
          entry.recorded = await record(who, { kind: 'run', source: codeInfo.source, commit: codeInfo.commit, scope: args.scope, run_id: runId, target, ...(results ? { receipt: `${box.kind === 'hpc' ? (args.important === true ? 'drive' : 'hpc') : viaB2 ? 'b2' : 'drive'}:${results}` } : {}) });
        }
        wanted();
        entry.phase = 'starting';
        const hooks = args.drive !== undefined ? await box.driveHooks?.(run, args.drive, entry.plan?.array !== undefined) : undefined;
        // A key of the run's own for the bucket, so that what is written reaches it while the job runs.
        if (viaB2) entry.b2_key = await b2Kit(box, entry).catch((error) => { say(`[WARN] exec ${runId}: B2 while the job runs is not set up there (${short(error.message, 160)}); the results go when it ends`); return undefined; });
        // What it reads from the bucket: without it the job has nothing to work on, so it does not start.
        if (inputs.length > 0) await b2InKit(box, entry, inputs);
        const runner = jobScript({
          drive: box.kind === 'hpc' || viaB2 ? run : drivePath,
          array: entry.plan?.array !== undefined,
          before: [box.before, hooks?.before, entry.b2_key ? b2Before(`${b2.bucket()}/${storePath(results)}`) : '', inputs.length > 0 ? b2InBefore(inputs) : ''].filter(Boolean).join('\n'),
          after: [hooks?.after, entry.b2_key ? B2_AFTER : '', inputs.length > 0 ? 'rm -f "$R/.agora/b2in.conf"' : ''].filter(Boolean).join('\n'),
          runDir: run,
          cwd: args.cwd ?? codeInfo?.dir ?? run,
          results: resultsDir,
          env: { ...box.env, ...(hooks ? { DRIVE_DIR: hooks.path } : {}), RUN_ID: runId, RUN_DIR: run, ...(resultsDir ? { RESULTS_DIR: resultsDir } : box.kind === 'hpc' ? { RESULTS_DIR: `${run}/results` } : {}), ...(codeInfo ? { CODE_DIR: codeInfo.dir, CODE_COMMIT: codeInfo.commit } : {}) },
        });
        wanted();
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
        // Given up already, and told: the late answer of that step changes nothing.
        if (gaveUp) return;
        // Withdrawn: whatever the step under way ended with, the job was stopped, not failed.
        const withdrawn = entry.withdrawn !== undefined;
        entry.state = withdrawn ? 'stopped' : 'failed';
        entry.phase = withdrawn ? 'withdrawn' : 'failed';
        entry.ended_at = new Date().toISOString();
        if (!withdrawn) entry.error = short(clean(`${error.code ?? 'FAILED'}: ${error.message}`), 300);
        // Never started: the keys go back, and their files on the machine with them.
        if (life !== undefined) await register.failed?.(entry).catch(() => undefined);
        if (entry.run_dir) await box.sh(`rm -f ${['b2in.conf', 'b2.conf', 'b2-end.conf'].map((name) => q(`${entry.run_dir}/.agora/${name}`)).join(' ')}`, { timeoutMs: 60_000 }).catch(() => undefined);
        await returnKeys(entry).catch(() => undefined);
        await tidyCode(box, entry).catch(() => undefined);
        await tell(entry, withdrawn ? `${entry.name} (${runId}) on ${target} was stopped before it started.` : `${entry.name} (${runId}) on ${target} did not start: ${entry.error}`);
      } finally {
        clearTimeout(patience);
        delete entry.preparing;
        save();
        // Stopped in the last moment, when it was already being started: stopped as a job that runs, at the next round (see follow).
        if (entry.withdrawn && entry.state === 'running') entry.next_at = Date.now();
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
      ...(inputs.length > 0 ? { b2_in: b2InNames(inputs), b2_in_note: b2InNote(box) } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      note: entry.state === 'failed' ? undefined : `AGORA follows it and writes to you when it ends: results ${box.kind === 'hpc' && args.important !== true ? 'kept on the supercomputer, recorded' : viaB2 || box.toB2 ? `copied to B2 and checked there${args.important === true ? ', and to Drive as well' : ''}` : `${box.kind === 'hpc' ? 'copied to and ' : ''}checked on Drive`}; ${life?.clean ? 'its work folder goes at the end, as you said' : 'the work folder stays until somebody decides to clean it'}. poll shows it meanwhile${box.kind === 'hpc' ? '; do not wait for it' : ''}.`,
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
    // How the code came: a call that answered before the checkout ended learns it at the next poll.
    ...(entry.code?.checkout ? { code: { checkout: entry.code.checkout, ...(entry.code.brought ? { brought: entry.code.brought } : {}), ...(entry.code_wrote ? { wrote: entry.code_wrote } : {}) } } : {}),
    ...(entry.recorded ? { recorded: entry.recorded } : {}),
    ...(entry.slurm_id ? { job_id: entry.slurm_id } : {}),
    ...(entry.plan ? { asked: { queue: entry.plan.queue, nodes: entry.plan.nodes, cpus: entry.plan.cpus, gpus: entry.plan.gpus, mem_gb: entry.plan.mem_gb, hours: entry.plan.hours, ...(entry.plan.expected_hours ? { expected_hours: entry.plan.expected_hours } : {}), ...(entry.plan.array ? { array: entry.plan.array.text } : {}) } } : {}),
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
      if (seen.by) entry.stopped_by = seen.by;
      return { phase: seen.phase, exit: seen.exit, cap: false, log: clean(seen.log) };
    }
    // Whether it is alive comes first: one that ends in between has then written its end, and is not taken for lost.
    const result = await box.sh(`A=${q(`${entry.run_dir}/.agora`)}
P=$(cat "$A/pid" 2>/dev/null); if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then echo ALIVE=1; else echo ALIVE=0; fi
echo "PHASE=$(cat "$A/phase" 2>/dev/null || echo unknown)"
echo "EXIT=$(cat "$A/exit" 2>/dev/null)"
grep -qi "upload limit\\|uploadLimitExceeded" "$HOME/.cache/agora-rclone-mount.log" 2>/dev/null && echo UPLOAD_CAP=1
echo ---LOG---
tail -c ${3000 + LEAD} ${q(`${entry.run_dir}/logs/run.log`)} 2>/dev/null
`, { timeoutMs: 120_000, retry: true });
    const phase = /PHASE=(\S+)/.exec(result.out)?.[1] ?? 'unknown';
    const alive = /ALIVE=1/.test(result.out);
    return {
      gone: result.gone === true,
      phase: phase === 'running' && !alive ? 'lost' : phase,
      exit: /EXIT=(\d+)/.exec(result.out)?.[1],
      cap: /UPLOAD_CAP=1/.test(result.out),
      log: ending(result.out.split('---LOG---\n')[1] ?? '', 3000),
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
        // The list of files under one of the names receipts use, else the receipt itself: a list of
        // {path|file|name, sha256}, or a map of path to sha256. One that names no files has nothing to compare.
        pairs = receiptFiles(JSON.parse(view.receipt)) ?? null;
      } catch {
        pairs = undefined;
      }
      const inside = (rel) => typeof rel === 'string' && rel !== '' && !rel.startsWith('/') && !/^[A-Za-z]:/.test(rel) && !rel.replaceAll('\\', '/').split('/').includes('..');
      const good = (pairs ?? []).filter(([rel, sum]) => inside(rel) && typeof sum === 'string' && byPath.get(rel.replaceAll('\\', '/'))?.Hashes?.sha256?.toLowerCase() === sum.toLowerCase()).length;
      const total = pairs?.length ?? 0;
      receiptOk = pairs === null || (pairs !== undefined && total > 0 && good === total);
      check.receipt = pairs === null ? RECEIPT_NAMES_NONE : pairs === undefined ? 'unreadable' : `${receiptOk ? 'ok' : 'bad'} (${good} of ${total} confirmed by Drive's sha256)`;
    }
    check.verified = fresh.length > 0 && receiptOk;
    return check;
  }

  /** After a run with results: checked on Drive, and how large what is left on the machine is. Nothing is removed. */
  // ---- Backblaze B2 from a machine with a shell (Thunder, Colab) -------------------------------
  // rclone there; a Colab runtime has none, and gets it once from rclone.org.
  const B2_TOOL = `RC=$(command -v rclone 2>/dev/null || true)
if [ -z "$RC" ]; then
  RC="$HOME/.cache/agora/rclone"
  if [ ! -x "$RC" ]; then
    T=$(mktemp -d) && mkdir -p "$HOME/.cache/agora" && curl -fsSL --retry 3 -o "$T/r.zip" https://downloads.rclone.org/rclone-current-linux-amd64.zip \\
      && python3 -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); n = [x for x in z.namelist() if x.endswith("/rclone")][0]; open(sys.argv[2], "wb").write(z.read(n))' "$T/r.zip" "$T/rclone" \\
      && install -m 755 "$T/rclone" "$RC"
    rm -rf "$T"
  fi
fi
[ -x "$RC" ] || { echo B2_TOOL=NONE; exit 44; }`;
  // Colab takes a runtime back within minutes of rclone running on it (seen twice on 2026-12-22, on a
  // paid account, while a job without rclone ran on): there the bucket is reached over its HTTPS API by
  // a small Python program of AGORA's own that takes the same few commands (copy, copyto, lsf, cat).
  const B2_TOOL_COLAB = `RC=$(command -v agora-b2 2>/dev/null || true)
if [ -z "$RC" ]; then
  RC="$HOME/.cache/agora/agora-b2"
  mkdir -p "$HOME/.cache/agora" && printf '%s' '${B2_PY}' | base64 -d > "$RC.py" && printf '#!/bin/sh\\nexec python3 "$0.py" "$@"\\n' > "$RC" && chmod 755 "$RC"
fi
[ -x "$RC" ] || { echo B2_TOOL=NONE; exit 44; }`;
  const b2Tool = (box) => (box.kind === 'colab' ? B2_TOOL_COLAB : B2_TOOL);
  const B2_COPY = "--transfers 4 --checkers 16 --b2-chunk-size 64M --retries 5 --low-level-retries 20 --exclude '*.agora-secret'";
  /**
   * A key of the run's own on its machine (this bucket, below the results' path, no deleting, a
   * week at most), in a file only the run's user reads; taken back when the run is over. On Colab
   * it travels in the script, as everything does there: it opens nothing but that one folder.
   */
  async function b2Kit(box, entry) {
    const lent = noteLent(await b2.lend({ purpose: entry.run_id, by: entry.owner?.window ?? entry.owner?.label ?? entry.run_id, hours: 168, prefix: entry.results, name: 'AGORAB2', owner: 'exec' }));
    try {
      const done = await box.sh(`set -e\numask 077\nA=${q(`${entry.run_dir}/.agora`)}; mkdir -p "$A"\n${b2Tool(box)}\nprintf '%s' "$RC" > "$A/rclone-path"\nprintf '%s' ${q(b64(lent.lines.join('\n')))} | base64 -d > "$A/b2.conf"\necho B2_KIT=OK\n`, { timeoutMs: 10 * 60_000, retry: true });
      if (!/B2_KIT=OK/.test(done.out)) throw new ExecRefusal('B2_UNAVAILABLE', /B2_TOOL=NONE/.test(done.out) ? 'the program that reaches the bucket could not be put on that machine' : 'the key for the bucket could not be put on that machine', {}, 502);
      return lent.id;
    } catch (error) {
      await b2.giveBack(lent.id).catch(() => undefined);
      throw error;
    }
  }
  /**
   * Folders of the bucket a job reads (b2_in): up to four, each named, never the bucket itself.
   * Compute nodes of the supercomputer do not reach B2: there the data is brought first.
   */
  function b2Inputs(args, box) {
    if (args.b2_in === undefined) return [];
    const list = (Array.isArray(args.b2_in) ? args.b2_in : [args.b2_in]).map((one) => (typeof one === 'string' && Buffer.byteLength(one) <= 300 ? storePath(one) : ''));
    if (list.length === 0 || list.length > 4 || list.some((one) => one === '')) throw new ExecRefusal('INVALID_ARGUMENT', 'b2_in is a folder of the bucket (a path as below MyDrive), or up to 4 of them; never all of it');
    if (box.kind === 'hpc') throw new ExecRefusal('INVALID_ARGUMENT', 'compute nodes of the supercomputer do not reach B2: bring the data first with hpc_call drive {action: "copy", direction: "from_b2", b2, path}, then read it there');
    if (b2 === undefined || !b2.set()) throw new ExecRefusal('B2_NOT_SET_UP', 'Backblaze B2 is not set up: the operator enters its key at the console (Settings, Cloud storage)', {}, 409);
    return list;
  }
  const b2InVar = (index) => (index === 0 ? 'B2_IN' : `B2_IN_${index + 1}`);
  const b2InNames = (inputs) => Object.fromEntries(inputs.map((path, index) => [b2InVar(index), `${b2.bucket()}/${path}`]));
  const b2InNote = (box) => (box.kind === 'colab'
    ? 'read only, with a key of the run\'s own: b2_in copy "$B2_IN/sub" data/, b2_in lsf "$B2_IN" (-R for all below), b2_in cat "$B2_IN/file" (in python: subprocess with $B2_RCLONE --config $B2_CONF ...). No mount on Colab, which takes back a runtime that runs rclone: copy what the job reads, and do not start rclone there yourself. The key ends with the run.'
    : 'read only, by rclone with a key of the run\'s own: b2_in copy "$B2_IN/sub" data/, b2_in lsf "$B2_IN", b2_in mount "$B2_IN" /mnt/in --daemon --read-only (in python: $B2_RCLONE --config $B2_CONF ...). The key ends with the run.');
  /**
   * Keys that may only read, one for each folder, on the machine in a file only the run's user
   * reads, with rclone. They are taken back when the run is over (`returnKeys`).
   */
  async function b2InKit(box, entry, inputs) {
    const by = entry.owner?.window ?? entry.owner?.label ?? entry.run_id;
    const lent = [];
    try {
      for (const [index, path] of inputs.entries()) {
        lent.push(noteLent(await b2.lend({ purpose: `${entry.run_id}-in${index + 1}`, by, hours: 168, prefix: path, name: index === 0 ? 'B2IN' : `B2IN${index + 1}`, readOnly: true, owner: 'exec' })));
        entry.b2_in_keys = lent.map((one) => one.id);
        entry.b2_in = inputs;
        save();
      }
      const done = await box.sh(`set -e\numask 077\nA=${q(`${entry.run_dir}/.agora`)}; mkdir -p "$A"\n${b2Tool(box)}\nprintf '%s' "$RC" > "$A/rclone-path"\nprintf '%s' ${q(b64(lent.flatMap((one) => one.lines).join('\n')))} | base64 -d > "$A/b2in.conf"\necho B2_KIT=OK\n`, { timeoutMs: 10 * 60_000, retry: true });
      if (!/B2_KIT=OK/.test(done.out)) throw new ExecRefusal('B2_UNAVAILABLE', /B2_TOOL=NONE/.test(done.out) ? 'the program that reaches the bucket could not be put on that machine' : 'the key for the bucket could not be put on that machine', {}, 502);
    } catch (error) {
      // Nothing of the keys stays on the machine, and each goes back; one that could not be taken back now stays on the record and is tried again (`returnKeys`).
      await box.sh(`rm -f ${q(`${entry.run_dir}/.agora/b2in.conf`)}`, { timeoutMs: 60_000 }).catch(() => undefined);
      const still = [];
      for (const one of lent) await b2.giveBack(one.id).catch(() => { still.push(one.id); });
      if (still.length > 0) entry.b2_in_keys = still;
      else delete entry.b2_in_keys;
      save();
      throw error;
    }
  }
  /** In the job: where rclone is, its settings, and each folder by its name there. */
  const b2InBefore = (inputs) => `export B2_RCLONE="$(cat "$R/.agora/rclone-path" 2>/dev/null)" B2_CONF="$R/.agora/b2in.conf"
${inputs.map((path, index) => `export ${b2InVar(index)}=${q(`${index === 0 ? 'B2IN' : `B2IN${index + 1}`}:${b2.bucket()}/${path}`)}`).join('\n')}
b2_in() { "$B2_RCLONE" --config "$B2_CONF" "$@"; }; export -f b2_in`;
  /** In the job: what is written goes to the bucket every ten minutes, and once more when it ends. */
  const b2Before = (to) => `b2_sync() { local RC; RC=$(cat "$R/.agora/rclone-path" 2>/dev/null); [ -x "$RC" ] && [ -s "$R/.agora/b2.conf" ] && [ -d "$RES" ] && "$RC" copy "$RES" ${q(`AGORAB2:${to}`)} --config "$R/.agora/b2.conf" ${B2_COPY} >>"$R/.agora/b2.log" 2>&1; return 0; }
( while sleep ${Math.max(1, Number(env.ACM_B2_SYNC_SEC ?? 600))} >/dev/null 2>&1; do b2_sync; done ) & B2LOOP=$!`;
  const B2_AFTER = 'kill "$B2LOOP" 2>/dev/null; push_log; b2_sync';
  /**
   * The results of a run, from its machine to the bucket, and checked: the copy runs there by
   * itself (it may take hours), then the machine lists the size and SHA-1 of every file, puts
   * that list beside the results, and AGORA compares it with what the bucket itself holds.
   * Resolves with { code, detail, check }.
   */
  async function pushFromMachine(box, entry) {
    const at = storePath(entry.results);
    const by = entry.owner?.window ?? entry.owner?.label ?? entry.run_id;
    const folder = `${entry.run_dir}/.agora`;
    const list = `.agora-manifest-${entry.run_id}.sha1`;
    const to = `AGORAB2:${b2.bucket()}/${at}`;
    const started = Date.now();
    let lent;
    try {
      lent = noteLent(await b2.lend({ purpose: `${entry.run_id}-end`, by, hours: 48, prefix: at, name: 'AGORAB2', owner: 'exec' }));
      // A copy an earlier service began is ended first (its key is taken back below): two at once
      // would take each other's key file away.
      const earlier = entry.b2_end_key;
      entry.b2_end_key = lent.id;
      save();
      const script = `A=${q(folder)}; RC=$(cat "$A/rclone-path"); echo $$ > "$A/b2-end.pid"
"$RC" copy ${q(entry.results_dir)} ${q(to)} --config "$A/b2-end.conf" ${B2_COPY} > "$A/b2-end.log" 2>&1; E=$?
if [ "$E" = 0 ]; then
  ( ${sumsScript(entry.results_dir)} ) > "$A/b2-end.sums" 2>>"$A/b2-end.log" && "$RC" copyto "$A/b2-end.sums" ${q(`${to}/${list}`)} --config "$A/b2-end.conf" --retries 5 >>"$A/b2-end.log" 2>&1 || E=9
fi
rm -f "$A/b2-end.conf" "$A/b2.conf"
echo "$E" > "$A/b2-end.exit"
`;
      const begun = await box.sh(`set -e\numask 077\nA=${q(folder)}; mkdir -p "$A"\nP=$(cat "$A/b2-end.pid" 2>/dev/null || true)\nif [ -n "$P" ] && grep -q b2-end.sh "/proc/$P/cmdline" 2>/dev/null; then kill -- -"$P" 2>/dev/null || kill "$P" 2>/dev/null || true; sleep 1; fi\n[ -d ${q(entry.results_dir)} ] || { echo B2_PUSH=NO_RESULTS; exit 0; }\n${b2Tool(box)}\nprintf '%s' "$RC" > "$A/rclone-path"\nprintf '%s' ${q(b64(lent.lines.join('\n')))} | base64 -d > "$A/b2-end.conf"\nprintf '%s' ${q(b64(script))} | base64 -d > "$A/b2-end.sh"\nrm -f "$A/b2-end.exit" "$A/b2-end.sums" "$A/b2-end.pid"\nsetsid nohup bash "$A/b2-end.sh" </dev/null >/dev/null 2>&1 &\nfor _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -f "$A/b2-end.pid" ] && break; sleep 0.5; done\n[ -f "$A/b2-end.pid" ] && echo B2_PUSH=STARTED\n`, { timeoutMs: 10 * 60_000, retry: true });
      if (earlier && earlier !== lent.id) await b2.giveBack(earlier).catch(() => undefined);
      if (/B2_PUSH=NO_RESULTS/.test(begun.out)) return { code: 1, detail: `the job wrote nothing to ${entry.results_dir}` };
      if (!/B2_PUSH=STARTED/.test(begun.out)) return { code: 1, detail: /B2_TOOL=NONE/.test(begun.out) ? 'the program that reaches the bucket could not be put on that machine' : `the copy to B2 did not start there: ${short(clean(begun.out), 160)}` };
      let exit;
      let silent = 0;
      let last = '';
      for (const until = Date.now() + 47 * 3600_000; Date.now() < until;) {
        const seen = await box.sh(`A=${q(folder)}; if [ -f "$A/b2-end.exit" ]; then echo "B2_EXIT=$(cat "$A/b2-end.exit")"; else echo B2_EXIT=RUNNING; fi; echo ---LOG---; tail -c ${600 + LEAD} "$A/b2-end.log" 2>/dev/null`, { timeoutMs: 120_000, retry: true }).catch(() => undefined);
        const said = /B2_EXIT=(\S+)/.exec(seen?.out ?? '')?.[1];
        // The machine does not answer: an hour of that, and the copy is given up as unknown.
        silent = said === undefined ? silent + 1 : 0;
        if (said !== undefined) last = ending(seen.out.split('---LOG---\n')[1] ?? '', 600);
        if (said !== undefined && said !== 'RUNNING') {
          exit = Number(said);
          break;
        }
        if (stopped || silent * retryMs > 3600_000) break;
        await new Promise((done) => setTimeout(done, retryMs));
      }
      // The copy goes on there with its key; the service after this one looks at it again.
      if (stopped) {
        lent = undefined;
        return { code: 1, detail: 'this service stopped; the copy to B2 goes on there' };
      }
      if (exit !== 0) {
        const why = exit === undefined ? 'the machine no longer answers, or the copy did not end in two days' : exit === 9 ? 'the files were copied, but their list of SHA-1 could not be made or sent' : short(last.split('\n').filter((line) => /ERROR|Failed|CRITICAL/i.test(line)).at(-1) ?? last.split('\n').filter(Boolean).at(-1) ?? `rclone ended with ${exit}`, 200);
        b2.noteUpload({ source: `${entry.target}:${entry.results_dir}`, path: at, by, run: entry.run_id, state: 'failed', error: why });
        return { code: exit || 1, detail: why };
      }
      const check = await b2.verify(at, parseSums(await b2.read(`${at}/${list}`).catch(() => '')));
      b2.noteUpload({ source: `${entry.target}:${entry.results_dir}`, path: at, by, run: entry.run_id, files: check.files, bytes: check.bytes, seconds: Math.round((Date.now() - started) / 1000), state: check.verified ? 'verified' : 'not verified' });
      return { code: 0, detail: '', check };
    } catch (error) {
      return { code: 1, detail: error.message };
    } finally {
      for (const id of stopped ? [] : [lent?.id, entry.b2_key]) if (id) await b2.giveBack(id).catch((error) => say(`[WARN] B2: a key lent for ${entry.run_id} could not be taken back: ${short(error.message, 120)}`));
      if (!stopped) {
        delete entry.b2_key;
        delete entry.b2_end_key;
      }
    }
  }
  /**
   * A run's results judged from the bucket alone, by the list of SHA-1 the run left beside its files: for a run
   * whose machine is gone, or whose check did not hold for another reason than a missing file (a receipt that was
   * read wrongly). Verified: written onto the run; an important one still needs its copy on Drive.
   */
  async function judgeFromBucket(entry, why) {
    if (b2?.set() !== true || !entry.results || entry.check?.verified === true) return false;
    const made = parseSums(await b2.read(`${storePath(entry.results)}/.agora-manifest-${entry.run_id}.sha1`).catch(() => ''));
    const now = made === undefined ? undefined : await b2.verify(entry.results, made).catch(() => undefined);
    if (now?.verified !== true) return false;
    entry.b2 = now;
    const onDrive = entry.important !== true || entry.drive_copy?.state === 'checked';
    entry.check = { ...now, where: 'b2', judged: why, ...(onDrive ? {} : { verified: false, why: 'important: on B2 (checked), not yet on Drive (b2_call to_drive sends it)' }) };
    if (entry.state !== 'running') entry.phase = entry.check.verified ? 'verified' : entry.state;
    await tell(entry, `${entry.name} (${entry.run_id}): its results are on B2 at ${now.on_b2} (${now.files} files, checked by SHA-1; ${why})${onDrive ? '' : '. Important: send them to Drive as well (b2_call to_drive)'}.`, 'on-b2').catch(() => undefined);
    return true;
  }
  /** A check that failed on the receipt alone, with every file in the bucket: judged once more (receipts that name no files were read as lists of files). */
  const receiptOnly = (job) => job.state !== 'running' && job.check?.where === 'b2' && job.check.verified === false && job.rejudged_at === undefined
    && /^the receipt of the run does not hold/.test(job.check.why ?? '') && (job.check.by_sha1 ?? 0) + (job.check.by_size_only ?? 0) === job.check.files;
  /** Whether the bucket still holds at the results' path the files this run made (its own list of SHA-1 lies beside them): another run may have written there since. */
  async function ownInBucket(entry) {
    const made = parseSums(await b2.read(`${storePath(entry.results)}/.agora-manifest-${entry.run_id}.sha1`).catch(() => ''));
    if (made === undefined) return { ok: false, why: 'the list of files this run made is no longer in the bucket' };
    const now = await b2.verify(entry.results, made);
    return now.verified ? { ok: true } : { ok: false, why: `the bucket no longer holds this run's files (${now.why})` };
  }
  /** Whether Drive holds at the results' path every file the bucket holds there: size, and SHA-1 where both keep one. */
  async function driveMatchesB2(entry) {
    const on = await b2.list(entry.results, { recursive: true, max: 2_000_000 }).catch(() => undefined);
    if (on === undefined) return { ok: false, why: 'B2 could not be read now' };
    const drive = await listOnDrive(entry.results, 'sha1', 30 * 60_000).catch(() => undefined);
    if (drive === undefined) return { ok: false, why: 'Drive could not be read from its side' };
    const seen = new Map(drive.entries.map((file) => [file.Path, file]));
    const files = on.items.filter((one) => !one.dir);
    const wrong = files.filter((one) => {
      const there = seen.get(one.path);
      if (there === undefined || Number(there.Size) !== Number(one.size)) return true;
      if (one.sha1 && there.Hashes?.sha1) return there.Hashes.sha1 !== one.sha1;
      const [a, b] = [Date.parse(one.at ?? ''), Date.parse(there.ModTime ?? '')];
      return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > 2000;
    });
    if (files.length === 0) return { ok: false, why: 'B2 holds no files there' };
    return wrong.length === 0 ? { ok: true, files: files.length } : { ok: false, why: `${wrong.length} of ${files.length} files are not on Drive as on B2 (${wrong.slice(0, 3).map((one) => one.path).join(', ')})` };
  }
  /**
   * Important results that are on B2, to Drive as well: from the bucket through the operator's
   * server (the machine is not needed for it, and while Drive refuses uploads the copy waits and
   * is made later), or, without that server, by the machine into its mounted Drive.
   * Gives { state: 'checked' | 'waiting' | 'unchecked' | 'failed', text }.
   */
  async function alsoOnDrive(box, entry) {
    const checked = async (tries) => {
      let seen;
      for (let attempt = 0; attempt < tries; attempt += 1) {
        seen = await driveMatchesB2(entry);
        if (seen.ok) break;
        if (attempt + 1 < tries) await new Promise((done) => setTimeout(done, retryMs));
      }
      return seen.ok ? { state: 'checked', text: `also on Drive: MyDrive/${entry.results} (${seen.files} files, as on B2)` } : { state: 'unchecked', text: `copied to Drive, not confirmed there: ${seen.why}` };
    };
    const sent = await hpc?.fromB2?.(entry.results, entry.run_id, entry.owner);
    if (sent !== undefined) {
      if (sent.code === 0) return checked(2);
      if (sent.resend) return { state: 'waiting', resend: sent.resend, text: `not on Drive yet: Drive takes no more uploads for now (750 GB a day); AGORA sends it from B2 once it does (copy ${sent.resend}, hpc_call drive status), the machine is not needed for it` };
      return { state: 'failed', text: `not on Drive: ${short(clean(sent.detail), 200)}; b2_call to_drive {path: "${entry.results}"} sends it from B2` };
    }
    if (box?.sh === undefined) return { state: 'failed', text: 'not on Drive: there is no way from B2 to Drive (the upload server of Settings, SJTU is off)' };
    const drive = await box.ensureDrive().catch(() => ({ state: 'none' }));
    if (drive.state === 'none') return { state: 'failed', text: 'not on Drive: Drive is not mounted on that machine, and the upload server (Settings, SJTU) is off' };
    const copied = await box.sh(`set -e\nmkdir -p ${q(`${drive.path ?? DRIVE}/${entry.results}`)}\nset -o pipefail\ntar -C ${q(entry.results_dir)} --exclude='*.agora-secret' -cf - . | tar -C ${q(`${drive.path ?? DRIVE}/${entry.results}`)} -xf -\n# The list of SHA-1 that went to the bucket goes with them.\ncp -f ${q(`${entry.run_dir}/.agora/b2-end.sums`)} ${q(`${drive.path ?? DRIVE}/${entry.results}/.agora-manifest-${entry.run_id}.sha1`)}\necho DRIVE_COPY=OK\n`, { timeoutMs: 6 * 3600_000 }).catch((error) => ({ out: error.message }));
    if (!/DRIVE_COPY=OK/.test(copied.out)) return { state: 'failed', text: `not on Drive: ${short(clean(copied.out), 200)}` };
    return checked(6);
  }

  async function finish(box, entry) {
    let verified = false;
    // Backblaze B2 first: no daily limit. Core results, papers' results and final data (important)
    // go to Drive as well, always; the rest stays on B2 alone.
    // What the supercomputer computed stays on the supercomputer, written down; only the important
    // leaves it, for B2 and for Drive.
    if (entry.results && box.keep && entry.important !== true) {
      const kept = await box.keep(entry.results_dir, entry.results, entry.run_id, entry.owner).catch((error) => ({ unrecorded: short(clean(error.message), 160) }));
      entry.check = { where: 'hpc', kept: true, kept_at: kept.at ?? entry.results_dir, ...(kept.files !== undefined ? { files: kept.files, bytes: kept.bytes } : {}), ...(kept.why ? { why: kept.why } : {}), ...(kept.unrecorded ? { unrecorded: kept.unrecorded } : {}), verified: false };
      entry.cleanup = { removed: false, why: 'the results are kept here on the supercomputer and nowhere else: nothing is removed' };
      return;
    }
    const viaB2 = entry.via_b2 === true && b2?.set() === true;
    if (entry.results && (box.toB2 || viaB2) && entry.b2?.verified !== true) {
      const stored = box.toB2 ? await box.toB2(entry.results_dir, entry.results, entry.run_id) : await pushFromMachine(box, entry);
      entry.b2 = stored.code === 0 && stored.check ? stored.check : { on_b2: entry.results, verified: false, why: short(clean(stored.detail), 200) };
    }
    // Cancelled while it waited, say, or with nothing but its log: there is nothing to look for on Drive.
    if (entry.b2?.verified === false && entry.exit !== 0 && /there are no files|wrote nothing of its own/.test(entry.b2.why ?? '')) {
      entry.check = { verified: false, none: true, why: 'There are no results: it was over before it wrote any' };
      entry.cleanup = { removed: false, why: 'the work folder is kept' };
      return;
    }
    if (entry.b2?.verified === true && entry.important !== true) {
      entry.check = { ...entry.b2, where: 'b2' };
      verified = true;
    }
    // Written beside the job on a machine with a shell: the bucket is where they are checked, and
    // Drive gets the important ones from the bucket.
    if (entry.via_b2 === true && !verified) {
      if (entry.b2?.verified !== true) {
        entry.check = { ...(entry.b2 ?? { on_b2: entry.results, why: 'B2 is not set up any more' }), verified: false, where: 'b2' };
        entry.cleanup = { removed: false, why: 'results not confirmed on B2: everything is kept' };
        return;
      }
      if (entry.drive_copy?.state !== 'checked') {
        const { text, ...copy } = await alsoOnDrive(box, entry);
        entry.drive_copy = { ...copy, text };
      }
      const both = entry.drive_copy.state === 'checked';
      entry.check = { ...entry.b2, where: 'b2', drive: entry.drive_copy.text, ...(both ? {} : { verified: false, why: `important: on B2 (checked), ${entry.drive_copy.text}` }) };
      if (!both) {
        entry.cleanup = { removed: false, why: 'important results are not yet confirmed in both, B2 and Drive: everything is kept' };
        return;
      }
      verified = true;
    }
    if (!verified && entry.results && box.toDrive) {
      const copied = await box.toDrive(entry.results_dir, entry.results, entry.run_id, entry.owner);
      if (copied.code !== 0) {
        entry.check = { on_drive: entry.results, verified: false, why: copied.resend && NOT_LET_IN.test(String(copied.detail))
          ? `the supercomputer did not let the upload server in just now: the results stay at ${entry.results_dir}, and AGORA copies them to Drive by itself in a while (copy ${copied.resend})`
          : copied.resend
          ? `Drive takes no more uploads for now (750 GB a day): the results stay at ${entry.results_dir}, and AGORA copies them to Drive by itself once it takes them again (copy ${copied.resend})`
          : `the results could not be copied to Drive (${short(clean(copied.detail), 200)}); they are still at ${entry.results_dir}: hpc_call drive copy`, ...(entry.b2?.verified ? { b2: `on B2: ${entry.b2.on_b2}, checked` } : {}) };
        entry.cleanup = { removed: false, why: 'results not confirmed on Drive: everything is kept' };
        return;
      }
    }
    if (!verified && entry.results) {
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
      if (entry.b2) entry.check.b2 = entry.b2.verified ? `also on B2: ${entry.b2.on_b2}, checked` : `not on B2: ${entry.b2.why ?? 'not verified'}`;
      // Important results: Drive alone is one place, not two.
      if (verified && entry.important === true && entry.b2 && entry.b2.verified !== true) {
        verified = false;
        Object.assign(entry.check, { verified: false, one_place: true, why: `important: on Drive (checked), ${entry.check.b2}` });
        entry.cleanup = { removed: false, why: 'important results are confirmed on Drive only, not on B2: everything is kept' };
        return;
      }
    }
    if (!verified) {
      entry.cleanup = { removed: false, why: entry.results ? 'results not confirmed on Drive: everything is kept' : 'no results were named: the work folder is kept' };
      return;
    }
    const { large, small } = await leftOf(box, entry);
    const list = (items) => items.map(sizeText).join(', ');
    entry.cleanup = {
      removed: false,
      ...(large.length ? { folders: large } : {}),
      why: large.length ? `still there: ${list(large)}; when it is certain that nobody needs it, compute_exec clean {run_id} shows what would go` : `kept below ${entry.clean_over_gb ?? 1} GB and ${MANY_FILES} files: ${list(small)}`,
    };
  }

  /**
   * A run's own copy of the code (made because the shared checkout was modified) at the run's end:
   * removed when it is still the commit and nothing else, since it is then a copy of what git holds
   * and of no further use: left, each run would keep some ten thousand files, and it is the number
   * of files that runs out on a cluster. A copy the run wrote into stays, and is said.
   */
  /**
   * After a run that used a shared checkout: whether files that are not the commit's are in it now. It was as
   * committed when the run began, so this run wrote them, or one that ran beside it. Nothing is removed: the owner
   * is told which, to move what matters to the results. Gives the sentence, or undefined.
   */
  async function sharedWrote(box, dir) {
    const told = await (box.mover ?? box.heavy ?? box.sh)(`D=${q(dir)}
[ -d "$D/.git" ] || exit 0
git -C "$D" status --porcelain --untracked-files=all 2>/dev/null | head -500 | awk '{ n += 1; if (n <= 5) print "WROTE " substr($0, 4) } END { print "WROTE_N " n + 0 }'`, { timeoutMs: 3 * 60_000, retry: true }).then((result) => result.out, () => '');
    const count = Number(/WROTE_N (\d+)/.exec(told)?.[1] ?? 0);
    if (count === 0) return undefined;
    const first = [...told.matchAll(/^WROTE (.+)$/gm)].map((found) => short(clean(found[1]), 80));
    return `${count >= 500 ? '500 or more' : count} file(s) that are not the commit's are in the shared checkout ${dir} now (${first.join(', ')}${count > first.length ? ', ...' : ''}): this run wrote them, or one that ran beside it. Move what matters to the results and remove the rest there; write to $RUN_DIR, never to $CODE_DIR. Until then the next runs use another checkout`;
  }
  async function tidyCode(box, entry) {
    if (!entry.code_dir) return;
    const dir = entry.code_dir;
    const told = await (box.mover ?? box.heavy ?? box.sh)(`D=${q(dir)}
[ -e "$D" ] || { echo CODE_COPY=GONE; exit 0; }
[ -d "$D/.git" ] || { echo CODE_COPY=UNKNOWN; exit 0; }
# What the repository ignores counts too (a results folder may be ignored), but for the caches of the tools that ran.
ALL=$(git -C "$D" status --porcelain --untracked-files=all --ignored 2>/dev/null) || { echo CODE_COPY=UNKNOWN; exit 0; }
ST=$(printf '%s\\n' "$ALL" | grep -vE '(^|[ /])(__pycache__|\\.pytest_cache|\\.mypy_cache|\\.ruff_cache|\\.ipynb_checkpoints)/|\\.py[co]$' | grep -v '^$' || true)
if [ -z "$ST" ]; then rm -rf "$D" && echo CODE_COPY=REMOVED || echo CODE_COPY=UNKNOWN
else echo "CODE_COPY=KEPT $(printf '%s\\n' "$ST" | wc -l)"; fi`, { timeoutMs: 10 * 60_000, retry: true }).then((result) => result.out, () => '');
    const kept = /CODE_COPY=KEPT (\d+)/.exec(told);
    if (/CODE_COPY=(?:REMOVED|GONE)/.test(told)) {
      delete entry.code_dir;
      entry.code_copy = 'removed (it was the commit, unchanged)';
    } else if (kept) {
      entry.code_copy = `kept at ${dir}: the run wrote or changed ${kept[1]} file(s) in it. Whoever owns the run decides: move what matters to the results, then compute_exec clean {run_id}`;
    }
  }

  // A folder of this many files counts as large whatever its size: on a cluster it is the number of files that runs out first.
  const MANY_FILES = 5000;
  const sizeText = (one) => `${one.path} (${one.size_gb} GB${one.files >= MANY_FILES ? `, ${one.files} files` : ''})`;
  /** The folders of a run on its machine, by the size rule: large from clean_over_gb, or from 5,000 files. */
  async function leftOf(box, entry) {
    const large = [];
    const small = [];
    for (const path of [entry.run_dir, entry.code_dir].filter(Boolean)) {
      const sized = await (box.mover ?? box.heavy ?? box.sh)(`[ -d ${q(path)} ] && echo "SIZE=$(du -sk ${q(path)} 2>/dev/null | cut -f1) FILES=$(du --inodes -s ${q(path)} 2>/dev/null | cut -f1)"`, { timeoutMs: 10 * 60_000, retry: true });
      const seen = /SIZE=(\d*) FILES=(\d*)/.exec(sized.out);
      if (seen === null) continue;
      const size_gb = Math.round((Number(seen[1]) / 1048576) * 100) / 100;
      const files = Number(seen[2]) || 0;
      (size_gb >= (entry.clean_over_gb ?? 1) || files >= MANY_FILES ? large : small).push({ path, size_gb, ...(files > 0 ? { files } : {}) });
    }
    return { large, small };
  }

  /** Whether Drive holds the results at this moment, as it did when the run was checked. */
  async function stillOnDrive(box, entry, strict = false) {
    // Results in the bucket: it must hold, file by file, what is here and about to go (size and
    // SHA-1), not just as many files; important ones must be on Drive as on B2 as well.
    if (entry.check?.where === 'b2') {
      if (b2 === undefined || !b2.set()) return 'B2 is not served by this service';
      const here = await (box.mover ?? box.heavy ?? box.sh)(sumsScript(entry.results_dir, { gentle: box.kind === 'hpc' }), { timeoutMs: 6 * 3600_000, retry: true }).catch(() => undefined);
      if (strict && parseSums(here?.out ?? '') === undefined) return 'the files here could not be read: whether the bucket holds them as they are now is not known';
      const made = parseSums(here?.out ?? '') ?? parseSums(await b2.read(`${storePath(entry.results)}/.agora-manifest-${entry.run_id}.sha1`).catch(() => ''));
      if (made === undefined) return 'neither the results here nor their list in the bucket could be read';
      const now = await b2.verify(entry.results, made);
      if (!now.verified) return `B2 does not hold at ${entry.check.on_b2} what is here (${now.why})`;
      if (strict && now.by_size_only > 0) return `${now.by_size_only} file(s) on B2 have no SHA-1: that they are the same is not known`;
      if (entry.important === true) {
        const drive = await driveMatchesB2(entry);
        if (!drive.ok) return `Drive does not hold what B2 holds (${drive.why})`;
      }
      return undefined;
    }
    const seen = await driveView(box, entry).catch(() => undefined);
    if (seen === undefined) return 'Drive could not be read now';
    const now = judge(entry, seen);
    return now.verified && now.new_files >= entry.check.new_files ? undefined : `Drive no longer holds at ${entry.results} what was checked there (${now.new_files} of ${entry.check.new_files} files)`;
  }

  /**
   * The work folder of one run, whole. For the register of places, which asked its owner: when the
   * run was handed in (clean_when_done), or with a plan. What it says was kept elsewhere is looked
   * up once more first.
   */
  // Gone is what the folder above does not list: a disk that is not there for a moment lists nothing at all. $D is the folder.
  const goneOf = (box) => `if L=$(ls -A "$(dirname "$D")" 2>/dev/null) && ! printf '%s\\n' "$L" | grep -qxF -- "$(basename "$D")"; then echo RUN_DIR=GONE; else echo RUN_DIR=${box.kind === 'hpc' ? 'UNSEEN' : 'GONE'}; fi`;
  /** `sure` is called right before the folder goes, and throws when it is not to. */
  async function dropRun(box, entry, { by, strict = false, sure = () => undefined }) {
    const stays = (why) => ({ removed: false, why });
    if (entry.state === 'running' || entry.preparing || entry.cleaning) return stays('the run is not over');
    // Nothing but the folder AGORA made for this very run.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{5,}$/.test(entry.run_id) || entry.run_dir !== `${box.paths.work}/${entry.run_id}`) return stays('its folder is not where this machine keeps its runs');
    const trial = entry.life?.said && entry.life.keep === 'trial';
    if (entry.results && !trial) {
      if (!entry.check?.verified) return stays('its results were not confirmed on B2 or Drive');
      // By itself (strict): only what every file's check value says is there; its owner, with a plan in hand, was shown what is not.
      const missing = await stillOnDrive(box, entry, strict);
      if (missing !== undefined) return stays(missing);
    }
    const sh = (script, limit) => (box.mover ?? box.heavy ?? box.sh)(script, { timeoutMs: limit, retry: true });
    const gone = goneOf(box);
    const seen = await sh(`D=${q(entry.run_dir)}; if [ ! -e "$D" ] && [ ! -L "$D" ]; then ${gone}; else echo "RUN_DIR=THERE SIZE=$(du -sk "$D" 2>/dev/null | cut -f1) FILES=$(find "$D" -type f | wc -l) UNSENT=$(find "$D/.agora" -path '*/vfsMeta/*' -type f -exec grep -lE '"Dirty": *true' {} + 2>/dev/null | wc -l) LINK=$([ -L "$D" ] && echo 1 || echo 0) BUSY=$(command -v fuser >/dev/null && find "$D" -type f -print0 2>/dev/null | xargs -0 -r fuser 2>/dev/null | wc -w || echo 0) MOUNT=$(grep -cF " $D/" /proc/mounts)"; fi`, 20 * 60_000);
    const went = () => {
      box.wentWith?.(entry.run_dir, by);
      if (entry.check?.kept && `${entry.check.kept_at}/`.includes(`${entry.run_dir}/`)) entry.check = { where: entry.check.where, kept: false, went: true, ...(entry.check.files === undefined ? {} : { files: entry.check.files, bytes: entry.check.bytes }), verified: false };
    };
    if (/RUN_DIR=GONE/.test(seen.out)) { went(); save(); return { removed: true, bytes: 0, files: 0 }; }
    const [, size, files, unsent, link, busy, mounts] = /RUN_DIR=THERE SIZE=(\d+) FILES=(\d+) UNSENT=(\d+) LINK=(\d) BUSY=(\d+) MOUNT=(\d+)/.exec(seen.out) ?? [];
    if (size === undefined) return stays('its folder could not be read');
    if (Number(unsent) > 0) return stays('it holds files that its mount of Drive did not send: their only copy');
    if (link === '1') return stays('its folder is a link');
    if (Number(mounts) > 0) return stays('something is mounted in its folder');
    if (Number(busy) > 0) return stays('a program has files of it open');
    sure();
    entry.cleaning = true;
    save();
    try {
      await sh(`rm -rf --one-file-system ${q(entry.run_dir)}`, 60 * 60_000).catch(() => undefined);
      // What is there says whether it went: an answer that did not come says nothing.
      const after = await sh(`D=${q(entry.run_dir)}; if [ -e "$D" ] || [ -L "$D" ]; then echo RUN_DIR=THERE; else ${gone}; fi`, 120_000);
      if (!/RUN_DIR=GONE/.test(after.out)) return { ...stays('it could not be removed whole: what is left is still there'), partly: true };
    } finally { delete entry.cleaning; }
    const size_gb = Math.round((Number(size) / 1048576) * 100) / 100;
    entry.cleanup = { removed: true, by, items: [{ path: entry.run_dir, size_gb }], size_gb };
    went();
    if (entry.source) await record({ window: by, session_id: entry.owner?.session_id }, { kind: 'remove', source: entry.source, target: entry.target, size_gb, note: short(`${entry.run_dir}, its owner’s decision`, 300), scope: entry.scope, run_id: entry.run_id, commit: entry.commit }).catch((error) => { entry.cleanup.record_error = short(error.message, 200); });
    save();
    return { removed: true, bytes: Number(size) * 1024, files: Number(files) };
  }

  /** Drive as it is from this computer, for the register: one rclone call, its output or undefined. */
  async function onDriveSide(args, timeout = 5 * 60_000) {
    if (driveSide !== undefined) return driveSide(args('gdrive:'));
    const state = (await setup?.state?.()) ?? {};
    if (!driveUsable(state.drive)) return undefined;
    const proxy = proxyFor(GOOGLE, env);
    return new Promise((done) => {
      execFile(state.tools?.rclone?.path ?? env.ACM_RCLONE ?? 'rclone', [...args(`${state.drive.remote ?? 'gdrive'}:`), '--config', join(dataDir, 'thunder', 'rclone.conf'), '--retries', '3'], { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...env, ...(proxy ? { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href, NO_PROXY: 'localhost,127.0.0.1,::1' } : {}) } }, (error, stdout, stderr) => done({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
    });
  }
  const keysOf = (entry) => [entry.run_dir && `${entry.target}:${entry.run_dir}`, ...(entry.results ? [`drive:${entry.results}`, ...(b2?.set() ? [`b2:${b2.bucket()}/${storePath(entry.results)}`] : [])] : []), ...(entry.b2_in ?? []).map((one) => `b2:${b2?.bucket()}/${storePath(one)}`)].filter(Boolean);

  // Deleting is a decision of whoever ran the work or hands it out: never AGORA's own. Said when the
  // work is handed in (clean_when_done), it is carried out when its results are confirmed.
  async function cleanRun(box, args, who, name) {
    const entry = jobs.find((one) => one.run_id === args.run_id);
    if (!entry) throw new ExecRefusal('UNKNOWN_RUN', `no job ${short(args.run_id, 100)}`, {}, 404);
    if (entry.target !== name) throw new ExecRefusal('INVALID_ARGUMENT', `${entry.run_id} ran on ${entry.target}`);
    if (entry.state === 'running' || entry.cleaning) throw new ExecRefusal('JOB_RUNNING', `${entry.run_id} is not over`, {}, 409);
    if (!entry.check?.verified) throw new ExecRefusal('NOT_VERIFIED', 'its results were not confirmed on B2 or Drive, so nothing of it is removed', { run_dir: entry.run_dir }, 409);
    const { large, small } = await leftOf(box, entry);
    if (large.length === 0) return { run_id: entry.run_id, removed: false, why: small.length ? `below ${entry.clean_over_gb ?? 1} GB and ${MANY_FILES} files: ${small.map(sizeText).join(', ')}` : 'nothing of it is there any more' };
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
      // Withdrawn while it was being prepared, and yet there (stopped in the last moment of its start, or the service
      // restarted meanwhile): stopped now, before anything else is done for it, and never handed in again.
      if (entry.withdrawn && entry.unsure === undefined && !entry.withdrawn_stop) {
        entry.withdrawn_stop = new Date().toISOString();
        save();
        await stopJob(box, { run_id: entry.run_id, yes: true }, entry.owner ?? {}).catch(async (error) => {
          say(`[WARN] exec ${entry.run_id}: withdrawn, and the stop failed: ${short(clean(error.message), 160)}`);
          await tell(entry, `${entry.name} (${entry.run_id}) on ${entry.target} was withdrawn but had already started, and stopping it failed (${short(clean(error.message), 120)}): stop it with compute_exec stop.`).catch(() => undefined);
        });
        return;
      }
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
    // The machine itself is no more (a Colab runtime neither Playground nor the command line knows): seen three
    // times in a row, the job is over, and what was lent to it goes back (`returnKeys`, at the next round).
    if (seen.gone) {
      entry.gone_seen = (entry.gone_seen ?? 0) + 1;
      if (entry.gone_seen >= 3) {
        Object.assign(entry, { state: 'lost', phase: 'machine gone', ended_at: new Date().toISOString() });
        delete entry.gone_seen;
        save();
        await tell(entry, `${entry.name} (${entry.run_id}): ${target.name} is gone (Colab has no such runtime any more). What it had not yet copied to ${entry.via_b2 ? 'B2' : 'Drive'} is lost with it${entry.via_b2 && entry.results ? `; what it had synced is in the bucket at ${entry.results} (b2_call list)` : ''}.`);
        return;
      }
    } else delete entry.gone_seen;
    entry.phase = seen.cap ? 'push blocked: daily upload cap' : seen.phase;
    if (seen.cap && !entry.cap_told) {
      // Drive first; while it takes nothing, what the job writes waits on the instance, which costs.
      entry.cap_told = true;
      capSeen?.(`Thunder ${entry.target}: its mount was refused`);
      await tell(entry, `${entry.name} (${entry.run_id}) on ${entry.target}: Drive takes no more uploads for now (750 GB a day), so what the job writes to Drive waits on the instance. ${capSeen ? `Once it has ended, thunder_call park {instance: "${entry.target.split(':')[1]}"} puts those files on the supercomputer (recorded, sent on to Drive later); the instance can then be stopped without losing them.` : 'Keep the instance until Drive takes them.'}`);
    }
    entry.log_tail = seen.log;
    if (target.kind === 'hpc') entry.next_at = Date.now() + Math.max(pollMs, HPC_POLL_MS * (pollMs < 1000 ? 0 : 1));
    if (seen.phase === 'pending' && box.waiting) await waited(box, entry);
    if (seen.phase === 'running' && box.overdue) {
      const late = box.overdue(entry, entry.told_overdue ?? 0);
      if (late !== undefined) {
        entry.told_overdue = (entry.told_overdue ?? 0) + 1;
        save();
        await tell(entry, late, `overdue-${entry.told_overdue}`);
      }
    }
    if (!['ended', 'stopped', 'lost'].includes(seen.phase)) return;
    if (finishing.has(entry.run_id) || entry.state !== 'running') return;
    finishing.add(entry.run_id);
    entry.exit = seen.exit === undefined ? undefined : Number(seen.exit);
    entry.ended_at = new Date().toISOString();
    entry.phase = 'checking results';
    save();
    // It reads no more: the keys it read the bucket with go now, not at the next round, and their file with them
    // (the job removes it itself when it ends in order; one that was killed does not).
    if (entry.b2_in_keys) {
      await box.sh(`rm -f ${q(`${entry.run_dir}/.agora/b2in.conf`)}`, { timeoutMs: 60_000 }).catch(() => undefined);
      await returnKeys({ b2_in_keys: entry.b2_in_keys }).catch(() => undefined);
      if (entry.b2_in_keys.length === 0) delete entry.b2_in_keys;
    }
    try {
      await finish(box, entry);
    } catch (error) {
      entry.check = { verified: false, error: short(clean(error.message), 200) };
    } finally {
      finishing.delete(entry.run_id);
    }
    if (seen.phase !== 'lost') await tidyCode(box, entry).catch(() => undefined);
    if (seen.phase !== 'lost' && entry.code?.dir && !entry.code_dir && entry.code_copy === undefined && entry.code_wrote === undefined) {
      const wrote = await sharedWrote(box, entry.code.dir).catch(() => undefined);
      if (wrote) entry.code_wrote = wrote;
    }
    // Cut short by the service stopping: gone over again after the restart.
    if (stopped && (target.kind === 'hpc' || entry.via_b2 === true)) return;
    entry.state = seen.phase === 'ended' ? 'done' : seen.phase;
    entry.phase = entry.check?.verified ? 'verified' : entry.state;
    const settled = entry.life === undefined || register === undefined ? '' : await register.ended(entry, { drop: (options) => dropRun(box, entry, options) }).catch((error) => { say(`[WARN] exec ${entry.run_id}: its places were not settled: ${short(error.message, 160)}`); return ''; });
    const outcome = `${entry.name} (${entry.run_id}) on ${entry.target} ${seen.phase === 'ended' ? `ended with exit ${entry.exit}${entry.how && !['COMPLETED', 'FAILED'].includes(entry.how) ? ` (${entry.how})` : ''}` : seen.phase === 'stopped' && entry.stopped_by ? `stopped (asked for by ${entry.stopped_by})` : seen.phase}.${entry.advice ? ` ${entry.advice}.` : ''}`;
    const checked = entry.check
      ? entry.check.went
        ? ' Its results were a trial’s, in its work folder alone: they went with it.'
        : entry.check.kept
        ? ` Results kept on the supercomputer at ${entry.check.kept_at}${entry.check.files !== undefined ? ` (${entry.check.files} files, ${Math.round(entry.check.bytes / 1048576)} MB)` : ''}, ${entry.check.unrecorded ? `which could NOT be written down under held (${entry.check.unrecorded}): note the path yourself` : 'listed under held (hpc_call drive status)'}; not on B2 or Drive. If they are core results or final data: hpc_call drive copy sends them to Drive, and the next such job takes important: true.`
        : entry.check.verified && entry.check.where === 'b2'
        ? ` Results on B2: ${entry.check.on_b2} (${entry.check.files} files, ${Math.round(entry.check.bytes / 1048576)} MB, ${entry.check.by_sha1} checked by SHA-1${entry.check.by_size_only ? `, ${entry.check.by_size_only} large ones by size` : ''}).${entry.check.drive ? ` Important, so ${entry.check.drive}.` : ' Not on Drive (not marked important).'}`
        : entry.check.where === 'b2' && entry.b2?.verified === true && !entry.check.verified
        ? ` Results on B2: ${entry.check.on_b2} (${entry.check.files} files, checked). Important, and ${entry.check.drive}. They count as kept when both hold them.`
        : entry.check.one_place
        ? ` Results on Drive: ${entry.check.on_drive} (checked), but ${entry.check.b2}. Important results are kept in both.`
        : entry.check.verified
        ? ` Results on Drive: ${entry.check.on_drive} (${entry.check.files} files, ${Math.round(entry.check.bytes / 1048576)} MB).${entry.check.b2 ? ` ${entry.check.b2}.` : ''}`
        : entry.check.files > 0 && entry.check.new_files === 0
          ? ` The job wrote no results of its own to ${entry.results} (run.log only), so nothing is confirmed.`
          : entry.check.where === 'b2'
            ? ` Results not confirmed on B2 at ${entry.check.on_b2}: ${entry.check.why ?? 'not verified'}. They are still at ${entry.results_dir}, their only place: AGORA tries the copy again by itself${target.kind === 'thunder' ? ' and keeps the instance from idle deletion for 24 h' : ''}.`
            : ` ${entry.check.why && target.kind === 'hpc' ? entry.check.why : `Results not found on Drive at ${entry.results}`}.${entry.check.b2 ? ` ${entry.check.b2}.` : ''}`
      : '';
    const cleaned = `${entry.cleanup?.why && !entry.cleanup.removed ? ` ${entry.cleanup.why}.` : ''}${settled ? ` ${settled}` : ''}${entry.code_copy?.startsWith('kept') ? ` Its own copy of the code is ${entry.code_copy}.` : ''}${entry.code_wrote ? ` ${entry.code_wrote[0].toUpperCase()}${entry.code_wrote.slice(1)}.` : ''}`;
    await tell(entry, `${outcome}${checked}${cleaned}${target.kind !== 'thunder' ? '' : onlyThere(entry) ? ' Do not delete the instance yet: the results are on it alone.' : ' The instance still bills until it is deleted: delete it now (thunder_call delete) unless more work is waiting; AGORA deletes it after 30 idle minutes.'}`);
  }

  /** The keys a run was lent, back: it is over, however it ended. */
  async function returnKeys(entry) {
    for (const key of ['b2_key', 'b2_end_key']) {
      if (!entry[key] || b2 === undefined) continue;
      await b2.giveBack(entry[key]).then(() => { delete entry[key]; }, () => undefined);
    }
    // The keys it read with: each one that is back leaves the list.
    for (const id of b2 === undefined ? [] : [...(entry.b2_in_keys ?? [])]) {
      await b2.giveBack(id).then(() => { entry.b2_in_keys.splice(entry.b2_in_keys.indexOf(id), 1); }, () => undefined);
    }
    if (entry.b2_in_keys?.length === 0) delete entry.b2_in_keys;
  }
  // Minutes after the last try at which a copy to the bucket that failed is tried again.
  const b2Again = () => String(env.ACM_B2_RETRY_MIN ?? '10,30,60,120,240').split(',').map(Number).filter((value) => value >= 0);
  async function again(entry) {
    finishing.add(entry.run_id);
    try {
      entry.b2_tries = (entry.b2_tries ?? 0) + 1;
      entry.b2_tried_at = new Date().toISOString();
      const box = await machine(parseTarget(entry.target), 'operator');
      await finish(box, entry);
      if (entry.b2?.verified === true) {
        entry.phase = entry.check?.verified ? 'verified' : entry.state;
        await tell(entry, `${entry.name} (${entry.run_id}): its results are now on B2 at ${entry.b2.on_b2} (${entry.b2.files} files, checked)${entry.check?.drive ? `; ${entry.check.drive}` : ''}.`, 'on-b2');
      }
    } catch (error) {
      if (error.code === 'UNKNOWN_INSTANCE' || /unknown Thunder instance/.test(error.message ?? '')) {
        // Its machine was deleted: nothing can be copied from it any more, so no further try is made.
        entry.b2_tries = b2Again().length;
        // What it had synced may be all of it: judged from the bucket alone.
        if (await judgeFromBucket(entry, 'judged from the bucket alone, its machine is gone').catch(() => false)) return;
        await tell(entry, `${entry.name} (${entry.run_id}): ${entry.target} is gone, so what it had not yet copied to B2 cannot be sent any more${entry.results ? `; what it had synced is in the bucket at ${entry.results} (b2_call list)` : ''}.`, 'b2-gone').catch(() => undefined);
      } else say(`[WARN] compute job ${entry.run_id}: the copy to B2 could not be tried again (${short(clean(error.message), 160)})`);
    } finally {
      finishing.delete(entry.run_id);
      save();
    }
  }

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    void tidyArchives().catch((error) => say(`[WARN] compute: old code archives: ${short(clean(error.message), 200)}`));
    try {
      for (const entry of jobs) {
        if (entry.state === 'running' || entry.preparing || finishing.has(entry.run_id)) continue;
        if (entry.b2_key || entry.b2_end_key || entry.b2_in_keys) await returnKeys(entry);
        // Once: a check that failed on its receipt alone is made again from the bucket.
        if (b2?.set() === true && receiptOnly(entry)) {
          entry.rejudged_at = new Date().toISOString();
          await judgeFromBucket(entry, 'judged again from the bucket: its receipt names no files that could be missing').catch((error) => say(`[WARN] compute job ${entry.run_id}: its results could not be judged again (${short(clean(error.message), 160)})`));
          if (entry.check?.verified === true || entry.b2?.verified === true) continue;
        }
        const tries = entry.b2_tries ?? 0;
        if (b2?.set() === true && onlyThere(entry) && tries < b2Again().length && Date.now() >= Date.parse(entry.b2_tried_at ?? entry.ended_at ?? entry.started_at) + b2Again()[tries] * 60_000) void again(entry);
      }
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
    // Still being prepared: withdrawn. The step under way (a checkout may take minutes) ends first, and nothing starts after it.
    if (entry.preparing) {
      if (args.yes !== true) return { preview: { run_id: entry.run_id, target: entry.target, note: `withdraws the job: it is still ${entry.phase} and will not start` } };
      entry.withdrawn = new Date().toISOString();
      save();
      return { ...view(entry), note: `withdrawn: the step under way (${entry.phase}) ends first and nothing starts after it; had its start begun already, it is stopped as soon as it is there (poll shows which)` };
    }
    if (args.yes !== true) return { preview: { run_id: entry.run_id, target: entry.target, note: 'stops the job; its log is still copied to Drive and its results checked' } };
    // Not handed in yet: withdrawn here, nothing runs.
    if (entry.hand_in !== undefined) {
      Object.assign(entry, { state: 'stopped', phase: 'withdrawn', ended_at: new Date().toISOString() });
      delete entry.hand_in;
      save();
      return view(entry);
    }
    entry.stopped_by = who.window ?? who.label;
    if (box.stop) await box.stop(entry, entry.stopped_by);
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
  async function manyJobs(rawTarget, given, who, from) {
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
    const taken = new Map();
    const worker = async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        if (answers[index]) continue;
        const { where, args } = items[index];
        try {
          // Looked at each by itself: one that is refused holds the others up no more than any other fault of its own.
          const against = await register?.before?.('compute_exec', { target: where, op: 'job', args }, from).catch(() => undefined);
          if (against !== undefined) { answers[index] = { name: args.name, error: against }; continue; }
          const place = parseTarget(where);
          if (place.kind !== kind) throw new ExecRefusal('INVALID_ARGUMENT', `${where}: the jobs of one call go to one kind of machine (${kind})`);
          // The account of the job itself, else the shared one, unless its target names one.
          if (place.kind === 'colab' && args.account !== undefined) place.account = String(args.account);
          if (place.kind === 'hpc' && args.account !== undefined && !place.name.includes('@')) place.name += `@${args.account}`;
          const box = await machine(await anywhere(place, args, taken), who);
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
      const anyHpc = args.op === 'job' && target.kind === 'hpc' && /^any(@|$)/.test(target.name);
      // Each job of a list finds its own machine.
      if (args.op === 'job' && given.jobs !== undefined) {
        const result = await manyJobs(String(args.target).trim(), given, who.result, { client: origin?.client, session: origin?.clientSession });
        const note = hpc?.capNote?.();
        return { status: 200, ok: true, result: note ? { ...result, drive_uploads: note } : result };
      }
      const box = await machine(run ? parseTarget(run.target) : anyHpc ? await anywhere(target, given) : target, who.result);
      const name = `${target.kind}:${box.name}`;
      // Commands and files of a session, small as they are for the machine, say that it is in use.
      const attended = () => (target.kind === 'thunder' && given.yes === true && ['exec', 'upload', 'download'].includes(args.op) ? thunder.attended?.(box.name) : undefined);
      attended();
      const result = args.op === 'exec' ? await exec(box, given, who.result, name)
        : args.op === 'upload' ? await upload(box, given, name)
          : args.op === 'download' ? await download(box, given, name)
            : args.op === 'job' ? await job(box, given, who.result, name)
              : args.op === 'poll' ? await poll(box, given, who.result)
              : args.op === 'clean' ? await cleanRun(box, given, who.result, name)
                : await stopJob(box, given, who.result);
      attended();
      if (anyHpc && result?.preview) result.preview.chosen = `${name}: pi comes first, siyuan when pi has no room now (where neither has, siyuan only when pi is hours away and siyuan sooner); files under ~/agora of the other platform are not there (code by scope and Drive are)`;
      const capNote = args.op === 'job' ? hpc?.capNote?.() : undefined;
      if (capNote && result && typeof result === 'object') result.drive_uploads = capNote;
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
    /** The register of working places (place-cloud.mjs), which every job is written down in from then on. */
    registerWith(given) { register = given; },
    /** Where the jobs of the last days work and put their results: the newest first. */
    folders: (since = Date.now() - 7 * 86_400_000) => jobs.filter((entry) => entry.state === 'running' || Date.parse(entry.ended_at ?? entry.started_at ?? 0) > since).map((entry) => ({
      run: entry.run_id, name: entry.name, target: entry.target, state: entry.state, phase: entry.phase ?? null, exit: entry.exit ?? null, started_at: entry.started_at, ended_at: entry.ended_at ?? null,
      dir: entry.run_dir, results: entry.results ?? null, kept_at: entry.check?.kept_at ?? null, verified: entry.check?.verified === true, removed: entry.cleanup?.removed === true, scope: entry.scope ?? null,
      owner: entry.owner?.window ?? entry.owner?.label ?? null, place: entry.place ?? null, clean_when_done: entry.life?.clean === true, keep: entry.life?.keep ?? null,
    })).sort((left, right) => String(right.started_at).localeCompare(String(left.started_at))),
    /** The running jobs that read or write a place, by its key: its name, below it or above it. */
    touching: (key) => jobs.filter((entry) => (entry.state === 'running' || entry.cleaning) && keysOf(entry).some((each) => each === key || each.startsWith(`${key}/`) || key.startsWith(`${each}/`))).map((entry) => `${entry.name} (${entry.run_id})`),
    dropRun: async (runId, options) => {
      const entry = jobs.find((one) => one.run_id === runId);
      if (entry === undefined) return { removed: false, why: `no run ${short(runId, 80)} is on record here` };
      // It removes the whole folder of the run: asked for something else, a folder in it for one, it does nothing.
      if (options?.key !== undefined && options.key !== `${entry.target}:${entry.run_dir}`) return { removed: false, why: 'not the folder of that run, which goes whole' };
      // A machine that is no more took its folders with it.
      if (entry.state === 'lost' && parseTarget(entry.target).kind !== 'hpc') return { removed: true, bytes: 0, files: 0 };
      return dropRun(await machine(parseTarget(entry.target), 'operator'), entry, options);
    },
    /** Size and SHA-1 of every file below a folder of a machine ('gone': there is none), or undefined. */
    sums: async (target, path) => {
      const box = await machine(parseTarget(target), 'operator');
      const there = await (box.mover ?? box.heavy ?? box.sh)(`D=${q(path)}; if [ -d "$D" ]; then ${sumsScript(path, { gentle: box.kind === 'hpc' })}; else ${goneOf(box)}; fi`, { timeoutMs: 60 * 60_000, retry: true });
      return /^RUN_DIR=GONE\s*$/m.test(there.out) ? 'gone' : parseSums(there.out);
    },
    drive: {
      /** {entries, gone?}: every file below a folder; `gone`: there is no such folder, which an empty one is not. Undefined: it could not be read. */
      // Before something is removed the whole of it is compared, however much that is: a folder may hold some hundred thousand files.
      list: (path, hash) => askDrive(path, hash, 30 * 60_000),
      /** The names directly in a folder of Drive. */
      names: async (path) => {
        const done = await onDriveSide((remote) => ['lsf', `${remote}${path}`, '--max-depth', '1'], 30_000);
        return done === undefined || done.code !== 0 ? undefined : done.stdout.split('\n').map((line) => line.trim().replace(/\/$/, '')).filter(Boolean);
      },
      /**
       * Into Drive's trash, where it can be had back for 30 days. `sure` is asked as the very last thing and throws when it
       * is not to go; `empty`: only folders without a file in them, so that one that came in since stays.
       */
      trash: async (path, { sure = () => undefined, empty = false } = {}) => {
        const done = await onDriveSide((remote) => { sure(); return [empty ? 'rmdirs' : 'purge', `${remote}${path}`, '--drive-use-trash=true']; }, 60 * 60_000);
        if (done === undefined) throw new ExecRefusal('SETUP_INCOMPLETE', 'Drive is not set up at the console', {}, 409);
        if (done.code !== 0) throw new ExecRefusal('DRIVE_FAILED', short(clean(done.stderr), 200), {}, 502);
      },
      /** What lies directly in a folder: [{name, dir, bytes, at, id, made: when it came to Drive}]; none when the folder is not there. Undefined: it could not be read. */
      inside: async (path) => {
        const done = await onDriveSide((remote) => ['lsjson', '--no-mimetype', '-M', `${remote}${path}`], 10 * 60_000);
        if (done?.code === 3) return [];
        if (done === undefined || done.code !== 0) return undefined;
        try { return JSON.parse(done.stdout).map((each) => ({ name: each.Name, dir: each.IsDir === true, bytes: each.Size, at: each.ModTime, ...(each.ID === undefined ? {} : { id: each.ID }), ...(each.Metadata?.btime === undefined ? {} : { made: each.Metadata.btime }) })); } catch { return undefined; }
      },
      /** Single files of one folder, by their names, into Drive's trash. `sure`: as with trash. */
      trashFiles: async (path, names, { sure = () => undefined } = {}) => {
        // An empty list of names would be no list: then everything there would be meant.
        if (names.length === 0 || names.some((name) => name === '' || /[\/\r\n]/.test(name))) throw new ExecRefusal('INVALID_ARGUMENT', 'names are those of files in one folder', {}, 400);
        mkdirSync(join(dataDir, 'exec'), { recursive: true });
        const list = join(dataDir, 'exec', `trash-${randomBytes(6).toString('hex')}.txt`);
        writeFileSync(list, `${names.join('\n')}\n`);
        try {
          const done = await onDriveSide((remote) => { sure(); return ['delete', `${remote}${path}`, '--files-from-raw', list, '--max-delete', String(names.length), '--drive-use-trash=true']; }, 60 * 60_000);
          if (done === undefined) throw new ExecRefusal('SETUP_INCOMPLETE', 'Drive is not set up at the console', {}, 409);
          if (done.code !== 0) throw new ExecRefusal('DRIVE_FAILED', short(clean(done.stderr), 200), {}, 502);
        } finally { rmSync(list, { force: true }); }
      },
      /**
       * Whether anyone with the link can open a folder: true, false, or undefined when it is not there.
       * Throws when Drive cannot say. Asked of the folder above: rclone gives no sharing with --stat.
       */
      open: async (path) => {
        const parts = path.split('/').filter(Boolean);
        const name = parts.pop();
        const done = await onDriveSide((remote) => ['lsjson', '--dirs-only', '-M', '--drive-metadata-permissions', 'read', '--include', `/${name.replace(/[\\*?[\]{}]/g, '\\$&')}/`, `${remote}${parts.join('/')}`], 60_000);
        if (done === undefined) throw new ExecRefusal('SETUP_INCOMPLETE', 'Drive is not set up at the console', {}, 409);
        // 3: the folder above is not there either.
        if (done.code === 3) return undefined;
        if (done.code !== 0) throw new ExecRefusal('DRIVE_FAILED', short(clean(done.stderr), 200), {}, 502);
        return openToAnyone(done.stdout, name);
      },
    },
    jobs: () => jobs.map(view),
    /** Archives of code nobody asked for in a month, and those where they no longer belong: once a day by itself. */
    tidyArchives: () => { codeTidied = 0; return tidyArchives(); },
    /** For the bucket's panel: the jobs that write to it now, and results that are in one place only. */
    storage: () => {
      const row = (job) => ({ run_id: job.run_id, name: job.name, target: job.target, path: job.results, by: job.owner?.window ?? job.owner?.label, since: job.started_at, ...(job.important ? { important: true } : {}) });
      const tries = b2Again();
      return {
        syncing: jobs.filter((job) => job.state === 'running' && job.via_b2 === true && job.b2_key && !finishing.has(job.run_id)).slice(-20).map(row),
        ending: jobs.filter((job) => job.via_b2 === true && finishing.has(job.run_id)).slice(-20).map(row),
        retrying: jobs.filter((job) => onlyThere(job)).slice(-20).map((job) => ({ ...row(job), why: job.check?.why, tries: job.b2_tries ?? 0, ...((job.b2_tries ?? 0) < tries.length ? { next_try_at: new Date(Date.parse(job.b2_tried_at ?? job.ended_at ?? job.started_at) + tries[job.b2_tries ?? 0] * 60_000).toISOString() } : {}) })),
        both_pending: jobs.filter((job) => job.important === true && job.state !== 'running' && job.check !== undefined && job.check.verified !== true && (job.b2?.verified === true || job.check.one_place === true)).slice(-20).map((job) => ({ ...row(job), has: job.b2?.verified === true ? 'b2' : 'drive', waits: job.check.drive ?? job.check.b2 })),
      };
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      save();
    },
  };
}
