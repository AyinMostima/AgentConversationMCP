// Work on a Colab runtime or a Thunder instance, the same way on both (compute_exec): run a
// command, move small files, start a long job and follow it. Paths are Colab's on both:
// /content/work, /content/envs, /content/drive/MyDrive.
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
//   4. for a job with results, checks them on Drive once it ends, then removes the run's work
//      folder only when it is at least clean_over_gb, recording that (kind remove). Smaller
//      things are kept.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { proxyFor } from './wake.mjs';

export const EXEC_TOOLS = new Set(['compute_exec']);
const OPS = ['exec', 'upload', 'download', 'job', 'poll', 'stop'];
// What one answer carries of a program's output; the whole log stays on the machine.
const OUT_BYTES = 6000;
// The most one upload or download moves: Drive is the way for anything larger.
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

/** "colab:<runtime>" or "thunder:<instance>". */
export function parseTarget(value) {
  const match = /^(colab|thunder):(.{1,120})$/.exec(String(value ?? '').trim());
  if (!match) {
    throw new ExecRefusal('INVALID_ARGUMENT', 'target is "colab:<runtime>" or "thunder:<instance>"');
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
  [ -z "$(git -C "$D" status --porcelain --untracked-files=all 2>/dev/null | head -1)" ] || { echo CODE=DIRTY; exit 3; }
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
rm -rf "$D"; mkdir -p "$(dirname "$D")"; mv "$T" "$D"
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
D=${q(dir)}; C=${q(commit)}; A=${q(archive)}; S=${q(archiveSha)}
if [ -d "$D/.git" ] && [ "$(git -C "$D" rev-parse HEAD 2>/dev/null)" = "$C" ]; then
  [ -z "$(git -C "$D" status --porcelain --untracked-files=all 2>/dev/null | head -1)" ] || { echo CODE=DIRTY; exit 3; }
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
cd / && rm -rf "$D" && mkdir -p "$(dirname "$D")" && mv "$T" "$D"
echo CODE=FETCHED; echo "CODE_HEAD=$H"
`;
}

/** The job runner: the command in its own session, its log, its state, the log copied to Drive. */
export function jobScript({ drive, runDir, cwd, env, results, everySeconds = 300 }) {
  const exports = Object.entries(env).map(([key, value]) => `export ${key}=${q(value)}`).join('\n');
  return `#!/usr/bin/env bash
R=${q(runDir)}; A="$R/.agora"; L="$R/logs/run.log"; RES=${q(results ?? '')}; DRIVE=${q(drive ?? '')}
mkdir -p "$A" "$R/logs"
echo $$ > "$A/pid"; echo running > "$A/phase"; date -u +%FT%TZ > "$A/started"
# A log open the whole run is never closed, so a mount would not upload it: copy it now and then.
push_log() {
  [ -n "$RES" ] || return 0
  if [ -d "$DRIVE" ]; then mkdir -p "$RES" 2>/dev/null && cp -f "$L" "$RES/run.log" 2>/dev/null; fi
  return 0
}
stopped=0
trap 'stopped=1; [ -n "\${C:-}" ] && kill -TERM "$C" 2>/dev/null' TERM INT HUP
( while sleep ${Number(everySeconds)}; do push_log; done ) & LOOP=$!
${exports}
cd ${q(cwd)} 2>/dev/null || cd "$R"
bash "$A/command.sh" >>"$L" 2>&1 & C=$!
wait "$C"; E=$?
while [ "$stopped" = 1 ] && kill -0 "$C" 2>/dev/null; do wait "$C"; E=$?; done
kill "$LOOP" 2>/dev/null
push_log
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
  const WORK = `${root}/content/work`;
  const CODE = `${root}/content/envs/code`;
  const DRIVE = `${root}/content/drive/MyDrive`;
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
  // A job this service was still preparing when it stopped never started.
  for (const entry of jobs.filter((one) => one.preparing)) {
    Object.assign(entry, { state: 'failed', phase: 'failed', error: 'the service restarted before the job started' });
    delete entry.preparing;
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

  // ---- the two kinds of machine, behind one shell -------------------------------------------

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

  function machine(target, who) {
    if (target.kind === 'thunder') {
      if (thunder === undefined) {
        throw new ExecRefusal('THUNDER_UNAVAILABLE', 'Thunder is not served by this service', {}, 503);
      }
      const instance = thunder.instance(target.name, who);
      return {
        kind: 'thunder',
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
    if (state.drive?.state !== 'ok') {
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
    if (state.drive?.state !== 'ok') return undefined;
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
  async function ship(resolved) {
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
      if (shipped[key]?.sha256) {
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
  async function checkout(box, resolved, runId) {
    const shared = `${CODE}/${resolved.cache}`;
    const first = await checkoutAt(box, resolved, shared);
    if (first.dirty) {
      const own = await checkoutAt(box, resolved, `${shared}.${runId}`);
      return { ...own, checkout: 'own copy (the shared checkout was modified)', own_dir: true };
    }
    return first;
  }

  async function checkoutAt(box, resolved, where) {
    let result;
    if (box.canTakeSecret) {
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
      clean_over_gb: resolved.clean_over_gb,
    };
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
    return parts.join('/');
  }
  const runIdFor = (scope) => `${scope ?? 'exec'}-${stamp()}-${randomBytes(2).toString('hex')}`;
  const timeoutOf = (args, fallback, max) => Math.round(Math.min(max, Math.max(5, Number(args.timeout_sec ?? fallback))));

  async function exec(box, args, who, target) {
    if (typeof args.command !== 'string' || args.command.trim() === '') {
      throw new ExecRefusal('INVALID_ARGUMENT', 'command is the shell (or with python true, Python) to run');
    }
    const seconds = timeoutOf(args, 600, 3600);
    const results = resultsOf(args);
    if (args.yes !== true) {
      return { preview: { target, op: 'exec', timeout_sec: seconds, ...(args.scope ? { scope: args.scope, code: 'resolved, checked out and recorded as a run when yes' } : {}), ...(results ? { results: `${DRIVE}/${results}` } : {}) } };
    }
    const runId = runIdFor(args.scope);
    const startedAt = new Date().toISOString();
    const drive = results ? await box.ensureDrive() : undefined;
    if (drive?.state === 'none') {
      throw new ExecRefusal('DRIVE_UNAVAILABLE', `results go to Drive, which is not mounted there: ${drive.why ?? 'unknown'}`, {}, 409);
    }
    const resultsDir = results ? `${drive.path ?? DRIVE}/${results}` : undefined;
    const codeInfo = args.scope ? await checkout(box, await resolveCode(args), runId) : undefined;
    const run = `${WORK}/${runId}`;
    const recorded = codeInfo ? await record(who, { kind: 'run', source: codeInfo.source, commit: codeInfo.commit, scope: args.scope, run_id: runId, target, ...(results ? { receipt: `drive:${results}` } : {}) }) : undefined;
    const file = args.python === true ? 'command.py' : 'command.sh';
    const script = `set -u
R=${q(run)}; mkdir -p "$R/logs" "$R/.agora"
printf '%s' ${q(b64(args.command))} | base64 -d > "$R/.agora/${file}"
export RUN_ID=${q(runId)} RUN_DIR="$R"${resultsDir ? ` RESULTS_DIR=${q(resultsDir)}` : ''}${codeInfo ? ` CODE_DIR=${q(codeInfo.dir)} CODE_COMMIT=${q(codeInfo.commit)}` : ''}
cd ${q(args.cwd ?? codeInfo?.dir ?? run)} 2>/dev/null || cd "$R"
timeout ${seconds} ${args.python === true ? 'python3' : 'bash'} "$R/.agora/${file}" > "$R/logs/exec.log" 2>&1; E=$?
tail -c ${OUT_BYTES} "$R/logs/exec.log"
printf '\\n__EXIT=%s\\n' "$E"
`;
    const result = await box.sh(script, { timeoutMs: (seconds + 120) * 1000 });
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
      output: clean(tail(output)),
      log: `${run}/logs/exec.log`,
      ...(codeInfo ? { code: { source: codeInfo.source, commit: codeInfo.commit, dir: codeInfo.dir, checkout: codeInfo.checkout }, recorded } : {}),
    };
    if (results) {
      // Like a job: checked on Drive, then the work folder (and an own code copy) removed only if large.
      const entry = { run_id: runId, target, started_at: startedAt, run_dir: run, results, results_dir: resultsDir, ...(drive.remote ? { drive_remote: drive.remote } : {}), ...(codeInfo ? { scope: args.scope, source: codeInfo.source, commit: codeInfo.commit, clean_over_gb: codeInfo.clean_over_gb, ...(codeInfo.own_dir ? { code_dir: codeInfo.dir } : {}) } : {}), owner: { session_id: who.session_id, window: who.window } };
      await finish(box, entry);
      answer.check = entry.check;
      answer.cleanup = entry.cleanup;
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
    const to = String(args.to ?? `${WORK}/uploads`);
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
      if (box.kind === 'thunder') {
        const marker = `AGORA_${randomBytes(6).toString('hex')}`;
        const result = await box.sh(`set -e\nmkdir -p "$(dirname ${q(path)})"\nbase64 -d > ${q(path)} <<'${marker}'\n${text}\n${marker}\nsha256sum ${q(path)} | cut -c1-64\n`, { timeoutMs: 10 * 60_000 });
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
    const info = await box.sh(`stat -c %s ${q(from)} && sha256sum ${q(from)} | cut -c1-64`, { timeoutMs: 180_000, retry: true });
    const [sizeText, remoteSha] = info.out.trim().split('\n').slice(-2);
    const size = Number(sizeText);
    if (info.code !== 0 || !Number.isFinite(size)) throw new ExecRefusal('NOT_FOUND', `${from} is not a file there`, {}, 404);
    if (size > box.limit) throw new ExecRefusal('TOO_LARGE', `${from} is ${Math.round(size / 1048576)} MB: put it on Drive instead`);
    if (args.yes !== true) return { preview: { target, op: 'download', from, to, bytes: size } };
    const parts = [];
    const step = box.kind === 'thunder' ? box.limit : 135_000;
    for (let index = 0; index * step < Math.max(size, 1); index += 1) {
      const result = await box.sh(`dd if=${q(from)} bs=${step} skip=${index} count=1 2>/dev/null | base64 -w0; echo`, { timeoutMs: 10 * 60_000, retry: true });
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
    if (args.yes !== true) {
      return { preview: { target, op: 'job', ...(results ? { results: `${DRIVE}/${results}` } : { note: 'without results nothing is checked on Drive and the work folder is kept' }), ...(args.scope ? { scope: args.scope } : {}) } };
    }
    const runId = runIdFor(args.scope);
    const resolved = args.scope ? await resolveCode(args) : undefined;
    const run = `${WORK}/${runId}`;
    let drivePath = DRIVE;
    let resultsDir = results ? `${drivePath}/${results}` : undefined;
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
    };
    jobs.push(entry);
    save();
    // The code, the start and the run record happen here; a long checkout does not hold the call.
    const begun = (async () => {
      try {
        // Drive first (Thunder mounts it where Colab has it); a job with results needs it.
        const drive = await box.ensureDrive();
        if (results !== undefined && drive.state === 'none') {
          throw new ExecRefusal('DRIVE_UNAVAILABLE', `results go to Drive, which is not mounted there: ${drive.why ?? 'unknown'}`, {}, 409);
        }
        drivePath = drive.path ?? DRIVE;
        if (results) {
          resultsDir = `${drivePath}/${results}`;
          entry.results_dir = resultsDir;
          if (drive.remote) entry.drive_remote = drive.remote;
        }
        const codeInfo = resolved ? await checkout(box, resolved, runId) : undefined;
        if (codeInfo) {
          entry.code = { source: codeInfo.source, commit: codeInfo.commit, dir: codeInfo.dir, checkout: codeInfo.checkout };
          if (codeInfo.own_dir) entry.code_dir = codeInfo.dir;
          // Written down before it runs: a run that cannot be recorded does not start.
          entry.recorded = await record(who, { kind: 'run', source: codeInfo.source, commit: codeInfo.commit, scope: args.scope, run_id: runId, target, ...(results ? { receipt: `drive:${results}` } : {}) });
        }
        entry.phase = 'starting';
        const runner = jobScript({
          drive: drivePath,
          runDir: run,
          cwd: args.cwd ?? codeInfo?.dir ?? run,
          results: resultsDir,
          env: { RUN_ID: runId, RUN_DIR: run, ...(resultsDir ? { RESULTS_DIR: resultsDir } : {}), ...(codeInfo ? { CODE_DIR: codeInfo.dir, CODE_COMMIT: codeInfo.commit } : {}) },
        });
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
      note: entry.state === 'failed' ? undefined : 'AGORA follows it and writes to you when it ends: results checked on Drive, the work folder removed only if it is over clean_over_gb. poll shows it meanwhile.',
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
    ...(entry.error ? { error: entry.error } : {}),
  });

  async function look(box, entry) {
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

  /** Whether Drive holds this run's results: new files, and a receipt whose sha256s Drive confirms. */
  function judge(entry, view) {
    const since = Date.parse(entry.started_at) - 120_000;
    const byPath = new Map(view.entries.map((file) => [String(file.Path), file]));
    const fresh = view.entries.filter((file) => Number(file.Size) > 0 && file.Path !== 'run.log' && !String(file.Path).startsWith('.agora') && Date.parse(file.ModTime) >= since);
    const check = {
      on_drive: entry.results,
      files: view.entries.length,
      bytes: view.entries.reduce((sum, file) => sum + Number(file.Size ?? 0), 0),
      new_files: fresh.length,
      checked_by: 'drive',
    };
    let receiptOk = true;
    if (view.receipt !== undefined) {
      let pairs = [];
      try {
        const doc = JSON.parse(view.receipt);
        const files = doc.files ?? doc;
        pairs = Array.isArray(files) ? files.map((file) => [file?.path ?? file?.file, file?.sha256]) : Object.entries(files);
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

  /** After a run with results: checked on Drive, then the size rule, each removal recorded. */
  async function finish(box, entry) {
    let verified = false;
    if (entry.results) {
      let view;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        view = await driveView(box, entry).catch(() => undefined);
        // Colab writes to Drive a little after the program, and Drive gives a sha256 a little after the upload.
        const pending = view === undefined || view.entries.length === 0 || view.entries.some((file) => !file.Hashes?.sha256);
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
    const over = entry.clean_over_gb ?? 1;
    const removed = [];
    const kept = [];
    for (const path of [entry.run_dir, entry.code_dir].filter(Boolean)) {
      const sized = await box.sh(`du -sk ${q(path)} 2>/dev/null | cut -f1`, { timeoutMs: 10 * 60_000, retry: true });
      const gb = Math.round((Number(sized.out.trim().split('\n').pop()) / 1048576) * 100) / 100;
      if (!(gb >= over)) {
        kept.push(`${path} (${gb} GB)`);
        continue;
      }
      const gone = await box.sh(`rm -rf ${q(path)} && echo REMOVED`, { timeoutMs: 20 * 60_000 });
      if (!/REMOVED/.test(gone.out)) {
        kept.push(`${path} (${gb} GB, could not be removed)`);
        continue;
      }
      const item = { path, size_gb: gb };
      if (entry.source) {
        try {
          item.recorded = await record({ window: entry.owner?.window ?? 'agora', session_id: entry.owner?.session_id }, {
            kind: 'remove',
            source: entry.source,
            target: entry.target,
            size_gb: gb,
            note: short(`${path}, results checked at ${entry.results}`, 300),
            scope: entry.scope,
            run_id: entry.run_id,
            commit: entry.commit,
          });
        } catch (error) {
          item.record_error = short(error.message, 200);
        }
      }
      removed.push(item);
    }
    entry.cleanup = {
      removed: removed.length > 0,
      ...(removed.length ? { items: removed, size_gb: removed.reduce((sum, item) => sum + item.size_gb, 0) } : {}),
      ...(kept.length ? { why: `kept below ${over} GB: ${kept.join(', ')}` } : {}),
    };
  }

  async function tell(entry, text) {
    const owner = entry.owner;
    say(`[compute] ${text}`);
    if (!owner?.conversation_id || typeof adminToken !== 'function' || !coreUrl) return;
    const send = (extra) => fetchImpl(`${coreUrl}/api/v1/conversations/${encodeURIComponent(owner.conversation_id)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() },
      body: JSON.stringify({ body: `[compute] ${text}`.slice(0, 1800), recipient_session_ids: [owner.session_id], idempotency_key: `compute-${entry.run_id}-${entry.state}`, ...extra }),
    }).then((response) => response.json()).catch(() => ({ ok: false }));
    const first = owner.window ? await send({ to_windows: [owner.window] }) : { ok: false };
    if (!first.ok) await send({});
  }

  // One finishing per run, whether a poll or the round gets there first.
  const finishing = new Set();
  async function follow(entry) {
    if (finishing.has(entry.run_id) || entry.state !== 'running') return;
    const target = parseTarget(entry.target);
    let box;
    try {
      box = machine(target, 'operator');
    } catch (error) {
      entry.phase = 'machine gone';
      entry.state = 'lost';
      entry.ended_at = new Date().toISOString();
      await tell(entry, `${entry.name} (${entry.run_id}): ${target.name} is gone (${short(error.message, 120)}).`);
      return;
    }
    const seen = await look(box, entry);
    entry.phase = seen.cap ? 'push blocked: daily upload cap' : seen.phase;
    entry.log_tail = seen.log;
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
    entry.state = seen.phase === 'ended' ? 'done' : seen.phase;
    entry.phase = entry.check?.verified ? 'verified' : entry.state;
    const outcome = `${entry.name} (${entry.run_id}) on ${entry.target} ${seen.phase === 'ended' ? `ended with exit ${entry.exit}` : seen.phase}.`;
    const checked = entry.check
      ? entry.check.verified
        ? ` Results on Drive: ${entry.check.on_drive} (${entry.check.files} files, ${Math.round(entry.check.bytes / 1048576)} MB).`
        : entry.check.files > 0 && entry.check.new_files === 0
          ? ` The job wrote no results of its own to ${entry.results} (run.log only), so nothing is confirmed.`
          : ` Results not found on Drive at ${entry.results}.`
      : '';
    const cleaned = entry.cleanup ? (entry.cleanup.removed ? ` Removed ${entry.run_dir} (${entry.cleanup.size_gb} GB), recorded.` : ` ${entry.cleanup.why}.`) : '';
    await tell(entry, `${outcome}${checked}${cleaned}${target.kind === 'thunder' ? ' The instance still bills until it is deleted: delete it now (thunder_call delete) unless more work is waiting; AGORA deletes it after 30 idle minutes.' : ''}`);
  }

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      for (const entry of jobs.filter((one) => one.state === 'running' && !one.preparing && one.next_at <= Date.now())) {
        entry.next_at = Date.now() + pollMs;
        try {
          await follow(entry);
        } catch (error) {
          say(`[WARN] compute job ${entry.run_id}: ${short(clean(error.message), 200)}`);
        }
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
      await follow(entry);
      save();
    }
    return { ...view(entry), ...(entry.log_tail ? { log_tail: tail(entry.log_tail, 3000) } : {}) };
  }

  async function stopJob(box, args, who) {
    const entry = ownRun(args, who);
    if (entry.state !== 'running') return view(entry);
    if (entry.preparing) throw new ExecRefusal('PREPARING', `${entry.run_id} is still ${entry.phase}; stop it once poll shows it running`, {}, 409);
    if (args.yes !== true) return { preview: { run_id: entry.run_id, target: entry.target, note: 'stops the job; its log is still copied to Drive and its results checked' } };
    await box.sh(`P=$(cat ${q(`${entry.run_dir}/.agora/pid`)} 2>/dev/null); [ -n "$P" ] && kill -TERM -- "-$P" 2>/dev/null; kill -TERM "$P" 2>/dev/null; echo SENT`, { timeoutMs: 60_000 });
    entry.next_at = Date.now() + 5000;
    save();
    return { ...view(entry), note: 'stopping: AGORA checks the results and writes to you once it has ended' };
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
    if (given.scope !== undefined && !/^[A-Za-z0-9._-]{1,60}$/.test(String(given.scope))) {
      return { status: 400, ok: false, error: { code: 'INVALID_ARGUMENT', message: 'scope is the project or paper id: letters, digits, ".", "_", "-", at most 60', details: {} } };
    }
    if (target.kind === 'colab' && given.account !== undefined) target.account = String(given.account);
    const changes = given.yes === true && args.op !== 'poll';
    // Whether sessions may use that kind of machine at all, and who asks: the control service says.
    const who = await callCore(tokenArg, target.kind === 'thunder' ? 'thunder_use' : 'colab_use', { tool: `compute_exec:${args.op}`, changes, detail: short(`${args.target} ${given.scope ?? ''}`, 120) }, origin);
    if (!who.ok) return who;
    try {
      const box = machine(target, who.result);
      const name = `${target.kind}:${box.name}`;
      const result = args.op === 'exec' ? await exec(box, given, who.result, name)
        : args.op === 'upload' ? await upload(box, given, name)
          : args.op === 'download' ? await download(box, given, name)
            : args.op === 'job' ? await job(box, given, who.result, name)
              : args.op === 'poll' ? await poll(box, given, who.result)
                : await stopJob(box, given, who.result);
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
