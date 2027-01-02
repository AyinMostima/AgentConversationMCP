// The supercomputer of SJTU (pi 2.0 and Siyuan-1) as a third kind of cloud machine.
//
// It is a queue, not a machine one creates: a job asks for cores, memory and hours, waits, runs
// and ends, and what it used is billed. So there is nothing to delete here; what is kept small
// is what is asked for (the operator's limits) and how often the platform is asked (hpc-shell).
//
// Each cluster is a platform of its own (limits, prices, usage), and the operator may keep several
// accounts. `place` below is one account on one cluster, "pi@name"; a platform's limits count all
// accounts together, so that another account is no way around them.
//
// A login is the operator's own: with the password kept by hpc-secrets, as the session open in
// Tabby, lent by the plugin connectors/tabby-agora, or with a key and the certificate the platform
// signed for it, of which AGORA stores the paths.
//
// Drive works as on a Thunder instance: rclone runs there, with the Drive remote AGORA already
// has, so files go between the cluster and Google without passing this computer. Each copy and
// each mount gets its own copy of that remote, readable by the account alone, and removes it when
// it ends. Copying through this computer is a switch of the operator's, off unless turned on; and
// where the platform lets nothing but text out, uploads can go through a server of the operator's
// (hpc-relay), which never falls back on this computer.
import { within } from './place-paths.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemNotification } from './alerts.mjs';
import { createUploadRelay, DRIVE_CAP, NOT_LET_IN, UPLOAD_CAP } from './hpc-relay.mjs';
import { keyKeeper } from './hpc-keys.mjs';
import { passwordDesk, passwordKeeper } from './hpc-secrets.mjs';
import { portalPrice, portalReader } from './hpc-portal.mjs';
import { shellPool, ShellError } from './hpc-shell.mjs';
import { pickFile } from './pick-file.mjs';
import { arrayHoursLeft, choicesFor, CLUSTERS, fullTime, homeOfQueue, longestOf, longRun, PlanError, PRESETS, judgeState, parseAssoc, parseQuota, parseSacct, parseSinfo, parseSqueue, parseWaiting, isLive, placeJob, planHours, planJob, planMb, planTotals, presetsFor, roomNow, roomOn, slotsOn, round, sizeAdvice, slurmAt, slurmGb, slurmHours, slurmOptions, slurmTime, usageBetween, usageUnsettled, yuanPerHour } from './hpc-plan.mjs';
import { PIPE_CLIENT, tabbyLink } from './hpc-tabby.mjs';
import { proxyFor } from './wake.mjs';
import { driveUsable } from './thunder-setup.mjs';
import { parseSums, storePath, sumsScript } from './b2.mjs';
import { readSaved, writeSaved } from './durable.mjs';

export const HPC_TOOLS = new Set(['hpc_call']);
const OPS = ['status', 'usage', 'jobs', 'job', 'set', 'cancel', 'files', 'drive', 'login'];
const FILE_ACTIONS = ['list', 'read', 'size', 'mkdir', 'move', 'copy', 'delete'];
const DRIVE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'hpc', 'drive.sh');
const FOLDER = 'agora';
const MOVE_BYTES = 32 * 1024 * 1024;
// What runs on a login node goes last for CPU and disk; the budget is counted over this window.
// And a hard cap, no process taking more than 2 CPU minutes: not where a job is handed in, for Slurm
// gives a job the limits of the shell that handed it in (a job would end after 2 CPU minutes).
const LOWEST = (script) => `renice -n 19 -p $$ >/dev/null 2>&1; ionice -c3 -p $$ >/dev/null 2>&1${/\b(sbatch|srun|salloc)\b/.test(script) ? '' : '; ulimit -t 120 2>/dev/null'}`;
const LOGIN_WINDOW_MS = 10 * 60_000;
/** A start further off than this is a long wait: the shared rules go elsewhere from there. */
const LONG_WAIT_MS = 2 * 3600_000;
// Where a command without resources runs. The platform locks an account whose processes take too
// much on a login node (such as scientific computing or large-file checksums), so only what is known to be light stays
// there: looks, Slurm's own commands, small file changes. Computing goes to a compute node; copying,
// packing, checksums, git and whatever is not known to the data node, which is there to move data.
const LIGHT = new Set(['ls', 'cat', 'head', 'tail', 'less', 'more', 'pwd', 'echo', 'printf', 'whoami', 'id', 'groups', 'hostname', 'date', 'uptime', 'uname', 'nproc', 'free', 'ps', 'kill', 'pkill',
  'squeue', 'sacct', 'sinfo', 'scontrol', 'scancel', 'sshare', 'sprio', 'seff', 'sstat', 'jobinfo', 'quota', 'df', 'stat', 'file', 'wc', 'mkdir', 'rmdir', 'mv', 'ln', 'touch', 'chmod',
  'readlink', 'realpath', 'basename', 'dirname', 'which', 'type', 'command', 'env', 'printenv', 'export', 'cd', 'test', '[', '[[', 'true', 'false', ':', 'exit', 'set', 'unset', 'module',
  'ml', 'sleep', 'grep', 'egrep', 'fgrep', 'cut', 'tr', 'sort', 'uniq', 'sed', 'awk', 'column', 'jq', 'tee', 'ulimit', 'umask', 'locale', 'history', 'rm', 'git']);
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '{', '}', '!', 'time', 'nice', 'nohup']);
const COMPUTE = /^(python[\d.]*|Rscript|R|julia|matlab|octave|mpirun|mpiexec|java|perl|ruby|node|cmake|make|ninja|g?cc|g\+\+|clang|gfortran|nvcc|cargo|rustc)$/;
// Git that only reads a few small files: the rest (status, fetch, checkout...) walks or packs the tree.
const GIT_LIGHT = /^git(\s+-C\s+\S+)?\s+(rev-parse|branch|remote|config|describe|--version|version|show-ref|log(?!.*\s(-p|--patch|--stat)\b))\b/;
export function placeFor(command) {
  let where = 'login';
  // Quoted text is an argument, not a command: unless it runs one itself ($(...) or `...`).
  const plain = String(command).replace(/'[^']*'/g, 'Q').replace(/"((?:\\.|[^"\\])*)"/g, (whole, inner) => (/\$\(|`/.test(inner) ? whole : 'Q'))
    // Redirections are not commands: 2>&1, >&2, &>file, <<< word.
    .replace(/\d*>&\d*-?|&>>?|<<<\s*\S+/g, ' ');
  for (const raw of plain.split(/\n|;|&&|\|\||[|&()`]|\$\(/)) {
    const words = raw.trim().split(/\s+/).filter(Boolean);
    while (words.length > 0 && (KEYWORDS.has(words[0]) || /^[A-Za-z_]\w*=/.test(words[0]) || /^-n$|^\d+$/.test(words[0]))) words.shift();
    if (words.length === 0 || ['for', 'case', 'esac', 'in', ';;'].includes(words[0]) || words[0].startsWith('#')) continue;
    const name = words[0].replace(/^.*\//, '');
    const line = words.join(' ');
    if (COMPUTE.test(name)) {
      // python -c of a line or two reads files; a program or a build computes.
      if (/^python[\d.]*$/.test(name) && (/\s(-c|--version|-V)\b/.test(line) || /\s-m\s+pip\b/.test(line)) && !/\s-m\s+(?!pip\b)/.test(line)) where = 'data';
      else return 'compute';
      continue;
    }
    const light = LIGHT.has(name) && !words[0].includes('/')
      && !(name === 'git' && !GIT_LIGHT.test(line))
      && !(['rm', 'grep', 'egrep', 'fgrep'].includes(name) && /\s(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/.test(line))
      && !(name === 'ls' && /\s-[a-zA-Z]*R/.test(line))
      && !(name === 'sed' && /\s-i/.test(line))
      && !(name === 'kill' || name === 'pkill' ? /\s-9\s+-1\b/.test(line) : false);
    if (!light) where = 'data';
  }
  return where;
}
// What the Drive credential is called there: no copy to Drive takes a file of that name along.
const SECRET = 'rclone.agora-secret';
const MAX_ROWS = 20_000;

// One cluster as the operator set it. No limit holds until the operator enters one (null: none);
// then it counts what AGORA handed in, over all accounts. What a queue itself allows always holds.
const PLATFORM = {
  enabled: true,
  account: null,
  // How long a job may run that says nothing; null: as long as its queue lets it, whatever it says.
  default_hours: null,
  limits: { max_jobs: null, max_cpus: null, max_gpus: null, max_hours: null, month_core_hours: null, month_gpu_hours: null, month_yuan: null },
};
const DEFAULTS = {
  // {id (the user name there), label, via: 'password' | 'tabby' | 'certificate', key_file, cert_file, clusters, balance}
  accounts: [],
  platforms: {},
  // Yuan per core-hour (CPU queues) or card-hour (GPU queues), by "<cluster>/<queue>": the
  // platform publishes no prices, the operator enters them.
  prices: {},
  // Copies through this computer where the cluster has no way to Google: the operator's traffic.
  relay_here: false,
  // A server of the operator's that carries uploads to Drive (hpc-relay); null: none.
  upload_relay: null,
  // Cost is no criterion: a job without a size gets a whole node, and a preview says when the
  // stronger queues would start it.
  prefer_best: true,
  // How often what is shown is read anew by itself, over connections that are open: never a new
  // login for it. 0: only while the console is in view or a job of AGORA's runs.
  refresh_minutes: 10,
  // CPU seconds AGORA's commands may take on a login node in 10 minutes, per account; past it they
  // go to the data node. The platform locks an account whose processes there take too much.
  login_cpu_budget: 60,
  // Drive through the platform's proxy that opens the encryption: the operator's choice alone.
  drive_opened: false,
  // Sizes the operator added or changed, by cluster and name; the built-in ones are PRESETS.
  presets: {},
};
const PRESET_FIELDS = ['queue', 'nodes', 'tasks', 'cpus', 'gpus', 'mem_gb', 'hours'];
// What changes seldom (quotas, the account in Slurm's books) is read this often.
const SLOW_MS = 30 * 60_000;
const LIMIT_RANGES = { max_jobs: [0, 200], max_cpus: [0, 60000], max_gpus: [0, 128], max_hours: [0.1, 336], month_core_hours: [0, 1e8], month_gpu_hours: [0, 1e7], month_yuan: [0, 1e8] };

const LOGIN_TEXT = {
  not_set: 'no supercomputer account is set up: the operator adds one at the console (Cloud compute)',
  no_tabby: 'Tabby is not running on this computer, or its AGORA plugin is not loaded: the operator starts Tabby',
  no_session: 'no login is open in Tabby: hpc_call login opens the tab, and the operator logs in there',
  off: 'the operator has switched this cluster off',
  expired: 'the login certificate has expired: the operator requests a new one at my.hpc.sjtu.edu.cn',
  denied: 'the platform refused the login: the password or certificate is wrong or out of date; the operator looks at it at the console (a key is tried again by itself after a while)',
  confirm: 'the login was not answered in time: off campus the platform may wait for a confirmation in the Jiaowoban app or by mail',
  host_key: 'the host key of the login node changed: the operator checks it and forgets the old one at the console',
  key_permissions: 'ssh refuses the key file because other users of this computer may read it',
  key_unreadable: 'the key or certificate file cannot be read',
  unreachable: 'the login node cannot be reached',
  slow: 'the login went through, and the login node did not start a shell in time (it is busy): nothing to confirm, it is tried again by itself',
  no_net: 'the cluster has no way to Google Drive, directly or through its proxies, and copying through the operator\'s computer is switched off',
  text_only: 'the platform\'s proxy looks into uploads to Google Drive and refuses most files that are not text (its own 403 page, not Google\'s): what was refused stays on the cluster',
  intercepted: 'the only way from the cluster to Google goes through a proxy of the platform that opens the encryption (its own certificate answers, not Google\'s): the Drive token is not sent that way unless the operator switches it on at the console. Results can stay on the cluster; copying through the operator\'s computer is switched off',
};
// Never tried again by itself: each try may cost the user a message or the address a ban.
const HOLDS = new Set(['denied', 'confirm', 'host_key', 'key_permissions', 'key_unreadable', 'expired']);

const q = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const b64 = (text) => Buffer.from(String(text), 'utf8').toString('base64');
const short = (text, n = 300) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const iso = (at = Date.now()) => new Date(at).toISOString();
const section = (text, name) => (text.split(`---${name}---\n`)[1] ?? '').split(/^---[A-Z]+---$/m)[0];
/** The first moment of this month on the cluster's clock (UTC+8). */
export function monthStart(now = Date.now()) {
  const there = new Date(now + 8 * 3600_000);
  return Date.UTC(there.getUTCFullYear(), there.getUTCMonth(), 1) - 8 * 3600_000;
}

/** The settings of one remote in an rclone.conf, as lines; undefined when it is not there. */
export function remoteLines(text, name) {
  const lines = String(text).split(/\r?\n/).map((line) => line.trim());
  const at = lines.indexOf(`[${name}]`);
  if (at < 0) return undefined;
  const end = lines.findIndex((line, index) => index > at && /^\[.+\]$/.test(line));
  return lines.slice(at + 1, end < 0 ? undefined : end).filter((line) => /^[\w-]+\s*=/.test(line));
}

/** Until when a certificate is valid, from `ssh-keygen -L`. */
export function readCertificate(text, now = Date.now()) {
  const valid = /^\s*Valid:\s*(?:from (\S+) to (\S+)|(forever))/m.exec(text ?? '');
  if (!valid) return { state: 'unreadable' };
  const block = /Principals:[ \t]*\r?\n((?:[ \t]{16,}.+\n?)*)/.exec(text)?.[1] ?? '';
  const principals = block.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.includes(':') && line !== '(none)');
  if (valid[3]) return { state: 'ok', valid_to: null, principals };
  // ssh-keygen prints local time.
  const to = Date.parse(valid[2]);
  const from = Date.parse(valid[1]);
  return { state: to <= now ? 'expired' : from > now + 300_000 ? 'not_yet' : 'ok', valid_to: iso(to), principals };
}

class Refusal extends Error {
  constructor(code, message, details = {}, status = 400) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

function runProgram(command, args, { env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-200_000); });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-8000); });
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: 1, stdout: '', stderr: error.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}

export function startHpc({
  coreUrl,
  adminToken,
  dataDir,
  setup,
  callCore,
  env = process.env,
  say = () => undefined,
  fetchImpl = fetch,
  copyPollMs = 15_000,
  tickMs = 60_000,
  freshMs = 5 * 60_000,
  loginMs = 75_000,
  slowLoginMs = 4 * 60_000,
  keyIdleMs = 30 * 60_000,
  // With a password the user may first have to approve the login; said after waitingMs.
  passwordLoginMs = 180_000,
  waitingMs = 8000,
  notifyUser = env.ACM_ALERTS === 'off' ? () => undefined : systemNotification,
  // Backblaze B2 (b2.mjs), where results go first; undefined where it is not served.
  b2,
}) {
  const dir = join(dataDir, 'hpc');
  const files = { config: join(dir, 'config.json'), state: join(dir, 'state.json'), jobs: join(dir, 'jobs.json'), hosts: join(dir, 'known_hosts'), copies: join(dir, 'copies.json') };
  const read = (path, fallback) => {
    return readSaved(path, fallback, say);
  };
  const write = (path, value) => {
    mkdirSync(dir, { recursive: true });
    writeSaved(path, JSON.stringify(value, null, 1), { earlier: true });
  };
  const stored = read(files.config, {});
  const platformOf = (kept = {}) => ({ ...PLATFORM, ...kept, limits: { ...PLATFORM.limits, ...kept.limits } });
  let config = { ...DEFAULTS, ...stored, platforms: Object.fromEntries(Object.keys(CLUSTERS).map((name) => [name, platformOf(stored.platforms?.[name])])) };
  // By place: how the login stands and what the last look found.
  const state = read(files.state, {});
  // Jobs AGORA handed in, by "<place>:<job id>": who for, and what was asked.
  let ledger = read(files.jobs, {});
  // Being handed in when the service stopped: settled like a broken connection.
  for (const job of Object.values(ledger)) if (job.job_id === undefined && !job.ended_at) job.uncertain = true;
  const recent = [];
  const transfers = new Map();
  const mounts = new Map();
  const relays = new Set();
  const certificates = new Map();
  let viewedAt = 0;
  let stopped = false;
  let liveRuns = () => [];
  // Hands a job in for the operator; given by compute_exec, which follows it.
  let operatorJob;
  const saveConfig = () => write(files.config, config);
  const saveState = () => write(files.state, state);
  const saveJobs = () => {
    const keys = Object.keys(ledger);
    const over = keys.filter((key) => ledger[key].ended_at).slice(0, Math.max(0, keys.length - 500));
    for (const key of over) delete ledger[key];
    write(files.jobs, ledger);
  };
  const tabby = tabbyLink({ dir, hosts: Object.values(CLUSTERS).flatMap((one) => [one.login, one.data]), env });
  const clusterOf = (place) => String(place).split('@')[0];
  const accountOf = (place) => config.accounts.find((one) => one.id === String(place).split('@')[1]);
  const site = (place) => CLUSTERS[clusterOf(place)];
  const nameOf = (place) => `${site(place).title} (${String(place).split('@')[1]})`;
  const serves = (account, cluster) => account.clusters?.[cluster] !== false;
  /** Every account on every cluster that is switched on; of one cluster when it is named. */
  const places = (cluster) => Object.keys(CLUSTERS).filter((name) => (cluster === undefined || name === cluster) && config.platforms[name].enabled).flatMap((name) => config.accounts.filter((one) => serves(one, name)).map((one) => `${name}@${one.id}`));
  /** The account a call means: the one it names, the platform's own choice, or one that is logged in. */
  function placeOf(value, wanted) {
    const [cluster, inner] = String(value ?? 'pi').split('@');
    if (CLUSTERS[cluster] === undefined) throw new Refusal('UNKNOWN_CLUSTER', `clusters: ${Object.keys(CLUSTERS).join(', ')}`);
    if (config.accounts.length === 0) throw new Refusal('SETUP_INCOMPLETE', LOGIN_TEXT.not_set, {}, 409);
    if (!config.platforms[cluster].enabled) throw new Refusal('CLUSTER_OFF', LOGIN_TEXT.off, {}, 409);
    const all = places(cluster);
    const id = wanted ?? inner;
    if (id !== undefined) {
      if (!all.includes(`${cluster}@${id}`)) throw new Refusal('UNKNOWN_ACCOUNT', `no account ${short(id, 64)} on ${cluster}`, { accounts: all }, 404);
      return `${cluster}@${id}`;
    }
    const own = `${cluster}@${config.platforms[cluster].account}`;
    const found = all.includes(own) ? own : all.find((one) => of(one).login.state === 'ok') ?? all[0];
    if (found === undefined) throw new Refusal('UNKNOWN_ACCOUNT', `no account is set up for ${cluster}`, {}, 404);
    return found;
  }
  const of = (cluster) => {
    const one = (state[cluster] ??= {});
    one.login ??= { state: 'unchecked' };
    return one;
  };
  // Both platforms are one Slurm, and each login node tells of both. An account shows a queue's
  // jobs where the queue belongs, unless it does not serve that platform here.
  const owns = (place, queue) => {
    const home = homeOfQueue(queue);
    return home === clusterOf(place) || !places(home).includes(`${home}@${place.split('@')[1]}`);
  };
  const ownOnly = (place, seen) => ({
    ...seen,
    queues: Object.fromEntries(Object.entries(seen.queues ?? {}).filter(([queue]) => homeOfQueue(queue) === clusterOf(place))),
    jobs: (seen.jobs ?? []).filter((job) => owns(place, job.queue)),
    ...(seen.accounting ? { accounting: { ...seen.accounting, rows: (seen.accounting.rows ?? []).filter((row) => owns(place, row.queue)) } } : {}),
  });
  // What a version before this one kept, told twice.
  for (const place of places()) if (state[place]?.seen) state[place].seen = ownOnly(place, state[place].seen);
  const remember = (what, by, ok = true, code) => {
    recent.push({ at: iso(), what: short(what, 120), by: short(by, 40), ok, ...(code ? { code } : {}) });
    recent.splice(0, Math.max(0, recent.length - 12));
  };

  // ---- the login ------------------------------------------------------------------------------

  const certFile = (account) => account.cert_file || (account.key_file ? `${account.key_file}-cert.pub` : '');
  const stampOf = (path) => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return 0;
    }
  };
  const passwords = passwordKeeper({ dir, env });
  const keys = keyKeeper({ dir, env });
  const portal = portalReader({ dir, env, say, notifyUser, passwordOf: async (user) => (passwords.has(user) ? passwords.get(user) : undefined) });
  const uploadRelay = createUploadRelay({
    dir, env,
    getConfig: () => config.upload_relay,
    setConfig: (next) => {
      config = { ...config, upload_relay: next };
      saveConfig();
    },
    getState: () => state.relay_vps,
    setState: (next) => {
      if (next === undefined) delete state.relay_vps;
      else state.relay_vps = next;
      saveState();
    },
    source: (place, wanted) => relaySource(place, wanted),
    drive: () => relayDrive(),
  });
  // Accounts whose password was refused just now, by the loginKey of that password.
  const refusedNow = new Map();
  // Accounts whose last login broke off after the password was sent: {key, at}. It may have been wrong.
  const unsureNow = new Map();
  const loginKey = (account) => (account.via === 'certificate' && keys.refresh(account), account.via === 'password' ? `password|${passwords.stamp(account.id)}` : account.via === 'tabby' ? 'tabby' : `${account.key_file}|${stampOf(account.key_file)}|${certFile(account)}|${stampOf(certFile(account))}`);
  // One password for both clusters: what one refused is not tried again anywhere, on or off.
  const refusedBy = (account) => {
    const key = loginKey(account);
    const told = (one) => one?.state === 'denied' && one.key === key;
    return refusedNow.get(account.id) === key || Object.keys(CLUSTERS).some((name) => told(state[`${name}@${account.id}`]?.login));
  };
  async function readCert(account) {
    if (account.via !== 'certificate') return { state: 'not_needed' };
    const key = loginKey(account);
    const path = certFile(account);
    if (path === '' || !existsSync(path)) return { state: 'missing' };
    let kept = certificates.get(account.id);
    if (kept?.key !== key || readCertificate(kept.text).state === 'unreadable') {
      const told = await runProgram(env.ACM_SSH_KEYGEN || 'ssh-keygen', ['-L', '-f', path], { timeoutMs: 10_000 });
      kept = { key, text: told.stdout };
      certificates.set(account.id, kept);
    }
    return readCertificate(kept.text);
  }

  // The platform asks for the password as a question (keyboard-interactive); a host found not to
  // is asked the plain way. One try a login: wrong ones add up to a ban.
  const plainWay = new Set();
  const sshOptions = (account, host) => [
    '-T',
    ...(account.via === 'password'
      ? ['-o', 'PubkeyAuthentication=no', '-o', 'BatchMode=no', '-o', 'NumberOfPasswordPrompts=1', '-o', `PreferredAuthentications=${plainWay.has(host) ? 'password' : 'keyboard-interactive'}`]
      : ['-i', account.key_file, ...(existsSync(certFile(account)) ? ['-o', `CertificateFile="${certFile(account)}"`] : []),
        '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=publickey']),
    '-o', 'ConnectTimeout=15', '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile="${files.hosts}"`,
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=4',
    // Says "Authenticated to ..." once the login is through: what takes long after that is the node.
    '-o', 'LogLevel=VERBOSE',
  ];
  // Passwords are given to the ssh started here, and to Tabby for the same account: not while the
  // platform refuses that password.
  const desk = passwordDesk({
    dir, keeper: passwords, bridge: tabby.bridge,
    mayTell: (user, host) => {
      const account = config.accounts.find((one) => one.id === user && one.via === 'password');
      return account !== undefined && !refusedBy(account) && Object.values(CLUSTERS).some((one) => host === one.login || host === one.data);
    },
  });
  desk.lend();
  // Logins under way with a password, by "<place>|<host>": {at, slow: it waits for the user}.
  const asking = new Map();
  // The end of the last login of each account: one at a time, so that a wrong password is sent once.
  const turns = new Map();
  // Data nodes whose login nobody approved, and when: not asked again by themselves.
  const dataHeld = new Map();
  // Places a check is on.
  const checking = new Set();
  const loginShown = (place) => {
    const { login } = of(place);
    const under = [...asking].filter(([line]) => line.startsWith(`${place}|`)).map(([, one]) => one);
    if (login.state === 'ok' || (under.length === 0 && !(checking.has(place) && login.state === 'unchecked'))) return login;
    return { state: under.some((one) => one.slow) ? 'waiting' : 'logging_in', at: under[0]?.at ?? login.at };
  };
  function sshCommand(line, onAsk) {
    const [place, host] = line.split('|');
    const account = accountOf(place);
    mkdirSync(dir, { recursive: true });
    if (account.via === 'tabby') return [process.execPath, [PIPE_CLIENT, tabby.file, host, account.id]];
    const program = env.ACM_HPC_SSH || 'ssh';
    // ACM_HPC_SSH_AT ("host:port") is for tests.
    const at = env.ACM_HPC_SSH_AT?.split(':');
    const args = [...sshOptions(account, host), ...(at ? ['-o', `HostName=${at[0]}`, '-o', `Port=${at[1]}`] : []), `${account.id}@${host}`, 'bash', '-l'];
    const own = onAsk ? { env: { ...env, ...desk.ticket(account.id, onAsk) }, loginMs: passwordLoginMs } : undefined;
    return program.toLowerCase().endsWith('.mjs') ? [process.execPath, [program, ...args], own] : [program, args, own];
  }
  async function signIn(line, attempt) {
    const [place, host] = line.split('|');
    const id = accountOf(place)?.id;
    // It may have waited, or be a second try: the place may have been switched off since.
    const gone = () => {
      if (stopped || !places().includes(place)) throw new ShellError('lost', 'the account or the platform was switched off');
    };
    gone();
    if (accountOf(place)?.via !== 'password') return attempt(sshCommand(line));
    const entry = { at: iso(), slow: false, timer: undefined };
    asking.set(line, entry);
    const before = turns.get(id);
    let over;
    turns.set(id, new Promise((done) => {
      over = done;
    }));
    await before;
    try {
      for (;;) {
        // Both may have changed while the login before this one went on.
        gone();
        const account = accountOf(place);
        if (account?.via !== 'password') throw new ShellError('lost', 'the account was changed');
        if (refusedBy(account)) throw new ShellError('denied', 'this password was refused before');
        const key = loginKey(account);
        const unsure = unsureNow.get(id);
        if (unsure?.key === key && Date.now() - unsure.at < 5 * 60_000) throw new ShellError('unreachable', 'the last login broke off after the password was sent: it is not sent again for five minutes, or when the operator checks');
        let asked = false;
        try {
          const made = await attempt(sshCommand(line, () => {
            asked = true;
            clearTimeout(entry.timer);
            // The password is there and nothing follows: off campus the platform waits for the user.
            entry.timer = setTimeout(() => {
              entry.slow = true;
              notifyUser({ title: 'AGORA · 超算', text: `正在登录 ${host}（${id}），平台在等你批准：请在“交我办”App 或邮件中允许本次登录。` });
            }, waitingMs);
          }));
          unsureNow.delete(id);
          return made;
        } catch (error) {
          if (asked && error.kind === 'unreachable') unsureNow.set(id, { key, at: Date.now() });
          if (error.kind !== 'denied') throw error;
          // Never asked for it: this host takes a password the plain way only.
          if (asked || plainWay.has(host)) {
            refusedNow.set(id, key);
            throw error;
          }
          plainWay.add(host);
        } finally {
          clearTimeout(entry.timer);
        }
      }
    } finally {
      if (asking.get(line) === entry) asking.delete(line);
      over();
    }
  }
  // By "<place>|<host>". Each login with a password sends the user a message, and off campus a
  // question: it is kept for hours.
  // A login with a key costs nobody a confirmation, but a login node may take a minute and more over
  // its profile scripts: once let in it is waited for, and the login is kept half an hour.
  const pool = shellPool({ loginMs, slowMs: slowLoginMs, launch: sshCommand, connect: signIn, dear: (line) => accountOf(line.split('|')[0])?.via === 'password', keptMs: (line) => (accountOf(line.split('|')[0])?.via === 'tabby' ? undefined : keyIdleMs) });

  /** Whether a look would need a new login that the user hears of: not for a mere glance. */
  const costly = (place) => accountOf(place).via === 'password' && pool.open(`${place}|${site(place).login}`) === 0;

  /** What Slurm says to each plan without handing it in: `at`, when it would start, or `why` it would not. */
  const slurmSays = async (place, plans) => {
    const ask = (one) => `timeout 8 sbatch --test-only ${slurmOptions({ ...one, array: undefined, extra: (one.extra ?? []).filter((entry) => !/^--(dependency|kill-on-invalid-dep)=/.test(entry)) }).map(q).join(' ')} --job-name=agora-estimate --wrap true </dev/null 2>&1`;
    const { stdout } = await sh(place, plans.map(ask).join('\necho ---NEXT---\n'), { timeoutMs: 45_000, retry: true });
    return stdout.split('---NEXT---').map((text) => {
      const at = slurmAt(/to start at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)/.exec(text)?.[1]);
      return { at, why: at === null ? /(?:error|failure): (.*)/.exec(text)?.[1] : undefined };
    });
  };
  const budgeted = (cluster) => ['month_core_hours', 'month_gpu_hours', 'month_yuan'].some((key) => config.platforms[cluster].limits[key] !== null);
  /** Whether jobs get all the time their queue gives. Not under a monthly budget, which counts what is promised. */
  const openEnded = (cluster) => config.platforms[cluster].default_hours === null && !budgeted(cluster);
  const defaultHours = (cluster) => config.platforms[cluster].default_hours ?? (budgeted(cluster) ? 24 : Infinity);
  /**
   * All the time a queue gives can cost a job its start: nothing begins that would still run when the
   * platform goes down for maintenance, and a short job fits in gaps a long one does not. Where Slurm
   * puts the long one hours off and a shorter one not, the longest of those is taken, never less than expected.
   */
  const fitted = new Map();
  async function fitTime(place, plan) {
    if (plan.full !== true || costly(place) || (plan.extra ?? []).some((option) => option.startsWith('--dependency='))) return plan;
    const key = `${place}|${slurmOptions(plan).join(' ')}|${plan.expected_hours ?? ''}`;
    for (const [one, { at }] of fitted) if (Date.now() - at > 5 * 60_000) fitted.delete(one);
    if (!fitted.has(key)) {
      const far = ({ at }) => at !== null && at - Date.now() > LONG_WAIT_MS;
      const find = async () => {
        const [whole] = await slurmSays(place, [plan]);
        if (whole === undefined || !far(whole)) return undefined;
        const least = plan.expected_hours ?? 24;
        const steps = [...new Set([72, 24, least])].filter((hours) => hours >= least && hours < plan.hours).sort((a, b) => b - a);
        if (steps.length === 0) return undefined;
        const said = await slurmSays(place, steps.map((hours) => ({ ...plan, hours })));
        const best = steps.findIndex((_, index) => said[index]?.at != null && !far(said[index]));
        return best < 0 ? undefined : { hours: steps[best], why: `asked for ${steps[best]} h instead of ${round(plan.hours)}: with those it would start only at ${iso(whole.at)}` };
      };
      fitted.set(key, { at: Date.now(), found: find().catch(() => undefined) });
    }
    const found = await fitted.get(key).found;
    return found === undefined ? plan : { ...plan, hours: found.hours, notes: [...plan.notes.filter((note) => !/ends when the command does$/.test(note)), found.why] };
  }

  // For a place already settled (placeOf), which may since have been switched off or removed.
  function ensurePlace(place) {
    if (site(place) === undefined) throw new Refusal('UNKNOWN_CLUSTER', `clusters: ${Object.keys(CLUSTERS).join(', ')}`);
    if (!places().includes(place)) throw new Refusal('CLUSTER_OFF', `${nameOf(place)}: ${accountOf(place) === undefined ? 'that account is no longer set up' : LOGIN_TEXT.off}`, {}, 409);
  }

  /**
   * Bash on a login node, or with `data` on the node the platform gives for moving data. Through
   * Tabby that node is a login of its own: without one, `data: true` makes do with the login node
   * (sizes, deleting), while 'only' (copies, downloads) does not, for the platform forbids it there.
   */
  /**
   * CPU that AGORA's commands took on each login node, over the last LOGIN_WINDOW_MS. Past the budget
   * a command given to the login node goes to the data node instead (see launch).
   */
  const loginUse = new Map();
  const loginBudget = () => {
    const given = Number(env.ACM_HPC_LOGIN_CPU ?? config.login_cpu_budget ?? 60);
    return Number.isFinite(given) && given > 0 ? given : 60;
  };
  function spent(place, cpu, script) {
    if (!(cpu > 0)) return;
    const key = place;
    const list = (loginUse.get(key) ?? []).filter(([at]) => Date.now() - at < LOGIN_WINDOW_MS);
    list.push([Date.now(), cpu]);
    loginUse.set(key, list);
    if (cpu >= 5) say(`login node ${site(place).login}: a command took ${cpu} s of CPU: ${short(script.split('\n').find((one) => one.trim() !== '' && !one.startsWith('#')) ?? '', 160)}`);
  }
  function loginSpent(place) {
    const list = (loginUse.get(place) ?? []).filter(([at]) => Date.now() - at < LOGIN_WINDOW_MS);
    return Math.round(list.reduce((sum, [, cpu]) => sum + cpu, 0) * 10) / 10;
  }
  const loginFull = (place) => loginSpent(place) >= loginBudget();

  const keyWaitMs = () => Math.max(1, Number(env.ACM_HPC_KEY_WAIT_SEC ?? 900)) * 1000;
  /** A node refuses a key for a moment now and then, and a key locks nobody out: tried again by itself, after
   *  15 minutes, then 30, 60 and 120. */
  const keyDue = (place) => {
    const { state: now, at, times = 1 } = of(place).login;
    return now === 'denied' && !['password', 'tabby'].includes(accountOf(place).via) && Date.now() - Date.parse(at) >= keyWaitMs() * 2 ** Math.min(times - 1, 3);
  };
  async function sh(place, script, { data = false, timeoutMs = 120_000, retry = false, asked = false } = {}) {
    ensurePlace(place);
    const account = accountOf(place);
    const login = of(place).login;
    const key = loginKey(account);
    // A refused login waits for the operator (a check at the console, or a new certificate).
    // With a key nothing is ever confirmed: such a note is from before that was told apart, and is tried.
    const stale = login.state === 'confirm' && !['password', 'tabby'].includes(account.via);
    const byKey = !['password', 'tabby'].includes(account.via);
    const again = keyDue(place);
    if (!asked && HOLDS.has(login.state) && login.key === key && !stale && !again) {
      throw new Refusal('LOGIN_HELD', `${nameOf(place)}: ${LOGIN_TEXT[login.state]}`, { state: login.state, since: login.at }, 503);
    }
    if (!asked && ['unreachable', 'slow'].includes(login.state) && login.key === key && Date.now() - Date.parse(login.at) < 30_000) {
      throw new Refusal('UNREACHABLE', `${nameOf(place)}: ${LOGIN_TEXT[login.state]}`, {}, 503);
    }
    const cert = await readCert(account);
    if (cert.state === 'expired') {
      of(place).login = { state: 'expired', at: iso(), key };
      saveState();
      throw new Refusal('LOGIN_HELD', `${nameOf(place)}: ${LOGIN_TEXT.expired}`, { state: 'expired' }, 503);
    }
    if (account.via === 'password') {
      if (refusedBy(account)) {
        if (login.state !== 'denied' || login.key !== key) {
          of(place).login = { state: 'denied', at: iso(), key, detail: 'refused at another node of the platform' };
          saveState();
        }
        throw new Refusal('LOGIN_HELD', `${nameOf(place)}: ${LOGIN_TEXT.denied}`, { state: 'denied' }, 503);
      }
      if (data && dataHeld.has(place) && !asked) {
        if (data !== 'only') return sh(place, script, { timeoutMs, retry, asked });
        throw new Refusal('DATA_LOGIN_NEEDED', `the login to the data node ${site(place).data} was not approved: hpc_call login with data true tries it again, and the operator approves it in the Jiaowoban app or by mail`, {}, 503);
      }
    }
    const host = data ? site(place).data : site(place).login;
    const line = `${place}|${host}`;
    try {
      // On a login node AGORA's own work goes last and is counted: the platform locks an account
      // whose processes there take too much CPU (git, checksums, unpacking).
      const result = await pool.run(line, data ? script : `${LOWEST(script)}\n${script}`, { timeoutMs, retry });
      if (!data) spent(place, result.cpu, script);
      // Another connection, opened before a refusal, does not undo it: only a check or a new key does.
      // A "confirmation needed" noted for a login by key was never one: a login that works ends it.
      const now = of(place).login;
      const never = now.state === 'confirm' && !['password', 'tabby'].includes(account.via);
      if (now.state !== 'ok' && (asked || never || again || !HOLDS.has(now.state) || now.key !== key)) {
        of(place).login = { state: 'ok', at: iso(), key };
        saveState();
      }
      return result;
    } catch (error) {
      if (!(error instanceof ShellError)) throw error;
      // The platform asks for a confirmation of a password only: with a key, no answer is no answer.
      if (error.kind === 'confirm' && !['password', 'tabby'].includes(account.via)) error.kind = 'unreachable';
      if (data && account.via === 'password' && error.kind === 'confirm') {
        dataHeld.set(place, Date.now());
        return sh(place, script, { data, timeoutMs, retry });
      }
      if (data && error.kind === 'no_session') {
        if (data !== 'only') return sh(place, script, { timeoutMs, retry, asked });
        // The login node's own login stands: only this one is missing.
        throw new Refusal('DATA_LOGIN_NEEDED', `copies go over the data node ${host}, and no login to it is open in Tabby: hpc_call login with data true opens the tab, the operator logs in there`, { host }, 503);
      }
      if (LOGIN_TEXT[error.kind] === undefined) {
        throw new Refusal(error.kind === 'timeout' ? 'TIMED_OUT' : 'CONNECTION_LOST', `${nameOf(place)}: ${error.message}`, {}, 502);
      }
      const before = of(place).login.state;
      const times = byKey && error.kind === 'denied' ? (login.state === 'denied' && login.key === key ? (login.times ?? 1) + 1 : 1) : undefined;
      of(place).login = { state: error.kind, at: iso(), key, detail: short(error.message, 240), ...(times ? { times } : {}) };
      saveState();
      say(`[WARN] supercomputer ${place}: ${error.kind}: ${short(error.message, 160)}`);
      // Once is no news: the user hears of a key refused twice in a row.
      if (times === 2) notifyUser({ title: 'AGORA · 超算', text: `${nameOf(place)} 连续两次拒绝密钥登录，AGORA 会隔段时间再试。请在控制台「设置 → 交我算」查看。` });
      else if (times === undefined && HOLDS.has(error.kind) && before !== error.kind) notifyUser({ title: 'AGORA · 超算', text: `${nameOf(place)} 登录未成功，已停止自动重试。请在控制台「设置 → 交我算」查看。` });
      // A login that was there and is gone, while jobs wait to be followed: said once.
      if (['no_tabby', 'no_session'].includes(error.kind) && before === 'ok' && Object.values(ledger).some((job) => job.cluster === place && !job.ended_at)) {
        notifyUser({ title: 'AGORA · 超算', text: `${nameOf(place)} 还有作业在跑，但 Tabby 里的登录已断开。作业不受影响，重新登录后继续跟踪。` });
      }
      const held = HOLDS.has(error.kind) || ['no_tabby', 'no_session'].includes(error.kind);
      throw new Refusal(held ? 'LOGIN_HELD' : 'UNREACHABLE', `${nameOf(place)}: ${LOGIN_TEXT[error.kind]}`, { state: error.kind }, 503);
    }
  }

  // ---- one look at a cluster ------------------------------------------------------------------

  const looking = new Map();
  // The quota service is the one the platform's own login script asks; arrears are read as its
  // login notice reads them. None of it is asked with a password or a token.
  const SLOW_LOOK = `U=$(id -un); A=$(sacctmgr -n -P show user "$U" format=DefaultAccount 2>/dev/null | head -1); [ -n "$A" ] || A=$(id -gn)
quota() { curl -s --noproxy '*' -m 8 "https://api.hpc.sjtu.edu.cn/quota?format=json&quota_type=$1&name=$2" 2>/dev/null | head -c 20000; echo; }
echo ---QUOTAGROUP---
quota account "$A"
echo ---QUOTAUSER---
quota user "$U"
echo ---ASSOC---
sacctmgr -n -P show assoc where user="$U" account="$A" format=Account,QOS,MaxJobs,MaxSubmit,MaxTRES 2>/dev/null | head -5
echo ---GROUP---
sacctmgr -n -P show assoc where account="$A" format=User,GrpTRES 2>/dev/null | head -200
echo ---SHARE---
sshare -n -P -U -l 2>/dev/null | head -5
echo ---FILESET---
M=$(df -P "$HOME" 2>/dev/null | awk 'NR==2{print $6}'); D=$(awk -v m="$M" '$2==m && $3=="gpfs"{print $1}' /proc/mounts 2>/dev/null | head -1); F=$(printf '%s' "$HOME" | grep -o 'acct-[^/]*' | head -1); Q=$(command -v mmlsquota 2>/dev/null || echo /usr/lpp/mmfs/bin/mmlsquota)
[ -n "$D" ] && [ -n "$F" ] && [ -x "$Q" ] && timeout 20 "$Q" -j "$F" "$D" 2>/dev/null | awk '$2=="FILESET"{print "FILESET " $3, $5, $9, $11}'`;
  /** Queues, this account's jobs and what it used; answered from the last look while that is fresh. */
  function look(cluster, { maxAgeMs = freshMs, asked = false, all = false } = {}) {
    const seen = of(cluster).seen;
    if (seen !== undefined && seen.stale !== true && Date.now() - Date.parse(seen.at) < maxAgeMs) return Promise.resolve(seen);
    if (!looking.has(cluster)) {
      looking.set(cluster, lookNow(cluster, asked, all).finally(() => looking.delete(cluster)));
    }
    return looking.get(cluster);
  }
  const SACCT = (since, until = 'now') => `sacct -n -P -X -u "$(id -un)" -S "$(date -d @${Math.floor(since / 1000)} +%Y-%m-%dT%H:%M:%S)" -E ${until} -o JobID,Partition,State,AllocCPUS,ElapsedRaw,AllocTRES,Start,End | tail -n ${MAX_ROWS}; echo "SACCT_EXIT=\${PIPESTATUS[0]}"`;
  async function lookNow(cluster, asked, all) {
    const now = Date.now();
    const slow = all || asked || !(now - Date.parse(of(cluster).seen?.slow_at ?? 0) < SLOW_MS);
    const since = Math.min(monthStart(now), now - 24 * 3600_000, Date.parse(balanceOf(cluster)?.settled_until ?? balanceOf(cluster)?.at ?? iso(now)));
    // What each node of its own queues has free: some kilobytes, the room a job finds at once.
    const ownQueues = Object.entries(site(cluster).queues).filter(([, spec]) => !spec.arm).map(([name]) => name).join(',');
    const mine = Object.entries(ledger).filter(([key, job]) => key.startsWith(`${cluster}:`) && !job.ended_at && job.job_id !== undefined).map(([, job]) => job.job_id);
    const result = await sh(cluster, `export SLURM_TIME_FORMAT=%s
echo "HOME=$(cd && pwd -P)"
echo ---SINFO---
sinfo -h -o '%P|%a|%l|%D|%T|%c|%m|%G|%C'; echo "SINFO_EXIT=$?"
echo ---NODES---
sinfo -h -N -p ${ownQueues} -O 'Partition:30,CPUsState:30,Memory:14,AllocMem:14,Gres:60,GresUsed:70,StateCompact:16' 2>/dev/null | awk '{ split($2, c, "/"); if (c[2] > 0 || $5 ~ /gpu/) print $1, c[2], $3 - $4, $5, $6, $7 }'
echo ---QUEUE---
squeue -h -u "$(id -un)" -o '%i|%P|%T|%C|%m|%b|%M|%l|%V|%S|%D|%r|%j'; echo "SQUEUE_EXIT=$?"
echo ---ACCT---
${SACCT(since)}
echo ---USE---
${mine.length > 0 ? `sstat -n -P -a -j ${mine.join(',')} -o JobID,MaxRSS 2>/dev/null` : ':'}
echo ---WAITING---
squeue -h -t PD -o %P 2>/dev/null | sort | uniq -c
${slow ? SLOW_LOOK : ''}
echo ---STORE---
command -v lfs >/dev/null 2>&1 && lfs quota -q -u "$(id -un)" "$HOME" 2>/dev/null | tr '\\n' ' '
echo
`, { timeoutMs: 90_000, retry: true, asked });
    const out = result.stdout;
    if (!/SINFO_EXIT=0/.test(out) && !/SQUEUE_EXIT=0/.test(out)) {
      throw new Refusal('SLURM_UNAVAILABLE', `Slurm did not answer on ${nameOf(cluster)}: ${short(result.stderr || out, 200)}`, {}, 502);
    }
    const previous = of(cluster).seen;
    const squeueOk = /SQUEUE_EXIT=0/.test(out);
    const sacctOk = /SACCT_EXIT=0/.test(out);
    const use = {};
    for (const line of section(out, 'USE').split('\n')) {
      const [step, rss] = line.split('|');
      const id = /^\d+(?:_\d+)?/.exec(step ?? '')?.[0];
      const gb = slurmGb(rss);
      if (id !== undefined && gb !== null) use[id] = Math.max(use[id] ?? 0, gb);
    }
    const storage = /(\d+)\*?\s+\d+\s+\d+/.exec(section(out, 'STORE'));
    const said = slow ? parseQuota({ account: section(out, 'QUOTAGROUP'), user: section(out, 'QUOTAUSER') }, site(cluster).store) : undefined;
    // The account's file set as the file system itself counts it now (GPFS): the quota service is hours
    // behind, and where files are many and small it is their number that fills first, and stops every job.
    const fileset = slow ? /FILESET (\d+) (\d+) (\d+) (\d+)/.exec(section(out, 'FILESET')) : null;
    const quota = fileset
      ? { ...(said ?? {}), group: { ...(said?.group ?? {}), used_gb: round(Number(fileset[1]) / 1048576, 1), limit_gb: Number(fileset[2]) > 0 ? round(Number(fileset[2]) / 1048576, 1) : null, files: Number(fileset[3]), max_files: Number(fileset[4]) > 0 ? Number(fileset[4]) : null, at: iso(now), live: true } }
      : said;
    const assoc = slow ? parseAssoc(section(out, 'ASSOC'), section(out, 'GROUP'), section(out, 'SHARE')) : undefined;
    const seen = ownOnly(cluster, {
      at: iso(now),
      slow_at: slow ? iso(now) : previous?.slow_at,
      quota: quota ?? previous?.quota,
      assoc: assoc ?? previous?.assoc,
      waiting: parseWaiting(section(out, 'WAITING')),
      home: /^HOME=(\/\S*)$/m.exec(out)?.[1] ?? previous?.home,
      queues: /SINFO_EXIT=0/.test(out) ? parseSinfo(section(out, 'SINFO'), section(out, 'NODES')) : previous?.queues ?? {},
      jobs: squeueOk ? parseSqueue(section(out, 'QUEUE')).map((job) => ({ ...job, ...(use[job.id] !== undefined ? { mem_used_gb: use[job.id] } : {}) })) : previous?.jobs ?? [],
      // A month of jobs; kept from the last look when accounting did not answer this time.
      accounting: sacctOk ? { at: iso(now), since: iso(since), rows: parseSacct(section(out, 'ACCT')).map((row) => ({ ...row, cluster: clusterOf(cluster) })), ...(section(out, 'ACCT').split('\n').length >= MAX_ROWS ? { cut: true } : {}) } : previous?.accounting,
      ...(storage ? { storage_gb: round(Number(storage[1]) / 1048576, 1) } : quota?.user ? { storage_gb: quota.user.used_gb } : {}),
    });
    if (seen.assoc?.arrears && !previous?.assoc?.arrears) notifyUser({ title: 'AGORA · 超算', text: `${nameOf(cluster)}：平台已停用计费账号 ${seen.assoc.account} 的计算节点，通常表示欠费。请到 my.hpc.sjtu.edu.cn 查看。` });
    of(cluster).seen = seen;
    saveState();
    return seen;
  }
  // Something changed there: the next look is a new one.
  const outdated = (cluster) => {
    if (of(cluster).seen) of(cluster).seen.stale = true;
  };
  const homeOf = async (cluster) => {
    const home = of(cluster).seen?.home ?? (await look(cluster, { maxAgeMs: 0 })).home;
    if (!home || home === '/') throw new Refusal('HOME_UNKNOWN', 'the home folder there could not be read', {}, 502);
    return home;
  };

  // ---- what is in use, and what it costs ------------------------------------------------------

  // Asked for through AGORA and not over: also what is still being handed in.
  // What commands that are waited for hold on compute nodes right now; gone with them.
  const held = new Set();
  const ongoing = (cluster) => [...Object.values(ledger), ...held].filter((job) => !job.ended_at && clusterOf(job.cluster) === cluster);
  function committed(cluster) {
    const jobs = ongoing(cluster);
    // A GPU queue's cores come with its cards: only the cards are counted there.
    const total = (field) => jobs.reduce((sum, job) => sum + (field === 'cpus' && job.plan.gpus > 0 ? 0 : planTotals(job.plan)[field] ?? 0), 0);
    return { jobs: jobs.reduce((sum, job) => sum + (job.plan.array?.at_once ?? 1), 0), cpus: total('cpus'), gpus: total('gpus') };
  }
  /** What the accounts used: `where` is a list of places. */
  /** What each queue costs: as the operator entered it, else as the account page says. */
  function prices() {
    const told = portal.read()?.prices ?? {};
    const all = {};
    for (const cluster of Object.keys(CLUSTERS)) {
      for (const queue of new Set([...Object.keys(CLUSTERS[cluster].queues), ...CLUSTERS[cluster].others])) {
        const price = portalPrice(told, cluster, queue, CLUSTERS[cluster].queues[queue]);
        if (price !== null) all[`${cluster}/${queue}`] = price;
      }
    }
    return { ...all, ...config.prices };
  }
  const usageSince = (where, since, now = Date.now()) => usageBetween(where.flatMap((place) => of(place).seen?.accounting?.rows ?? []), since, now, prices());
  /** What counts for the month's budget: every account of the platform, also one switched off or removed since. */
  function monthUse(cluster, now = Date.now()) {
    const known = (place) => state[place]?.seen?.accounting?.rows;
    const rows = [
      ...Object.keys(state).filter((place) => place.startsWith(`${cluster}@`)).flatMap((place) => known(place) ?? []),
      // One that was set up again is read anew, with all of its month.
      ...(state.removed ?? []).filter((one) => one.cluster === cluster && known(`${cluster}@${one.id}`) === undefined).flatMap((one) => one.rows),
    ];
    return usageBetween(rows, monthStart(now), now, prices());
  }
  /** Accounts whose use this month is not known, or not all of it: a budget cannot be kept with them. */
  const useUnknown = (cluster) => places(cluster).filter((place) => {
    if (of(place).login.state !== 'ok') return false;
    const known = of(place).seen?.accounting;
    return known === undefined || known.cut === true || Date.parse(known.at) < monthStart();
  });
  // Still to come from jobs not over yet, if each runs as long as it may.
  function ahead(cluster, now = Date.now()) {
    const sum = { core_hours: 0, gpu_hours: 0, yuan: 0 };
    for (const job of ongoing(cluster)) {
      // Of an array, the parts one by one: those that have not ended keep their time.
      const array = job.plan.array !== undefined;
      const { cpus, gpus } = planTotals(array ? { ...job.plan, array: undefined } : job.plan);
      const left = array
        ? arrayHoursLeft(job.plan, (of(job.cluster).seen?.accounting?.rows ?? []).filter((row) => row.id.startsWith(`${job.job_id}_`)), now)
        : Math.max(0, planHours(job.plan) - (job.began_at ? (now - Date.parse(job.began_at)) / 3600_000 : 0));
      if (gpus > 0) sum.gpu_hours += gpus * left;
      else sum.core_hours += cpus * left;
      sum.yuan += (yuanPerHour(prices(), cluster, job.plan.queue, { cpus, gpus }) ?? 0) * left;
    }
    return sum;
  }
  function costOf(plan) {
    const { cpus, gpus } = planTotals(plan);
    const perHour = yuanPerHour(prices(), plan.cluster, plan.queue, { cpus, gpus });
    return { ...(gpus > 0 ? { gpu_hours: round(gpus * planHours(plan)) } : { core_hours: round(cpus * planHours(plan)) }), yuan: perHour === null ? null : round(perHour * planHours(plan)) };
  }
  function room(cluster) {
    const used = committed(cluster);
    const { limits } = config.platforms[cluster];
    const left = (max, value) => (max === null ? null : Math.max(0, round(max - value)));
    return { jobs: left(limits.max_jobs, used.jobs), cpus: left(limits.max_cpus, used.cpus), gpus: left(limits.max_gpus, used.gpus), hours_per_job: limits.max_hours };
  }
  // Refused when it would pass a limit. Nothing is awaited between this and the entry in the ledger.
  /** Where a monthly budget holds, what was used is read anew before more is promised, on every account. */
  async function fresh(cluster) {
    const { limits } = config.platforms[cluster];
    if (limits.month_core_hours === null && limits.month_gpu_hours === null && limits.month_yuan === null) return;
    await Promise.allSettled(places(cluster).map((place) => look(place, { maxAgeMs: 30_000 })));
  }
  function ensureRoom(plan) {
    const used = committed(plan.cluster);
    const { limits } = config.platforms[plan.cluster];
    const { cpus, gpus } = planTotals(plan);
    const over = [];
    if (limits.max_jobs !== null && used.jobs + (plan.array?.at_once ?? 1) > limits.max_jobs) over.push(`${limits.max_jobs} jobs at a time`);
    if (gpus === 0 && limits.max_cpus !== null && used.cpus + cpus > limits.max_cpus) over.push(`${limits.max_cpus} cores at a time`);
    if (gpus > 0 && limits.max_gpus !== null && used.gpus + gpus > limits.max_gpus) over.push(`${limits.max_gpus} GPUs at a time`);
    if (limits.max_hours !== null && plan.hours > limits.max_hours) over.push(`${limits.max_hours} h per job`);
    const month = monthUse(plan.cluster);
    const coming = ahead(plan.cluster);
    const cost = costOf(plan);
    const budget = (max, name, value, unit) => {
      if (max !== null && month[name] + coming[name] + (value ?? 0) > max && value !== undefined) over.push(`${max} ${unit} a month (${round(month[name])} used, ${round(coming[name])} promised)`);
    };
    budget(limits.month_core_hours, 'core_hours', cost.core_hours, 'core-hours');
    budget(limits.month_gpu_hours, 'gpu_hours', cost.gpu_hours, 'card-hours');
    const unknown = [limits.month_yuan, limits.month_core_hours, limits.month_gpu_hours].some((one) => one !== null) ? useUnknown(plan.cluster) : [];
    if (unknown.length > 0) throw new Refusal('USE_UNKNOWN', `a monthly budget is set, and what ${unknown.join(', ')} used this month could not be read in full: try again in a few minutes, or ask the operator`, { limits }, 503);
    if (limits.month_yuan !== null) {
      if (cost.yuan === null) over.push(`a monthly budget in yuan, and ${plan.cluster}/${plan.queue} has no price yet`);
      else budget(limits.month_yuan, 'yuan', cost.yuan, 'yuan');
    }
    if (over.length > 0) throw new Refusal('OVER_LIMIT', `over the operator's limit on ${plan.cluster}, all accounts together: ${over.join('; ')}. Ask the operator; do not split the job up.`, { limits, room: room(plan.cluster), asked: { cpus, gpus, hours: plan.hours, ...cost } }, 409);
  }
  // Money belongs to the group's account: one for both platforms and for every user of it here.
  const groupOf = (place) => of(place).seen?.assoc?.account ?? `acct-${place.split('@')[1]}`;
  /** The newest figure there is: read from the account page, or entered by the operator. */
  function balanceOf(place) {
    const group = groupOf(place);
    const read = portal.read();
    const told = read?.account === group && Number.isFinite(read.balance) ? [{ yuan: read.balance, at: read.at, from: 'page', settled_until: read.settled_until }] : [];
    const members = new Set(places().filter((one) => groupOf(one) === group).map((one) => accountOf(one)));
    // Before there was one a platform: {pi: {yuan, at}}.
    const entered = [...members].flatMap(({ balance }) => (balance === undefined || balance === null ? [] : balance.at ? [balance] : Object.values(balance))).filter((one) => one?.at);
    return [...entered.map((one) => ({ ...one, from: 'entered' })), ...told].sort((x, y) => Date.parse(y.at) - Date.parse(x.at))[0];
  }
  function balanceView(place) {
    const balance = balanceOf(place);
    if (balance === undefined) return null;
    const where = places().filter((one) => groupOf(one) === groupOf(place));
    const settled = Date.parse(balance.settled_until ?? '');
    const used = Number.isFinite(settled)
      ? usageUnsettled(where.flatMap((one) => of(one).seen?.accounting?.rows ?? []), settled, Date.now(), prices())
      : usageSince(where, Date.parse(balance.at));
    const estimate = round(balance.yuan - used.yuan);
    const perHour = jobsNow(where).filter((job) => job.state !== 'PENDING').reduce((sum, job) => sum + (job.yuan_per_hour ?? 0), 0);
    return { entered_yuan: balance.yuan, entered_at: balance.at, from: balance.from, settled_until: balance.settled_until ?? null, since_yuan: used.yuan, estimate_yuan: estimate, hours_left: perHour > 0 ? round(Math.max(0, estimate) / perHour, 1) : null, unpriced: used.unpriced };
  }
  /** Every job of the account that is not over, the ones from AGORA with whose they are. */
  function jobsNow(where = places()) {
    const list = [];
    const listed = new Set();
    for (const cluster of where) {
      for (const job of of(cluster).seen?.jobs ?? []) {
        const key = `${cluster}:${job.id}`;
        // Parts of an array ("1000_3", "1000_[4-9]") belong to its one entry.
        const whole = `${cluster}:${job.id.split('_')[0]}`;
        const own = ledger[whole];
        listed.add(whole);
        list.push({
          key, cluster, job_id: job.id, queue: job.queue, state: job.state, name: own?.name ?? job.name,
          cpus: job.cpus, gpus: job.gpus, nodes: job.nodes,
          mem_gb: own?.plan.mem_gb ?? job.mem_gb, mem_used_gb: job.mem_used_gb ?? null, hours: job.hours,
          submitted_at: job.submitted_at ? iso(job.submitted_at) : null,
          starts_at: job.starts_at ? iso(job.starts_at) : null,
          reason: job.reason ?? null,
          yuan_per_hour: yuanPerHour(prices(), clusterOf(cluster), job.queue, job),
          by: own?.owner?.label ?? null, window: own?.owner?.window ?? null, session_id: own?.owner?.session_id ?? null, run_id: own?.run_id ?? null,
        });
      }
    }
    // Handed in since the last look.
    for (const [key, job] of Object.entries(ledger)) {
      if (job.ended_at || listed.has(key) || job.job_id === undefined || !where.includes(job.cluster)) continue;
      const totals = planTotals(job.plan);
      list.push({ key, cluster: job.cluster, job_id: job.job_id, queue: job.plan.queue, state: 'PENDING', name: job.name, ...totals, nodes: job.plan.nodes, mem_gb: job.plan.mem_gb, mem_used_gb: null, hours: job.plan.hours, submitted_at: job.submitted_at, starts_at: null, reason: null, yuan_per_hour: yuanPerHour(prices(), clusterOf(job.cluster), job.plan.queue, totals), by: job.owner?.label ?? null, window: job.owner?.window ?? null, session_id: job.owner?.session_id ?? null, run_id: job.run_id });
    }
    return list;
  }

  // ---- telling people -------------------------------------------------------------------------

  async function tell(owner, text, key) {
    say(`[hpc] ${text}`);
    if (!owner?.conversation_id || typeof adminToken !== 'function') return;
    const send = (extra) => fetchImpl(`${coreUrl}/api/v1/conversations/${encodeURIComponent(owner.conversation_id)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() },
      body: JSON.stringify({ body: `[hpc] ${text}`.slice(0, 1200), recipient_session_ids: [owner.session_id], idempotency_key: `hpc-${key}`, ...extra }),
    }).then((response) => response.json()).catch(() => ({ ok: false }));
    const first = owner.window ? await send({ to_windows: [owner.window] }) : { ok: false };
    if (!first.ok) await send({});
  }

  // ---- jobs -----------------------------------------------------------------------------------

  /**
   * A job by its number (a part of an array as "1000_3"), "<place>:<number>" or the run of
   * compute_exec. A session has its own jobs; with `any` also another session's, and those of the
   * account that AGORA did not hand in. `part` is what a command is to name.
   */
  function findJob(args, who) {
    const text = String(args.job_id ?? '');
    const at = text.lastIndexOf(':');
    const place = at > 0 ? placeOf(text.slice(0, at)) : undefined;
    const part = text.slice(at + 1);
    const number = part.split('_')[0];
    const fits = (job) => (place === undefined || job.cluster === place) && (args.cluster === undefined || [job.cluster, clusterOf(job.cluster)].includes(args.cluster)) && (args.account === undefined || job.cluster.endsWith(`@${args.account}`));
    const named = /^\d+(_(\d+|\[[\d,%-]+\]))?$/.test(part) ? part : undefined;
    // A part that is none must not become the whole array.
    if (named === undefined && /^\d+_/.test(part)) throw new Refusal('INVALID_ARGUMENT', `${short(part, 60)} is no part of an array: "1000_3", or "1000" for all of it`);
    const all = Object.values(ledger).filter((job) => (job.job_id === number || job.run_id === text) && fits(job));
    const own = all.filter((job) => who !== 'operator' && job.owner?.session_id === who.session_id);
    const running = all.filter((job) => !job.ended_at);
    const choice = [own, running, all].find((list) => list.length > 0) ?? [];
    if (choice.length > 1) throw new Refusal('AMBIGUOUS_JOB', `${short(text, 60)} is a job on more than one cluster or account: say which`, { jobs: choice.map((job) => `${job.cluster}:${job.job_id}`) }, 409);
    const known = choice[0];
    const mine = who === 'operator' || known?.owner?.session_id === who.session_id;
    if (known !== undefined && (mine || args.any === true)) return { job: known, part: named ?? known.job_id, foreign: !mine };
    if (known === undefined && named !== undefined && (who === 'operator' || args.any === true)) {
      const hits = places().filter((one) => fits({ cluster: one })).map((one) => [one, of(one).seen?.jobs.find((job) => job.id === named || job.id.split('_')[0] === named)]).filter(([, seen]) => seen);
      if (hits.length > 1) throw new Refusal('AMBIGUOUS_JOB', `${named} is a job on more than one cluster or account: say which`, { jobs: hits.map(([one]) => `${one}:${named}`) }, 409);
      for (const [one, seen] of hits) {
        return { job: { cluster: one, job_id: number, name: seen.name, plan: { cluster: clusterOf(one), queue: seen.queue, nodes: seen.nodes, tasks: 1, cpus: seen.cpus / seen.nodes, gpus: seen.gpus / seen.nodes, mem_gb: seen.mem_gb ?? 0, hours: seen.hours ?? 0 } }, part: named, foreign: true };
      }
    }
    throw new Refusal('UNKNOWN_JOB', `no job ${short(text, 60)} of yours${known ? ': it is another session\'s, any true acts on it all the same and tells its owner' : ''}`, { yours: Object.values(ledger).filter((one) => !one.ended_at && one.owner?.session_id === who.session_id).slice(-10).map((one) => `${one.cluster}:${one.job_id}`) }, 404);
  }
  /** Another session's job was changed: its owner hears of it. */
  const tellOwner = (found, who, what) => (found.foreign && found.job.owner ? tell(found.job.owner, `${who === 'operator' ? 'the operator' : who.window ?? who.label} ${what} your job ${found.job.name} (${found.job.cluster}:${found.part})`, `${found.part}-${what}-${randomBytes(3).toString('hex')}`) : undefined);

  const ASK = (id, logs = '') => `export SLURM_TIME_FORMAT=%s
echo ---QUEUE---
SAID=$(squeue -h -j ${id} -o '%T|%r|%S' 2>&1); E=$?
if [ "$E" = 0 ]; then printf '%s\\n' "$SAID"; QUEUE=YES; else case "$SAID" in *"nvalid job id"*) QUEUE=YES ;; *) QUEUE=NO ;; esac; fi
echo ---ASKED---
echo "QUEUE=$QUEUE"
echo ---ACCT---
sacct -n -P -X -j ${id} -o State,ExitCode,ElapsedRaw,AllocCPUS,Start,NodeList,Submit,End,QOS,Timelimit 2>/dev/null
echo ---STEPS---
sacct -n -P -j ${id} -o MaxRSS,TotalCPU 2>/dev/null
echo ---USE---
sstat -n -P -a -j ${id} -o MaxRSS 2>/dev/null
${logs}`;
  const cpuSeconds = (text) => {
    const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(String(text ?? '').trim());
    return match ? Number(match[1] ?? 0) * 86400 + Number(match[2] ?? 0) * 3600 + Number(match[3]) * 60 + Number(match[4]) : 0;
  };
  function readAsk(out, job) {
    const queue = section(out, 'QUEUE').trim().split('\n').filter(Boolean).map((line) => line.split('|'));
    const books = section(out, 'ACCT').trim().split('\n').filter(Boolean).map((line) => line.split('|'));
    // An array is its parts together: running while one runs, and ended the worst way one did.
    const array = job.plan?.array !== undefined;
    const [state, reason, starts] = (array ? queue.find(([word]) => word === 'RUNNING') ?? queue[0] : queue[0]) ?? [];
    const bad = books.filter(([word]) => word !== 'COMPLETED' && !isLive(word?.split(' ')[0]));
    const [word, code] = (array ? books.find(([one]) => isLive(one.split(' ')[0])) ?? bad[0] : undefined) ?? books.at(-1) ?? [];
    // Only what the runner wrote: the log that follows may say anything.
    const own = section(out, 'OWN');
    const exitFile = array ? undefined : /^EXIT=(\d+)$/m.exec(own)?.[1];
    const verdict = judgeState({
      queued: state ? { state, reason, starts_at: slurmAt(starts) } : undefined,
      accounted: word ? { state: word.split(' ')[0], exit: Number(String(code).split(':')[0]) || 0 } : undefined,
      exitFile: exitFile === undefined ? undefined : Number(exitFile),
      phaseFile: /^PHASE=(\S+)$/m.exec(own)?.[1],
    });
    // Whether the queue said anything at all: that Slurm is silent does not make a job gone, nor
    // are all parts of an array over because those that accounting names are.
    const heard = /^QUEUE=YES$/m.test(section(out, 'ASKED'));
    if (array && !heard && ['ended', 'stopped', 'lost'].includes(verdict.phase)) Object.assign(verdict, { phase: 'running', how: 'UNKNOWN', exit: undefined });
    const steps = section(out, 'STEPS').trim().split('\n').map((line) => line.split('|'));
    const memory = Math.max(0, ...steps.map(([rss]) => slurmGb(rss) ?? 0), ...section(out, 'USE').split('\n').map((rss) => slurmGb(rss) ?? 0));
    const seconds = Math.max(0, ...books.map((line) => Number(line[2]) || 0));
    // Of single jobs only: the steps of an array do not say whose they are.
    const worked = array ? 0 : Math.max(0, ...steps.map(([, cpu]) => cpuSeconds(cpu)));
    const held = seconds * (Number(books.at(-1)?.[3]) || 0);
    const use = { ...(memory > 0 ? { mem_gb: round(memory) } : {}), ...(verdict.phase === 'ended' && held > 0 && worked > 0 ? { cpu_percent: Math.round((worked / held) * 100) } : {}) };
    const began = Math.min(...books.map((line) => slurmAt(line[4])).filter((at) => at !== null));
    if (Number.isFinite(began) && job.began_at === undefined && verdict.phase !== 'pending') job.began_at = iso(began);
    const told = books.at(-1) ?? [];
    const times = { submitted_at: slurmAt(told[6]), started_at: slurmAt(told[4]), ended_at: slurmAt(told[7]) };
    const facts = array || told.length < 10 ? {} : {
      ...(told[5] && !/^None/.test(told[5]) ? { node_list: short(told[5], 200) } : {}), ...(told[8] ? { qos: told[8] } : {}),
      ...Object.fromEntries(Object.entries(times).filter(([, at]) => at !== null).map(([key, at]) => [key, iso(at)])),
      ...(times.started_at !== null && times.ended_at === null && slurmHours(told[9]) !== null ? { ends_by: iso(times.started_at + slurmHours(told[9]) * 3600_000) } : {}),
    };
    return { ...verdict, heard, seconds, use, facts, ...(array ? { parts: { asked: job.plan.array.count, failed: bad.length, completed: books.filter(([one]) => one.startsWith('COMPLETED')).length } } : {}) };
  }

  /** Hands a job in. The shell may run twice (a lost connection): the job id it left says it did. */
  async function submit({ cluster, plan, runId, name, runDir, command, runner, driveMount, owner }) {
    ensurePlace(cluster);
    ensureRoom(plan);
    // The platform takes so many jobs of an account at a time, each part of an array counted
    // ("AssocMaxSubmitJobLimit"): a job that would pass it waits here (SUBMIT_FULL) for others to end.
    const maxSubmit = of(cluster).seen?.assoc?.max_submit ?? null;
    const need = plan.array?.count ?? 1;
    if (maxSubmit !== null && need > maxSubmit) throw new Refusal('TOO_MANY', `an array of ${need} parts: the platform takes ${maxSubmit} jobs of this account at a time, each part counted: split it`, { max_submit: maxSubmit }, 409);
    const entry = { cluster, name, run_id: runId, run_dir: runDir, plan, owner, submitted_at: iso() };
    const holding = `${cluster}:${runId}`;
    ledger[holding] = entry;
    saveJobs();
    try {
      const a = `${runDir}/.agora`;
      const batch = `#!/bin/bash
#SBATCH --job-name=${`agora-${name}`.replace(/[^\w.-]+/g, '-').slice(0, 60)}
${slurmOptions(plan).map((option) => `#SBATCH ${option}`).join('\n')}
#SBATCH --output=${runDir}/logs/slurm${plan.array ? '-%a' : ''}.out
#SBATCH --no-requeue
#SBATCH --comment=agora:${runId}
# Its own number, for a hand-in whose answer was lost.
[ -s ${q(`${a}/job_id`)} ] || printf '%s' "\${SLURM_ARRAY_JOB_ID:-$SLURM_JOB_ID}" > ${q(`${a}/job_id`)}
# A stop reaches the runner, which ends the command and writes down how it went.
trap 'kill -TERM "$P" 2>/dev/null' TERM
bash ${q(`${a}/job.sh`)} & P=$!
while kill -0 "$P" 2>/dev/null; do wait "$P"; done
exit "$(cat ${q(a)}${plan.array ? '/"$SLURM_ARRAY_TASK_ID"' : ''}/exit 2>/dev/null || echo 1)"
`;
      const result = await sh(cluster, `set -u
A=${q(a)}; mkdir -p "$A" ${q(`${runDir}/logs`)} ${q(`${runDir}/results`)} || exit 1
if [ -s "$A/job_id" ]; then echo "JOB=$(cat "$A/job_id")"; exit 0; fi
# Here for the second time: the connection broke while it was handed in. Slurm may have taken it and
# not show it yet, or it may be over already, so it is only looked for and never handed in again.
if [ -e "$A/handing" ]; then
  for _ in 1 2 3; do
    sleep 5
    [ ! -s "$A/job_id" ] || { echo "JOB=$(cat "$A/job_id")"; exit 0; }
    ${findHanded(runId)}
    [ -z "$ID" ] || { printf '%s' "$ID" > "$A/job_id"; echo "JOB=$ID"; exit 0; }
  done
  exit 7
fi
printf '%s' ${q(b64(command))} | base64 -d > "$A/command.sh"
printf '%s' ${q(b64(runner))} | base64 -d > "$A/job.sh"
printf '%s' ${q(b64(batch))} | base64 -d > "$A/batch.slurm"
${driveMount ?? ':'}
${maxSubmit === null ? '' : `N=$(squeue -h -r -u "$USER" -o %i 2>/dev/null | wc -l); [ $((N + ${need})) -le ${maxSubmit} ] || { echo "SUBMIT_FULL $N"; exit 1; }`}
touch "$A/handing"; cd ${q(runDir)} && OUT=$(sbatch --parsable "$A/batch.slurm" 2>&1); E=$?
ID=$(printf '%s\\n' "$OUT" | sed -n 's/^\\([0-9][0-9]*\\)\\(;.*\\)\\{0,1\\}$/\\1/p' | tail -1)
# An answer that did not come in time says nothing about the job.
[ "$E" = 0 ] || case "$OUT" in *"imed out"*|*"ero Bytes"*) exit 7 ;; esac
[ "$E" = 0 ] && [ -n "$ID" ] || { rm -f "$A/${SECRET}" "$A/handing"; printf 'SBATCH_FAILED %s\\n' "$OUT"; exit 1; }
printf '%s' "$ID" > "$A/job_id"; echo "JOB=$ID"
`, { timeoutMs: 120_000, retry: true });
      const id = /^JOB=(\d+)$/m.exec(result.stdout)?.[1];
      const full = /^SUBMIT_FULL (\d+)$/m.exec(result.stdout);
      if (id === undefined && (full || /AssocMaxSubmitJobLimit|MaxSubmitJobs/.test(result.stdout))) {
        throw new Refusal('SUBMIT_FULL', `the account has ${full ? full[1] : 'as many'} jobs in Slurm, which takes ${maxSubmit ?? 'no more'} at a time`, { queued: full ? Number(full[1]) : null, max_submit: maxSubmit, need }, 409);
      }
      // Neither a number nor a refusal: Slurm may have taken it.
      if (id === undefined && !result.stdout.includes('SBATCH_FAILED')) throw new Refusal('HAND_IN_UNSURE', `the hand-in broke off (exit ${result.code}); if Slurm took the job, AGORA cancels it within minutes`, {}, 502);
      if (id === undefined) throw new Refusal('JOB_NOT_STARTED', short((result.stdout.split('SBATCH_FAILED ')[1] ?? `${result.stdout} ${result.stderr}`), 400), {}, 502);
      entry.job_id = id;
      ledger[`${cluster}:${id}`] = entry;
      remember(`job ${cluster}:${id} ${plan.queue} ${planTotals(plan).gpus > 0 ? `${planTotals(plan).gpus} GPU` : `${planTotals(plan).cpus} cores`}`, owner?.window ?? owner?.label ?? 'session');
      delete ledger[holding];
      return entry;
    } catch (error) {
      // The connection broke: the job may be there all the same. Its room stays taken until that is
      // known (settle), and it is then cancelled, for its session hears that it did not start.
      if (['CONNECTION_LOST', 'TIMED_OUT', 'UNREACHABLE', 'LOGIN_HELD', 'HAND_IN_UNSURE'].includes(error.code)) entry.uncertain = true;
      else delete ledger[holding];
      throw error;
    } finally {
      saveJobs();
    }
  }
  // Sets ID to the job of that run, as Slurm itself knows it; ends the script when Slurm does not answer.
  const findHanded = (runId) => `LIST=$(squeue -h -u "$(id -un)" -t all -o '%i|%k') || exit 7; ID=$(printf '%s\\n' "$LIST" | sed -n 's/^\\([0-9][0-9]*\\)[^|]*|agora:${runId}$/\\1/p' | head -1)`;
  async function settle(key, entry) {
    const { stdout, code } = await sh(entry.cluster, `ID=$(cat ${q(`${entry.run_dir}/.agora/job_id`)} 2>/dev/null); rm -f ${q(`${entry.run_dir}/.agora/${SECRET}`)}; if [ -z "$ID" ]; then ${findHanded(entry.run_id)}; fi; [ -z "$ID" ] || { scancel "$ID" && echo "CANCELLED=$ID"; }`, { retry: true });
    if (code !== 0) return;
    const id = /^CANCELLED=(\d+)$/m.exec(stdout)?.[1];
    if (id !== undefined) remember(`cancelled ${entry.cluster}:${id}: the connection broke while it was handed in`, 'AGORA');
    delete ledger[key];
    saveJobs();
  }

  /** How a run stands: what compute_exec's follower asks. */
  async function lookRun(entry) {
    const job = ledger[`${entry.cluster}:${entry.job_id}`] ?? { plan: entry.plan };
    const a = `${entry.run_dir}/.agora`;
    const { stdout } = await sh(entry.cluster, ASK(entry.job_id, `A=${q(a)}
echo ---OWN---
echo "PHASE=$(cat "$A/phase" 2>/dev/null)"
echo "EXIT=$(cat "$A/exit" 2>/dev/null)"
echo ---LOG---
tail -c 3000 ${job.plan.array ? `"$(ls -t ${q(entry.run_dir)}/logs/run-*.log 2>/dev/null | head -1)"` : q(`${entry.run_dir}/logs/run.log`)} 2>/dev/null || tail -c 1000 ${q(`${entry.run_dir}/logs/slurm.out`)} 2>/dev/null
`), { retry: true });
    const seen = readAsk(stdout, job);
    // Slurm knows nothing of it, look after look for over an hour: it no longer holds room.
    if (seen.phase === 'unknown' && seen.heard) {
      job.unknown_since ??= iso();
      if (Date.now() - Date.parse(job.unknown_since) > 3600_000) Object.assign(seen, { phase: 'lost', how: 'UNKNOWN' });
    } else delete job.unknown_since;
    if (['ended', 'stopped', 'lost'].includes(seen.phase) && !job.ended_at) {
      job.ended_at = iso();
      job.how = seen.how;
      job.use = seen.use;
      saveJobs();
      // Whatever way it ended, nothing of Google stays behind.
      await sh(entry.cluster, `rm -f ${q(`${a}/${SECRET}`)}`, { retry: true }).catch(() => undefined);
      outdated(entry.cluster);
    }
    const advice = seen.phase === 'ended' && seen.how === 'COMPLETED' ? adviceOn(job.plan, seen.use) : undefined;
    return { ...seen, log: stdout.split('---LOG---\n')[1] ?? '', ...(advice ? { advice } : {}), ...(job.cancelled_by ? { by: job.cancelled_by } : {}) };
  }

  async function cancel(job, by, part = job.job_id) {
    if (job.job_id === undefined) throw new Refusal('PREPARING', 'the job is still being handed in', {}, 409);
    const result = await sh(job.cluster, `scancel ${part}`, { retry: true });
    if (result.code !== 0) throw new Refusal('CANCEL_FAILED', short(result.stderr || result.stdout, 200), {}, 502);
    remember(`cancel ${job.cluster}:${part}`, by);
    // Told with its end: several sessions work under one account.
    if (part === job.job_id && by) {
      job.cancelled_by = by;
      saveJobs();
    }
    outdated(job.cluster);
    return { cancelled: `${job.cluster}:${part}` };
  }

  async function jobDetail(args, who) {
    const { job, part } = findJob(args, who);
    // The console has no other way to a job's output; a session has poll.
    const log = who === 'operator' && job.run_dir ? `echo ---LOG---\ntail -c 4000 "$(ls -t ${q(job.run_dir)}/logs/run*.log ${q(job.run_dir)}/logs/slurm*.out 2>/dev/null | head -1)" 2>/dev/null` : '';
    const { stdout } = await sh(job.cluster, ASK(part, log), { retry: true });
    const [told, ...output] = stdout.split('---LOG---\n');
    const seen = readAsk(told, job);
    const { notes: _notes, ...plan } = job.plan;
    const advice = adviceOn(job.plan, seen.use);
    // The cards as they are at this moment, asked inside the job: the node is the job's own.
    const cards = seen.phase === 'running' && plan.gpus > 0 && !plan.array
      ? await sh(job.cluster, `timeout 25 srun --jobid=${part} --overlap --nodes=1 --ntasks=1 nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits </dev/null 2>/dev/null | head -32`, { timeoutMs: 40_000 }).then(({ stdout }) => stdout.split('\n').map((line) => line.split(',').map((value) => Number(value))).filter((line) => line.length === 3 && line.slice(1).every(Number.isFinite)).map(([percent, used, all]) => ({ ...(Number.isFinite(percent) ? { percent } : {}), used_gb: round(used / 1024, 1), of_gb: round(all / 1024, 1) })), () => [])
      : [];
    return {
      job: `${job.cluster}:${job.job_id}`, name: job.name, run_id: job.run_id, state: seen.how ?? 'unknown',
      ...(seen.reason && seen.phase === 'pending' ? { waiting_for: seen.reason } : {}),
      ...(seen.phase === 'pending' && seen.starts_at ? { expected_start: iso(seen.starts_at) } : {}),
      ...(seen.exit !== undefined ? { exit: seen.exit } : {}),
      ...seen.facts,
      ran_hours: round(seen.seconds / 3600, 2), asked: plan, ...(cards.length > 0 ? { cards } : {}), used: seen.use, ...(advice && seen.phase === 'ended' ? { advice } : {}),
      ...(seen.parts ? { parts: seen.parts } : {}),
      ...(output.length > 0 ? { log_tail: output.join('---LOG---\n') } : {}),
      ...(job.run_dir ? { run_dir: job.run_dir } : {}),
      ...(job.owner ? { by: job.owner.window ?? job.owner.label } : {}),
    };
  }

  /** Memory, hours and holding of a job. Slurm takes memory and more hours only while it waits. */
  const changing = new Map();
  function change(args, who) {
    const { job } = findJob(args, who);
    // One after the other: each reads the plan the one before it left.
    const key = `${job.cluster}:${job.job_id}`;
    const mine = (changing.get(key) ?? Promise.resolve()).then(() => changeNow(args, who));
    const over = mine.catch(() => undefined).then(() => { if (changing.get(key) === over) changing.delete(key); });
    changing.set(key, over);
    return mine;
  }
  async function changeNow(args, who) {
    const found = findJob(args, who);
    const { job } = found;
    // One part of an array, "1000_3"; what still waits of it, "1000_[4-9]", is the array.
    const part = /^\d+_\d+$/.test(found.part) ? found.part : job.job_id;
    if (job.ended_at) throw new Refusal('JOB_OVER', 'that job is over', {}, 409);
    const next = { ...job.plan };
    const steps = [];
    await fresh(clusterOf(job.cluster));
    if (args.hours !== undefined || args.mem_gb !== undefined) {
      if (part !== job.job_id) throw new Refusal('INVALID_ARGUMENT', `memory and hours are the array's as a whole: job_id ${job.job_id}`);
      // Checked as if handed in now: the queue's own bounds, then the operator's.
      const { notes: _notes, mem_default: _default, ...base } = job.plan;
      const plan = planJob(clusterOf(job.cluster), { ...base, array: base.array?.text, ...(args.hours !== undefined ? { hours: args.hours } : {}), mem_gb: args.mem_gb ?? (job.plan.mem_default ? undefined : base.mem_gb) }, of(job.cluster).seen?.queues);
      if (plan.cpus !== job.plan.cpus) throw new Refusal('NEEDS_CORES', `${plan.mem_gb} GB takes ${plan.cpus} cores on ${plan.queue} and this job has ${job.plan.cpus}: cancel it and hand it in again`, {}, 409);
      // Its present share is not counted against itself.
      const own = ledger[`${job.cluster}:${job.job_id}`];
      if (own) own.ended_at = 'checking';
      try {
        ensureRoom(plan);
      } finally {
        if (own) delete own.ended_at;
      }
      if (args.hours !== undefined) {
        steps.push(`TimeLimit=${slurmTime(plan.hours)}`);
        next.hours = plan.hours;
      }
      if (args.mem_gb !== undefined) {
        steps.push(`MinMemoryNode=${planMb(plan)}M`);
        next.mem_gb = plan.mem_gb;
        delete next.mem_default;
      }
    }
    if (steps.length === 0 && args.hold === undefined) throw new Refusal('INVALID_ARGUMENT', 'give mem_gb, hours or hold (true or false)');
    if (args.yes !== true) return { preview: { job: `${job.cluster}:${job.job_id}`, ...(steps.length > 0 ? { set: steps } : {}), ...(args.hold !== undefined ? { hold: args.hold === true } : {}), cost: costOf(next) } };
    // Its new share is taken before Slurm is asked, so that two changes at once see each other.
    // Written down as well: should this service stop now, Slurm may have taken it.
    const before = job.plan;
    job.plan = { ...next, hours: Math.max(next.hours, before.hours) };
    saveJobs();
    const result = await sh(job.cluster, `set -e
${steps.length > 0 ? `scontrol update JobId=${job.job_id} ${steps.join(' ')}; echo CHANGED=YES` : ''}
${args.hold === undefined ? '' : `scontrol ${args.hold === true ? 'hold' : 'release'} ${q(part)}`}
`, { retry: true });
    // The change may have been taken and only the holding refused.
    const taken = /^CHANGED=YES$/m.test(result.stdout);
    if (result.code !== 0) {
      job.plan = taken ? next : before;
      saveJobs();
      outdated(job.cluster);
    }
    if (result.code !== 0) throw new Refusal('SLURM_REFUSED', `${taken ? `${steps.join(' ')} is set, but not the holding: ` : ''}${short(result.stderr || result.stdout, 240)}. A running job keeps its memory; more hours for it only the platform grants, by mail.`, {}, 409);
    job.plan = next;
    saveJobs();
    remember(`set ${job.cluster}:${job.job_id} ${steps.join(' ')}${args.hold === undefined ? '' : ` hold=${args.hold === true}`}`, who === 'operator' ? 'operator' : who.window ?? who.label);
    outdated(job.cluster);
    await tellOwner(found, who, 'changed');
    return { job: `${job.cluster}:${part}`, mem_gb: next.mem_gb, hours: next.hours, ...(args.hold === undefined ? {} : { held: args.hold === true }) };
  }

  // ---- files ----------------------------------------------------------------------------------

  let removing;
  /**
   * List and read anywhere the account may; change under <home>/agora, and with `any` true (the
   * operator always) in the whole home folder except .ssh. The path is resolved there first, links included.
   */
  async function filesOp(args, who) {
    const cluster = placeOf(args.cluster, args.account);
    const action = String(args.action ?? 'list');
    if (!FILE_ACTIONS.includes(action)) throw new Refusal('INVALID_ARGUMENT', `action is one of ${FILE_ACTIONS.join(', ')}`);
    const home = await homeOf(cluster);
    const operator = who === 'operator' || args.any === true;
    const base = operator ? home : `${home}/${FOLDER}`;
    const pathOf = (value, name) => {
      const text = String(value ?? '');
      if (text.length > 1000 || /[\0\n\r]/.test(text)) throw new Refusal('INVALID_ARGUMENT', `${name} is a path there`);
      if (text === '' || text === '~') return home;
      return text.startsWith('/') ? text : `${home}/${text.replace(/^~\//, '')}`;
    };
    const path = pathOf(args.path, 'path');
    const changes = !['list', 'read', 'size'].includes(action);
    const to = ['move', 'copy'].includes(action) ? pathOf(args.to, 'to') : undefined;
    if (to !== undefined && !args.to) throw new Refusal('INVALID_ARGUMENT', 'to is where it goes');
    if (action === 'delete' || action === 'move') {
      const inUse = Object.values(ledger).find((job) => !job.ended_at && job.cluster === cluster && (`${job.run_dir}/`.startsWith(`${path.replace(/\/+$/, '')}/`) || `${path}/`.startsWith(`${job.run_dir}/`)));
      if (inUse) throw new Refusal('JOB_RUNNING', `job ${cluster}:${inUse.job_id ?? inUse.run_id} works in there`, {}, 409);
    }
    // What is held here and nowhere else (results kept on the supercomputer, data waiting for Drive).
    const within = (inner, outer) => `${inner.replace(/\/+$/, '')}/`.startsWith(`${outer.replace(/\/+$/, '')}/`);
    const heldThere = action === 'delete' || action === 'move'
      ? kept.filter((one) => one.state !== 'sent' && one.state !== 'removed' && typeof one.held_at === 'string' && one.held_at.startsWith(`${cluster}:`)).map((one) => ({ one, at: one.held_at.slice(cluster.length + 1) })).filter(({ at }) => within(at, path) || within(path, at))
      : [];
    // What was brought here from the bucket is a copy only as long as every file of it is still in the bucket as it is
    // here: checked by SHA-1 when it is to go. Something added or changed here, or gone from the bucket, is the only copy.
    const onlyCopies = heldThere.filter(({ one }) => one.kind !== 'from_b2');
    if (args.yes === true && args.only_copy !== true) {
      for (const item of heldThere.filter(({ one }) => one.kind === 'from_b2')) {
        const from = item.one.b2 ?? String(item.one.source ?? '').replace(/^b2:[^/]+\//, '');
        const sums = b2?.set() === true && from !== '' ? await sh(cluster, sumsScript(item.at, { gentle: true }), { data: true, retry: true, timeoutMs: 3600_000 }).catch(() => ({ stdout: '' })) : { stdout: '' };
        const seen = b2?.set() === true && from !== '' ? await b2.verify(from, parseSums(sums.stdout)).catch(() => ({ verified: false })) : { verified: false };
        if (!seen.verified) onlyCopies.push(item);
      }
    }
    if (onlyCopies.length > 0 && args.yes === true && args.only_copy !== true && !(action === 'move' && onlyCopies.every(({ at }) => within(at, path)))) {
      throw new Refusal('ONLY_COPY', `${onlyCopies.map(({ one, at }) => `${at} (${one.source ?? one.id})`).slice(0, 3).join(', ')} ${onlyCopies.length === 1 ? 'is' : 'are'} held here and nowhere else: send it to Drive first (hpc_call drive copy), or pass only_copy true to remove the only copy`, { held: onlyCopies.map(({ one }) => one.id) }, 409);
    }
    // Through a mount of Drive a delete would take what is in Drive: inside it, at it and above it.
    // The node asked may not be the one it is mounted on, so what was mounted by AGORA counts too.
    const drives = action === 'delete' || action === 'move' ? Object.keys(of(cluster).node_mounts ?? {}) : [];
    const guard = `set -u
BASE=$(realpath -m -- ${q(base)}); HOME_=$(realpath -m -- ${q(home)})
P=$(realpath -m -- ${q(path)})
${action === 'delete' || action === 'move' ? `# A link is itself what goes, not what it points to.
N=$(basename -- ${q(path)}); case "$N" in .|..|/) ;; *) P=$(realpath -m -- "$(dirname -- ${q(path)})")/$N ;; esac
for R in ${Object.values(ledger).filter((job) => !job.ended_at && job.cluster === cluster && job.run_dir).map((job) => q(job.run_dir)).join(' ')}; do
  case "$R/" in "$P"/*) echo "INUSE $R"; exit 9 ;; esac; case "$P/" in "$R"/*) echo "INUSE $R"; exit 9 ;; esac
done
${drives.length === 0 ? '' : `for R in ${drives.map(q).join(' ')}; do
  R=$(realpath -m -- "$(dirname -- "$R")")/$(basename -- "$R")
  case "$R/" in "$P"/*) echo "MOUNTED $R"; exit 9 ;; esac${action === 'delete' ? `; case "$P/" in "$R"/*) echo "MOUNTED $R"; exit 9 ;; esac` : ''}
done`}` : ''}
may() { case "$1" in "$BASE"/*) ;; *) echo "REFUSED $1"; exit 9 ;; esac
  case "$1/" in "$HOME_/.ssh/"*|"$HOME_/${FOLDER}/") echo "REFUSED $1"; exit 9 ;; esac; }
${changes && action !== 'copy' ? 'may "$P"' : ''}
${to === undefined ? '' : `T=$(realpath -m -- ${q(to)}); may "$T"`}
`;
    const done = async (script, options = {}) => {
      const result = await sh(cluster, guard + script, options);
      const busy = /^INUSE (.*)$/m.exec(result.stdout);
      if (busy) throw new Refusal('JOB_RUNNING', `a job works in ${short(busy[1], 200)}`, {}, 409);
      const mounted = /^MOUNTED (.*)$/m.exec(result.stdout);
      if (mounted) throw new Refusal('DRIVE_MOUNTED', `Drive is mounted at ${short(mounted[1], 200)}: what is deleted there is gone from Drive. Unmount it first`, {}, 409);
      const refused = /^REFUSED (.*)$/m.exec(result.stdout);
      if (refused) throw new Refusal('OUTSIDE', `${short(refused[1], 200)}: ${operator ? 'only folders inside the home folder' : `changes are made under ${home}/${FOLDER}; elsewhere in the home folder only with any true`}`, {}, 403);
      return result;
    };
    const failed = (result) => new Refusal(/No such file|cannot access/i.test(result.stderr) ? 'NOT_FOUND' : 'FILES_FAILED', short(result.stderr || result.stdout, 240), {}, /No such file/i.test(result.stderr) ? 404 : 502);
    if (action === 'list') {
      const limit = Math.min(500, Math.max(1, Number(args.limit ?? (operator ? 500 : 60)) || 60));
      const result = await done(`[ -e "$P" ] || { echo "No such file: $P" >&2; exit 1; }
echo "AT=$P"; echo ---ITEMS---
find "$P/" -mindepth 1 -maxdepth 1 -printf '%y|%s|%T@|%f\\n' 2>/dev/null | sort -t'|' -k1,1 -k4,4 | awk -v n=${limit} 'NR <= n { print } END { print "TOTAL=" NR }'`, { retry: true });
      if (result.code !== 0) throw failed(result);
      const items = section(result.stdout, 'ITEMS').split('\n').map((line) => /^([a-zA-Z])\|(\d+)\|(\d+)(?:\.\d+)?\|(.*)$/.exec(line)).filter(Boolean)
        .map(([, kind, size, at, name]) => ({ name, kind: kind === 'd' ? 'dir' : kind === 'l' ? 'link' : 'file', ...(kind === 'd' ? {} : { bytes: Number(size) }), changed_at: iso(Number(at) * 1000) }));
      return { cluster, path: /^AT=(.*)$/m.exec(result.stdout)?.[1], home, items, total: Number(/^TOTAL=(\d+)$/m.exec(result.stdout)?.[1] ?? items.length) };
    }
    if (action === 'read') {
      const bytes = Math.min(32_000, Math.max(1, Number(args.bytes ?? 6000) || 6000));
      const result = await done(`[ -f "$P" ] || { echo "No such file: $P" >&2; exit 1; }
stat -c 'SIZE=%s' "$P"; echo ---TEXT---; ${args.from === 'start' ? 'head' : 'tail'} -c ${bytes} "$P"`, { retry: true });
      if (result.code !== 0) throw failed(result);
      return { path, bytes: Number(/SIZE=(\d+)/.exec(result.stdout)?.[1]), part: args.from === 'start' ? 'start' : 'end', text: result.stdout.split('---TEXT---\n').slice(1).join('---TEXT---\n') };
    }
    const measure = async () => {
      const result = await done('[ -e "$P" ] || { echo "No such file: $P" >&2; exit 1; }\necho "SIZE=$(du -sk "$P" 2>/dev/null | cut -f1)"; echo "FILES=$(find "$P" -type f 2>/dev/null | wc -l)"', { data: true, timeoutMs: 10 * 60_000, retry: true });
      if (result.code !== 0) throw failed(result);
      return { size_gb: round(Number(/SIZE=(\d+)/.exec(result.stdout)?.[1] ?? 0) / 1048576, 3), files: Number(/FILES=(\d+)/.exec(result.stdout)?.[1] ?? 0) };
    };
    if (action === 'size') return { path, ...(await measure()) };
    // What is registered, kept or protected there, and the copy something else went for, by the path that was given and the one the machine makes of it.
    let over = () => undefined;
    if (removing !== undefined && (action === 'delete' || action === 'move')) {
      const at = await done('echo "AT=$P"', { retry: true });
      const real = /^AT=(\/.*)$/m.exec(at.stdout)?.[1];
      if (real === undefined) throw failed(at);
      ({ over } = await removing({ target: cluster, paths: [...new Set([posix.normalize(path).replace(/(.)\/+$/, '$1'), real])], action, yes: args.yes === true }));
    }
    if (args.yes !== true) return { preview: { cluster, action, path, ...(to ? { to } : {}), ...(action === 'delete' ? { ...(await measure()), note: 'cannot be undone' } : {}), ...(onlyCopies.length > 0 ? { only_copy: onlyCopies.map(({ one, at }) => ({ id: one.id, at, what: one.source ?? one.kind, state: one.state })), only_copy_note: action === 'delete' ? 'held here and nowhere else: send it to Drive first (hpc_call drive copy); with only_copy true the only copy is removed' : 'held here and nowhere else: the record follows the move' } : {}) } };
    const script = {
      mkdir: 'mkdir -p "$P"',
      move: '[ ! -e "$T" ] || { echo "$T exists" >&2; exit 1; }\nmkdir -p "$(dirname "$T")" && mv -n -- "$P" "$T"',
      copy: '[ ! -e "$T" ] || { echo "$T exists" >&2; exit 1; }\nmkdir -p "$(dirname "$T")" && cp -a -- "$P" "$T"',
      // Never through a mount: what is deleted there is gone from Drive.
      delete: '[ -e "$P" ] || [ -L "$P" ] || { echo "No such file: $P" >&2; exit 1; }\nif awk -v p="$P" \'$2 == p || index($2, p "/") == 1 || ($3 ~ /^fuse/ && index(p "/", $2 "/") == 1) { found = 1 } END { exit !found }\' /proc/mounts; then echo "Drive is mounted there: unmount it first" >&2; exit 1; fi\nrm -rf --one-file-system -- "$P"',
    }[action];
    // Moving much data is what the platform keeps its data nodes for.
    let ended = false;
    let result;
    try {
      result = await done(script, { data: action === 'copy' ? 'only' : action === 'delete', timeoutMs: 30 * 60_000 });
      ended = result.code === 0;
    } catch (error) { ended = ['JOB_RUNNING', 'DRIVE_MOUNTED', 'OUTSIDE'].includes(error.code); throw error; } finally { over(ended); }
    if (result.code !== 0) throw failed(result);
    remember(`${action} ${cluster}:${path}`, who === 'operator' ? 'operator' : who.window ?? who.label);
    // The record of what was held follows: gone with a delete, at its new place after a move.
    for (const { one, at } of heldThere) {
      if (action === 'delete') noteHeld(one.id, { state: 'removed', removed_at: iso(), removed_by: who === 'operator' ? 'operator' : who.window ?? who.label });
      else if (within(at, path)) noteHeld(one.id, { held_at: `${cluster}:${to}${at.slice(path.replace(/\/+$/, '').length)}` });
    }
    return { done: action, cluster, path, ...(to ? { to } : {}) };
  }

  // ---- rclone: Drive and the cluster's files ------------------------------------------------

  // Set up, though this computer's own last look did not get through: the platforms reach Drive
  // their own way, so a hiccup here stops nothing there. Only a missing or lapsed grant does.
  const driveSet = driveUsable;
  async function rclone() {
    const value = await setup.state();
    const exe = value.tools?.rclone?.path ?? env.ACM_RCLONE;
    if (!exe) throw new Refusal('RCLONE_MISSING', 'rclone is not installed on this computer', {}, 409);
    return { exe, drive: value.drive ?? {}, conf: join(dataDir, 'thunder', 'rclone.conf') };
  }
  /** The data node as a program other than ssh finds it, with the key it showed at a login of ours. */
  function dataHost(cluster) {
    // ACM_HPC_SFTP ("host:port") is for tests.
    const [host, port] = (env.ACM_HPC_SFTP ?? site(cluster).data).split(':');
    const name = port ? `[${host}]:${port}` : host;
    const known = existsSync(files.hosts) ? readFileSync(files.hosts, 'utf8').split('\n').map((line) => line.trim()).filter((line) => line.split(' ')[0].split(',').includes(name)) : [];
    const algorithms = [...new Set(known.map((line) => line.split(' ')[1]))].flatMap((kind) => (kind === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [kind]));
    return { host, port, algorithms, known: known.map((line) => `${[name, ...line.split(' ').slice(1)].join(' ')}\n`).join('') };
  }
  const relayFits = (place) => accountOf(place)?.via !== 'tabby';
  const relayUnfit = () => new Refusal('RELAY_NEEDS_LOGIN', 'the upload server logs in by itself: that takes an account set up with its password or certificate, not one lent by Tabby', {}, 409);
  /** The login of the supercomputer for one copy through the operator's server; with `sample` a file to measure by. */
  async function relaySource(place, { sample = false } = {}) {
    ensurePlace(place);
    if (!relayFits(place)) throw relayUnfit();
    const account = accountOf(place);
    const byPassword = account.via === 'password';
    // A login of ours first: it shows that this one is right, before another address uses it, and
    // it is what records the host's key.
    const file = sample ? `${driveHome(await homeOf(place)).work}/sample-${randomBytes(4).toString('hex')}` : undefined;
    const made = await sh(place, file ? `mkdir -p ${q(dirname(file))} && head -c 20000000 /dev/urandom > ${q(file)}` : ':', { data: byPassword ? 'only' : true, retry: true });
    if (made.code !== 0) throw new Refusal('RELAY_FAILED', `the file to measure by could not be made: ${short(made.stderr, 160)}`, {}, 502);
    const done = () => (file ? sh(place, `rm -f ${q(file)}`, { data: byPassword ? 'only' : true, retry: true }).catch(() => undefined) : undefined);
    try {
      const { host, port, algorithms, known } = dataHost(place);
      if (known === '') throw new Refusal('RELAY_FAILED', `the host key of ${host} is not known here yet`, {}, 502);
      return {
        host, port, known, algorithms: algorithms.join(' '), user: account.id, stamp: loginKey(account),
        ...(byPassword ? { password: await passwords.get(account.id) } : { key: readFileSync(account.key_file), ...(existsSync(certFile(account)) ? { cert: readFileSync(certFile(account)) } : {}) }),
        ...(file ? { sample: file } : {}), done,
      };
    } catch (error) {
      await done();
      throw error;
    }
  }
  /** The Drive remote AGORA has, as a way to be lent: settings and lines. */
  async function driveRemote() {
    const tool = await rclone();
    if (!driveSet(tool.drive)) throw new Refusal('SETUP_INCOMPLETE', 'Google Drive is not set up at the console', {}, 409);
    const remote = tool.drive.remote ?? 'gdrive';
    const found = remoteLines(readFileSync(tool.conf, 'utf8'), remote);
    if (found === undefined) throw new Refusal('SETUP_INCOMPLETE', 'the Drive remote is missing in rclone.conf', {}, 409);
    return { tool, remote, found };
  }
  async function relayDrive() {
    const { tool, remote, found } = await driveRemote();
    const { lines, expires } = await remoteFor(tool, remote, found, true);
    return { lines, ...(expires === null ? {} : { renew: () => hourToken(tool, remote, found) }) };
  }
  /** Whether the cluster was found, not long ago, to bring nothing or only text to Drive by itself. */
  const uploadsBlocked = (place) => {
    const { reach: how, uploads } = of(place);
    const young = (one, ms) => one !== undefined && Date.now() - Date.parse(one.at) < ms;
    return (young(how, 600_000) && unreached(how.state)) || (young(uploads, 86400_000) && uploads.state === 'text');
  };
  const goesByRelay = (place) => uploadRelay.always() || (uploadRelay.on() && uploadsBlocked(place));
  /** The cluster's storage as an rclone remote, given in the environment: nothing is written down. */
  async function sftpRemote(cluster) {
    // One login of ours first: it is what records the host's key.
    const account = accountOf(cluster);
    if (account.via === 'tabby') throw new Refusal('NEEDS_OWN_LOGIN', 'going through this computer needs an account set up with its password or certificate', {}, 409);
    // With a password it shows as well that this one is right, before rclone uses it by itself.
    await sh(cluster, ':', { data: account.via === 'password' ? 'only' : true, retry: true });
    if (account.via === 'password') {
      const [program, args] = sshCommand(`${cluster}|${site(cluster).data}`);
      // rclone adds "-s sftp" itself: without the shell named at the end.
      // And it writes a quote without a space near it in a way that the ssh of Git misreads.
      const words = [program, ...args.slice(0, args.lastIndexOf('bash'))].map((one) => (/\s/.test(one) ? one : one.replaceAll('"', '')));
      const word = (text) => (/[\s"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
      // Each connection is a login the user hears of: few of them, kept.
      const options = { TYPE: 'sftp', HOST: site(cluster).data, USER: account.id, SSH: words.map(word).join(' '), SHELL_TYPE: 'none', DISABLE_HASHCHECK: 'true', CONNECTIONS: '2', IDLE_TIMEOUT: '0' };
      const pass = desk.standing(account.id, { most: 6, may: () => accountOf(cluster)?.via === 'password' && !refusedBy(account) });
      return { remote: 'AGORAHPC:', env: { ...Object.fromEntries(Object.entries(options).map(([key, value]) => [`RCLONE_CONFIG_AGORAHPC_${key}`, value])), ...pass.env }, few: true, end: pass.end };
    }
    const { host, port, algorithms } = dataHost(cluster);
    const name = `HPC${clusterOf(cluster).toUpperCase()}`;
    const options = {
      TYPE: 'sftp', HOST: host, ...(port ? { PORT: port } : {}), USER: account.id, KEY_FILE: account.key_file,
      ...(existsSync(certFile(account)) ? { PUBKEY_FILE: certFile(account) } : {}),
      KNOWN_HOSTS_FILE: files.hosts, ...(algorithms.length > 0 ? { HOST_KEY_ALGORITHMS: algorithms.join(' ') } : {}),
      // No checksums are computed there (the platform forbids heavy work on its nodes) and few logins made.
      SHELL_TYPE: 'none', DISABLE_HASHCHECK: 'true', CONNECTIONS: '4', IDLE_TIMEOUT: '5m',
    };
    return { remote: `${name}:`, end: () => undefined, env: Object.fromEntries(Object.entries(options).map(([key, value]) => [`RCLONE_CONFIG_${name}_${key}`, value])) };
  }
  const proxied = () => {
    const proxy = proxyFor('https://www.googleapis.com', env);
    return proxy ? { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href, NO_PROXY: 'localhost,127.0.0.1,::1' } : {};
  };
  const drivePath = (value) => {
    const parts = String(value ?? '').replaceAll('\\', '/').split('/').filter((part) => part !== '');
    if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) throw new Refusal('INVALID_ARGUMENT', 'drive is a path under MyDrive');
    return parts.join('/');
  };
  /**
   * Copies between the cluster and Drive through this computer, as a stream. Resolves with
   * { code, detail }. `on(line)` hears rclone's progress.
   */
  async function relay(cluster, direction, there, drive, { on = () => undefined, adopt = () => undefined } = {}) {
    const tool = await rclone();
    if (!driveSet(tool.drive)) throw new Refusal('SETUP_INCOMPLETE', 'Google Drive is not set up at the console', {}, 409);
    const sftp = await sftpRemote(cluster);
    const onDrive = `${tool.drive.remote ?? 'gdrive'}:${drive}`;
    const onCluster = `${sftp.remote}${there}`;
    const args = ['copy', ...(direction === 'to_drive' ? [onCluster, onDrive] : [onDrive, onCluster]), '--config', tool.conf, '--exclude', '*.agora-secret', ...(sftp.few ? ['--transfers', '1', '--checkers', '1', '--check-first', '--low-level-retries', '3', '--retries', '2'] : ['--transfers', '4', '--checkers', '4', '--retries', '5', '--low-level-retries', '20']), '--drive-chunk-size', '32M', '--drive-stop-on-upload-limit', '--stats', '15s', '--stats-one-line', '--stats-log-level', 'NOTICE'];
    const child = spawn(tool.exe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...env, ...proxied(), ...sftp.env } });
    adopt(child);
    let last = '';
    child.stderr.on('data', (chunk) => {
      last = `${last}${chunk}`.slice(-3000);
      on(short(last.trim().split('\n').at(-1), 200));
    });
    const code = await new Promise((done) => {
      child.on('error', (error) => { last = error.message; done(1); });
      child.on('close', (value) => done(value ?? 1));
    });
    sftp.end();
    return { code, detail: short(last.trim().split('\n').filter((line) => /ERROR|Failed|limit/i.test(line)).at(-1) ?? last.trim().split('\n').at(-1), 240) };
  }
  /** Follows a copy that runs on the data node (`work`: its folder there) to its end; `told`: what was last heard of it. */
  async function followThere(cluster, work, told, { on = () => undefined, wanted = () => true }) {
    const ask = () => runDrive(cluster, `copying ${q(work)}`, { retry: true });
    let asked = false;
    for (let silent = 0; ; ) {
      const log = (told.split('---LOG---\n')[1] ?? '').trim().split('\n');
      on(short(log.at(-1), 200));
      const ended = /COPY=ENDED (\d+)/.exec(told);
      if (ended || /COPY=LOST/.test(told)) {
        // What is there of it goes once it is written down here how it ended; a lost one is begun again.
        const clear = () => sh(cluster, `rm -rf ${q(work)} ${q(`${work}.agora-secret`)}`, { data: true, retry: true }).catch(() => undefined);
        if (!ended) await clear();
        return ended ? { code: Number(ended[1]), clear, detail: short(log.filter((line) => /ERROR|Failed|limit/i.test(line)).at(-1) ?? log.at(-1), 240) } : { code: 1, lost: true, detail: 'the platform ended the copy' };
      }
      if (!wanted() && !asked) asked = await sh(cluster, `touch ${q(`${work}/stop`)}`, { data: true, retry: true }).then(({ code }) => code === 0, () => false);
      await new Promise((done) => setTimeout(done, copyPollMs));
      if (stopped) return { code: 1, goes_on: true, detail: 'this service stopped; the copy goes on there' };
      try {
        told = (await ask()).stdout;
        silent = 0;
      } catch (error) {
        // It does not need us: an hour without a look is needed to give up.
        silent += 1;
        if (silent * copyPollMs > 3600_000) throw error;
      }
    }
  }
  /** Whether the cluster's data node gets to Backblaze B2 by itself. Remembered a day, a failure ten minutes. */
  async function b2Reach(cluster) {
    if (env.ACM_HPC_B2_DIRECT === 'off') return false;
    if (env.ACM_HPC_B2_DIRECT === 'on') return true;
    const known = of(cluster).b2_reach;
    if (known && Date.now() - Date.parse(known.at) < (known.ok ? 86400_000 : 600_000)) return known.ok;
    const said = await runDrive(cluster, 'b2reach', { data: 'only', retry: true }).catch(() => undefined);
    if (said === undefined) return false;
    const how = /B2_NET=(\w+)/.exec(said.stdout)?.[1] ?? 'NONE';
    of(cluster).b2_reach = { ok: how !== 'NONE', how: how.toLowerCase(), at: iso() };
    saveState();
    return how !== 'NONE';
  }
  /**
   * Between the cluster and the bucket on the cluster's own data node, which reaches B2 by itself:
   * nothing passes the operator's server, which is for what must get to Google. With a key lent
   * for this copy (one folder, no delete; to bring data, read only), taken back at its end. The
   * copy goes on when this service stops, and is followed again afterwards with the key it has.
   */
  async function b2There(cluster, direction, there, at, { id, by, on, file = false, wanted = () => true }, again = true) {
    const purpose = `hpc-direct-${id}`;
    const home = driveHome(await homeOf(cluster));
    const work = `${home.work}/${id}`;
    let lent;
    const back = async () => {
      for (const key of new Set([...(lent ? [lent.id] : []), ...(b2.lentFor?.(purpose) ?? [])])) {
        await b2.giveBack(key).catch((error) => say(`[WARN] B2: the key lent for ${id} could not be taken back: ${short(error.message, 120)}`));
      }
    };
    let told;
    try {
      told = (await runDrive(cluster, `copying ${q(work)}`, { retry: true })).stdout;
      if (/COPY=UNKNOWN/.test(told)) {
        if (!wanted()) return { code: 1, detail: 'stopped' };
        if (!/RCLONE=\//.test((await runDrive(cluster, `install ${q(home.bin)}`, { timeoutMs: 8 * 60_000 })).stdout)) await sendRclone(cluster, home.bin);
        lent = await b2.lend({ purpose, by, hours: 72, prefix: at, name: 'B2STORE', readOnly: direction === 'from_b2', renew: true, owner: 'hpc', ...(file ? { file } : {}) });
        const remote = `B2STORE:${b2.bucket()}/${at}`;
        const ends = direction === 'to_b2' ? [there, remote] : [remote, there];
        const secret = `${work}.agora-secret`;
        // Brought data never changes a file that is there already with other content: the copy then ends with an error.
        const started = await runDrive(cluster, `b2copy ${[...ends, secret, work, ...(direction === 'from_b2' ? [file ? 'one' : 'keep'] : [])].map(q).join(' ')}`, { before: placeConf(lent.lines.join('\n'), secret), bin: home.bin, data: 'only' });
        if (started.code === 46 || started.code === 44) {
          if (started.code === 46) {
            of(cluster).b2_reach = { ok: false, how: 'none', at: iso() };
            saveState();
          }
          await back();
          return { code: 1, unreached: true, detail: started.code === 46 ? 'the data node does not reach B2' : 'no rclone on the data node' };
        }
        if (!/COPY=STARTED/.test(started.stdout)) throw new Refusal('B2_FAILED', short(started.stdout || started.stderr, 240), {}, 502);
        told = '';
      }
    } catch (error) {
      await back();
      throw error;
    }
    const first = await followThere(cluster, work, told, { on, wanted }).catch(async (error) => { await back(); throw error; });
    // Still running there: the key stays with it, and goes when the copy is followed to its end.
    if (!first.goes_on) await back();
    // The node ended it, not the copy itself: begun once more, and what is there already is skipped.
    if (first.lost && again && wanted()) return b2There(cluster, direction, there, at, { id, by, on, file, wanted }, false);
    return { ...first, through: direction === 'from_b2' ? 'the data node, straight from B2' : 'the data node, straight to B2' };
  }
  /** The same copy, made on the cluster's data node: it goes on when this service or computer stops. */
  async function copyThere(cluster, direction, there, drive, { id, on = () => undefined, wanted = () => true }) {
    const work = `${driveHome(await homeOf(cluster)).work}/${id}`;
    const ask = () => runDrive(cluster, `copying ${q(work)}`, { retry: true });
    let told = (await ask()).stdout;
    if (/COPY=UNKNOWN/.test(told) && !wanted()) return { code: 1, detail: 'stopped' };
    // Begun before this service started anew: followed, not begun again.
    if (/COPY=UNKNOWN/.test(told)) {
      const how = await reach(cluster);
      if (unreached(how)) throw new Refusal('DRIVE_UNREACHABLE', noWay(how), {}, 409);
      const given = await clusterDrive(cluster);
      const ends = direction === 'to_drive' ? [there, `${given.remote}${drive}`] : [`${given.remote}${drive}`, there];
      const started = await runDrive(cluster, `copy ${[...ends, `${work}.agora-secret`, work].map(q).join(' ')}`, { before: placeRemote(given, `${work}.agora-secret`), bin: given.paths.bin, data: 'only' });
      if (started.code === 46) {
        const how = /INTERCEPTED/.test(started.stdout) ? 'intercepted' : 'none';
        of(cluster).reach = { state: how, at: iso() };
        saveState();
        throw new Refusal('DRIVE_UNREACHABLE', noWay(how), {}, 409);
      }
      if (!/COPY=STARTED/.test(started.stdout)) throw new Refusal('DRIVE_FAILED', short(started.stdout || started.stderr, 240), {}, 502);
      told = '';
    }
    return followThere(cluster, work, told, { on, wanted });
  }
  /**
   * Between the cluster and Drive: on the cluster itself where it can. What it cannot upload goes
   * through the operator's server when there is one, and then never through this computer; without
   * one, through this computer where that is allowed.
   */
  async function moveData(cluster, direction, there, drive, options = {}) {
    const adopt = (child) => {
      relays.add(child);
      child.on('close', () => relays.delete(child));
      options.adopt?.(child);
    };
    // Settled at the start: switched off meanwhile, the copy fails and does not take another way.
    const served = direction === 'to_drive' && (options.served ?? uploadRelay.on());
    const byRelay = () => {
      if (!relayFits(cluster)) throw relayUnfit();
      return uploadRelay.upload({ id: options.id, place: cluster, there, to: drive, on: options.on, adopt, wanted: options.wanted });
    };
    if (direction === 'to_drive' && goesByRelay(cluster)) {
      try {
        return await byRelay();
      } catch (error) {
        // The server waits for the operator. Text still passes the platform's own way, and small
        // results are mostly text; what is refused there is said as the server's hold.
        if (error.code !== 'RELAY_HELD' || unreached(await reach(cluster))) throw error;
        const own = await copyThere(cluster, direction, there, drive, options);
        if (own.code === 0 || options.wanted?.() === false || stopped) return own;
        await own.clear?.();
        throw error;
      }
    }
    try {
      const first = await copyThere(cluster, direction, there, drive, options);
      const done = first.lost ? await copyThere(cluster, direction, there, drive, options) : first;
      if (done.code === 0 || !refusedThere(done.detail)) return done;
      await done.clear?.();
      of(cluster).uploads = { state: 'text', at: iso() };
      saveState();
      throw new Refusal('DRIVE_UNREACHABLE', LOGIN_TEXT.text_only, {}, 409);
    } catch (error) {
      if (!['DRIVE_UNREACHABLE', 'DRIVE_NO_RCLONE'].includes(error.code)) throw error;
      if (served) return byRelay();
      if (!config.relay_here) throw error;
      if (options.wanted?.() === false) return { code: 1, detail: 'stopped' };
      return { ...(await relay(cluster, direction, there, drive, { on: options.on, adopt })), through: 'this computer' };
    }
  }
  /** Whether what the bucket has at a path is one file; throws when there is nothing, which a copy would call done. */
  async function oneFile(path) {
    const at = storePath(path);
    const shape = await b2.shape(at);
    if (shape === undefined) throw new Refusal('NOT_ON_B2', `B2 holds nothing at ${at}`, {}, 404);
    if (shape === 'both') throw new Refusal('INVALID_ARGUMENT', `B2 has a file and a folder of the name ${at}: copy the folder around it`, {}, 409);
    return shape === 'file';
  }
  const hide = (entry, name, value) => Object.defineProperty(entry, name, { value, enumerable: false, configurable: true });
  /**
   * What Backblaze B2 holds, to Drive as well (important data is kept in both): through the
   * operator's server, with a key that may only read, lent for this copy and taken back after it.
   */
  async function fromB2(entry, options = {}) {
    if (b2 === undefined || !b2.set()) throw new Refusal('B2_NOT_SET_UP', 'Backblaze B2 is not set up: the operator enters its key at the console (Settings, Cloud storage)', {}, 409);
    if (!uploadRelay.on()) throw new Refusal('NOT_SET_UP', 'from B2 to Drive goes through the operator\'s server (Settings, SJTU), which is not set up or is off: nothing goes through this computer', {}, 409);
    let lent;
    const adopt = (child) => {
      relays.add(child);
      child.on('close', () => relays.delete(child));
      options.adopt?.(child);
    };
    try {
      const file = await oneFile(entry.from_b2);
      return await uploadRelay.promote({ id: entry.id, from: `${b2.bucket()}/${entry.from_b2}`, to: entry.drive, on: options.on, adopt, wanted: options.wanted, lend: async () => {
        lent = await b2.lend({ purpose: `to-drive-${entry.id}`, by: entry.by, hours: 24, prefix: entry.from_b2, name: 'B2STORE', readOnly: true, owner: 'hpc', ...(file ? { file } : {}) });
        return lent.lines;
      } });
    } finally {
      if (lent) await b2.giveBack(lent.id).catch((error) => say(`[WARN] B2: the key lent for ${entry.id} could not be taken back: ${short(error.message, 120)}`));
    }
  }
  /** A copy from B2 to Drive, begun now and followed; whoever asked is told how it ended. */
  function startFromB2({ path, owner, by }) {
    if (b2 === undefined || !b2.set()) throw new Refusal('B2_NOT_SET_UP', 'Backblaze B2 is not set up', {}, 409);
    if (!uploadRelay.on()) throw new Refusal('NOT_SET_UP', 'from B2 to Drive goes through the operator\'s server (Settings, SJTU), which is not set up or is off', {}, 409);
    const at = storePath(path);
    if (at === '') throw new Refusal('INVALID_ARGUMENT', 'a path is needed, as below MyDrive');
    const running = [...transfers.values()].find((one) => one.from_b2 === at && ['running', 'waiting'].includes(one.state));
    if (running) return { copy: running.id, state: running.state, note: 'this path is on its way to Drive already' };
    if (capHolds()) {
      const { entry } = queueResend({ cluster: 'b2', there: `${b2.bucket()}/${at}`, drive: at, owner, by, detail: notTried(), from_b2: at, untried: true });
      return { copy: entry.id, state: entry.state, from: `b2:${entry.there}`, to: `MyDrive/${at}`, note: `Drive refuses uploads now (since ${driveCap.since}, 750 GB a day): nothing is sent until it takes them again, then this goes by itself and you are told` };
    }
    const id = `cp_${randomBytes(4).toString('hex')}`;
    const entry = { id, cluster: 'b2', from_b2: at, direction: 'to_drive', there: `${b2.bucket()}/${at}`, drive: at, by, state: 'running', started_at: iso(), progress: '', served: true };
    hide(entry, 'owner', owner);
    transfers.set(id, entry);
    followTransfer(entry);
    return { copy: id, state: 'running', from: `b2:${entry.there}`, to: `MyDrive/${at}`, note: 'through the operator\'s server; you are told when it ends. While Drive refuses uploads it waits, listed under held (hpc_call drive status), and is sent later.' };
  }
  const saveTransfers = () => write(files.copies, [...transfers.values()].map((entry) => ({ ...entry, owner: entry.owner })));
  /** Stops a copy. Until it has ended where it runs, that is still to do, also for the service after this one. */
  function haltTransfer(entry) {
    Object.assign(entry, { state: 'stopped', stopping: true });
    saveTransfers();
    entry.child?.kill();
  }
  function followTransfer(entry) {
    saveTransfers();
    const options = { id: entry.id, served: entry.served, on: (line) => { entry.progress = line; }, wanted: () => entry.state === 'running', adopt: (child) => hide(entry, 'child', child) };
    const made = entry.from_b2 !== undefined ? fromB2(entry, options)
      : entry.direction === 'to_b2' ? storeTo(entry.cluster, entry.there, entry.b2, { ...options, by: entry.by })
        : entry.direction === 'from_b2' ? bringFrom(entry.cluster, entry.b2, entry.there, { ...options, by: entry.by, file: entry.file === true })
          : moveData(entry.cluster, entry.direction, entry.there, entry.drive, options);
    void made
      .catch((error) => ({ code: 1, detail: short(error.message, 240) }))
      .then(async ({ code, detail, through, clear, capped, check }) => {
        if (stopped) return;
        delete entry.stopping;
        void clear?.();
        // To the bucket: it counts only when every file is there with the SHA-1 made here.
        if (entry.direction === 'to_b2' && code === 0) {
          entry.check = check?.verified ? `checked on B2: ${check.files} files${check.by_size_only > 0 ? `, ${check.by_size_only} of them by size and time (B2 keeps no SHA-1 of those)` : ''}` : `not verified on B2: ${check?.why ?? 'no list'}`;
          hide(entry, 'checked_files', check?.verified ? check.files : 0);
          if (!check?.verified) { code = 1; detail = entry.check; }
        }
        // Drive takes no more today: the copy waits here and is made again later (`resend`).
        if (entry.state === 'running' && code !== 0 && entry.direction === 'to_drive' && (capped || DRIVE_CAP.test(String(detail)))) {
          await holdTransfer(entry, detail);
          return;
        }
        // The platform did not let the server in: the files stay where they are, and it is asked again for some hours.
        if (entry.state === 'running' && code !== 0 && entry.direction === 'to_drive' && NOT_LET_IN.test(String(detail)) && (entry.waits ?? 0) < 12) {
          await holdTransfer(entry, detail);
          return;
        }
        if (entry.state === 'running') entry.state = code === 0 ? 'done' : 'failed';
        if (entry.state === 'done') delete entry.retry_at;
        entry.ended_at = iso();
        if (through) entry.through = through;
        if (entry.state === 'failed') entry.error = detail;
        if (entry.state === 'done' && entry.parked) {
          const verdict = await checkParked(entry);
          // Not asked of Drive yet: made again later (what is there already is skipped), and checked then.
          if (verdict === 'unchecked') {
            Object.assign(entry, { state: 'waiting', retry_at: new Date(Date.now() + resendMs()).toISOString(), error: entry.parked.checked });
            delete entry.ended_at;
            saveTransfers();
            noteHeld(entry.id, { state: 'waiting', checked: entry.parked.checked });
            return;
          }
          if (verdict === 'wrong') Object.assign(entry, { state: 'failed', error: entry.parked.checked });
        }
        // A copy that went through while Drive was at its limit: where a copy was refused, that is what says
        // Drive takes files of size again (a few bytes pass long before), and the others that wait follow now.
        // Where only a probe was refused, a copy that ended well may have had nothing to upload: the probe says.
        if (entry.direction === 'to_drive' && entry.state === 'done' && driveCap.state === 'capped') {
          if (driveCap.refused_at === undefined) await probeCap().catch(() => undefined);
          else {
            // Small ones pass long before large ones do: one goes after the other until enough went through, then all.
            const passed = (driveCap.passed_mb ?? 0) + sentMb(entry.progress);
            const waiting = [...transfers.values()].filter((one) => one.state === 'waiting');
            if (passed >= CAP_CLEAR_MB || waiting.length === 0) {
              noteCap(false, `copy ${entry.id} went through`);
              for (const one of waiting) one.retry_at = iso();
            } else {
              driveCap = { ...driveCap, checked_at: iso(), passed_mb: Math.round(passed * 1000) / 1000 };
              write(capFile, driveCap);
              waiting.sort((a, b) => String(a.retry_at).localeCompare(String(b.retry_at)))[0].retry_at = iso();
            }
            setTimeout(() => { void nudge(); }, 0);
          }
        }
        // Results sent later are checked as results of their run are.
        if (entry.run_id && entry.direction === 'to_drive' && entry.state === 'done' && afterResend) {
          const seen = await afterResend(entry.run_id).catch((error) => ({ verified: false, why: short(error.message, 160) }));
          entry.results_check = seen.verified ? 'verified on Drive' : `not verified: ${seen.why ?? 'see compute_exec poll'}`;
        }
        if (kept.some((one) => one.id === entry.id)) noteHeld(entry.id, { state: entry.state === 'done' ? (entry.results_check?.startsWith('not') ? 'sent, not verified' : 'sent') : entry.state, ...(entry.state === 'done' ? { sent_at: iso() } : {}), ...(entry.parked?.checked || entry.results_check ? { checked: entry.parked?.checked ?? entry.results_check } : {}) });
        // What was kept here and has now gone to Drive is said so where it is listed.
        // Sent are the files that were kept, when the folder still holds those: asked once for all records of it.
        const mine = ['to_drive', 'to_b2'].includes(entry.direction) && entry.state === 'done' ? kept.filter((item) => item.state === 'kept' && item.held_at === `${entry.cluster}:${entry.there}`) : [];
        const nowThere = mine.some((one) => one.manifest) ? await manifestOf(entry.cluster, entry.there) : undefined;
        // The folder gives another digest than when it was kept: its owner added to it, or wrote a file again, before
        // sending it (a receipt, a note). What was copied is the folder as it is, so the record is settled, and says so.
        // Only with fewer files than were kept some of those are gone, and the record stays; one that could not be asked too.
        const countNow = mine.some((one) => one.manifest !== undefined && nowThere !== undefined && nowThere !== one.manifest) ? await countOf(entry.cluster, entry.there) : undefined;
        const verdict = (one) => {
          if (one.manifest === undefined) return { sent: true, note: '' };
          if (nowThere === one.manifest) return { sent: true, note: ', the files that were kept' };
          if (nowThere === undefined || countNow === undefined) return { sent: false, note: 'whether these are the files that were kept could not be asked (the node did not answer): still listed as kept here alone, send again' };
          if (typeof one.files === 'number' && countNow < one.files) return { sent: false, note: `${countNow} files are there now, ${one.files} were kept: some of them are gone, so the copy is not of all that was kept; still listed as kept here alone` };
          return { sent: true, note: ': the folder as it was copied; it changed after it was kept (files added, renamed or written again)' };
        };
        if (entry.direction === 'to_drive') for (const one of mine) {
          const said = verdict(one);
          noteHeld(one.id, said.sent ? { state: 'sent', sent_at: iso(), checked: `copy ${entry.id} to MyDrive/${entry.drive}${said.note}` } : { checked: `copy ${entry.id} to MyDrive/${entry.drive}: ${said.note}` });
        }
        if (entry.direction === 'from_drive' && entry.state === 'done') noteHeld(entry.id, { kind: 'from_drive', state: 'held', source: `MyDrive/${entry.drive}`, held_at: `${entry.cluster}:${entry.there}`, by: entry.by, session_id: entry.owner?.session_id });
        // What was kept here alone has a second copy now, checked; what came from the bucket is a copy of it.
        if (entry.direction === 'to_b2' && entry.state === 'done') {
          for (const one of mine) {
            // Fewer files than were counted when it was kept: some are gone from there, and what is in the bucket is not all of it.
            const said = verdict(one);
            if (!said.sent) noteHeld(one.id, { checked: `copy ${entry.id} to B2 ${b2.bucket()}/${entry.b2}: ${said.note}` });
            else if (typeof one.files === 'number' && entry.checked_files < one.files) noteHeld(one.id, { checked: `copy ${entry.id} to B2 ${b2.bucket()}/${entry.b2}: ${entry.checked_files} files checked there, ${one.files} were kept; still listed as kept here alone` });
            else noteHeld(one.id, { state: 'sent', sent_at: iso(), checked: `copy ${entry.id} to B2 ${b2.bucket()}/${entry.b2}, checked${said.note}` });
          }
        }
        if (entry.direction === 'from_b2' && entry.state === 'done') noteHeld(entry.id, { kind: 'from_b2', state: 'held', source: `b2:${b2.bucket()}/${entry.b2}`, b2: entry.b2, held_at: `${entry.cluster}:${entry.there}`, by: entry.by, session_id: entry.owner?.session_id });
        saveTransfers();
        const far = entry.b2 !== undefined ? `B2 ${b2?.bucket?.() ?? ''}/${entry.b2}` : `MyDrive/${entry.drive}`;
        await tell(entry.owner, `copy ${entry.id} ${entry.state}: ${entry.cluster}:${entry.there} ${entry.direction.startsWith('to_') ? 'to' : 'from'} ${far}${entry.error ? ` (${entry.error})` : entry.check ? ` (${entry.check})` : ''}`, `${entry.id}-${entry.state}`);
      })
      .catch((error) => say(`[WARN] supercomputer copy: ${short(error.message, 160)}`));
  }
  /**
   * Whether Drive takes uploads now: Google refuses them past 750 GB a day (a rolling window),
   * for every file. Seen in copies that it refused, and looked at with a file of a few bytes.
   * `sure`: Google named its upload limit; a refusal for too many requests says less.
   */
  const capFile = join(dir, 'drive-cap.json');
  let driveCap = read(capFile, { state: 'unknown' });
  // So much has to go through after a refusal before Drive counts as open again.
  const CAP_CLEAR_MB = 1024;
  /** What rclone's last line says it sent ("8.2 GiB / 8.2 GiB, 100%"), in MiB; what was there already is not in it. */
  const sentMb = (progress) => {
    const [, n, unit] = /([\d.]+) ([KMGT]?)i?B \/ /.exec(String(progress ?? '')) ?? [];
    return n === undefined ? 0 : Number(n) * { '': 1 / 1048576, K: 1 / 1024, M: 1, G: 1024, T: 1048576 }[unit];
  };
  /** While Drive is known to refuse uploads, a new copy is not begun: it waits with the others. */
  const capHolds = () => driveCap.state === 'capped';
  const notTried = () => `not tried yet: Drive has refused uploads since ${driveCap.since} (750 GB a day)`;
  let capChanged;
  function noteCap(capped, how, sure = false, byCopy = false) {
    const now = iso();
    const before = driveCap;
    // `refused_at`: when a copy of real files was last refused. From then on a few bytes that pass do not
    // say Drive is open (it weighs each file against what is left of the day): a copy that goes through does.
    const refused = byCopy ? now : driveCap.state === 'capped' ? driveCap.refused_at : undefined;
    driveCap = capped
      ? { state: 'capped', sure: sure || (driveCap.state === 'capped' && driveCap.sure === true), since: driveCap.state === 'capped' ? driveCap.since : now, checked_at: now, how, ...(refused ? { refused_at: refused } : {}), refusals: (driveCap.state === 'capped' ? driveCap.refusals ?? 0 : 0) + (byCopy ? 1 : 0), ...(byCopy && driveCap.small_ok_at ? { small_ok_at: driveCap.small_ok_at } : {}) }
      : { state: 'ok', checked_at: now, how, ...(driveCap.state === 'capped' ? { was_capped: `${driveCap.since} to ${now}` } : {}) };
    write(capFile, driveCap);
    // Those who have work running hear of it once when it begins, and once when it is over.
    if ((before.state === 'capped') !== capped) setTimeout(() => capChanged?.(capped, capped ? driveCap.since : before.since), 0);
  }
  /**
   * A file of a few bytes, always the same one, written again: what Drive says of it is the
   * answer. Nothing is removed. Gives 'ok', 'capped', or 'unknown' when Drive could not be asked.
   */
  // One look at a time: those who ask meanwhile get its answer.
  let probing;
  const probeCap = () => (probing ??= probeOnce().finally(() => { probing = undefined; }));
  async function probeOnce() {
    const { tool, remote } = await driveRemote();
    const local = join(dir, `cap-probe-${randomBytes(4).toString('hex')}.txt`);
    writeFileSync(local, 'AGORA writes this file again to see whether Drive takes uploads.\n');
    try {
      const sent = await runProgram(tool.exe, ['copyto', local, `${remote}:.agora-probe/cap.txt`, '--config', tool.conf, '--ignore-times', '--retries', '1', '--low-level-retries', '1', '--drive-stop-on-upload-limit'], { env: { ...env, ...proxied() }, timeoutMs: 120_000 });
      if (sent.code === 0) {
        // Copies of real files were refused and wait: a few bytes that pass leave it as it is ('small'), and
        // one of those copies is tried. After a day, or with none waiting, the few bytes are the answer.
        const waits = [...transfers.values()].some((one) => one.state === 'waiting' || (one.state === 'running' && one.direction === 'to_drive'));
        if (driveCap.state === 'capped' && driveCap.refused_at !== undefined && waits && Date.now() - Date.parse(driveCap.refused_at) < 24 * 3600_000) {
          driveCap = { ...driveCap, checked_at: iso(), small_ok_at: iso() };
          write(capFile, driveCap);
          return 'small';
        }
        noteCap(false, 'a file of a few bytes was taken');
        return 'ok';
      }
      if (DRIVE_CAP.test(sent.stderr)) {
        noteCap(true, 'a file of a few bytes was refused', UPLOAD_CAP.test(sent.stderr));
        return 'capped';
      }
      driveCap = { ...driveCap, checked_at: iso(), how: `could not be told: ${short(sent.stderr, 160)}` };
      return 'unknown';
    } finally {
      rmSync(local, { force: true });
    }
  }
  const capView = () => ({ ...driveCap, rule: 'Drive first. While it refuses uploads, results and parked files stay on the supercomputer, listed under held with where they came from, and AGORA sends them once it takes uploads again.' });
  /**
   * What is kept on the supercomputer for Drive, or taken from it: where it came from, where it
   * is, where it goes. Kept until somebody decides otherwise; nothing here is removed by itself.
   */
  const heldFile = join(dir, 'held.json');
  const kept = read(heldFile, []);
  // Parking cut short by a restart: its files may be there in part; said, not resumed.
  for (const one of kept) if (one.state === 'parking') Object.assign(one, { state: 'interrupted', note: 'the service restarted while the files were put there: what is there is not checked; park again', updated_at: iso() });
  // The sum of an empty list of files, which is made only when the whole folder could be read.
  const NO_FILES = createHash('sha256').update('').digest('hex');
  /** Results of a run that were counted, and there were none: nothing of it waits for anything. */
  const empty = (one) => one.kind === 'results' && one.state === 'kept' && one.files === 0 && one.bytes === 0 && one.manifest === NO_FILES;
  function noteHeld(id, fields) {
    const one = kept.find((item) => item.id === id);
    if (one) Object.assign(one, fields, { updated_at: iso() });
    else kept.push({ id, ...fields, since: iso() });
    write(heldFile, kept);
  }
  const heldView = (who, operator) => {
    const mine = kept.filter((one) => operator || one.session_id === who?.session_id);
    const closed = (one) => one.state === 'sent' || one.state === 'removed';
    const open = mine.filter((one) => !closed(one));
    return { waiting_for_drive: open.filter((one) => one.state === 'waiting').length, items: [...open.slice(-20), ...mine.filter(closed).slice(-3)].map(({ session_id, manifest, ...one }) => ({ ...one, ...(manifest ? { manifest: manifest.slice(0, 12) } : {}) })) };
  };
  // How long a copy that Drive refused for its daily limit waits before it is tried again;
  // a refusal that did not name the limit is tried again sooner.
  const resendMs = () => Math.max(1000, Number(env.ACM_HPC_RESEND_SEC ?? 1800) * 1000);
  async function holdTransfer(entry, detail, { untried = false } = {}) {
    if (untried) {
      // Its turn comes with those that wait already, or when Drive is looked at next.
      const turns = [...transfers.values()].filter((one) => one !== entry && one.state === 'waiting').map((one) => Date.parse(one.retry_at)).filter(Number.isFinite);
      const turn = turns.length > 0 ? Math.min(...turns) : Date.parse(driveCap.refused_at ?? driveCap.checked_at) + resendMs();
      Object.assign(entry, { state: 'waiting', retry_at: new Date(Math.max(Date.now(), turn)).toISOString(), error: detail });
    }
    const capped = untried || DRIVE_CAP.test(String(detail));
    const sure = untried ? driveCap.sure === true : UPLOAD_CAP.test(String(detail));
    // A refusal that did not name the daily limit is tried again sooner, and each time later: 5, 10, 20 minutes, then as
    // the others. Counted over all copies: each new one that waits does not begin at 5 again.
    const before = capped && driveCap.state === 'capped' ? driveCap.refusals ?? 0 : 0;
    if (!untried) Object.assign(entry, { state: 'waiting', retry_at: new Date(Date.now() + (capped && !sure ? Math.min(resendMs(), 5 * 60_000 * 2 ** Math.min(Math.max(entry.waits ?? 0, before), 4)) : resendMs())).toISOString(), error: short(String(detail), 240), waits: (entry.waits ?? 0) + 1 });
    delete entry.child;
    saveTransfers();
    if (capped && !untried) noteCap(true, `copy ${entry.id} was refused`, sure, true);
    noteHeld(entry.id, {
      kind: entry.parked ? 'parked' : entry.run_id ? 'results' : 'copy', state: 'waiting',
      source: entry.parked ? `files ${entry.parked.from} could not send to Drive (${entry.parked.files} files, ${entry.parked.gb} GB)` : entry.run_id ? `results of run ${entry.run_id}` : `copy asked by ${entry.by}`,
      held_at: `${entry.cluster}:${entry.parked?.dir ?? entry.there}`, for_drive: entry.drive ? `MyDrive/${entry.drive}` : 'MyDrive, each file at its own path', by: entry.by, session_id: entry.owner?.session_id,
    });
    // Said once, when it is Drive's limit that holds it.
    if (capped && !entry.said_waiting) {
      entry.said_waiting = true;
      saveTransfers();
      await tell(entry.owner, `copy ${entry.id} waits: Drive takes no more uploads for now (${sure ? 'its limit of' : 'most likely its limit of'} 750 GB a day). ${entry.parked ? 'The files stay on' : 'What is to go stays on'} ${entry.cluster} at ${entry.there}, and AGORA tries again every ${Math.round(resendMs() / 60_000)} min until Drive takes it; hpc_call drive {action: "status"} shows it, stop {id} gives it up. Until then send to B2 only, nothing to Drive.`, `${entry.id}-waiting`);
    }
  }
  /** A copy to Drive that is to be made later, when Drive takes uploads again. */
  function queueResend({ cluster, there, drive, owner, by, detail, parked, run_id, from_b2, untried }) {
    const id = `cp_${randomBytes(4).toString('hex')}`;
    const entry = { id, cluster, direction: 'to_drive', there, drive, by, state: 'running', started_at: iso(), progress: '', ...(run_id ? { run_id } : {}), ...(parked ? { parked } : {}), ...(from_b2 ? { from_b2 } : {}) };
    hide(entry, 'owner', owner);
    transfers.set(id, entry);
    return { entry, held: holdTransfer(entry, detail, { untried }) };
  }
  /** Copies waiting for Drive, tried again when their time has come, three at most at once. */
  let resending;
  /** The copies whose time has come are tried now, beside whatever else runs. */
  const nudge = () => {
    resending ??= resend().catch((error) => say(`[WARN] supercomputer, copies waiting for Drive: ${short(error.message, 160)}`)).finally(() => { resending = undefined; });
    return resending;
  };
  const due = () => [...transfers.values()].filter((one) => one.state === 'waiting' && Date.parse(one.retry_at) <= Date.now());
  async function resend() {
    if (stopped || due().length === 0) return;
    // Looked at with a few bytes first: a refusal of many GB tells nothing more. Only a clear yes starts them;
    // where a copy was refused and the few bytes pass ('small'), one copy goes ahead and the others wait for it.
    const seen = await probeCap().catch(() => 'unknown');
    if (seen !== 'ok' && seen !== 'small') {
      for (const entry of due()) entry.retry_at = new Date(Date.now() + resendMs()).toISOString();
      saveTransfers();
      return;
    }
    let ahead = seen === 'small' && [...transfers.values()].some((one) => one.state === 'running' && one.direction === 'to_drive') ? 1 : 0;
    const remote = await driveRemote().then((one) => one.remote, () => undefined);
    // Asked again after the probe: one may have been given up meanwhile.
    for (const entry of due()) {
      if (stopped || [...transfers.values()].filter((one) => one.state === 'running').length >= 3) return;
      if (entry.from_b2 === undefined && !places().includes(entry.cluster)) continue;
      // Parked files go to the Drive they were written for, or wait.
      if (entry.parked?.remote !== undefined && entry.parked.remote !== remote) {
        Object.assign(entry, { retry_at: new Date(Date.now() + resendMs()).toISOString(), error: `they were written for Drive ${entry.parked.remote}, and Drive in the settings is now ${remote ?? 'not set up'}` });
        saveTransfers();
        continue;
      }
      if (seen === 'small' && ahead >= 1) {
        entry.retry_at = new Date(Date.now() + resendMs()).toISOString();
        saveTransfers();
        continue;
      }
      ahead += 1;
      Object.assign(entry, { state: 'running', progress: '', served: uploadRelay.on() });
      // Why it waited is over: a copy under way does not show it.
      delete entry.error;
      delete entry.retry_at;
      followTransfer(entry);
    }
  }
  /**
   * Parked files once on Drive: Drive's sha256 of each, against the one taken where they were
   * made. 'ok', 'wrong' (some are not as made), or 'unchecked' when Drive could not be asked.
   */
  async function checkParked(entry) {
    const list = join(dir, 'parked', `${entry.parked.id}.sha256`);
    if (!existsSync(list)) {
      entry.parked.checked = 'not checked: the list of their sha256 is missing here';
      return 'wrong';
    }
    const wanted = readFileSync(list, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(66), line.slice(0, 64)]);
    try {
      const { tool, remote } = await driveRemote();
      const files = join(dir, 'parked', `${entry.parked.id}.files`);
      writeFileSync(files, `${wanted.map(([path]) => path).join('\n')}\n`);
      const done = await runProgram(tool.exe, ['hashsum', 'sha256', `${remote}:${entry.drive}`, '--config', tool.conf, '--files-from', files, '--no-traverse'], { env: { ...env, ...proxied() }, timeoutMs: 20 * 60_000 });
      const seen = new Map(done.stdout.split('\n').flatMap((line) => { const one = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim()); return one ? [[one[2], one[1]]] : []; }));
      const wrong = wanted.filter(([path, sha]) => seen.get(path) !== sha).map(([path]) => path);
      if (wrong.length === 0) {
        entry.parked.checked = `all ${wanted.length} files on Drive, sha256 as made`;
        return 'ok';
      }
      // Drive did not answer for all of them: asked again later, the copy with it.
      if (done.code !== 0 && wrong.every((path) => !seen.has(path))) {
        entry.parked.checked = `not checked yet: Drive did not answer (${short(done.stderr, 160)})`;
        return 'unchecked';
      }
      entry.parked.checked = `${wrong.length} of ${wanted.length} not on Drive as made: ${wrong.slice(0, 3).join(', ')}`;
      return 'wrong';
    } catch (error) {
      entry.parked.checked = `not checked yet: ${short(error.message, 160)}`;
      return 'unchecked';
    }
  }
  /** Results sent later: checked as results of a run are (compute_exec gives this). */
  let afterResend;
  /**
   * Files that another machine (a Thunder instance) could not send to Drive, put on the
   * supercomputer by the operator's server and sent on to Drive from there, now or once Drive takes
   * them again. `list` gives them, with their sha256, under `root` there. Runs on after it returns;
   * `settled` hears how it ended: 'checked' (on the supercomputer, as made) or 'failed'.
   */
  async function parkFrom({ place: given = 'pi', name, machine, root, list, owner, by, settled = () => {} }) {
    const asked = String(given).replace(/^hpc:/, '');
    const place = asked.includes('@') ? asked : places(asked)[0] ?? asked;
    if (!places().includes(place)) throw new Refusal('UNKNOWN_CLUSTER', `no account ${place}`, { places: places() }, 404);
    if (!uploadRelay.on()) throw new Refusal('NOT_SET_UP', 'files are put on the supercomputer through the operator\'s server (Settings, SJTU), which is not set up or is off: nothing goes through this computer', {}, 409);
    if (!relayFits(place)) throw relayUnfit();
    const { remote } = await driveRemote();
    const id = `pk_${randomBytes(4).toString('hex')}`;
    const at = `${await homeOf(place)}/${FOLDER}/parked/${String(name).replace(/[^\w.-]+/g, '-').slice(0, 40)}-${iso().replace(/[-:]/g, '').slice(0, 15)}`;
    // Written down before anything moves: where from, where to.
    noteHeld(id, { kind: 'parked', state: 'parking', source: `files ${name} could not send to Drive`, held_at: `${place}:${at}`, for_drive: 'MyDrive, each file at its own path', by, session_id: owner?.session_id });
    void (async () => {
      const files = await list();
      const mounts = new Set(files.map((one) => one.path.split('/')[0]));
      if (mounts.size > 1) throw new Error('the files come from more than one mount of Drive');
      if (files.length > 0 && !mounts.has(remote)) throw new Error(`the files were written for Drive ${[...mounts][0]}, and Drive in the settings is ${remote}`);
      if (files.length === 0) {
        noteHeld(id, { state: 'sent', note: 'nothing to park: every file there reached Drive' });
        settled('checked');
        return tell(owner, `${name}: nothing to park, every file there reached Drive`, `${id}-none`);
      }
      // Its folders made first, on the data node: the copy then only writes files.
      const folders = [...new Set(files.map((one) => one.path.split('/').slice(0, -1).join('/')))].map((one) => q(`${at}/files/${one}`));
      const made = await sh(place, `mkdir -p ${folders.join(' ')} && echo MADE`, { data: 'only', timeoutMs: 10 * 60_000, retry: true });
      if (!/MADE/.test(made.stdout)) throw new Error(`its folders could not be made on ${place}: ${short(made.stderr, 200)}`);
      const moved = await uploadRelay.park({ place, machine, root, list: files.map((one) => one.path), to: `${at}/files` });
      if (moved.code !== 0) throw new Error(moved.detail || 'the copy failed');
      // Checked where they now are, on the data node: the login node is for light work only.
      const sums = files.map((one) => `${one.sha256}  ${one.path}`).join('\n');
      const checked = await sh(place, `cd ${q(`${at}/files`)} && cat > ../MANIFEST.sha256 <<'AGORA_SUMS'\n${sums}\nAGORA_SUMS\nnice -n 19 ionice -c3 sha256sum -c --quiet ../MANIFEST.sha256 && echo PARK_OK`, { data: 'only', timeoutMs: 4 * 3600_000 });
      if (!/PARK_OK/.test(checked.stdout)) throw new Error(`on ${place} the files are not as they were made: ${short(`${checked.stdout} ${checked.stderr}`, 200)}`);
      mkdirSync(join(dir, 'parked'), { recursive: true });
      // Kept here as Drive will have them: below the folder of the mount.
      writeFileSync(join(dir, 'parked', `${id}.sha256`), `${files.map((one) => `${one.sha256}  ${one.path.split('/').slice(1).join('/')}`).join('\n')}\n`);
      const bytes = files.reduce((sum, one) => sum + one.size, 0);
      const gb = Math.round(bytes / 1e7) / 100;
      const size = bytes >= 1e9 ? `${gb} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
      // Each in its place on Drive, under the folder named first in its path (the mount it was written to).
      const { entry } = queueResend({ cluster: place, there: `${at}/files/${remote}`, drive: '', owner, by, detail: 'waiting for its first try', parked: { id, from: name, files: files.length, gb, dir: at, remote } });
      entry.retry_at = iso();
      saveTransfers();
      // The record of the parking goes on as the copy's.
      const record = kept.findIndex((one) => one.id === id);
      if (record >= 0) kept.splice(record, 1);
      noteHeld(entry.id, { parked_as: id, source: `files ${name} could not send to Drive (${files.length} files, ${size})` });
      settled('checked');
      void nudge();
      await tell(owner, `${name}: ${files.length} files (${size}) that Drive did not take are now on ${place} at ${at}, sha256 checked there. AGORA sends them to Drive (copy ${entry.id}) as soon as Drive takes uploads again. Nothing of them is lost if ${name} is stopped now.`, `${id}-parked`);
    })().catch((error) => {
      noteHeld(id, { state: 'failed', error: short(error.message, 240) });
      settled('failed');
      return tell(owner, `${name}: parking on ${place} failed; the files are still only on ${name}, keep it running: ${short(error.message, 300)}`, `${id}-failed`);
    });
    return { parking: id, to: `${place}:${at}` };
  }
  function startTransfer({ cluster, direction, there, drive, owner, by, bucketPath, file = false }) {
    if (direction === 'to_drive' && capHolds()) {
      const same = [...transfers.values()].find((one) => one.state === 'waiting' && one.direction === 'to_drive' && one.cluster === cluster && one.there === there && one.drive === drive);
      return same ?? queueResend({ cluster, there, drive, owner, by, detail: notTried(), untried: true }).entry;
    }
    // What a copy loads is its platform's data node, and for Drive the one relay server: counted by each, so that a long
    // copy on one platform does not hold up the short ones on the other.
    const running = [...transfers.values()].filter((one) => one.state === 'running');
    const platform = (place) => String(place).split('@')[0];
    if (running.filter((one) => platform(one.cluster) === platform(cluster)).length >= 4) throw new Refusal('BUSY', `four copies are running on ${platform(cluster)} already: wait for one to end (hpc_call drive status)`, {}, 409);
    if (bucketPath === undefined && running.filter((one) => one.b2 === undefined).length >= 3) throw new Refusal('BUSY', 'three copies to or from Drive are running already: wait for one to end (hpc_call drive status)', {}, 409);
    const id = `cp_${randomBytes(4).toString('hex')}`;
    const entry = { id, cluster, direction, there, ...(bucketPath !== undefined ? { b2: bucketPath, served: true, ...(file ? { file } : {}) } : { drive }), by, state: 'running', started_at: iso(), progress: '', ...(direction === 'to_drive' ? { served: uploadRelay.on() } : {}) };
    hide(entry, 'owner', owner);
    transfers.set(id, entry);
    for (const old of [...transfers.values()].filter((one) => !['running', 'waiting'].includes(one.state) && !one.stopping).slice(0, -10)) transfers.delete(old.id);
    followTransfer(entry);
    return entry;
  }

  const driveHome = (home) => ({ bin: `${home}/${FOLDER}/bin`, at: `${home}/${FOLDER}/drive`, conf: `${home}/${FOLDER}/.rclone/${SECRET}`, work: `${home}/${FOLDER}/.rclone` });
  const driveScript = () => readFileSync(DRIVE_SCRIPT, 'utf8').replaceAll('\r', '');
  // The platform's own proxies, its documented one first.
  const proxiesOf = (cluster) => [...new Set([site(cluster).proxy, ...Object.values(CLUSTERS).map((one) => one.proxy)])].join(' ');
  // ACM_HPC_B2_URL is for tests: what stands for B2's address there.
  const netEnv = (cluster) => `AGORA_PROXY=${q(proxiesOf(cluster))}${config.drive_opened ? ' AGORA_OPENED=1' : ''}${env.ACM_HPC_B2_URL ? ` AGORA_B2_URL=${q(env.ACM_HPC_B2_URL)} AGORA_B2_ANY_ISSUER=1` : ''}`;
  const runDrive = (cluster, args, { before = ':', timeoutMs = 120_000, retry = false, bin = '', data = true } = {}) => sh(cluster, `${before}\n${netEnv(cluster)} PATH=${q(bin)}:$PATH bash -s ${args} <<'AGORA_DRIVE'\n${driveScript()}\nAGORA_DRIVE\n`, { data, timeoutMs, retry });
  const unreached = (how) => how === 'none' || how === 'intercepted';
  const noWay = (how) => (how === 'intercepted' ? LOGIN_TEXT.intercepted : LOGIN_TEXT.no_net);
  /** How the cluster gets to Google: direct, proxy, intercepted (the platform reads along) or none. Remembered a day, a failure ten minutes. */
  async function reach(cluster, fresh = false) {
    const known = of(cluster).reach;
    if (!fresh && known && Date.now() - Date.parse(known.at) < (unreached(known.state) ? 600_000 : 86400_000)) return known.state;
    // On the login node, where a connection is open already: each further login is a notice to the user.
    const { stdout } = await runDrive(cluster, 'reach', { retry: true, data: false });
    const state_ = /DRIVE_NET=(DIRECT|PROXY|OPENED|NONE|INTERCEPTED)/.exec(stdout)?.[1]?.toLowerCase() ?? 'none';
    of(cluster).reach = { state: state_, at: iso() };
    saveState();
    return state_;
  }
  const refusedThere = (text) => /403 with body: *</.test(String(text));
  /** Whether all files can be uploaded there, or only text. Only a proxy that reads along tells them apart. */
  async function uploadsOf(cluster, fresh = false) {
    if (await reach(cluster) !== 'opened') return 'all';
    const known = of(cluster).uploads;
    if (!fresh && known && Date.now() - Date.parse(known.at) < (known.state === 'unknown' ? 600_000 : 86400_000)) return known.state;
    of(cluster).uploads = { state: await probeUploads(cluster, 'only'), at: iso() };
    saveState();
    return of(cluster).uploads.state;
  }
  /** A file of 3 MB, not text, sent to Drive and taken away again: from the data node, or (data false) the login node. */
  async function probeUploads(cluster, data, sizes = [], chunks = []) {
    const given = await clusterDrive(cluster);
    const conf = `${given.paths.work}/up-${randomBytes(4).toString('hex')}.agora-secret`;
    const { stdout } = await runDrive(cluster, `uploads ${q(conf)} ${q(given.remote)}`, { before: `${placeRemote(given, conf)}\nexport AGORA_SIZES=${q(sizes.join(' '))} AGORA_CHUNKS=${q(chunks.join(' '))}`, bin: given.paths.bin, data });
    const state_ = /UPLOADS=(ALL|TEXT)/.exec(stdout)?.[1]?.toLowerCase() ?? 'unknown';
    if (sizes.length === 0) return state_;
    return { state: state_, sizes: Object.fromEntries([...stdout.matchAll(/^(SIZE|CHUNK)_(\w+)=(.*)$/gm)].map(([, kind, size, said]) => [kind === 'CHUNK' ? `3000000 in ${size} pieces` : size, short(said.trim(), 200)])) };
  }
  let minted;
  /**
   * An access token of an hour, made here from the Drive access AGORA has: what the cluster gets
   * when the platform's proxy reads along. The lasting token stays on this computer.
   */
  async function hourToken(tool, remote, found) {
    // Another Drive account at the console: another one to ask for.
    const of_ = createHash('sha256').update(found.join('\n')).digest('hex');
    if (minted?.of === of_ && minted.expires - Date.now() > 40 * 60_000) return minted;
    const part = join(dir, `hour-${randomBytes(6).toString('hex')}.conf`);
    try {
      // Said to be over, so that rclone asks Google for a new one and writes it into this copy.
      const token = JSON.parse(found.find((line) => /^token\s*=/.test(line)).replace(/^token\s*=\s*/, ''));
      writeFileSync(part, `[${remote}]\n${found.filter((line) => !/^token\s*=/.test(line)).join('\n')}\ntoken = ${JSON.stringify({ ...token, expiry: '2020-01-01T00:00:00Z' })}\n`, { mode: 0o600 });
      const done = await runProgram(tool.exe, ['about', `${remote}:`, '--config', part, '--retries', '1'], { env: { ...env, ...proxied() }, timeoutMs: 60_000 });
      const fresh = JSON.parse(remoteLines(readFileSync(part, 'utf8'), remote).find((line) => /^token\s*=/.test(line)).replace(/^token\s*=\s*/, ''));
      if (!(Date.parse(fresh.expiry) > Date.now())) throw new Refusal('DRIVE_FAILED', `Google gave no new access: ${short(done.stderr, 160)}`, {}, 502);
      minted = { text: JSON.stringify({ access_token: fresh.access_token, token_type: 'Bearer', expiry: fresh.expiry }), expires: Date.parse(fresh.expiry), of: of_ };
      return minted;
    } finally {
      rmSync(part, { force: true });
    }
  }
  /** What of the remote goes to the cluster: all of it, or with `lent` nothing that lasts longer than an hour. */
  async function remoteFor(tool, remote, found, lent) {
    if (!lent) return { lines: found, expires: null };
    if (!found.some((line) => /^token\s*=/.test(line))) {
      if (found.some((line) => /^\w*(secret|credential|service_account|pass|key)\w*\s*=\s*\S/.test(line))) throw new Refusal('DRIVE_UNREACHABLE', 'this Drive access has no short-lived token: it is not sent through a proxy that reads along', {}, 409);
      return { lines: found, expires: null };
    }
    const { text, expires } = await hourToken(tool, remote, found);
    return { lines: [...found.filter((line) => !/^(token|client_secret|service_account\w*)\s*=/.test(line)), `token = ${text}`], expires };
  }
  /** rclone there (the cluster's, fetched there, or sent from here once) and the Drive remote AGORA has. */
  async function clusterDrive(cluster) {
    const lent = await reach(cluster) === 'opened';
    const { tool, remote, found } = await driveRemote();
    const paths = driveHome(await homeOf(cluster));
    if (!/RCLONE=\//.test((await runDrive(cluster, `install ${q(paths.bin)}`, { timeoutMs: 8 * 60_000 })).stdout)) await sendRclone(cluster, paths.bin);
    const { lines, expires } = await remoteFor(tool, remote, found, lent);
    if (expires !== null) {
      // When it runs out is written down by `renewLent`, once the renewed file is in its place.
      of(cluster).lent = { expires: 0, ...of(cluster).lent, at: iso() };
      saveState();
    }
    return { remote: 'gdrive:', conf: `[gdrive]\n${lines.join('\n')}\n`, paths, live: expires === null ? undefined : `${paths.work}/live.agora-secret`, expires };
  }
  /**
   * Puts the remote where a program there reads it. One that lasts an hour is a link to the one
   * file that is renewed (`renewLent`): rclone reads it again when its access runs out.
   */
  const placeLive = (conf, live) => {
    const part = `${live}.${randomBytes(4).toString('hex')}`;
    return `${placeConf(conf, part)} && mv -f ${q(part)} ${q(live)}`;
  };
  const placeRemote = ({ conf, live }, path) => (live === undefined ? placeConf(conf, path)
    : `${placeLive(conf, live)} && mkdir -p ${q(dirname(path).replaceAll('\\', '/'))} && rm -f ${q(path)} && ln -s ${q(live)} ${q(path)}`);
  /**
   * The key lent for a copy goes back when the copy ends: the one this run lent, and any that a service
   * since restarted had lent for the same copy (found by what it was lent for).
   */
  async function backAll(lent, purpose, id) {
    for (const key of new Set([...(lent ? [lent.id] : []), ...(b2.lentFor?.(purpose) ?? [])])) {
      await b2.giveBack(key).catch((error) => say(`[WARN] B2: the key lent for ${id} could not be taken back: ${short(error.message, 120)}`));
    }
  }
  /**
   * What a folder holds, as one figure: the SHA-256 of the sorted list of its files with their sizes and times of change
   * (a file written again has a new time, though its size be the same; contents are not read: that would cost hours).
   * Written down when results are kept, and asked again when they are sent: the copy is then known
   * to be of the files that were kept, not only of as many.
   */
  const MANIFEST = `M=$(set -o pipefail; find . -type f ! -name '*.agora-secret' -printf '%s %T@ %P\\n' | LC_ALL=C sort | sha256sum | cut -c1-64) && echo "MANIFEST $M"`;
  async function manifestOf(cluster, dir) {
    const said = await sh(cluster, `cd ${q(dir)} 2>/dev/null && ${MANIFEST}`, { data: true, retry: true, timeoutMs: 10 * 60_000 }).catch(() => ({ stdout: '' }));
    return /MANIFEST ([0-9a-f]{64})/.exec(said.stdout)?.[1];
  }
  /** How many files a folder holds now (as they were counted when it was kept). */
  async function countOf(cluster, dir) {
    const said = await sh(cluster, `cd ${q(dir)} 2>/dev/null && echo "FILES $(find . -type f | wc -l)"`, { data: true, retry: true, timeoutMs: 10 * 60_000 }).catch(() => ({ stdout: '' }));
    const count = /FILES (\d+)/.exec(said.stdout)?.[1];
    return count === undefined ? undefined : Number(count);
  }
  /** What still needs the access lent to a place. */
  const resultCopies = new Set();
  /**
   * A folder of the supercomputer to Backblaze B2 at `path` (as below MyDrive): straight from the
   * data node where that reaches B2, else through the operator's server; either way with a key
   * lent for this copy and taken back after it. Each file is then
   * checked: its SHA-1 made on the data node against the one B2 keeps (large files, which B2 keeps
   * without one when they come as a stream, by size). Resolves with { code, detail, through, check }.
   */
  async function storeTo(cluster, there, path, { id, by, on, adopt, wanted }) {
    if (b2 === undefined || !b2.set()) throw new Refusal('B2_NOT_SET_UP', 'Backblaze B2 is not set up: the operator enters its key at the console (Settings, Cloud storage)', {}, 409);
    const at = storePath(path);
    let lent;
    const started = Date.now();
    try {
      // The server is for what must get to Google: the bucket is reached from the data node itself.
      const own = (await b2Reach(cluster)) ? await b2There(cluster, 'to_b2', there, at, { id, by, on, wanted }) : { unreached: true };
      if (own.unreached) b2Served(cluster);
      const done = own.unreached ? await uploadRelay.store({ id, place: cluster, there, to: `${b2.bucket()}/${at}`, on, adopt, wanted, lend: async () => {
        lent = await b2.lend({ purpose: `hpc-${id}`, by, hours: 24, prefix: at, name: 'B2STORE', renew: true, owner: 'hpc' });
        return lent.lines;
      } }) : own;
      if (done.goes_on) return done;
      if (done.code !== 0) {
        b2.noteUpload({ source: `${cluster}:${there}`, path: at, by, run: id, state: 'failed', error: short(done.detail, 200) });
        return done;
      }
      const sums = await sh(cluster, sumsScript(there, { gentle: true }), { data: 'only', timeoutMs: 4 * 3600_000 });
      const check = await b2.verify(at, parseSums(sums.stdout));
      b2.noteUpload({ source: `${cluster}:${there}`, path: at, by, run: id, files: check.files, bytes: check.bytes, through: done.through, seconds: Math.round((Date.now() - started) / 1000), state: check.verified ? 'verified' : 'not verified' });
      return { ...done, check };
    } finally {
      await backAll(lent, `hpc-${id}`, id);
    }
  }
  /** The other way to the bucket, for a data node that does not reach it: the operator's server. Throws what is missing. */
  function b2Served(cluster) {
    if (!uploadRelay.on()) throw new Refusal('NOT_SET_UP', 'the data node does not reach B2, and the other way, the operator\'s server (Settings, SJTU), is not set up or is off: nothing goes through this computer', {}, 409);
    if (!relayFits(cluster)) throw relayUnfit();
  }
  /** How a copy between the supercomputer and the bucket would go now: 'direct' or 'server'; throws what is missing. */
  async function b2Way(cluster) {
    if (b2 === undefined || !b2.set()) throw new Refusal('B2_NOT_SET_UP', 'Backblaze B2 is not set up: the operator enters its key at the console (Settings, Cloud storage)', {}, 409);
    if (await b2Reach(cluster)) return 'direct';
    b2Served(cluster);
    return 'server';
  }
  /**
   * What the bucket holds at `path`, to the folder `there` of the supercomputer: data a job
   * there works on. Straight to the data node where that reaches B2, else through the operator's
   * server as a stream; with a key lent for this copy that may only read that folder, taken back
   * after it. Resolves with { code, detail, through }.
   */
  async function bringFrom(cluster, path, there, { id, by, on, adopt, wanted, file = false }) {
    const way = await b2Way(cluster);
    const at = storePath(path);
    let lent;
    /** A copy that found nothing ends without an error: what is there says whether it was one. */
    const arrived = async (done) => {
      if (done.code !== 0 || done.goes_on) return done;
      const seen = await sh(cluster, `P=${q(there)}; if ${file ? '[ -f "$P" ]' : '[ -d "$P" ] && [ -n "$(find "$P" -type f -print -quit)" ]'}; then echo ARRIVED=YES; else echo ARRIVED=NO; fi`, { data: true, retry: true });
      return /ARRIVED=NO/.test(seen.stdout) ? { ...done, code: 1, detail: `nothing came: B2 gave no file of ${at}` } : done;
    };
    try {
      if (way === 'direct') {
        const own = await b2There(cluster, 'from_b2', there, at, { id, by, on, wanted, file });
        if (!own.unreached) return await arrived(own);
        b2Served(cluster);
      }
      return await arrived(await uploadRelay.bring({ id, place: cluster, there, to: `${b2.bucket()}/${at}`, on, adopt, wanted, lend: async () => {
        lent = await b2.lend({ purpose: `hpc-in-${id}`, by, hours: 24, prefix: at, name: 'B2STORE', readOnly: true, renew: true, owner: 'hpc', ...(file ? { file } : {}) });
        return lent.lines;
      } }));
    } finally {
      await backAll(lent, `hpc-in-${id}`, id);
    }
  }
  const lentUsers = (place) => [...transfers.values(), ...resultCopies].some((one) => one.cluster === place && one.state === 'running') || Object.keys(of(place).node_mounts ?? {}).length > 0
    || Object.values(ledger).some((job) => job.cluster === place && job.drive_lent && !job.ended_at);
  /** Mounts of a place are changed one after the other: each writes down what it did. */
  const mountTurns = new Map();
  function inTurn(place, work) {
    const mine = (mountTurns.get(place) ?? Promise.resolve()).then(work);
    mountTurns.set(place, mine.catch(() => undefined));
    return mine;
  }
  const lentFile = async (place) => `${driveHome(await homeOf(place)).work}/live.agora-secret`;
  /**
   * The operator switched the way off: copies over it stop, its mounts are taken away once what
   * was written is in Drive, then the access goes. Tried again by the timer until it is done; it
   * is not renewed, so it ends within the hour in any case. The mounts come back with the switch.
   */
  async function takeBack() {
    for (const place of places().filter((one) => of(one).lent !== undefined && of(one).login.state === 'ok')) {
      for (const one of transfers.values()) if (one.cluster === place && one.state === 'running' && one.child === undefined) haltTransfer(one);
      await inTurn(place, async () => {
        const { lent } = of(place);
        if (config.drive_opened || lent === undefined) return;
        const waits = [];
        for (const at of Object.keys(of(place).node_mounts ?? {})) {
          const spot = await mountSpot(place, { at }, true);
          const { code, stdout } = await runDrive(place, `unmount ${[spot.at, spot.conf, spot.work].map(q).join(' ')}`, { bin: spot.bin, timeoutMs: 35 * 60_000, data: 'only' });
          if (code !== 0 && code !== 48) waits.push(`${at}: ${short(stdout, 80)}`);
        }
        if (waits.length > 0 && Date.now() - Date.parse(lent.at) < 3600_000) throw new Error(`still in use: ${waits.join('; ')}`);
        const gone = await sh(place, `rm -f ${q(await lentFile(place))}`, { retry: true });
        if (gone.code !== 0) throw new Error(short(gone.stderr, 120));
        delete of(place).lent;
        saveState();
      }).catch((error) => say(`[WARN] supercomputer ${place}: the Drive access lent there is not taken back yet: ${short(error.message, 160)}`));
    }
  }
  async function renewLent() {
    // A job of several parts kept its access file for all of them until the last one ended.
    for (const job of Object.values(ledger).filter((one) => one.drive_conf && one.ended_at && places().includes(one.cluster) && !costly(one.cluster))) {
      if ((await sh(job.cluster, `rm -f ${q(job.drive_conf)}`, { retry: true })).code !== 0) continue;
      delete job.drive_conf;
      saveJobs();
    }
    if (!config.drive_opened) return takeBack();
    for (const place of places()) {
      const { lent } = of(place);
      if (lent === undefined) continue;
      if (lentUsers(place)) {
        if (lent.expires - Date.now() > 20 * 60_000) continue;
        // A renewal may need a login: two that failed are enough until a connection is open again.
        const tries = renewals.get(place) ?? { failed: 0, at: 0 };
        if (Date.now() - tries.at < Math.min(tries.failed, 5) * 120_000 || (tries.failed >= 2 && costly(place))) continue;
        try {
          const { conf, live, expires } = await clusterDrive(place);
          if (live !== undefined) {
            const put = await sh(place, placeLive(conf, live), { retry: true });
            if (put.code !== 0) throw new Error(short(put.stderr, 120));
            of(place).lent = { ...of(place).lent, expires };
            saveState();
          }
          renewals.delete(place);
        } catch (error) {
          renewals.set(place, { failed: tries.failed + 1, at: Date.now() });
          say(`[WARN] supercomputer ${place}: the Drive access there was not renewed: ${short(error.message, 160)}`);
        }
      } else if (Date.now() - Date.parse(lent.at) > 10 * 60_000 && !costly(place)) {
        if ((await sh(place, `rm -f ${q(await lentFile(place))}`, { retry: true })).code !== 0) continue;
        delete of(place).lent;
        saveState();
      }
    }
  }
  const renewals = new Map();
  /** rclone for Linux, fetched by this computer and checked, for a cluster that cannot fetch it. */
  async function sendRclone(cluster, bin) {
    const version = 'v1.76.1';
    const name = `rclone-${version}-linux-amd64`;
    const zip = join(dir, 'bin', `${name}.zip`);
    if (!existsSync(zip)) {
      mkdirSync(dirname(zip), { recursive: true });
      const from = `https://downloads.rclone.org/${version}`;
      const get = (file, to) => runProgram('curl', ['-fsSL', '--max-time', '600', '-o', to, `${from}/${file}`], { env: { ...env, ...proxied() }, timeoutMs: 620_000 });
      const sums = join(dir, 'bin', 'SHA256SUMS');
      const got = [await get(`${name}.zip`, `${zip}.part`), await get('SHA256SUMS', sums)];
      const wanted = existsSync(sums) ? readFileSync(sums, 'utf8').split('\n').find((line) => line.trim().endsWith(` ${name}.zip`))?.slice(0, 64) : undefined;
      const digest = got.every((one) => one.code === 0) ? createHash('sha256').update(readFileSync(`${zip}.part`)).digest('hex') : '';
      if (wanted === undefined || digest !== wanted) throw new Refusal('DRIVE_NO_RCLONE', 'rclone is not on the cluster and could not be fetched, there or here', {}, 502);
      renameSync(`${zip}.part`, zip);
    }
    const whole = readFileSync(zip);
    const there = `${bin}/${name}.zip`;
    const step = 8 * 1024 * 1024;
    for (let at = 0; at < whole.length; at += step) {
      const sent = await sh(cluster, `mkdir -p ${q(bin)} && base64 -d <<'AGORA_ZIP' | dd of=${q(there)} bs=1M seek=${at / 1048576} conv=notrunc iflag=fullblock status=none\n${whole.subarray(at, at + step).toString('base64')}\nAGORA_ZIP\n`, { data: true, timeoutMs: 20 * 60_000, retry: true });
      if (sent.code !== 0) throw new Refusal('DRIVE_NO_RCLONE', `rclone could not be sent: ${short(sent.stderr, 160)}`, {}, 502);
    }
    const done = await sh(cluster, `cd ${q(bin)} && echo ${q(`${createHash('sha256').update(whole).digest('hex')}  ${name}.zip`)} | sha256sum -c --quiet - && python3 - ${q(`${name}.zip`)} ${q(`${name}/rclone`)} <<'AGORA_PY' && chmod 755 rclone\nimport sys, zipfile\nopen('rclone', 'wb').write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))\nAGORA_PY\nE=$?; rm -f ${q(there)}; exit $E\n`, { data: true });
    if (done.code !== 0) throw new Refusal('DRIVE_NO_RCLONE', `rclone could not be unpacked there: ${short(done.stderr, 160)}`, {}, 502);
  }
  const placeConf = (conf, path) => `mkdir -p ${q(dirname(path).replaceAll('\\', '/'))} && (umask 077; rm -f ${q(path)}; printf '%s' ${q(b64(conf))} | base64 -d > ${q(path)})`;
  /**
   * Where a mount goes and what it shows: any folder of Drive, at any empty folder of the account
   * (a session's under ~/agora), and only to read if asked.
   */
  async function mountSpot(cluster, args, operator) {
    const home = await homeOf(cluster);
    const paths = driveHome(home);
    const asked = String(args.at ?? '').replace(/\/+$/, '');
    const at = asked === '' ? paths.at : asked.startsWith('/') ? asked : `${home}/${FOLDER}/${asked.replace(/^~\/(agora\/)?/, '')}`;
    const own = `${home}/${FOLDER}`;
    if (/[\0-\x1f\s\\]/.test(at) || at.split('/').some((part) => part === '.' || part === '..') || !at.startsWith(`${operator ? home : own}/`)
      || [own, `${own}/.rclone`, `${own}/bin`, `${own}/work`, `${home}/.ssh`].some((kept) => at === kept || (kept !== own && `${at}/`.startsWith(`${kept}/`)))) throw new Refusal('INVALID_ARGUMENT', `at is a new or empty folder under ${operator ? home : own}, without spaces`);
    const drive = args.drive === undefined || args.drive === '' ? '' : drivePath(args.drive);
    const work = at === paths.at ? paths.work : `${paths.work}/m-${createHash('sha256').update(at).digest('hex').slice(0, 12)}`;
    return { at, drive, read_only: args.read_only === true, as_fits: args.read_only === undefined, named: asked !== '', work, conf: `${work}/${SECRET}`, bin: paths.bin };
  }
  /** `trial`: a mount of the check, which is not kept. `wanted`: asked again when its turn comes. */
  async function driveOnNode(cluster, action, args = {}, operator = true, options = {}) {
    const spot = await mountSpot(cluster, args, operator);
    return action === 'status' ? nodeDrive(cluster, action, spot, operator, options) : inTurn(cluster, () => nodeDrive(cluster, action, spot, operator, options));
  }
  async function nodeDrive(cluster, action, spot, operator, { trial = false, wanted = () => true }) {
    if (!wanted()) return { cluster, mounted: false };
    const run = (before, line) => runDrive(cluster, line, { before, bin: spot.bin, timeoutMs: 35 * 60_000, data: 'only' });
    const kept = of(cluster).node_mounts ?? {};
    let result;
    let textOnly = false;
    if (action === 'mount') {
      const old = kept[spot.at];
      if (!trial && !unreached(await reach(cluster))) textOnly = await uploadsOf(cluster).catch(() => 'unknown') === 'text';
      // What is written would never arrive: so it is to read, unless writing was asked for.
      if (spot.as_fits) spot.read_only = old?.read_only ?? textOnly;
      if (old !== undefined && (old.drive !== spot.drive || old.read_only !== spot.read_only)) throw new Refusal('DRIVE_BUSY', `MyDrive/${old.drive} is mounted at ${spot.at}: unmount it first`, {}, 409);
      if (old === undefined && Object.keys(kept).length >= 8) throw new Refusal('BUSY', 'eight folders are mounted already', {}, 409);
      const how = await reach(cluster);
      if (unreached(how)) throw new Refusal('DRIVE_UNREACHABLE', noWay(how), {}, 409);
      const given = await clusterDrive(cluster);
      result = await run(placeRemote(given, spot.conf), `mount ${[`${given.remote}${spot.drive}`, spot.at, spot.conf, spot.work, ...(spot.read_only ? ['ro'] : [])].map(q).join(' ')}`);
    } else if (action === 'unmount') result = await run(':', `unmount ${[spot.at, spot.conf, spot.work].map(q).join(' ')}`);
    else result = await run(':', `status ${[spot.at, ...Object.keys(kept)].map(q).join(' ')}`);
    if (result.code === 46) throw new Refusal('DRIVE_UNREACHABLE', noWay(/INTERCEPTED/.test(result.stdout) ? 'intercepted' : 'none'), {}, 409);
    if (result.code === 42) throw new Refusal('DRIVE_NO_FUSE', 'users may not mount on that node (no FUSE). drive copy works without it and is just as direct.', {}, 409);
    if (result.code === 47) throw new Refusal('NOT_EMPTY', `${spot.at} holds files: a mount would hide them. Name a new or empty folder (at)`, {}, 409);
    const node = /^NODE=(\S+)$/m.exec(result.stdout)?.[1] ?? site(cluster).data;
    const before = kept[spot.at]?.node;
    if (result.code === 45) throw new Refusal('DRIVE_BUSY', 'uploads to Drive are still under way there', {}, 409);
    if (result.code !== 0 && result.code !== 48) throw new Refusal('DRIVE_FAILED', short(result.stdout || result.stderr, 240), {}, 502);
    const mounted = /DRIVE_MOUNT=FUSE/.test(result.stdout);
    if (action !== 'status' && !trial) {
      // Kept until it is unmounted on purpose: `keepMounts` puts it back when it is gone.
      const { [spot.at]: old, ...others } = of(cluster).node_mounts ?? {};
      of(cluster).node_mounts = action === 'mount' && mounted ? { ...others, [spot.at]: { drive: spot.drive, read_only: spot.read_only, since: old?.since ?? iso(), node, operator } } : others;
      saveState();
    }
    const notes = [
      ...(textOnly && mounted ? [spot.read_only ? 'read only: the platform\'s proxy refuses most uploads of files that are not text (read_only: false to write text)' : LOGIN_TEXT.text_only] : []),
      ...(result.code === 48 ? [`${/unsent=(\d+)/.exec(result.stdout)?.[1] ?? 'some'} files were not yet in Drive and are kept: mount the same folder at the same place again to send them`] : []),
      ...(action === 'unmount' && before !== undefined && before !== node ? [`it was mounted on ${before}, and ${node} answered: there it stays until that node is reached or restarted`] : []),
    ];
    const there = new Set([...result.stdout.matchAll(/^AT=(.+)$/gm)].map(([, at]) => at));
    return {
      cluster, node, mounted: mounted || (action === 'status' && !spot.named && there.size > 0), ...(mounted ? { path: spot.at } : {}), ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
      ...(action === 'status' && Object.keys(kept).length > 0 ? { mounts: Object.entries(kept).map(([at, { drive, read_only }]) => ({ at, drive: `MyDrive/${drive}`, read_only, mounted: there.has(at) })) } : {}),
    };
  }
  /** Puts mounts back that are gone (the node was restarted, another one answers), over an open connection only. */
  async function keepMounts() {
    for (const place of places()) {
      const kept = Object.entries(of(place).node_mounts ?? {});
      if (kept.length === 0 || of(place).login.state !== 'ok' || Date.now() - (keptAt.get(place) ?? 0) < 5 * 60_000) continue;
      // With a password a login is a notice to the user: only over what is open. The mount itself needs no connection.
      if (accountOf(place).via === 'password' && pool.open(`${place}|${site(place).data}`) === 0) continue;
      keptAt.set(place, Date.now());
      if (unreached(await reach(place))) continue;
      const { mounts: seen = [] } = await driveOnNode(place, 'status');
      for (const one of seen.filter(({ mounted }) => !mounted)) {
        const entry = of(place).node_mounts?.[one.at];
        if (entry === undefined) continue;
        const { drive, read_only, operator } = entry;
        await driveOnNode(place, 'mount', { at: one.at, drive, read_only }, operator !== false, { wanted: () => of(place).node_mounts?.[one.at] !== undefined }).catch((error) => say(`[WARN] supercomputer ${place}: ${one.at} could not be mounted again: ${short(error.message, 160)}`));
      }
    }
  }
  const keptAt = new Map();
  let renewing;
  let keeping;

  /**
   * Whether Drive can be mounted there, found by doing so: the way to Google, then FUSE, then a
   * mount on the data node that is taken away again. Nothing secret is sent before the first two hold.
   */
  async function driveCheck(cluster) {
    const told = { at: iso(), way: await reach(cluster, true) };
    const end = (more) => {
      of(cluster).drive_check = { ...told, ...more };
      saveState();
      return of(cluster).drive_check;
    };
    if (unreached(told.way)) return end({ works: false, step: 'way' });
    const probe = await runDrive(cluster, 'probe', { data: 'only', retry: true });
    told.node = /^NODE=(\S+)$/m.exec(probe.stdout)?.[1] ?? site(cluster).data;
    const there = /DRIVE_NET=(DIRECT|PROXY|OPENED|NONE|INTERCEPTED)/.exec(probe.stdout)?.[1]?.toLowerCase() ?? 'none';
    if (unreached(there)) return end({ works: false, step: 'way', way: there });
    if (!/^FUSE=YES$/m.test(probe.stdout)) return end({ works: false, step: 'fuse' });
    const at = `mount-test-${randomBytes(4).toString('hex')}`;
    const spot = { at: `${await homeOf(cluster)}/${FOLDER}/${at}`, read_only: true };
    let told_;
    try {
      const { path } = await driveOnNode(cluster, 'mount', spot, true, { trial: true });
      const seen = await sh(cluster, `set -o pipefail; timeout 60 ls ${q(path)} | wc -l`, { data: 'only' });
      told_ = seen.code === 0 ? { works: true, entries: Number(seen.stdout.trim().split('\n').at(-1)) || 0 } : { works: false, step: 'mount', detail: short(seen.stderr, 200) };
    } catch (error) {
      told_ = { works: false, step: 'mount', detail: short(error.message, 200) };
    }
    // Nothing of the trial stays, however it went.
    try {
      await driveOnNode(cluster, 'unmount', spot, true, { trial: true });
      const { work } = await mountSpot(cluster, spot, true);
      await sh(cluster, `rmdir ${q(spot.at)} 2>/dev/null; rm -rf ${q(work)}`, { data: 'only' });
    } catch (error) {
      told_ = { works: false, step: 'mount', detail: short(`${spot.at} could not be taken away again: ${error.message}`, 200) };
    }
    if (told_.works) told_.uploads = await uploadsOf(cluster, true).catch(() => 'unknown');
    return end(told_);
  }

  async function driveOp(args, who) {
    const cluster = placeOf(args.cluster, args.account);
    const action = String(args.action ?? 'status');
    const operator = who === 'operator';
    if (action === 'copy') {
      if (!['to_drive', 'from_drive', 'to_b2', 'from_b2'].includes(args.direction)) throw new Refusal('INVALID_ARGUMENT', 'direction is to_drive, from_drive, to_b2 or from_b2');
      const down = args.direction.startsWith('from_');
      const home = await homeOf(cluster);
      const asked = String(args.path ?? '');
      // No line breaks or control characters (a shell would read another path), and no "." steps.
      if (/[\u0000-\u001f\u007f]/.test(asked) || Buffer.byteLength(asked) > 600) throw new Refusal('INVALID_ARGUMENT', 'path is at most 600 bytes, without line breaks or control characters');
      const there = (asked.startsWith('/') ? asked : asked.startsWith('~/') ? `${home}/${asked.slice(2)}` : `${home}/${FOLDER}/${asked}`).replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
      if (asked === '' || there.split('/').some((part) => part === '..' || part === '.') || (down && !`${there}/`.startsWith(`${home}/${operator ? '' : `${FOLDER}/`}`))) throw new Refusal('INVALID_ARGUMENT', `path is a folder there${down ? ` under ${home}/${FOLDER}` : ''}`);
      // A session sends no hidden folder away (.ssh, .config, what AGORA keeps for itself): the operator may.
      if (!down && !operator && (`${there}/`.startsWith(`${home}/`) ? there.slice(home.length) : there).split('/').some((part) => part.startsWith('.'))) throw new Refusal('INVALID_ARGUMENT', 'a hidden folder (a name that begins with a dot) is not sent away by a session: the operator does that at the console');
      if (down) {
        // Never onto the whole of the user's folder, and never onto results that are kept here alone.
        if (there === `${home}/${FOLDER}` || there === home) throw new Refusal('INVALID_ARGUMENT', `path is a folder of its own under ${home}/${FOLDER}, not all of it`);
        const within = (a, b) => `${a}/`.startsWith(`${b}/`);
        const alone = kept.find((item) => (item.state === 'kept' || String(item.state).startsWith('given up')) && typeof item.held_at === 'string' && item.held_at.startsWith(`${cluster}:`) && (within(item.held_at.slice(cluster.length + 1), there) || within(there, item.held_at.slice(cluster.length + 1))));
        if (alone !== undefined) throw new Refusal('ONLY_COPY', `${alone.held_at} holds results that are kept there alone (${alone.id}): bring the data to another folder`, { held: alone.id }, 409);
      }
      if (args.direction.endsWith('_b2')) {
        // Between the supercomputer and the bucket: from the data node itself where it reaches B2, with a key for this copy alone.
        const way = await b2Way(cluster);
        const bucketPath = storePath(args.b2 ?? args.drive);
        if (bucketPath === '') throw new Refusal('INVALID_ARGUMENT', 'b2 is a folder in the bucket (as below MyDrive), never all of it');
        // One file goes into the folder that was given, or to the very path where that has its name already.
        const file = down && await oneFile(bucketPath);
        const name = bucketPath.split('/').at(-1);
        const end = !file || there.split('/').at(-1) === name ? there : `${there}/${name}`;
        if (args.yes !== true) return { preview: { cluster, action, direction: args.direction, path: end, b2: `${b2.bucket()}/${bucketPath}`, note: `${way === 'direct' ? 'goes straight between the data node and B2 (the operator\'s server is not used)' : `passes the operator's server ${uploadRelay.host()} as a stream (the data node does not reach B2)`}, with a key lent for this copy alone${down ? ' that may only read; a file that is there already with other content is not changed (the copy then ends with an error)' : '; every file is then checked by SHA-1 (by size and time where B2 keeps none), and what was kept here alone is recorded as sent'}; nothing passes the operator's computer` } };
        const entry = startTransfer({ cluster, direction: args.direction, there: end, bucketPath, file, owner: operator ? undefined : who, by: operator ? 'operator' : who.window ?? who.label });
        remember(`drive copy ${cluster} ${args.direction}`, entry.by);
        return { ...entry, note: 'AGORA writes to you when it ends' };
      }
      const drive = drivePath(args.drive);
      const relayed = args.direction === 'to_drive' && goesByRelay(cluster);
      if (relayed && !relayFits(cluster)) throw relayUnfit();
      const held = args.direction === 'to_drive' && capHolds();
      if (args.yes !== true) return { preview: { cluster, action, direction: args.direction, path: there, drive: `MyDrive/${drive}`, ...(held ? { drive_uploads: `Drive refuses uploads now (750 GB a day): with yes this goes to ${b2?.set() ? 'B2 at the same path now, and to Drive' : 'Drive'} by itself once it takes them again` } : {}), note: relayed ? `passes the operator's server ${uploadRelay.host()} as a stream: nothing is kept there and nothing passes the operator's computer` : 'made by rclone on the data node, straight between the cluster and Google; nothing passes the operator\'s computer' } };
      const entry = startTransfer({ cluster, direction: args.direction, there, drive, owner: operator ? undefined : who, by: operator ? 'operator' : who.window ?? who.label });
      remember(`drive copy ${cluster} ${args.direction}`, entry.by);
      // Drive takes nothing now: the bucket gets it meanwhile, at the same path.
      let store;
      if (held && b2?.set()) {
        const bucketPath = storePath(drive);
        try {
          await b2Way(cluster);
          store = [...transfers.values()].find((one) => one.state === 'running' && one.direction === 'to_b2' && one.cluster === cluster && one.there === there && one.b2 === bucketPath)
            ?? startTransfer({ cluster, direction: 'to_b2', there, bucketPath, owner: operator ? undefined : who, by: entry.by });
        } catch (error) {
          store = { error: short(error.message, 160) };
        }
      }
      if (store !== undefined) return { ...entry, b2_copy: store.id ?? `not begun: ${store.error}`, note: `Drive refuses uploads now (750 GB a day): ${store.id ? `this goes to B2 now (copy ${store.id}, ${b2.bucket()}/${store.b2})` : 'send it to B2 (direction to_b2)'}, and to Drive by itself once it takes uploads again; AGORA writes to you` };
      return { ...entry, note: entry.state === 'waiting' ? 'Drive refuses uploads now (750 GB a day): nothing is sent until it takes them again, then this goes by itself and AGORA writes to you' : 'AGORA writes to you when it ends' };
    }
    if (action === 'stop') {
      const entry = transfers.get(String(args.id));
      if (entry === undefined || (!operator && entry.owner?.session_id !== who.session_id)) throw new Refusal('UNKNOWN_COPY', 'no such copy of yours', {}, 404);
      if (entry.state === 'running') haltTransfer(entry);
      // Given up while it waited for Drive: what was to go stays where it is.
      if (entry.state === 'waiting') {
        Object.assign(entry, { state: 'stopped', ended_at: iso() });
        saveTransfers();
        noteHeld(entry.id, { state: 'given up: stays where it is' });
      }
      return entry;
    }
    if (action === 'status') {
      // Looking is a moment to try again what waits for Drive.
      void nudge();
      const mine = [...transfers.values()].filter((one) => operator || one.owner?.session_id === who.session_id);
      // Those under way first, however many ended since: they are what takes the places.
      const open = (one) => ['running', 'waiting'].includes(one.state);
      const copies = [...mine.filter(open), ...mine.filter((one) => !open(one)).slice(-5)];
      return { ...(await driveOnNode(cluster, 'status', args, operator)), copies, drive_cap: capView(), held: heldView(who, operator) };
    }
    // Whether a file that is not text gets through to Drive from there, tried now.
    if (action === 'uploads') {
      const login = args.host === 'login';
      return { cluster, host: login ? 'login' : 'data', reach: await reach(cluster), ...(await probeUploads(cluster, login ? false : 'only', [100000, 1000000], ['1M', '256k'])) };
    }
    if (!['mount', 'unmount'].includes(action)) throw new Refusal('INVALID_ARGUMENT', 'action is copy, status, stop, mount, unmount or uploads (host login or data)');
    if (args.yes !== true) {
      const spot = await mountSpot(cluster, args, operator);
      return { preview: { cluster, action, node: site(cluster).data, at: spot.at, ...(action === 'mount' ? { drive: `MyDrive/${spot.drive}`, read_only: spot.read_only } : {}), note: 'on the data node, kept until unmounted; a job mounts Drive itself with drive: "mount"' } };
    }
    const result = await driveOnNode(cluster, action, args, operator);
    remember(`drive ${action} ${cluster}`, operator ? 'operator' : who.window ?? who.label);
    return result;
  }

  // The cluster's files as a drive of this computer: the operator's, at the console only.
  const winfsp = () => process.platform !== 'win32' || env.ACM_WINFSP === 'on' || ['C:\\Program Files (x86)\\WinFsp', 'C:\\Program Files\\WinFsp'].some((path) => existsSync(join(path, 'bin')));
  const mountedAt = (point) => {
    if (process.platform === 'win32') return existsSync(`${point}\\`);
    try {
      return readFileSync('/proc/mounts', 'utf8').includes(` ${point} `);
    } catch {
      return false;
    }
  };
  async function mountHere(cluster, action, at) {
    if (action !== 'unmount') ensurePlace(cluster);
    const old = mounts.get(cluster);
    if (action === 'unmount') {
      old?.child.kill();
      mounts.delete(cluster);
      return { cluster, mounted: false };
    }
    if (old !== undefined) return { cluster, mounted: true, at: old.at };
    if (!winfsp()) throw new Refusal('WINFSP_MISSING', 'mounting on Windows needs WinFsp (winfsp.dev), installed once', {}, 409);
    const point = String(at ?? (clusterOf(cluster) === 'pi' ? 'P:' : 'S:'));
    if (process.platform === 'win32' ? !/^[D-Z]:$/.test(point) : !isAbsolute(point)) throw new Refusal('INVALID_ARGUMENT', 'a free drive letter, such as P:');
    if (process.platform === 'win32' && existsSync(`${point}\\`)) throw new Refusal('LETTER_TAKEN', `${point} is in use`, {}, 409);
    const tool = await rclone();
    const sftp = await sftpRemote(cluster);
    const home = await homeOf(cluster);
    // Only files being written are held here, and briefly: large data stays on the cluster.
    const child = spawn(tool.exe, ['mount', `${sftp.remote}${home}`, point, '--vfs-cache-mode', 'writes', '--vfs-cache-max-size', '1G', '--vfs-cache-max-age', '10m', '--cache-dir', join(dir, 'vfs'), '--dir-cache-time', '30s', ...(process.platform === 'win32' ? ['--volname', `AGORA ${cluster}`] : [])], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...env, ...sftp.env } });
    let last = '';
    let gone = false;
    child.stderr.on('data', (chunk) => { last = `${last}${chunk}`.slice(-2000); });
    child.on('error', (error) => { last = error.message; gone = true; });
    child.on('close', () => {
      gone = true;
      sftp.end();
      if (mounts.get(cluster)?.child === child) mounts.delete(cluster);
    });
    for (let attempt = 0; attempt < 60 && !gone; attempt += 1) {
      await new Promise((done) => setTimeout(done, 500));
      if (mountedAt(point)) {
        mounts.set(cluster, { at: point, child, since: iso() });
        remember(`mount ${cluster} at ${point}`, 'operator');
        return { cluster, mounted: true, at: point };
      }
    }
    child.kill();
    throw new Refusal('MOUNT_FAILED', short(last.trim().split('\n').at(-1) || 'rclone did not mount it in time', 240), {}, 502);
  }
  // ---- the tool -------------------------------------------------------------------------------

  // A limit of the operator's is a reason to ask for little after all.
  const bestFor = (place) => {
    const { max_cpus, month_core_hours, month_yuan } = config.platforms[clusterOf(place)].limits;
    return config.prefer_best && [max_cpus, month_core_hours, month_yuan].every((one) => one === null);
  };
  const adviceOn = (plan, use) => (config.prefer_best ? undefined : sizeAdvice(plan, use));
  const brief = (queues, cluster) => Object.entries(CLUSTERS[cluster].queues).map(([name, spec]) => {
    const live = queues?.[name];
    return {
      queue: name, node: `${spec.cores} cores, ${spec.per_core_gb} GB each${spec.gpus ? `, ${spec.gpus} x ${spec.gpu}` : ''}`, max_hours: round(live?.hours ?? spec.hours),
      ...(spec.test_only ? { test_only: true } : {}),
      ...(live ? { idle_cores: live.idle_cpus, ...(live.idle_gpus !== undefined ? { idle_gpus: live.idle_gpus } : {}), ...(live.free !== undefined ? { idle_nodes: live.idle_nodes ?? 0, most_on_one_node: live.free[0]?.[0] ?? 0 } : {}), ...(live.up ? {} : { down: true }) } : {}),
    };
  });
  const usageView = (where) => {
    const now = Date.now();
    const { by_queue: _a, ...day } = usageSince(where, now - 24 * 3600_000, now);
    return { month: usageSince(where, monthStart(now), now), day };
  };
  const jobLine = (job, who) => ({ job: job.key, name: job.name, state: job.state, queue: job.queue, cpus: job.cpus, ...(job.gpus ? { gpus: job.gpus } : {}), mem_gb: job.mem_gb, ...(job.mem_used_gb !== null ? { mem_used_gb: job.mem_used_gb } : {}), hours: job.hours, ...(job.run_id ? { run_id: job.run_id } : {}), ...(job.reason ? { waiting_for: job.reason } : {}), ...(job.session_id === who.session_id ? {} : { by: job.window ?? job.by ?? 'not from AGORA' }) });
  /** The queues as the freshest look of any account shows them. */
  const waitingOf = (cluster) => places(cluster).map((place) => of(place).seen).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at))[0]?.waiting ?? {};
  const queuesOf = (cluster) => places(cluster).map((place) => of(place).seen).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at))[0]?.queues;
  const storageLine = ({ group, user }) => `group ${group.used_gb}${group.limit_gb !== null ? ` of ${group.limit_gb}` : ''} GB${user ? `, this user ${user.used_gb} GB, ${user.files} files` : ''}${group.max_files !== null ? `, group files ${group.files} of ${group.max_files}` : ''}`;
  /** The sizes a job can name, each as it comes out today. */
  function presetList(cluster) {
    const all = presetsFor(cluster, config.presets);
    return Object.entries(all).map(([name, given]) => {
      try {
        const plan = planJob(cluster, given, queuesOf(cluster), { defaultHours: defaultHours(cluster) });
        return { name, own: config.presets[cluster]?.[name] !== undefined, builtin: PRESETS[cluster][name] !== undefined, plan, yuan_per_hour: yuanPerHour(prices(), cluster, plan.queue, planTotals(plan)), waits: roomNow(plan, { [cluster]: queuesOf(cluster) }) !== undefined };
      } catch (error) {
        return { name, own: config.presets[cluster]?.[name] !== undefined, builtin: PRESETS[cluster][name] !== undefined, problem: short(error.message, 160) };
      }
    });
  }
  const presetLine = ({ plan, problem }) => problem ?? `${plan.queue}: ${plan.nodes > 1 ? `${plan.nodes} nodes of ` : ''}${plan.gpus > 0 ? `${plan.gpus} x ${plan.gpu}, ` : ''}${plan.cpus} cores, ${plan.mem_gb} GB, ${plan.hours} h`;
  async function status(args, who) {
    const where = args.cluster === undefined && args.account === undefined ? places() : [placeOf(args.cluster, args.account)];
    if (where.length === 0) placeOf(undefined);
    const looks = await Promise.allSettled(where.map((place) => look(place, args.fresh === true ? { maxAgeMs: 0, all: true } : { maxAgeMs: 2 * 60_000 })));
    const clusters = [...new Set(where.map(clusterOf))];
    const list = jobsNow(where);
    // Whether Drive takes uploads: looked at again when asked fresh, or when last seen long ago.
    // Looked at beside it: the status says what was last seen, and the next one what this look saw.
    if (args.fresh === true || !(Date.now() - Date.parse(driveCap.checked_at ?? 0) < 3600_000)) void probeCap().catch(() => undefined);
    const keptHere = heldView(who, who.operator === true);
    return {
      drive_cap: capView(),
      ...(keptHere.items.length > 0 ? { held: keptHere } : {}),
      platforms: Object.fromEntries(clusters.map((cluster) => {
        const { month } = usageView(places(cluster));
        return [cluster, {
          accounts: where.filter((place) => clusterOf(place) === cluster).map((place) => {
            const seen = of(place).seen;
            const failed = looks[where.indexOf(place)];
            return { target: `hpc:${place}`, ...(places(cluster).length > 1 && placeOf(cluster) === place ? { default: true } : {}), ...(loginSpent(place) > 0 ? { login_cpu: `${loginSpent(place)} of ${loginBudget()} s in 10 min` } : {}), ...(failed.status === 'rejected' ? { problem: short(failed.reason.message, 240) } : {}), ...(seen ? { read_at: seen.at, home: `${seen.home}/${FOLDER}`, ...(seen.quota?.group ? { storage: storageLine(seen.quota) } : seen.storage_gb !== undefined ? { storage_gb: seen.storage_gb } : {}), ...(seen.assoc?.arrears ? { arrears: 'the platform has taken the compute nodes away, which means unpaid bills: no job will start; tell the operator' } : {}) } : {}), ...(of(place).reach ? { google_drive: of(place).reach.state } : {}) };
          }),
          queues: brief(queuesOf(cluster), cluster),
          presets: Object.fromEntries(presetList(cluster).map((one) => [one.name, presetLine(one)])),
          limits: config.platforms[cluster].limits,
          room: room(cluster),
          month: { core_hours: month.core_hours, gpu_hours: month.gpu_hours, yuan: month.yuan, ...(month.unpriced.length > 0 ? { unpriced: month.unpriced } : {}) },
        }];
      })),
      yours: list.filter((job) => job.session_id === who.session_id).slice(0, 20).map((job) => jobLine(job, who)),
      others: list.filter((job) => job.session_id !== who.session_id).length,
      note: `compute_exec job hands work in (preset, or queue, cpus, gpus, mem_gb, hours, per node). ${openEnded('pi') || openEnded('siyuan') ? 'hours is only how long you expect it to take: AGORA asks for all the time the queue gives (7 days for CPU, 3 for GPU, 2 on huge and 192c6t), the job ends when its command does, and you stop one that hangs. ' : ''}${config.prefer_best ? 'Cost is no criterion: ask for strong machines, whole nodes and several cards where the program can use them. Without queue, AGORA takes the strongest queue with room on a node now (huge and 192c6t too), and target hpc:any the platform as well: pi first, siyuan when pi has no room now (name siyuan only when what the job reads is there); the preview says whether it starts now. GPU queues take GPU jobs only' : 'Ask for what it needs, it is billed'}. Anything else the platform offers (module avail, conda, sacct, scontrol show) is a command: compute_exec exec.`,
    };
  }
  /** Every job of the accounts, now and back to some days ago. */
  async function jobsOp(args, who) {
    const where = args.cluster === undefined && args.account === undefined ? places() : args.account === undefined && !String(args.cluster).includes('@') ? (placeOf(args.cluster), places(args.cluster)) : [placeOf(args.cluster, args.account)];
    if (where.length === 0) placeOf(undefined);
    await Promise.allSettled(where.map((place) => look(place, { maxAgeMs: 60_000 })));
    const since = Date.now() - Math.min(366, Math.max(0, Number(args.days ?? 1) || 0)) * 86400_000;
    const unread = [];
    // Further back than the last look goes, accounting is asked for it.
    const rowsOf = async (place) => {
      const kept = of(place).seen?.accounting;
      if (kept !== undefined && Date.parse(kept.since) <= since + 60_000) return kept.rows;
      try {
        const { stdout } = await sh(place, `export SLURM_TIME_FORMAT=%s\n${SACCT(since)}`, { timeoutMs: 90_000, retry: true });
        if (!/SACCT_EXIT=0/.test(stdout)) throw new Error('sacct did not answer');
        return parseSacct(stdout).filter((row) => owns(place, row.queue)).map((row) => ({ ...row, cluster: clusterOf(place) }));
      } catch (error) {
        unread.push(`${place}: ${short(error.message, 120)}`);
        return kept?.rows ?? [];
      }
    };
    const rows = Object.fromEntries(await Promise.all(where.map(async (place) => [place, await rowsOf(place)])));
    const limit = Math.min(200, Math.max(1, Number(args.limit ?? 30) || 30));
    const past = where.flatMap((place) => rows[place].filter((row) => row.end !== null && row.end >= since).map((row) => ({ place, row }))).sort((a, b) => b.row.end - a.row.end);
    return {
      now: jobsNow(where).slice(0, limit).map((job) => jobLine(job, who)),
      ended: past.slice(0, limit).map(({ place, row }) => ({ job: `${place}:${row.id}`, ...(ledger[`${place}:${row.id.split('_')[0]}`] ? { name: ledger[`${place}:${row.id.split('_')[0]}`].name } : {}), state: row.state, queue: row.queue, cpus: row.cpus, ...(row.gpus ? { gpus: row.gpus } : {}), hours: round(row.seconds / 3600, 2), ended_at: iso(row.end) })),
      ...(past.length > limit ? { ended_more: past.length - limit } : {}),
      ...(unread.length > 0 ? { not_read: unread } : {}),
    };
  }
  let opened = {};
  /** How the logins stand; with yes tries again, or opens the tab of it in Tabby. */
  async function loginOp(args, who) {
    const place = placeOf(args.cluster, args.account);
    const account = accountOf(place);
    const host = args.data === true ? site(place).data : site(place).login;
    const lent = account.via === 'tabby' ? await tabby.state() : undefined;
    const open = lent?.sessions.some((one) => one.host === host && one.user === account.id);
    const now = { target: `hpc:${place}`, host, via: account.via, state: loginShown(place).state, ...(lent ? { tabby: !lent.answers ? 'not running, or without the plugin' : open ? 'logged in' : 'no login open' } : {}) };
    if (args.yes !== true) return { ...now, note: lent && !open ? 'yes true opens the tab in Tabby; the operator enters password and code there' : 'yes true tries the login again' };
    if (lent && !open) {
      if (!lent.answers) throw new Refusal('LOGIN_HELD', LOGIN_TEXT.no_tabby, { state: 'no_tabby' }, 503);
      // A tab opened again and again would only be a nuisance.
      if (who !== 'operator' && Date.now() - (opened[`${place}|${host}`] ?? 0) < 10 * 60_000) return { ...now, note: 'the tab was opened less than ten minutes ago: wait for the operator' };
      opened = { ...opened, [`${place}|${host}`]: Date.now() };
      const told = await tabby.open(host, account.id);
      if (!told?.ok) throw new Refusal('LOGIN_HELD', `Tabby did not open it: ${short(told?.error ?? 'no answer', 160)}`, {}, 502);
      if (who !== 'operator') notifyUser({ title: 'AGORA · 超算', text: `${nameOf(place)} 需要登录：已在 Tabby 打开 ${host}，请在那里完成登录。` });
      return { ...now, opened: true, note: 'the operator logs in there; look again afterwards' };
    }
    // A wrong password stays wrong: only the operator changes it, or looks at it again.
    if (who !== 'operator' && account.via === 'password' && refusedBy(account)) throw new Refusal('LOGIN_HELD', `${nameOf(place)}: ${LOGIN_TEXT.denied}`, { state: 'denied' }, 503);
    if (account.via === 'password' && args.data === true) {
      if (who !== 'operator' && Date.now() - (dataHeld.get(place) ?? 0) < 10 * 60_000) throw new Refusal('TOO_SOON', 'nobody approved that login less than ten minutes ago: ask the operator first', {}, 429);
      dataHeld.delete(place);
      await sh(place, ':', { data: 'only', asked: true });
      return { ...now, data: 'ok' };
    }
    // Each refused login counts towards a ban: a session may try again every ten minutes.
    if (who !== 'operator' && HOLDS.has(now.state) && Date.now() - Date.parse(of(place).login.at) < 10 * 60_000) throw new Refusal('TOO_SOON', 'the last refused login is less than ten minutes ago; the platform bans addresses that keep trying', {}, 429);
    forgive(place);
    await look(place, { maxAgeMs: 0, asked: true });
    return { ...now, state: of(place).login.state };
  }
  async function callOp(op, args, who) {
    if (op === 'status') return status(args, who);
    if (op === 'usage') {
      await Promise.allSettled(places().map((place) => look(place)));
      return Object.fromEntries(Object.keys(CLUSTERS).filter((cluster) => places(cluster).length > 0).map((cluster) => [cluster, { ...usageView(places(cluster)), ...(places(cluster).length > 1 ? { by_account: Object.fromEntries(places(cluster).map((place) => [place.split('@')[1], usageSince([place], monthStart())]).map(([id, { core_hours, gpu_hours, yuan }]) => [id, { core_hours, gpu_hours, yuan }])) } : {}), balances: Object.fromEntries(places(cluster).map((place) => [place.split('@')[1], balanceView(place, 0)])) }]));
    }
    if (op === 'jobs') return jobsOp(args, who);
    if (op === 'login') return loginOp(args, who);
    if (op === 'job') return jobDetail(args, who);
    if (op === 'set') return change(args, who);
    if (op === 'files') return filesOp(args, who);
    if (op === 'drive') return driveOp(args, who);
    if (op === 'cancel') {
      const found = findJob(args, who);
      if (found.job.ended_at) throw new Refusal('JOB_OVER', 'that job is over', {}, 409);
      if (args.yes !== true) return { preview: { cancel: `${found.job.cluster}:${found.part}`, name: found.job.name, ...(found.foreign ? { whose: found.job.owner?.window ?? found.job.owner?.label ?? 'not handed in through AGORA' } : {}) } };
      const result = await cancel(found.job, who.window ?? who.label, found.part);
      await tellOwner(found, who, 'cancelled');
      return result;
    }
    throw new Refusal('INVALID_ARGUMENT', `op is one of ${OPS.join(', ')}`);
  }
  const planned = (...given) => {
    try {
      return planJob(...given);
    } catch (error) {
      throw asRefusal(error);
    }
  };
  // The queue too, where the caller left it to AGORA: by the room on the nodes now.
  const placed = (...given) => {
    try {
      return placeJob(...given);
    } catch (error) {
      throw asRefusal(error);
    }
  };
  const asRefusal = (error) => {
    if (error instanceof Refusal) return error;
    if (error.code === 'TABBY_NOT_FOUND') return new Refusal(error.code, error.message, {}, 409);
    if (error instanceof PlanError) return new Refusal(error.code, error.message, error.details, 400);
    if (typeof error.code === 'string' && typeof error.status === 'number') return new Refusal(error.code, error.message, error.details ?? {}, error.status);
    return new Refusal('HPC_FAILED', short(error.message, 300), {}, 502);
  };
  async function handle(token, tool, args = {}, origin = {}) {
    const op = String(args?.op ?? 'status');
    const given = args?.args !== null && typeof args?.args === 'object' && !Array.isArray(args.args) ? args.args : {};
    const changes = given.yes === true && ['set', 'cancel', 'files', 'drive', 'login'].includes(op);
    const who = await callCore(token, 'hpc_use', { tool: `hpc_call:${short(op, 20)}`, changes, detail: short(`${given.cluster ?? ''} ${given.action ?? ''} ${given.job_id ?? given.path ?? ''}`, 120) }, origin);
    if (!who.ok) return who;
    try {
      return { status: 200, ok: true, result: await callOp(op, given, who.result) };
    } catch (caught) {
      const error = asRefusal(caught);
      if (changes) remember(`${op} ${given.action ?? ''}`.trim(), who.result.window ?? who.result.label, false, error.code);
      return { status: error.status, ok: false, error: { code: error.code, message: error.message, details: error.details } };
    }
  }

  // ---- the console ----------------------------------------------------------------------------

  async function view() {
    const driveSetup = await setup.state().catch(() => ({}));
    const cost = prices();
    const lent = await tabby.state();
    const total = (list, field) => round(list.reduce((sum, job) => sum + (job[field] ?? 0), 0), 4);
    const usedBy = (list) => {
      const running = list.filter((job) => job.state !== 'PENDING');
      return { jobs: list.length, running: running.length, pending: list.length - running.length, cpus: total(running, 'cpus'), gpus: total(running, 'gpus'), yuan_per_hour: total(running, 'yuan_per_hour'), unpriced: running.some((job) => job.yuan_per_hour === null) };
    };
    const platforms = Object.entries(CLUSTERS).map(([name, spec]) => {
      const where = places(name);
      const list = jobsNow(where);
      const live = queuesOf(name);
      const own = config.platforms[name];
      return {
        name, title: spec.title, enabled: own.enabled, account: own.account, used_by_default: where.length > 0 ? accountOf(placeOf(name)).id : null, default_hours: own.default_hours, limits: own.limits,
        login_host: spec.login, data_host: spec.data,
        accounts: where.map((place) => {
          const account = accountOf(place);
          const used = usedBy(list.filter((job) => job.cluster === place));
          const { state: login, at, detail } = loginShown(place);
          return {
            place, id: account.id, label: account.label || account.id, via: account.via, login: { state: login, at: at ?? null, detail: detail ?? null },
            tabby: account.via === 'tabby' ? { login: lent.sessions.some((one) => one.host === spec.login && one.user === account.id), data: lent.sessions.some((one) => one.host === spec.data && one.user === account.id) } : null,
            read_at: of(place).seen?.at ?? null, home: of(place).seen?.home ?? null, storage_gb: of(place).seen?.storage_gb ?? null, drive_reach: of(place).reach?.state ?? null, drive_check: of(place).drive_check ?? null, node_mounts: Object.entries(of(place).node_mounts ?? {}).map(([at, { drive, read_only, since }]) => ({ at, drive, read_only, since })),
            connected: !costly(place), reading: looking.has(place), quota: of(place).seen?.quota ?? null, assoc: of(place).seen?.assoc ?? null, details_at: of(place).seen?.slow_at ?? null,
            used, month: usageSince([place], monthStart()), balance: balanceView(place),
            mount: mounts.has(place) ? { at: mounts.get(place).at, since: mounts.get(place).since } : null,
          };
        }),
        read_at: where.map((place) => of(place).seen?.at).filter(Boolean).sort().at(-1) ?? null,
        queues: Object.entries({ ...Object.fromEntries(Object.keys(spec.queues).map((queue) => [queue, undefined])), ...(live ?? {}) }).map(([queue, now]) => ({
          queue, cores: spec.queues[queue]?.cores ?? now?.cores ?? 0, per_core_gb: spec.queues[queue]?.per_core_gb ?? null, gpus: spec.queues[queue]?.gpus ?? now?.gpus ?? 0, gpu: spec.queues[queue]?.gpu ?? null,
          max_hours: round(now?.hours ?? spec.queues[queue]?.hours ?? 0), states: now?.states ?? null, waiting: now === undefined ? null : waitingOf(name)[queue] ?? 0, test_only: spec.queues[queue]?.test_only === true, arm: spec.queues[queue]?.arm === true, nodes: now?.nodes ?? null, idle_cpus: now?.idle_cpus ?? null, total_cpus: now?.total_cpus ?? null, idle_gpus: now?.idle_gpus ?? null, total_gpus: now?.total_gpus ?? null,
          up: now?.up ?? null, price: cost[`${name}/${queue}`] ?? null, price_entered: config.prices[`${name}/${queue}`] !== undefined,
        })),
        presets: presetList(name).map(({ plan, ...one }) => ({ ...one, ...(plan ? { queue: plan.queue, nodes: plan.nodes, cpus: plan.cpus, gpus: plan.gpus, gpu: plan.gpu ?? null, mem_gb: plan.mem_gb, hours: plan.hours } : {}) })),
        used: usedBy(list), room: room(name), usage: usageView(where), jobs: list,
        copies: [...transfers.values()].filter((one) => clusterOf(one.cluster) === name).reverse(),
      };
    });
    return {
      accounts: await Promise.all(config.accounts.map(async (one) => ({ id: one.id, label: one.label || one.id, via: one.via, password_saved: passwords.has(one.id), clusters: Object.fromEntries(Object.keys(CLUSTERS).map((name) => [name, serves(one, name)])), key_file: one.source?.key_file ?? one.key_file ?? '', cert_file: one.source?.cert_file ?? certFile(one), certificate: await readCert(one) }))),
      platforms,
      tabby: lent,
      portal: { url: portal.url, ...portal.view() },
      keys_folder: keys.root,
      settings: { relay_here: config.relay_here, prefer_best: config.prefer_best, upload_relay: uploadRelay.view(), drive_opened: config.drive_opened, drive_closing: !config.drive_opened && places().some((place) => of(place).lent !== undefined), refresh_minutes: config.refresh_minutes, login_cpu_budget: loginBudget(), login_cpu_used: Math.max(0, ...places().map(loginSpent)) },
      drive: driveSetup.drive?.state ?? 'none',
      winfsp: winfsp(),
      recent,
      read_at: iso(),
    };
  }
  const ownPlaces = (id) => places().filter((place) => place.endsWith(`@${id}`));
  /** The operator looks at a login anew: what was refused before no longer stands in its way. */
  function forgive(place) {
    if (accountOf(place).via !== 'password') return;
    dataHeld.delete(place);
    refusedNow.delete(accountOf(place).id);
    unsureNow.delete(accountOf(place).id);
    for (const name of Object.keys(CLUSTERS)) {
      const one = state[`${name}@${accountOf(place).id}`];
      if (one?.login?.state === 'denied') one.login = { state: 'unchecked' };
    }
  }
  /** What a check does that may wait for somebody's approval: the console is answered before. */
  async function checkSoon(wanted) {
    const done = check(wanted);
    done.catch(() => undefined);
    await Promise.race([done, new Promise((go) => setTimeout(go, 4000))]);
  }
  async function check(wanted = places()) {
    for (const place of wanted) ensurePlace(place);
    for (const place of wanted.filter((one) => accountOf(one).via === 'password')) {
      forgive(place);
      if (of(place).login.state !== 'ok') of(place).login = { state: 'unchecked', at: iso() };
      checking.add(place);
    }
    // One after the other: each may ask for a confirmation.
    for (const place of wanted) {
      await look(place, { maxAgeMs: 0, asked: true }).catch(() => undefined);
      checking.delete(place);
      // The data node would be one more login to approve: left until it is needed.
      if (accountOf(place)?.via !== 'password' && of(place).login.state === 'ok' && driveUsable((await setup.state().catch(() => ({}))).drive)) await reach(place, true).catch(() => undefined);
    }
  }
  function changeSettings(body) {
    const next = { ...config, platforms: { ...config.platforms } };
    const number = (value, name, [low, high], empty = false) => {
      if (value === null && empty) return null;
      const n = Number(value);
      if (value === null || value === '' || !Number.isFinite(n) || n < low || n > high) throw new Refusal('INVALID_ARGUMENT', `${name} is from ${low} to ${high}`);
      return n;
    };
    const known = (value, names, what) => {
      for (const key of Object.keys(value)) if (!names.includes(key)) throw new Refusal('INVALID_ARGUMENT', `unknown ${what} ${short(key, 40)}`);
    };
    known(body, ['platforms', 'prices', 'relay_here', 'prefer_best', 'refresh_minutes', 'login_cpu_budget', 'presets', 'drive_opened'], 'setting');
    if (body.refresh_minutes !== undefined) next.refresh_minutes = number(body.refresh_minutes, 'refresh_minutes', [0, 1440]);
    if (body.login_cpu_budget !== undefined) next.login_cpu_budget = number(body.login_cpu_budget, 'login_cpu_budget', [5, 600]);
    if (body.relay_here !== undefined) next.relay_here = body.relay_here === true;
    if (body.prefer_best !== undefined) next.prefer_best = body.prefer_best === true;
    if (body.drive_opened !== undefined) {
      next.drive_opened = body.drive_opened === true;
      // What was found before was found with the other rule.
      if (next.drive_opened !== config.drive_opened) for (const place of places()) {
        delete of(place).reach;
        delete of(place).uploads;
      }
    }
    if (body.prices !== undefined) {
      next.prices = { ...config.prices };
      for (const [key, value] of Object.entries(body.prices)) {
        if (!/^(pi|siyuan)\/[\w.-]{1,40}$/.test(key)) throw new Refusal('INVALID_ARGUMENT', 'prices are by "<cluster>/<queue>"');
        if (value === null) delete next.prices[key];
        else next.prices[key] = number(value, key, [0, 10000]);
      }
    }
    for (const [cluster, given] of Object.entries(body.presets ?? {})) {
      if (CLUSTERS[cluster] === undefined) throw new Refusal('UNKNOWN_CLUSTER', `no platform ${short(cluster, 40)}`);
      const own = { ...next.presets[cluster] };
      for (const [name, value] of Object.entries(given ?? {})) {
        if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u.test(name) || Object.hasOwn(Object.prototype, name)) throw new Refusal('INVALID_ARGUMENT', 'a preset is named with letters, digits, spaces, ".", "_" and "-", at most 40');
        if (value === null) {
          delete own[name];
          continue;
        }
        known(value, PRESET_FIELDS, 'preset field');
        // Kept only when a job could be handed in with it.
        planned(cluster, value, queuesOf(cluster), { defaultHours: defaultHours(cluster) });
        own[name] = value;
      }
      if (Object.keys(own).length > 40) throw new Refusal('INVALID_ARGUMENT', 'at most 40 presets a platform');
      next.presets = { ...next.presets, [cluster]: own };
    }
    for (const [name, given] of Object.entries(body.platforms ?? {})) {
      if (CLUSTERS[name] === undefined) throw new Refusal('UNKNOWN_CLUSTER', `no platform ${short(name, 40)}`);
      known(given, ['enabled', 'account', 'default_hours', 'limits'], 'setting');
      const own = { ...config.platforms[name], limits: { ...config.platforms[name].limits } };
      if (given.enabled !== undefined) own.enabled = given.enabled === true;
      if (given.account !== undefined) {
        if (given.account !== null && !config.accounts.some((one) => one.id === given.account && serves(one, name))) throw new Refusal('UNKNOWN_ACCOUNT', 'no such account on that platform');
        own.account = given.account;
      }
      if (given.default_hours !== undefined) own.default_hours = given.default_hours === null ? null : number(given.default_hours, 'default_hours', [0.1, 168]);
      known(given.limits ?? {}, Object.keys(LIMIT_RANGES), 'limit');
      for (const [key, value] of Object.entries(given.limits ?? {})) own.limits[key] = number(value, key, LIMIT_RANGES[key], true);
      next.platforms[name] = own;
    }
    const closed = config.drive_opened && !next.drive_opened;
    config = next;
    saveConfig();
    if (closed) void takeBack();
  }
  /** Adds an account, or changes the one of that name. */
  async function saveAccount(given) {
    const id = String(given.user ?? '').trim();
    const path = (value) => String(value ?? '').trim().replace(/^"|"$/g, '');
    if (!/^[a-z_][a-z0-9_.-]{0,63}$/i.test(id)) throw new Refusal('INVALID_ARGUMENT', 'user is the account name on the supercomputer');
    if (!['password', 'tabby', 'certificate'].includes(given.via)) throw new Refusal('INVALID_ARGUMENT', 'via is password, tabby or certificate');
    const password = String(given.password ?? '');
    if (given.via === 'password' && password === '' && !passwords.has(id)) throw new Refusal('PASSWORD_NEEDED', 'enter the password of that account');
    if (password.length > 512 || /[\0\r\n]/.test(password)) throw new Refusal('INVALID_ARGUMENT', 'that is not a password');
    const old = config.accounts.find((one) => one.id === id);
    const next = { ...old, id, label: short(given.label ?? old?.label ?? '', 40), via: given.via, clusters: Object.fromEntries(Object.keys(CLUSTERS).map((name) => [name, (given.clusters ?? old?.clusters ?? {})[name] !== false])) };
    if (given.via === 'certificate') {
      Object.assign(next, await keys.save(id, { key_file: path(given.key_file), cert_file: path(given.cert_file) }, old?.source).catch((error) => {
        throw error.status ? new Refusal(error.code, error.message, {}, error.status) : error;
      }));
    } else {
      // Where they came from stays known, and the copies stay, for the day this is chosen again.
      delete next.key_file;
      delete next.cert_file;
    }
    const served = old ? ownPlaces(id) : [];
    const before = old && `${old.via}|${loginKey(old)}`;
    if (given.via !== 'password') passwords.drop(id);
    else if (password !== '') await passwords.set(id, password);
    // Another name, or another platform: a login that stands is not made anew for that.
    const kept = given.via === 'password' && before === `${next.via}|${loginKey(next)}`;
    if (!kept) pool.close((key) => key.split('|')[0].endsWith(`@${id}`));
    config = { ...config, accounts: old ? config.accounts.map((one) => (one === old ? next : one)) : [...config.accounts, next] };
    saveConfig();
    const own = ownPlaces(id);
    if (kept) {
      pool.close((key) => key.split('|')[0].endsWith(`@${id}`) && !own.includes(key.split('|')[0]));
      const added = own.filter((place) => !served.includes(place));
      if (added.length > 0 && !refusedBy(next)) await checkSoon(added);
      return;
    }
    for (const place of own) of(place).login = { state: 'unchecked' };
    saveState();
    await checkSoon(own);
  }
  async function dropAccount(id) {
    if (!config.accounts.some((one) => one.id === id)) throw new Refusal('UNKNOWN_ACCOUNT', 'no such account', {}, 404);
    const busy = Object.values(ledger).find((job) => !job.ended_at && job.cluster.endsWith(`@${id}`));
    if (busy) throw new Refusal('JOB_RUNNING', `job ${busy.cluster}:${busy.job_id ?? busy.run_id} of that account is not over`, {}, 409);
    for (const place of [...mounts.keys()].filter((one) => one.endsWith(`@${id}`))) await mountHere(place, 'unmount');
    pool.close((key) => key.split('|')[0].endsWith(`@${id}`));
    passwords.drop(id);
    keys.drop(id);
    config = { ...config, accounts: config.accounts.filter((one) => one.id !== id), platforms: Object.fromEntries(Object.entries(config.platforms).map(([name, own]) => [name, own.account === id ? { ...own, account: null } : own])) };
    saveConfig();
    for (const place of Object.keys(state).filter((one) => one.endsWith(`@${id}`))) {
      // What it used this month still counts for the month's budget; nothing else of it is kept.
      const rows = (state[place].seen?.accounting?.rows ?? []).map((row) => ({ ...row, end: row.end ?? Date.now() })).filter((row) => row.end >= monthStart());
      const others = (state.removed ?? []).map((one) => ({ ...one, rows: one.rows.filter((row) => row.end >= monthStart()) })).filter((one) => one.rows.length > 0 && !(one.id === id && one.cluster === clusterOf(place)));
      state.removed = rows.length > 0 ? [...others, { cluster: clusterOf(place), id, rows }] : others;
      delete state[place];
    }
    saveState();
  }
  async function consoleCall({ method, path, body = {} }) {
    const [, , action = '', id, verb] = path.split('/').filter(Boolean).map(decodeURIComponent);
    const given = body ?? {};
    try {
      if (method === 'GET' && action === '') {
        viewedAt = Date.now();
        // Shown at once as it was last read; a new look goes on behind it.
        for (const place of places()) if (of(place).login.state === 'ok' && !costly(place)) void look(place).catch(() => undefined);
        return { status: 200, body: await view() };
      }
      if (method === 'PUT' && action === 'balance') {
        const place = placeOf(given.place);
        if (given.yuan !== null && !(Number(given.yuan) >= 0 && Number(given.yuan) <= 1e8)) throw new Refusal('INVALID_ARGUMENT', 'yuan is the balance of the account, or null');
        const group = groupOf(place);
        const members = new Set(places().filter((one) => groupOf(one) === group).map((one) => accountOf(one)));
        const balance = given.yuan === null ? undefined : { yuan: round(given.yuan), at: iso() };
        config = { ...config, accounts: config.accounts.map((one) => (members.has(one) ? { ...one, balance: one === accountOf(place) ? balance : undefined } : one)) };
        saveConfig();
        return { status: 200, body: await view() };
      }
      if (method !== 'POST') throw new Refusal('NOT_FOUND', 'no such endpoint', {}, 404);
      if (action === 'accounts') {
        if (id === undefined) await saveAccount(given);
        else if (verb === 'remove') await dropAccount(id);
        else throw new Refusal('NOT_FOUND', 'no such endpoint', {}, 404);
        return { status: 200, body: await view() };
      }
      if (action === 'tabby') {
        if (id === 'install') {
          tabby.install();
          desk.lend();
        }
        else if (id === 'remove') tabby.remove();
        else if (id === 'open') await loginOp({ cluster: given.place, data: given.data === true, yes: true }, 'operator');
        else throw new Refusal('NOT_FOUND', 'no such endpoint', {}, 404);
        return { status: 200, body: await view() };
      }
      if (action === 'pick') {
        // Where a key lies on this computer: the window is the system's, opened here.
        const filter = given.what === 'certificate' ? '*-cert.pub;*.pub|*-cert.pub;*.pub|*.*|*.*' : '*.*|*.*';
        try {
          return { status: 200, body: { path: await pickFile({ title: short(given.title ?? '', 80), filter, at: String(given.at ?? ''), env }) } };
        } catch (error) {
          throw error.code === 'BUSY' || error.code === 'NOT_SUPPORTED' ? new Refusal(error.code, error.message, {}, 409) : error;
        }
      }
      if (action === 'portal') {
        if (id === 'login') portal.signIn();
        else if (id === 'forget') await portal.forget();
        else if (id === 'account') await portal.setLogin(given);
        else if (id === 'account-forget') portal.dropLogin();
        else if (id === 'read') await Promise.race([portal.refresh(0), new Promise((go) => setTimeout(go, 4000))]);
        else throw new Refusal('NOT_FOUND', 'no such endpoint', {}, 404);
        return { status: 200, body: await view() };
      }
      if (action === 'relay') {
        if (id === undefined) await uploadRelay.save(given);
        else if (id === 'toggle') uploadRelay.toggle(given.enabled === true);
        else if (id === 'forget-host') uploadRelay.forgetHost();
        else if (id === 'remove') uploadRelay.remove();
        else if (id !== 'check') throw new Refusal('NOT_FOUND', 'no such endpoint', {}, 404);
        if ([undefined, 'forget-host', 'check'].includes(id)) {
          // The server may first have to fetch rclone, and the platform to be told by its user.
          const looked = uploadRelay.check(id === 'check' && given.place !== undefined ? { place: placeOf(given.place) } : {});
          looked.catch(() => undefined);
          await Promise.race([looked, new Promise((go) => setTimeout(go, 4000))]);
        }
        return { status: 200, body: await view() };
      }
      if (action === 'drive-check') {
        return { status: 200, body: await driveCheck(placeOf(given.place)) };
      }
      if (action === 'refresh') {
        void portal.refresh(60_000);
        // Asked for by hand: also where that takes a login, but never one that was refused.
        const wanted = places().filter((place) => given.platform === undefined || clusterOf(place) === given.platform).filter((place) => !HOLDS.has(of(place).login.state));
        const all = Promise.all(wanted.map((place) => look(place, { maxAgeMs: 0, all: true }).catch(() => undefined)));
        await Promise.race([all, new Promise((go) => setTimeout(go, 4000))]);
        return { status: 200, body: await view() };
      }
      if (action === 'submit') {
        if (operatorJob === undefined) throw new Refusal('NOT_FOUND', 'jobs cannot be handed in from here', {}, 404);
        const { place, ...asked } = given;
        return { status: 200, body: await operatorJob(placeOf(place), asked) };
      }
      if (action === 'check') {
        await checkSoon(given.place === undefined ? undefined : [placeOf(given.place)]);
        return { status: 200, body: await view() };
      }
      if (action === 'forget-host') {
        const place = placeOf(given.place);
        if (existsSync(files.hosts)) writeFileSync(files.hosts, readFileSync(files.hosts, 'utf8').split('\n').filter((line) => ![site(place).login, site(place).data].some((host) => line.split(' ')[0].split(',').includes(host))).join('\n'));
        await checkSoon([place]);
        return { status: 200, body: await view() };
      }
      if (action === 'settings') {
        changeSettings(given);
        return { status: 200, body: await view() };
      }
      if (action === 'jobs' && id !== undefined && ['cancel', 'set', 'detail'].includes(verb)) {
        const found = findJob({ job_id: id }, 'operator');
        if (verb === 'cancel') {
          const result = await cancel(found.job, 'operator', found.part);
          await tellOwner({ ...found, foreign: true }, 'operator', 'cancelled');
          return { status: 200, body: result };
        }
        return { status: 200, body: verb === 'set' ? await change({ ...given, job_id: id, yes: true }, 'operator') : await jobDetail({ job_id: id }, 'operator') };
      }
      if (action === 'files') return { status: 200, body: await filesOp(given, 'operator') };
      if (action === 'drive') return { status: 200, body: await driveOp(given, 'operator') };
      if (action === 'mount') return { status: 200, body: await mountHere(placeOf(given.cluster), given.action === 'unmount' ? 'unmount' : 'mount', given.at) };
      throw new Refusal('NOT_FOUND', 'no such endpoint', {}, 404);
    } catch (caught) {
      const error = asRefusal(caught);
      return { status: error.status, body: { ok: false, error: { code: error.code, message: error.message, details: error.details } } };
    }
  }

  // ---- the round ------------------------------------------------------------------------------

  const warnedFor = new Set();
  /**
   * A key lent for a copy that is no longer under way goes back: a service stopped in the middle of a
   * copy forgets which key it lent, and the copy is finished by the next one with a key of its own.
   */
  async function keysBack() {
    if (b2 === undefined || !b2.set() || b2.lentNow === undefined) return;
    for (const one of b2.lentNow()) {
      const id = /^(?:hpc-direct|hpc-in|to-drive|hpc)-(.+)$/.exec(one.purpose)?.[1];
      // Only keys lent here: a job's own key may carry a name that begins the same way (a scope named hpc-...), and is its job's to give back.
      // One lent before keys said who lent them is known by its copy's id.
      if (one.owner !== 'hpc' && !(one.owner === undefined && /^cp_[0-9a-f]{8}$/.test(id ?? ''))) continue;
      if (id === undefined || Date.now() - Date.parse(one.made_at) < 3 * 60_000) continue;
      const entry = transfers.get(id);
      if ((entry !== undefined && (entry.state === 'running' || entry.state === 'waiting' || entry.stopping)) || [...resultCopies].some((copy) => copy.id === id)) continue;
      await b2.giveBack(one.id).then(() => say(`[INFO] B2: the key lent for ${one.purpose} was taken back: its copy is no longer under way`), (error) => say(`[WARN] B2: the key lent for ${one.purpose} could not be taken back: ${short(error.message, 120)}`));
    }
  }
  async function tick() {
    if (stopped) return;
    await keysBack().catch(() => undefined);
    for (const account of config.accounts) {
      const cert = await readCert(account);
      // The certificate runs out: said three days and one day before, and when it has.
      const left = cert.valid_to ? (Date.parse(cert.valid_to) - Date.now()) / 86400_000 : Infinity;
      const stage = left <= 0 ? 'over' : left <= 1 ? 'day' : left <= 3 ? 'soon' : '';
      const key = `${account.id}${cert.valid_to}${stage}`;
      if (stage !== '' && !warnedFor.has(key)) {
        warnedFor.add(key);
        notifyUser({ title: 'AGORA · 超算', text: left <= 0 ? `超算账号 ${account.id} 的免密证书已过期，请到超算账号管理平台重新申请。` : `超算账号 ${account.id} 的免密证书将在 ${Math.max(1, Math.round(left * 24))} 小时后过期，请提前续签。` });
      }
    }
    for (const place of places()) {
      // Asked only while there is something to see: a job under way, or the console in view. A
      // login lent by Tabby costs nothing to look for, so it is found again by itself.
      const busy = Object.values(ledger).some((job) => job.cluster === place && !job.ended_at);
      const watched = Date.now() - viewedAt < 3 * 60_000;
      const usable = of(place).login.state === 'ok' || accountOf(place).via === 'tabby' || keyDue(place);
      const timed = config.refresh_minutes > 0 && !costly(place);
      if ((busy || (watched && !costly(place)) || timed) && usable) await look(place, busy || watched ? {} : { maxAgeMs: config.refresh_minutes * 60_000 }).catch((error) => { if (of(place).login.state === 'ok') say(`[WARN] supercomputer ${place}: ${short(error.message, 160)}`); });
    }
    nudge();
    // Beside the rest: an unmount waits for uploads, for minutes.
    renewing ??= renewLent().catch((error) => say(`[WARN] supercomputer, access to Drive: ${short(error.message, 160)}`)).finally(() => { renewing = undefined; });
    keeping ??= keepMounts().catch((error) => say(`[WARN] supercomputer, mounts: ${short(error.message, 160)}`)).finally(() => { keeping = undefined; });
    if (config.refresh_minutes > 0) void portal.refresh(Math.max(60, config.refresh_minutes) * 60_000);
    for (const [key, entry] of Object.entries(ledger)) {
      // Some minutes later, when what was still on its way there has arrived.
      if (entry.uncertain && Date.now() - Date.parse(entry.submitted_at) > 3 * 60_000 && places().includes(entry.cluster)) await settle(key, entry).catch(() => undefined);
    }
    // A job nobody follows any more (its run was forgotten) must not hold room for ever.
    const followed = new Set(liveRuns());
    for (const job of Object.values(ledger)) {
      if (job.ended_at || job.job_id === undefined || followed.has(job.run_id) || !places().includes(job.cluster)) continue;
      if (of(job.cluster).seen?.jobs.some((one) => one.id.split('_')[0] === job.job_id)) continue;
      await lookRun({ cluster: job.cluster, job_id: job.job_id, run_dir: job.run_dir, plan: job.plan }).catch(() => undefined);
    }
  }
  const timer = setInterval(() => void tick().catch((error) => say(`[WARN] supercomputer: ${short(error.message, 160)}`)), tickMs);
  timer.unref();

  // Copies under way when this service last stopped went on there: followed again.
  for (const { owner, ...entry } of read(files.copies, [])) {
    // An earlier refusal of Drive says nothing of a copy that is under way or arrived.
    if (['running', 'done'].includes(entry.state) && DRIVE_CAP.test(String(entry.error))) delete entry.error;
    hide(entry, 'owner', owner);
    transfers.set(entry.id, entry);
    if (entry.state === 'running' || entry.stopping) followTransfer(entry);
  }

  /**
   * How full Google Drive is: asked from this computer (an answer of a few bytes, no file), kept
   * for half an hour. A copy of the remote is used, so what rclone writes back stays out of the settings.
   */
  let driveAbout;
  let aboutAsking;
  function aboutDrive(fresh = false) {
    if (!fresh && driveAbout !== undefined && Date.now() - Date.parse(driveAbout.tried_at) < 30 * 60_000) return Promise.resolve(driveAbout);
    aboutAsking ??= (async () => {
      const part = join(dir, `about-${randomBytes(6).toString('hex')}.conf`);
      const tried_at = iso();
      try {
        // One asks at a time: a copy that an earlier service left when it was ended goes first.
        try { for (const name of readdirSync(dir)) if (/^about-[0-9a-f]{12}\.conf$/.test(name)) rmSync(join(dir, name), { force: true }); } catch { /* next time */ }
        const { tool, remote, found } = await driveRemote();
        writeFileSync(part, `[${remote}]\n${found.join('\n')}\n`, { mode: 0o600 });
        const done = await runProgram(tool.exe, ['about', `${remote}:`, '--config', part, '--json', '--retries', '1'], { env: { ...env, ...proxied() }, timeoutMs: 60_000 });
        if (done.code !== 0) throw new Error(short(done.stderr, 200) || 'rclone could not ask Drive');
        const said = JSON.parse(done.stdout);
        const bytes = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
        driveAbout = { at: tried_at, tried_at, total_bytes: bytes(said.total), used_bytes: bytes(said.used), free_bytes: bytes(said.free), trashed_bytes: bytes(said.trashed), other_bytes: bytes(said.other) };
      } catch (error) {
        // What was read before stays, with when; the failure is said beside it.
        driveAbout = { ...(driveAbout?.at ? driveAbout : {}), tried_at, error: short(String(error.message), 200) };
      } finally {
        // A file another program holds for a moment (the netdisk) is removed by the next asking.
        try { rmSync(part, { force: true }); } catch { /* next time */ }
        aboutAsking = undefined;
      }
      return driveAbout;
    })();
    return aboutAsking;
  }
  /** For the Storage page: Drive, each account's disk here, the upload server, what is held and what is on its way. */
  async function stores({ fresh = false } = {}) {
    const tool = await rclone().catch(() => undefined);
    const set_up = tool !== undefined && driveSet(tool.drive);
    const open = kept.filter((one) => one.state !== 'sent' && one.state !== 'removed');
    // Here alone: kept, or a sending that was given up, stopped or failed (what lies in the bucket is not here
    // alone). On its way to Drive: waiting or being sent. The rest is a copy of what is elsewhere (held).
    const only = (one) => !String(one.held_at ?? '').startsWith('b2:') && (one.state === 'kept' || one.state === 'failed' || one.state === 'stopped' || String(one.state).startsWith('given up'));
    const waits = (one) => one.state === 'waiting' || one.state === 'running';
    const total = (items) => ({ count: items.length, bytes: items.reduce((n, one) => n + Number(one.bytes ?? 0), 0), ...(items.some((one) => one.bytes === undefined) ? { size_unknown: items.filter((one) => one.bytes === undefined).length } : {}) });
    // Asked for anew: also whether each data node reaches the bucket by itself (remembered a day).
    if (fresh && b2?.set()) await Promise.allSettled(places().filter((place) => of(place).login.state === 'ok').map((place) => b2Reach(place)));
    const relay = uploadRelay.view();
    const all = [...transfers.values()];
    const moving = all.filter((one) => ['running', 'waiting'].includes(one.state));
    return {
      drive: {
        set_up,
        ...(set_up ? { remote: tool.drive.remote ?? 'gdrive' } : {}),
        // Asked behind the answer unless a fresh one is wanted: the page does not wait for Google.
        about: !set_up ? null : fresh ? await aboutDrive(true) : (void aboutDrive(false), driveAbout ?? null),
        cap: { state: driveCap.state, ...(driveCap.since ? { since: driveCap.since } : {}), ...(driveCap.checked_at ? { checked_at: driveCap.checked_at } : {}), ...(driveCap.how ? { how: short(driveCap.how, 200) } : {}), ...(driveCap.was_capped ? { was_capped: driveCap.was_capped } : {}) },
      },
      accounts: places().map((place) => {
        const seen = of(place).seen;
        const quota = seen?.quota ?? null;
        // The account's quota where the platform sets one, else the user's own.
        const main = quota?.group?.limit_gb ? quota.group : quota?.user ?? quota?.group;
        const here = open.filter((one) => String(one.held_at ?? '').startsWith(`${place}:`));
        return {
          place, cluster: clusterOf(place), title: CLUSTERS[clusterOf(place)].title ?? clusterOf(place), label: accountOf(place)?.label || accountOf(place)?.id, home: seen?.home ?? null,
          used_gb: main?.used_gb ?? seen?.storage_gb ?? null, limit_gb: main?.limit_gb ?? null, files: main?.files ?? null, max_files: main?.max_files ?? null, scope: main === undefined ? null : main === quota?.group ? 'account' : 'user',
          quota, read_at: seen?.slow_at ?? seen?.at ?? null, login: loginShown(place).state,
          kept: total(here.filter(only)), waiting: total(here.filter(waits)),
          // One data node serves every account of a platform: what one of them found holds for all.
          b2_way: ((reach) => (reach === undefined ? null : reach.ok ? 'direct' : 'server'))(of(place).b2_reach ?? places().filter((other) => clusterOf(other) === clusterOf(place)).map((other) => of(other).b2_reach).find((one) => one !== undefined)),
          relay_mb_per_sec: relay?.status.hpc_probes?.[place]?.mb_per_sec ?? relay?.status.hpc_probes?.[clusterOf(place)]?.mb_per_sec ?? null,
        };
      }),
      relay: relay === null ? null : { enabled: relay.enabled, mode: relay.mode, state: relay.status.state, checked_at: relay.status.checked_at, transfers: relay.transfers, chunk_mb: relay.chunk_mb, memory_mb: relay.status.shm_avail_mb, google_ok: relay.status.google_ok },
      login_cpu: { budget: Number(env.ACM_HPC_LOGIN_CPU ?? config.login_cpu_budget ?? 60), used: Math.max(0, ...places().map((place) => loginSpent(place))) },
      held: {
        // What waits for Drive is counted once: a copy that waits is the same thing as its record here.
        open: open.length, kept: total(open.filter(only)), waiting: total([...open.filter(waits), ...moving.filter((one) => one.state === 'waiting' && !open.some((item) => item.id === one.id))]),
        items: open.slice(-40).reverse().map(({ session_id, ...one }) => ({ id: one.id, kind: one.kind, state: one.state, at: one.held_at, for_drive: one.for_drive, files: one.files, bytes: one.bytes, since: one.since, source: one.source, note: one.note })),
      },
      copies: {
        running: moving.filter((one) => one.state === 'running').length, waiting: moving.filter((one) => one.state === 'waiting').length, resend_minutes: Math.round(resendMs() / 60_000),
        items: [...moving, ...all.filter((one) => !['running', 'waiting'].includes(one.state)).slice(-8)].slice(-30).reverse().map((one) => ({
          id: one.id, from: one.from_b2 ? 'b2' : one.cluster, direction: one.direction, there: one.there, ...(one.b2 !== undefined ? { b2: one.b2 } : { drive: one.drive }), state: one.state, started_at: one.started_at, ended_at: one.ended_at,
          ...(one.check ? { check: one.check } : {}), ...(one.retry_at && one.state === 'waiting' ? { retry_at: one.retry_at } : {}), ...(one.progress ? { progress: short(one.progress, 120) } : {}), ...(one.error ? { error: short(one.error, 160) } : {}), ...(one.by ? { by: one.by } : {}), ...(one.through ? { through: one.through } : {}),
        })),
      },
    };
  }

  return {
    handle,
    console: consoleCall,
    stores,
    /** Asked before files there are deleted or moved, whoever orders it; it throws a refusal (place-cloud.mjs, `removingThere`). */
    beforeRemoving: (work) => { removing = work; },
    /** The home folder of `pi` or `pi@account`, when it is known, and the names in it. */
    homeOf: (target) => { try { return of(placeOf(target)).seen?.home; } catch { return undefined; } },
    /**
     * Asked beside the work: only where a login stands, and what comes of it changes nothing that is
     * known of the login. Of `any` it is what one of the accounts has: which it will be is not decided yet.
     */
    homeNames: async (target) => {
      const any = /^any(@|$)/.test(target);
      const inner = String(target).split('@')[1];
      const all = any ? places().filter((each) => inner === undefined || each.endsWith(`@${inner}`)) : [placeOf(target)];
      const asked = all.filter((each) => of(each).login.state === 'ok'
        // A login with a password asks the user for a yes on their phone: not for this.
        && (accountOf(each)?.via !== 'password' || pool.open(`${each}|${site(each).login}`) > 0));
      // Any of them may be where the job goes: one that cannot be asked may be the one that has it.
      if (asked.length === 0 || asked.length < all.length) return undefined;
      const lists = await Promise.all(asked.map(async (place) => { const there = await pool.run(`${place}|${site(place).login}`, 'ls -A "$HOME"', { timeoutMs: 12_000, retry: false }); return there.code === 0 ? String(there.stdout).split('\n').map((line) => line.trim()).filter(Boolean) : undefined; }));
      return lists.includes(undefined) ? undefined : lists.flat();
    },
    keysBack,
    park: parkFrom,
    /** Drive refused an upload elsewhere (a Thunder mount): what status says until it takes them again. */
    capSeen: (how) => noteCap(true, how, true, true),
    capView: () => capView(),
    /** For the bucket's panel: Drive's limit, the copies on their way to Drive, and what is kept on the supercomputer. */
    storage: () => {
      const open = kept.filter((one) => one.state !== 'sent' && one.state !== 'removed');
      const sum = (items) => ({ count: items.length, bytes: items.reduce((n, one) => n + Number(one.bytes ?? 0), 0) });
      const there = open.filter((one) => one.state === 'kept');
      const waiting = open.filter((one) => one.state === 'waiting');
      const copies = [...transfers.values()].filter((one) => one.direction === 'to_drive' && ['running', 'waiting'].includes(one.state));
      return {
        drive_cap: { state: driveCap.state, ...(driveCap.since ? { since: driveCap.since } : {}), ...(driveCap.checked_at ? { checked_at: driveCap.checked_at } : {}) },
        to_drive: copies.slice(-20).map((one) => ({ id: one.id, from: one.from_b2 ? 'b2' : one.cluster, path: one.drive, state: one.state, started_at: one.started_at, ...(one.retry_at ? { retry_at: one.retry_at } : {}), ...(one.by ? { by: one.by } : {}) })),
        kept: { ...sum(there), items: there.slice(-8).reverse().map((one) => ({ id: one.id, at: one.held_at, for_drive: one.for_drive, files: one.files, bytes: one.bytes, since: one.since })) },
        waiting_for_drive: sum(waiting),
      };
    },
    /** For b2_call: what is on B2 to Drive as well, and what waits for Drive at a path. */
    promote: startFromB2,
    /** What still waits to go to Drive and lies in a folder of the store, or around it: by where it lies, not by what its name holds. Not what was fetched from there, nor what is gone. */
    waitsIn: (path) => {
      const plain = (at) => String(at ?? '').replaceAll('\\', '/').replace(/^\/?MyDrive\//, '').replace(/^\/+|\/+$/g, '');
      const here = plain(path);
      return kept.filter((one) => !['sent', 'removed'].includes(one.state) && one.kind !== 'from_b2' && !empty(one) && [one.for_drive, one.b2].map(plain).some((at) => at !== '' && (within(at, here) || within(here, at))));
    },
    whereHeld: (path) => kept.filter((one) => one.state !== 'sent' && !empty(one) && String(one.for_drive ?? '').includes(path)).slice(-10).map(({ session_id, ...one }) => one),
    // What compute_exec needs of a cluster.
    exec: {
      clusters: Object.keys(CLUSTERS),
      capSeen: (how) => noteCap(true, how, true, true),
      /**
       * Results that are on B2, to Drive as well, awaited. While Drive refuses uploads the copy
       * waits (resend names it) and is made later. undefined: there is no way from B2 to Drive here.
       */
      fromB2: async (path, runId, copyOwner) => {
        if (b2 === undefined || !b2.set() || !uploadRelay.on()) return undefined;
        const at = storePath(path);
        if (capHolds()) return { code: 1, capped: true, detail: notTried(), resend: queueResend({ cluster: 'b2', there: `${b2.bucket()}/${at}`, drive: at, owner: copyOwner, by: 'agora', detail: notTried(), run_id: runId, from_b2: at, untried: true }).entry.id };
        const entry = { id: runId, from_b2: at, drive: at, by: 'agora' };
        try {
          const done = await fromB2(entry);
          if (done.code !== 0 && (done.capped || DRIVE_CAP.test(String(done.detail)))) {
            const queued = queueResend({ cluster: 'b2', there: `${b2.bucket()}/${at}`, drive: at, owner: copyOwner, by: 'agora', detail: done.detail, run_id: runId, from_b2: at });
            return { ...done, resend: queued.entry.id };
          }
          return done;
        } catch (error) {
          return { code: 1, detail: error.message };
        }
      },
      /** What a session is told with a job while Drive refuses uploads. */
      capNote: () => (capHolds() ? `Drive refuses uploads now (750 GB a day): send to B2 only, nothing to Drive by any way (mount, rclone, API). ${b2?.set() ? 'Results go to B2 as always; important ones' : 'Important results'} follow to Drive by themselves later.` : undefined),
      capChanged(fn) {
        capChanged = fn;
      },
      /** How results sent later are checked: as results of their run are. */
      resentWith(fn) {
        afterResend = fn;
      },
      /** The job of a run that was handed in, for a service that stopped before it could note it. */
      handed: (runId) => Object.values(ledger).find((job) => job.run_id === runId && job.job_id !== undefined)?.job_id,
      /** For target hpc:any: pi where the job has room now, else siyuan where it has; where neither has, pi,
       *  or siyuan when it is hours away on pi and siyuan starts it sooner.
       *  `taken` counts what the earlier jobs of the same call were given, so that they do not all go to one free node. */
      async pick(name, args = {}, taken = new Map()) {
        const account = /@(.+)$/.exec(name)?.[1];
        const options = Object.keys(CLUSTERS).flatMap((cluster) => {
          const list = places(cluster);
          const place = account === undefined ? list[0] : list.find((one) => one === `${cluster}@${account}`);
          return place === undefined ? [] : [place];
        });
        if (options.length === 0) throw new Refusal('NO_PLATFORM', account === undefined ? 'no platform of the supercomputer is set up' : `no platform is set up for the account ${account}`, {}, 409);
        const queue = args.queue ?? args.partition ?? (args.preset !== undefined ? Object.keys(CLUSTERS).map((cluster) => presetsFor(cluster, config.presets)[args.preset]?.queue).find(Boolean) : undefined);
        if (queue !== undefined) return options.find((place) => clusterOf(place) === homeOfQueue(queue)) ?? options[0];
        await Promise.all(options.map((place) => (of(place).seen !== undefined ? look(place).catch(() => undefined) : undefined)));
        const scored = options.flatMap((place) => {
          try {
            const cluster = clusterOf(place);
            const plan = placeJob(cluster, args, of(place).seen?.queues ?? {}, { defaultHours: defaultHours(cluster), presets: config.presets, best: bestFor(place) });
            const live = of(place).seen?.queues?.[plan.queue];
            const key = `${place}|${plan.queue}`;
            const room = ((plan.nodes > 1 ? roomOn(plan, live) : slotsOn(plan, live)) ?? 0) - (taken.get(key) ?? 0);
            return [{ place, key, plan, now: room >= plan.nodes ? 1 : 0 }];
          } catch {
            return [];
          }
        });
        // A platform it does not fit is not among them; `options` has pi first and the sort keeps that.
        scored.sort((a, b) => b.now - a.now);
        // Neither has room: pi, unless it is hours away there and siyuan starts it sooner.
        if (scored.length > 1 && scored[0].now === 0 && scored.every((one) => of(one.place).login.state === 'ok' && !costly(one.place))) {
          const starts = await Promise.all(scored.map(async ({ place, plan }) => {
            const key = `${place}|${slurmOptions(plan).join(' ')}`;
            if (!taken.has(key)) taken.set(key, slurmSays(place, [plan]).then(([one]) => one.at, () => null));
            return taken.get(key);
          }));
          if (starts[0] !== null && starts[1] !== null && starts[0] - Date.now() > LONG_WAIT_MS && starts[1] < starts[0]) scored.reverse();
        }
        if (scored[0] !== undefined) taken.set(scored[0].key, (taken.get(scored[0].key) ?? 0) + scored[0].plan.nodes);
        return scored[0]?.place ?? options[0];
      },
      async box(name) {
        const cluster = placeOf(name);
        // The queues and the month's use as they are now; an older look does when this one fails.
        if (of(cluster).seen !== undefined) await look(cluster).catch(() => undefined);
        const home = await homeOf(cluster);
        const root = `${home}/${FOLDER}`;
        const { proxy } = site(cluster);
        const shell = (data) => async (script, { timeoutMs = 120_000, retry = false } = {}) => {
          const result = await sh(cluster, script, { data, timeoutMs, retry });
          return { code: result.code, out: `${result.stdout}${result.code !== 0 && result.stderr ? `\n${result.stderr}` : ''}` };
        };
        const proxies = { http_proxy: proxy, https_proxy: proxy, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, no_proxy: 'localhost,127.0.0.1,puppet,pi.sjtu.edu.cn' };
        return {
          kind: 'hpc',
          name: cluster,
          limit: MOVE_BYTES,
          canTakeSecret: false,
          paths: { work: `${root}/work`, code: `${root}/envs/code`, drive: `${root}/drive` },
          sh: shell(false),
          heavy: shell(true),
          // For commands that move much data (downloads, tar, rsync): the platform's data node.
          mover: shell('only'),
          // A folder of a run that went, by its owner's decision: what was written down as held in it is no more.
          wentWith: (path, by) => {
            for (const one of kept) if (!['sent', 'removed'].includes(one.state) && typeof one.held_at === 'string' && `${one.held_at}/`.startsWith(`${cluster}:${path}/`)) noteHeld(one.id, { state: 'removed', removed_at: iso(), removed_by: by, note: 'went with the folder of its run' });
          },
          // While the operator's server carries uploads, it brings the code as well: nothing of it passes this computer.
          // While it is on, code never goes from this computer: an account it cannot use is refused.
          shipCode: () => (uploadRelay.on() ? async (args) => { if (!relayFits(cluster)) throw relayUnfit(); return uploadRelay.code({ place: cluster, ...args }); } : undefined),
          ensureDrive: async () => {
            const value = await setup.state().catch(() => ({}));
            if (!driveSet(value.drive)) return { state: 'none', why: 'Google Drive is not set up at the console' };
            // Said before the job is handed in, not after hours of computing.
            const how = await reach(cluster);
            if (unreached(how) && !config.relay_here && !(uploadRelay.on() && relayFits(cluster))) return { state: 'none', why: `${noWay(how)}; without results the job can run and leave its files there` };
            return { state: 'cluster' };
          },
          plan: (args) => {
            const most = config.platforms[clusterOf(cluster)].limits.max_hours ?? Infinity;
            let plan = placed(clusterOf(cluster), args, of(cluster).seen?.queues, { defaultHours: Math.min(defaultHours(clusterOf(cluster)), most), presets: config.presets, best: bestFor(cluster) });
            if (openEnded(clusterOf(cluster))) plan = fullTime(plan, of(cluster).seen?.queues, most);
            const tight = roomNow(plan, { pi: queuesOf('pi'), siyuan: queuesOf('siyuan') });
            if (tight !== undefined) plan.notes.push(tight);
            const first = clusterOf(cluster) === 'siyuan' && places('pi').length > 0 ? choicesFor(plan, { pi: queuesOf('pi'), siyuan: queuesOf('siyuan') }).find((one) => one.cluster === 'pi' && roomOn(one, queuesOf('pi')?.[one.queue]) >= one.nodes) : undefined;
            if (first !== undefined) plan.notes.push(`pi comes first and has room for this now (${first.queue}): use hpc:pi, unless what it reads is on siyuan`);
            if (of(cluster).seen?.assoc?.arrears) plan.notes.push('the platform has taken the compute nodes of this account away (unpaid bills): the job will not start');
            // Billed is what it runs, not what it may run: what is expected of it says more.
            return { plan, cost: { ...costOf(plan), ...(plan.expected_hours === undefined ? {} : { expected: costOf({ ...plan, hours: plan.expected_hours }) }) } };
          },
          /** What Slurm itself says to it, without handing it in: when it would start, or why not. */
          estimate: async (plan) => {
            if (costly(cluster)) return {};
            Object.assign(plan, await fitTime(cluster, plan));
            // Each platform answers for its own queues only; one that is not logged in is left out.
            const choices = config.prefer_best ? choicesFor(plan, { pi: queuesOf('pi'), siyuan: queuesOf('siyuan') }) : [];
            const here = choices.filter((one) => one.cluster === clusterOf(cluster));
            const there = choices.filter((one) => one.cluster !== clusterOf(cluster));
            const other = there.length > 0 && places(there[0].cluster).length > 0 ? placeOf(there[0].cluster) : undefined;
            const [own, foreign] = await Promise.all([
              slurmSays(cluster, [plan, ...here]),
              other !== undefined && of(other).login.state === 'ok' ? slurmSays(other, there).catch(() => []) : [],
            ]);
            const told = own[0];
            const starts = new Map([...here.map((one, index) => [one, own[index + 1]?.at ?? null]), ...there.map((one, index) => [one, foreign[index]?.at ?? null])]);
            // Free nodes say more than Slurm's guess, which counts every job queued before as if it ran its full time.
            const room = (one) => roomOn(one, queuesOf(one.cluster)?.[one.queue]);
            const now = (one) => room(one) >= one.nodes;
            const nodesText = (count) => `${count} node${count === 1 ? '' : 's'}`;
            const others = choices.flatMap((one) => (starts.get(one) || now(one) ? [{ target: `hpc:${one.cluster === clusterOf(cluster) ? cluster : placeOf(one.cluster)}`, queue: one.queue, size: `${one.gpus > 0 ? `${one.gpus} x ${one.gpu}, ` : ''}${one.cpus} cores`, ...(now(one) ? { starts: `now: room on ${nodesText(room(one))}` } : { starts_at: iso(starts.get(one)) }) }] : []));
            return {
              ...(told.why && told.at === null ? { slurm_refuses: short(told.why, 240) } : now(plan) ? { starts: `now: room on ${nodesText(room(plan))}` } : told.at !== null ? { slurm_would_start_at: iso(told.at) } : {}),
              ...(others.length > 0 ? { choices: others } : {}),
            };
          },
          ensureRoom,
          fresh: () => fresh(clusterOf(cluster)),
          /** Takes the room of a command that is waited for; the answer gives it back. */
          hold: (plan) => {
            ensureRoom(plan);
            const entry = { cluster, plan };
            held.add(entry);
            return () => {
              held.delete(entry);
              outdated(cluster);
            };
          },
          /** How a command that is waited for runs: briefly on the login node, or with resources on a compute node. */
          launch: (args, seconds) => {
            // By hand it would pass the limits, the record and the follow-up by.
            const byHand = /(^|[\s;&|(`$])(sbatch|salloc|srun)\s/.test(String(args.command));
            const noResources = ['preset', 'queue', 'partition', 'cpus', 'gpus', 'mem_gb', 'nodes', 'tasks'].every((key) => args[key] === undefined);
            if (byHand && (args.host === 'data' || noResources)) throw new Refusal('USE_JOB', 'work for compute nodes is handed in with op job (queue, cpus, gpus, mem_gb, hours, array, after, options): it is then counted, followed and its results kept', {}, 409);
            if (args.host === 'data') return { where: `data node ${site(cluster).data}`, on: 'mover', seconds, before: 'ulimit -t 1800', prefix: 'nice -n 19 ionice -c3 ' };
            if (args.host !== undefined && args.host !== 'login') throw new Refusal('INVALID_ARGUMENT', 'host is login or data');
            if (['preset', 'queue', 'partition', 'cpus', 'gpus', 'mem_gb', 'nodes', 'tasks'].every((key) => args[key] === undefined)) {
              // Only what is known to be light runs on the login node (host login cannot change that), and only
              // while AGORA's own share there lasts: the platform locks the account for more.
              const kind = placeFor(args.command);
              const full = kind === 'login' && loginFull(cluster);
              if (kind === 'login' && !full) return { where: 'login node (light work only)', seconds: Math.min(seconds, 300), before: 'ulimit -t 30', prefix: 'nice -n 19 ' };
              if (kind === 'compute' && args.host !== 'data') {
                const plan = planned(clusterOf(cluster), { cpus: 1, hours: (seconds + 60) / 3600 }, of(cluster).seen?.queues, { presets: config.presets });
                return { where: `compute node of ${plan.queue} (computing is not done on a login node)`, plan, seconds, wait: 120, before: `unset SSL_CERT_FILE; ` + Object.entries(proxies).map(([key, value]) => `export ${key}=${q(value)}`).join('; '), prefix: `srun --quiet --immediate=120 --job-name=agora-exec ${slurmOptions(plan).map(q).join(' ')} ` };
              }
              const why = full ? `the login node's share (${loginBudget()} CPU s in 10 min) is used up` : kind === 'compute' ? 'asked' : 'not light work for a login node';
              return { where: `data node ${site(cluster).data} (${why})`, on: 'mover', seconds, before: 'ulimit -t 1800', prefix: 'nice -n 19 ionice -c3 ' };
            }
            if (args.array !== undefined || args.after !== undefined) throw new Refusal('INVALID_ARGUMENT', 'array and after need op job');
            const plan = planned(clusterOf(cluster), { ...args, hours: (seconds + 60) / 3600 }, of(cluster).seen?.queues, { presets: config.presets });
            return { where: `compute node of ${plan.queue}`, plan, seconds, wait: 120, before: `unset SSL_CERT_FILE; ` + Object.entries(proxies).map(([key, value]) => `export ${key}=${q(value)}`).join('; '), prefix: `srun --quiet --immediate=120 --job-name=agora-exec ${slurmOptions(plan).map(q).join(' ')} ` };
          },
          env: proxies,
          // A login node gives jobs the path of a certificate store that compute nodes lack.
          before: '[ -z "${SSL_CERT_FILE:-}" ] || [ -r "$SSL_CERT_FILE" ] || unset SSL_CERT_FILE',
          async submit(entry, { command, runner, driveMode }) {
            entry.plan = await fitTime(cluster, entry.plan).catch(() => entry.plan);
            let driveMount;
            if (driveMode !== undefined) {
              // Relaying helps a copy, not a mount.
              const how = await reach(cluster);
              if (unreached(how)) throw new Refusal('DRIVE_UNREACHABLE', noWay(how), {}, 409);
              const given = await clusterDrive(cluster);
              const a = `${entry.run_dir}/.agora`;
              driveMount = `${placeRemote(given, `${a}/${SECRET}`)}\nprintf '%s' ${q(b64(driveScript()))} | base64 -d > "$A/drive.sh"`;
            }
            const handed = await submit({ cluster, plan: entry.plan, runId: entry.run_id, name: entry.name, runDir: entry.run_dir, command, runner, driveMount, owner: entry.owner });
            const job = driveMount === undefined ? undefined : Object.values(ledger).find((one) => one.run_id === entry.run_id);
            if (job !== undefined) {
              if (of(cluster).lent !== undefined) job.drive_lent = true;
              if (entry.plan.array !== undefined) job.drive_conf = `${entry.run_dir}/.agora/${SECRET}`;
              saveJobs();
            }
            return handed;
          },
          /** What the runner does around the command when the job is to see Drive. */
          /** Said before the job is paid for. */
          driveNote: (args) => {
            if (args.results && goesByRelay(cluster)) return relayFits(cluster) ? `results go to Drive through the operator's server ${uploadRelay.host()}` : relayUnfit().message;
            if (of(cluster).uploads?.state !== 'text' || !config.drive_opened || !(args.results || args.drive)) return undefined;
            return `${LOGIN_TEXT.text_only}${config.relay_here ? '; results are then copied through this computer' : ''}`;
          },
          driveHooks: async (runDir, asked, array = false) => {
            const { folder = '', read_only = !unreached(await reach(cluster)) && await uploadsOf(cluster).catch(() => 'unknown') === 'text' } = typeof asked === 'object' ? asked : {};
            const shown = folder === '' ? '' : drivePath(folder);
            const a = `${runDir}/.agora`;
            const at = `${runDir}/drive`;
            // The parts of an array share the folder, not the mount: each has its own place, access file and cache.
            const dir_ = array ? `${q(a)}/"drive-$SLURM_ARRAY_TASK_ID"` : q(a);
            const at_ = array ? `${q(at)}/"$SLURM_ARRAY_TASK_ID"` : q(at);
            return {
              path: at,
              before: `export PATH=${q(`${root}/bin`)}:$PATH ${netEnv(cluster)}
${array ? `export DRIVE_DIR=${at_}; mkdir -p ${dir_}; cp -Pp ${q(`${a}/${SECRET}`)} ${dir_}/${SECRET}\n` : ''}if ! bash ${q(`${a}/drive.sh`)} mount ${q(`gdrive:${shown}`)} ${at_} ${dir_}/${SECRET} ${dir_}/rclone${read_only === true ? ' ro' : ''} >> "$L" 2>&1; then
  echo '[agora] Drive could not be mounted here: the command was not started' >> "$L"
  echo 75 > "$A/exit"; echo ended > "$A/phase"; exit 0
fi`,
              after: `bash ${q(`${a}/drive.sh`)} unmount ${at_} ${dir_}/${SECRET} ${dir_}/rclone >> "$L" 2>&1 || { [ "$E" != 0 ] || E=74; echo '[agora] not all was in Drive when the job ended: see the cache in its folder' >> "$L"; }`,
            };
          },
          look: (entry) => lookRun({ cluster, job_id: entry.slurm_id, run_dir: entry.run_dir, plan: entry.plan }),
          /**
           * A job that has waited: moved to a queue of the same platform that has room for it now, as
           * it is (only the queue changes), where the caller left the queue to AGORA; else what to do
           * meanwhile, said once. Its files are on this platform, so it does not leave it.
           */
          waiting: async (entry, { move }) => {
            const job = ledger[`${cluster}:${entry.slurm_id}`];
            if (job === undefined || job.ended_at) return undefined;
            await look(cluster, { maxAgeMs: 60_000 }).catch(() => undefined);
            const here = clusterOf(cluster);
            const live = { pi: queuesOf('pi'), siyuan: queuesOf('siyuan') };
            const plan = job.plan;
            const minutes = Math.max(1, Math.round((Date.now() - Date.parse(job.submitted_at)) / 60_000));
            if (roomOn(plan, live[here]?.[plan.queue]) > 0) return undefined;
            const same = (one) => slurmOptions(one).filter((option) => !option.startsWith('--partition=')).join(' ');
            if (move && !plan.array) {
              const grade = (queue) => CLUSTERS[here].queues[queue]?.grade ?? 0;
              const fits = Object.keys(CLUSTERS[here].queues).filter((queue) => queue !== plan.queue).flatMap((queue) => {
                try {
                  // Time that was only taken because the queue gave it may shrink to what the other one gives.
                  const hours = plan.full ? Math.min(plan.hours, longestOf(here, queue, live[here])) : plan.hours;
                  if (plan.full && hours < Math.min(plan.hours, plan.expected_hours ?? 24)) return [];
                  const next = { ...plan, queue, hours, notes: [] };
                  // What the job would be asked as there: the same, but for the queue.
                  const fresh = planJob(here, { queue, nodes: plan.nodes, tasks: plan.tasks, cpus: plan.cpus, gpus: plan.gpus, mem_gb: plan.mem_gb, hours }, live[here], { presets: config.presets });
                  const room = roomOn(next, live[here]?.[queue]);
                  return room > 0 && same(fresh) === same(next) && !CLUSTERS[here].queues[queue].test_only ? [{ next, room }] : [];
                } catch {
                  return [];
                }
              }).sort((a, b) => grade(b.next.queue) - grade(a.next.queue) || b.room - a.room);
              for (const { next } of fits) {
                const { code } = await sh(cluster, `scontrol update JobId=${job.job_id} Partition=${next.queue}${next.hours === plan.hours ? '' : ` TimeLimit=${slurmTime(next.hours)}`} 2>&1`, { retry: true }).catch(() => ({ code: 1 }));
                if (code !== 0) continue;
                job.plan = { ...plan, queue: next.queue, hours: next.hours };
                saveJobs();
                outdated(cluster);
                remember(`job ${cluster}:${job.job_id} moved ${plan.queue} -> ${next.queue} after ${minutes} min`, entry.owner?.window ?? entry.owner?.label ?? 'session');
                return { plan: job.plan, text: `${entry.name} (${entry.run_id}) waited ${minutes} min on ${plan.queue}, where no node had room: moved to ${next.queue}, which has room for it now (same size).` };
              }
            }
            const other = here === 'pi' ? 'siyuan' : 'pi';
            const there = choicesFor(plan, live).filter((one) => one.cluster === other && roomOn({ ...plan, ...one.plan, queue: one.queue }, live[other]?.[one.queue]) > 0)[0];
            return { text: `${entry.name} (${entry.run_id}) has waited ${minutes} min on ${here} ${plan.queue}: no node ${move ? 'of this platform ' : 'of that queue '}has room for it now. It stays queued${move ? ' and AGORA moves it when another queue here gets room' : ' (the queue was named)'}. Do not wait for it: go on with other work${there ? `, or stop it and run it on hpc:${other} (${there.queue} has room now)` : ''}, or on Thunder or Colab if the work cannot wait.` };
          },
          /** What to say of a job that runs longer than expected, or for days: nobody else ends one that hangs. `told`: how often it was said. */
          overdue: (entry, told) => {
            const job = ledger[`${cluster}:${entry.slurm_id}`];
            if (job === undefined || !job.began_at || job.ended_at) return undefined;
            const { hours, expected_hours: expected, queue } = job.plan;
            const ran = (Date.now() - Date.parse(job.began_at)) / 3600_000;
            if (!longRun(job.plan, ran, told)) return undefined;
            return `${entry.name} (${entry.run_id}) has run ${round(ran, 1)} h on ${clusterOf(cluster)} ${queue}${expected === undefined ? '' : `, ${round(expected)} h were expected`}. It may go on until ${iso(Date.parse(job.began_at) + hours * 3600_000)}. Look at it (compute_exec poll): leave it if it makes progress, stop it if it hangs or its work is done.`;
          },
          stop: (entry, by) => cancel(ledger[`${cluster}:${entry.slurm_id}`] ?? { cluster, job_id: entry.slurm_id }, by),
          ...(b2?.set() ? {
            /** Results to Backblaze B2 first, at the path they would have below MyDrive. */
            toB2: async (from, path, runId) => {
              const copy = { cluster, state: 'running', id: runId };
              resultCopies.add(copy);
              try {
                return await storeTo(cluster, from, path, { id: runId, by: runId });
              } catch (error) {
                return { code: 1, detail: error.message };
              } finally {
                resultCopies.delete(copy);
              }
            },
          } : {}),
          /**
           * Results that stay on the supercomputer (what is computed here is kept here; only the
           * important leaves): counted, and written down under held with where they would go.
           */
          keep: async (from, drive, runId, copyOwner) => {
            const seen = await sh(cluster, `cd ${q(from)} 2>/dev/null && find . -type f -printf '%s\\n' | awk '{ n += 1; b += $1 } END { print "KEPT " n + 0 " " b + 0 }' && ${MANIFEST}`, { data: true, retry: true }).catch((error) => ({ stdout: '', why: short(error.message, 120) }));
            const [, files, bytes] = /KEPT (\d+) (\d+)/.exec(seen.stdout) ?? [];
            if (files === undefined) {
              noteHeld(`run_${runId}`, { kind: 'results', state: 'kept', source: `results of run ${runId}`, held_at: `${cluster}:${from}`, for_drive: `MyDrive/${drive}`, files: undefined, bytes: undefined, manifest: undefined, by: 'agora', session_id: copyOwner?.session_id, note: 'kept on the supercomputer, not on B2 or Drive (not counted: the node did not answer); when it is important: hpc_call drive copy sends it to Drive' });
              return { at: `${cluster}:${from}`, why: `not counted: ${seen.why ?? 'the node did not answer'}` };
            }
            const manifest = /MANIFEST ([0-9a-f]{64})/.exec(seen.stdout)?.[1];
            noteHeld(`run_${runId}`, { kind: 'results', state: 'kept', source: `results of run ${runId}`, held_at: `${cluster}:${from}`, for_drive: `MyDrive/${drive}`, files: Number(files), bytes: Number(bytes), ...(manifest ? { manifest } : {}), by: 'agora', session_id: copyOwner?.session_id, note: 'kept on the supercomputer, not on B2 or Drive; when it is important: hpc_call drive copy sends it to Drive' });
            return { at: `${cluster}:${from}`, files: Number(files), bytes: Number(bytes) };
          },
          toDrive: async (from, drive, runId, copyOwner) => {
            if (capHolds()) return { code: 1, capped: true, detail: notTried(), resend: queueResend({ cluster, there: from, drive, owner: copyOwner, by: 'agora', detail: notTried(), run_id: runId, untried: true }).entry.id };
            // Counted among what needs the access lent there: it may take longer than that lasts.
            const copy = { cluster, state: 'running', id: runId };
            resultCopies.add(copy);
            try {
              const done = await moveData(cluster, 'to_drive', from, drive, { id: runId });
              if (!stopped) void done.clear?.();
              if (done.code !== 0 && (done.capped || DRIVE_CAP.test(String(done.detail)) || NOT_LET_IN.test(String(done.detail)))) {
                const { entry } = queueResend({ cluster, there: from, drive, owner: copyOwner, by: 'agora', detail: done.detail, run_id: runId });
                return { ...done, resend: entry.id };
              }
              return done;
            } catch (error) {
              if (NOT_LET_IN.test(String(error.message))) {
                const { entry } = queueResend({ cluster, there: from, drive, owner: copyOwner, by: 'agora', detail: error.message, run_id: runId });
                return { code: 1, detail: error.message, resend: entry.id };
              }
              return { code: 1, detail: error.message };
            } finally {
              resultCopies.delete(copy);
            }
          },
        };
      },
      followed(fn) {
        liveRuns = fn;
      },
      forOperator(fn) {
        operatorJob = fn;
      },
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      for (const { child } of mounts.values()) child.kill();
      for (const entry of transfers.values()) entry.child?.kill();
      for (const child of relays) child.kill();
      for (const one of asking.values()) clearTimeout(one.timer);
      uploadRelay.stop();
      pool.stop();
      desk.stop();
      await portal.stop();
    },
  };
}
