// Link to Cockpit Tools (https://github.com/jlcodes99/cockpit-tools), a desktop
// program that keeps several accounts of one application and starts further
// instances of it, each pointed at a folder of its own.
//
// The control service tells accounts apart by that folder. What it cannot know
// by itself is who is behind a folder and how much of the vendor's quota that
// account has left. Cockpit knows both, and says so through its own MCP server
// (cockpit-mcp.mjs) or, where it has none, its command line (cockpit-cli ... --json);
// both talk to the running desktop program.
// Which folder belongs to which account is in its register of instances.
//
// Every few minutes this module asks and tells the control service: the accounts
// Cockpit manages (a shortened name, the plan, the quota window that is
// tightest), and which of its folders runs under which of them. Whether the sign-in in a
// folder still holds is told from times alone: when it was written, and when Cockpit's
// log says it renewed the account. No credential file is opened, no token read. Names are shortened here, so that a full
// address never leaves this process. The application's usual account (the one
// outside Cockpit's instance folders) is not assumed to be Cockpit's: the
// operator says in the console which of the accounts it is, if any.
//
// ACM_COCKPIT=off switches the link off; ACM_COCKPIT_CLI names the command line
// (a path, or a JSON list of program and arguments); COCKPIT_TOOLS_DATA_DIR is
// Cockpit's own variable for where its data is.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { openCockpitMcp } from './cockpit-mcp.mjs';
import { replacedInstances } from './instance-clean.mjs';

// Cockpit's name of a platform, and the application it is here.
const APP_OF_PLATFORM = { codex: 'codex', claude: 'claude' };
// What its command line calls the platform, where that differs from the name of the register.
const CLI_PLATFORM = { claude: 'claude_manager' };
// The folder an application uses when nobody points it elsewhere.
const USUAL_FOLDER = { codex: '.codex', claude: '.claude' };
const CLI_NAMES = process.platform === 'win32' ? ['cockpit-cli.exe', 'cockpit-cli-bundled.exe', 'cockpit-cli.cmd'] : ['cockpit-cli'];
const CALL_TIMEOUT_MS = 15_000;
// Asking Cockpit to read a quota anew goes to the vendor and takes longer.
const REFRESH_TIMEOUT_MS = 60_000;
// A reading older than this, or one that failed, is read anew by itself, at most this often per account.
const REFRESH_AFTER_MS = 30 * 60_000;
// Platforms whose quotas Cockpit reads: for the others (Claude) every reading says "failed", which says nothing.
const QUOTA_READ = new Set(['codex']);
// A reading older than this says nothing about now.
const QUOTA_MAX_AGE_MS = 6 * 3600_000;
const MAX_ACCOUNTS = 24;
// Cockpit does not answer while it is updated or restarted: what it said last stands this long.
const KEEP_LAST_MS = 10 * 60_000;
// A Codex sign-in serves this long after it was written. Cockpit renews the ones it keeps
// about two days before that, which ends every older copy: a copy cannot be renewed again.
const SIGN_IN_MS = 10 * 86_400_000;
const AFTER_RENEWAL_MS = 2 * 86_400_000;
// The vendor tells the same reset a second earlier or later from one reading to the next.
const SAME_RESET_MS = 5 * 60_000;

/** "abcdef@example.com" as "abc...@example.com": enough to tell accounts apart, not the address. */
export function shortName(name) {
  const text = String(name ?? '').trim();
  const at = text.indexOf('@');
  if (at <= 0) {
    return text.slice(0, 40);
  }
  return `${[...text.slice(0, at)].slice(0, 3).join('')}...${text.slice(at)}`.slice(0, 48);
}

/** The name the control service gives the account of a folder: the folder's own name. */
export function poolOf(folder) {
  return String(folder ?? '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop().slice(0, 64);
}

/** A time as Cockpit writes it (seconds or milliseconds since 1970, or a text), as RFC 3339; undefined when it is none. */
function timeOf(value) {
  const at = typeof value === 'number' ? (value > 1e12 ? value : value * 1000) : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : undefined;
}

/**
 * Why an answer of "account quota" has nothing to go by: "failed" (Cockpit could not read it,
 * e.g. a key that is no longer accepted), "stale" (Cockpit marks its reading as out of date)
 * or "old" (read too long ago), with when it was last read. {} when there is no such reason.
 */
export function quotaProblem(answer, now = Date.now()) {
  const quota = answer?.quota;
  if (quota === null || typeof quota !== 'object') {
    return { problem: 'failed' };
  }
  const read = timeOf(quota.updatedAt ?? quota.updated_at);
  const when = read === undefined ? {} : { read_at: read };
  if (quota.status === 'failed' || quota.status === 'error') {
    return { problem: 'failed', ...when };
  }
  if (quota.status === 'stale') {
    return { problem: 'stale', ...when };
  }
  if (read !== undefined && now - Date.parse(read) > QUOTA_MAX_AGE_MS) {
    return { problem: 'old', ...when };
  }
  return {};
}

/** Whether a reading is worth asking Cockpit to take anew. */
export function wantsRefresh(answer, now = Date.now()) {
  const quota = answer?.quota;
  const read = timeOf(quota?.updatedAt ?? quota?.updated_at);
  return quota?.status !== 'available' || read === undefined || now - Date.parse(read) > REFRESH_AFTER_MS;
}

/**
 * What matters of one answer of "account quota": the window that is tightest
 * ({left, resets_at, window_minutes}, and reset_credits: how often the account may have its
 * quota reset at once), or what is left on a prepaid key ({balance}). Cockpit
 * names the windows differently per platform, so every object that carries a
 * remaining percentage counts as one. {} when the answer says nothing usable.
 */
export function quotaOf(answer, now = Date.now()) {
  const quota = answer?.quota;
  if (quota === null || typeof quota !== 'object' || !['available', 'stale'].includes(quota.status)) {
    return {};
  }
  const read = timeOf(quota.updatedAt ?? quota.updated_at);
  if (read !== undefined && now - Date.parse(read) > QUOTA_MAX_AGE_MS) {
    return {};
  }
  const windows = [];
  const walk = (value, depth) => {
    if (value === null || typeof value !== 'object' || depth > 3) {
      return;
    }
    const left = value.remainingPercent ?? value.remaining_percent ?? (typeof (value.usedPercent ?? value.used_percent) === 'number' ? 100 - (value.usedPercent ?? value.used_percent) : undefined);
    if (typeof left === 'number' && Number.isFinite(left)) {
      const minutes = value.windowMinutes ?? value.window_minutes;
      windows.push({ left: Math.max(0, Math.min(100, Math.round(left))), resets_at: timeOf(value.resetAt ?? value.reset_at ?? value.resetTime ?? value.reset_time), ...(Number.isInteger(minutes) && minutes > 0 ? { window_minutes: minutes } : {}) });
      return;
    }
    for (const [name, inner] of Object.entries(value)) {
      if (name !== 'rawData' && name !== 'raw_data') {
        walk(inner, depth + 1);
      }
    }
  };
  walk(quota.data, 0);
  if (windows.length > 0) {
    // The tightest window decides; of two equally tight ones, the one that comes back later.
    windows.sort((a, b) => a.left - b.left || (b.resets_at ?? '').localeCompare(a.resets_at ?? ''));
    const credits = quota.data?.resetCreditsAvailable;
    return { ...windows[0], ...(Number.isInteger(credits) && credits > 0 ? { reset_credits: credits } : {}) };
  }
  const usage = quota.data?.providerUsage ?? quota.data?.provider_usage;
  const money = usage?.remaining ?? usage?.balance;
  return typeof money === 'number' && Number.isFinite(money) ? { balance: money.toFixed(2) } : {};
}

/** The reset as it was told before, when `resets` is the same one but for the jitter of the reading. */
export function steadyReset(before, resets) {
  return before !== undefined && Math.abs(Date.parse(resets) - Date.parse(before)) <= SAME_RESET_MS ? before : resets;
}

const RENEWAL_BEGINS = /^(\S+)\s.*Codex Token Authority 开始刷新: account_id=([\w-]+),.*reason=(.*)$/;
// The sign-in was past its time, or OpenAI already turned it away (quota API returned 401).
const SIGN_IN_WAS_OVER = /过期|\b401\b/;
const RENEWAL_DONE = /^(\S+)\s.*Codex Token Authority 刷新成功: account_id=([\w-]+)/;

/**
 * Follows Cockpit's own log for when it last renewed the sign-in of each account:
 * read() resolves to Map(account id -> {at, expired}); `expired` says that the sign-in before
 * it had run out already. Each file is read once, then only what was added to it.
 */
export function renewalLog(dataDir) {
  const seen = new Map();
  const begun = new Map();
  const renewed = new Map();
  const line = (text) => {
    const [, begins, starting, reason] = RENEWAL_BEGINS.exec(text) ?? [];
    if (starting !== undefined) {
      begun.set(starting, { at: begins, expired: SIGN_IN_WAS_OVER.test(reason) });
      return;
    }
    const [, done, account] = RENEWAL_DONE.exec(text) ?? [];
    // Cockpit writes nine digits of a second; three are what a date takes.
    const at = Date.parse((done ?? '').replace(/(\.\d{3})\d+/, '$1'));
    if (Number.isFinite(at) && at >= (renewed.get(account)?.at ?? 0)) {
      renewed.set(account, { at, expired: begun.get(account)?.expired === true });
    }
  };
  return {
    async read() {
      const folder = join(dataDir, 'logs');
      const names = await readdir(folder).catch(() => []);
      for (const name of names.filter((entry) => /^app\.log\.\d{4}-\d\d-\d\d$/.test(entry)).sort()) {
        const file = await open(join(folder, name), 'r').catch(() => undefined);
        if (file === undefined) {
          continue;
        }
        try {
          let { offset, rest } = seen.get(name) ?? { offset: 0, rest: Buffer.alloc(0) };
          const { size } = await file.stat();
          if (size < offset) {
            offset = 0;
            rest = Buffer.alloc(0);
          }
          while (offset < size) {
            const part = Buffer.alloc(Math.min(1024 * 1024, size - offset));
            const { bytesRead } = await file.read(part, 0, part.length, offset);
            if (bytesRead === 0) {
              break;
            }
            offset += bytesRead;
            const all = Buffer.concat([rest, part.subarray(0, bytesRead)]);
            const end = all.lastIndexOf(10) + 1;
            rest = Buffer.from(all.subarray(end));
            const whole = all.subarray(0, end);
            if (whole.includes('Codex Token Authority')) {
              for (const text of whole.toString('utf8').split('\n')) {
                line(text.trimEnd());
              }
            }
          }
          seen.set(name, { offset, rest });
        } catch {
          // What was read before stands; the rest is read next time.
        } finally {
          await file.close().catch(() => undefined);
        }
      }
      return renewed;
    },
  };
}

/** Whether an account of Cockpit's is a prepaid key, not a sign-in. */
function keyedAccount(id, plan) {
  return /api.?key/i.test(String(plan ?? '')) || /^[a-z]+_apikey_/i.test(id);
}

/** Whether Cockpit renews the sign-ins it keeps by itself: its own setting, on unless switched off. */
function renewsByItself(dataDir) {
  try {
    return JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')).token_keeper_enabled !== false;
  } catch {
    return false;
  }
}

/**
 * Whether the sign-in in an instance's folder still holds. Cockpit renews an account in its
 * own store and writes that to a folder only when the instance is started there; until then
 * the folder has the older copy, which serves until it runs out and cannot be renewed ("refresh
 * token was already used"). {signed_out: true} once it has run out, {sign_in_until} while
 * an outdated copy still serves, {} when nothing is known against it.
 */
export function signInOf({ folder, account, renewal, keeper, now = Date.now() }) {
  let written;
  try {
    const mark = JSON.parse(readFileSync(join(folder, '.cockpit_codex_auth.json'), 'utf8'));
    if ((mark.credential_account_id ?? mark.account_id) !== account) {
      return {};
    }
    written = statSync(join(folder, 'auth.json')).mtimeMs;
  } catch {
    return {};
  }
  const oldest = written + SIGN_IN_MS;
  const outdated = renewal !== undefined && renewal.at > written;
  if (!outdated && !(keeper && now >= oldest)) {
    return {};
  }
  const until = outdated ? Math.min(oldest, renewal.at + (renewal.expired ? 0 : AFTER_RENEWAL_MS)) : oldest;
  return now >= until ? { signed_out: true } : { sign_in_until: new Date(until).toISOString() };
}

/** Where Cockpit keeps its data, or undefined when it is not on this computer. */
export function dataDirOf(env = process.env) {
  const named = env.COCKPIT_TOOLS_DATA_DIR;
  const folder = typeof named === 'string' && named !== '' ? named : join(homedir(), '.cockpit_tools');
  return existsSync(folder) ? folder : undefined;
}

/**
 * The instances Cockpit has on record: [{platform, folder, account_id}]. From its
 * register (a SQLite file, opened for reading only), or, where this Node cannot
 * read SQLite, from the lists it keeps beside it.
 */
export async function instancesOf(dataDir) {
  const found = [];
  const register = join(dataDir, 'instance_registry.sqlite');
  if (existsSync(register)) {
    let database;
    // The module announces that it is experimental; that is no news for the service's log.
    const emit = process.emitWarning;
    try {
      process.emitWarning = () => undefined;
      const { DatabaseSync } = await import('node:sqlite');
      database = new DatabaseSync(register, { readOnly: true });
      for (const row of database.prepare('SELECT registry, instance_id, user_data_dir, account_id FROM instance_profiles ORDER BY registry, position LIMIT 201').all()) {
        found.push({ platform: String(row.registry).replace(/_instances\.json$/, ''), instance: String(row.instance_id), folder: String(row.user_data_dir ?? ''), account_id: row.account_id === null ? '' : String(row.account_id) });
      }
      // Check for truncation before other platforms and default folders are filtered out.
      found.complete = found.length <= 200;
      if (!found.complete) found.pop();
      return found;
    } catch {
      found.length = 0;
    } finally {
      process.emitWarning = emit;
      try {
        database?.close();
      } catch {
        // Nothing was open.
      }
    }
  }
  for (const platform of Object.keys(APP_OF_PLATFORM)) {
    try {
      const listed = JSON.parse(readFileSync(join(dataDir, `${platform}_instances.json`), 'utf8')).instances;
      for (const entry of Array.isArray(listed) ? listed : []) {
        found.push({ platform, instance: String(entry.id ?? ''), folder: String(entry.userDataDir ?? ''), account_id: String(entry.bindAccountId ?? '') });
      }
    } catch {
      // No such list.
    }
  }
  return found;
}

function execute(file, args, timeoutMs = CALL_TIMEOUT_MS) {
  return new Promise((done, fail) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => (error ? fail(error) : done(stdout)));
  });
}

/**
 * Cockpit's command line as [program, ...arguments], or undefined: the one named
 * in ACM_COCKPIT_CLI, one on the PATH, the one Cockpit installs for other programs, or
 * the one beside the running desktop program.
 */
export async function findCli(env = process.env) {
  const named = env.ACM_COCKPIT_CLI;
  if (typeof named === 'string' && named !== '') {
    try {
      const list = JSON.parse(named);
      if (Array.isArray(list) && list.length > 0 && list.every((part) => typeof part === 'string')) {
        return list;
      }
    } catch {
      // A plain path.
    }
    return existsSync(named) ? [named] : undefined;
  }
  for (const folder of String(env.PATH ?? env.Path ?? '').split(delimiter)) {
    for (const name of CLI_NAMES) {
      if (folder !== '' && existsSync(join(folder, name))) {
        return [join(folder, name)];
      }
    }
  }
  if (process.platform === 'win32') {
    const installed = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Cockpit Tools', 'bin', CLI_NAMES[0]) : '';
    if (installed !== '' && existsSync(installed)) {
      return [installed];
    }
    try {
      const path = (await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Process cockpit-tools -ErrorAction SilentlyContinue | Select-Object -First 1).Path'], 10_000)).trim();
      for (const name of CLI_NAMES) {
        if (path !== '' && existsSync(join(dirname(path), name))) {
          return [join(dirname(path), name)];
        }
      }
    } catch {
      // Not running, or not to be asked.
    }
  }
  return undefined;
}

/** What is asked of Cockpit in one round, whichever way it answers: {way, list, selected, quota, close}. */
async function askCockpit(command) {
  const mcp = await openCockpitMcp(command);
  if (mcp !== undefined) {
    return {
      way: 'mcp',
      list: async (platform) => (await mcp.ask('list_accounts', { platform }, CALL_TIMEOUT_MS)).accounts,
      selected: async () => (await mcp.ask('get_codex_default_status', {}, CALL_TIMEOUT_MS)).boundAccountId,
      quota: (platform, accountId, refresh) => mcp.ask(refresh ? 'refresh_account_quota' : 'get_account_quota', { platform, accountId }, refresh ? REFRESH_TIMEOUT_MS : CALL_TIMEOUT_MS),
      close: mcp.close,
    };
  }
  const ask = async (args, timeoutMs = CALL_TIMEOUT_MS) => JSON.parse(await execute(command[0], [...command.slice(1), ...args, '--json'], timeoutMs));
  return {
    way: 'cli',
    list: (platform) => ask(['account', 'list', platform]),
    selected: async () => (await ask(['account', 'codex-status'])).boundAccountId,
    quota: (platform, id, refresh) => (refresh ? ask(['account', 'quota', platform, id, '--refresh'], REFRESH_TIMEOUT_MS) : ask(['account', 'quota', platform, id])),
    close: () => undefined,
  };
}

/**
 * One look: {accounts, known, problem}, as the control service is told it.
 * `known` is every account Cockpit manages for an application here, as its account
 * list shows them: {app, key, account, plan, left?, resets_at?, balance?, current?}.
 * `accounts` is one entry per instance folder: {app, pool, home, key} and, where the
 * account is known, the same fields. `key` is the same for one account wherever it
 * appears, and nothing that leads back to it.
 */
// When each account was last read anew at Cockpit, by "<platform>/<id>": kept for the life of the gateway.
const refreshedAt = new Map();
// The reset told last per account.
const resets = new Map();

/**
 * `refresh`: "stale" reads anew, at Cockpit, an account whose reading failed or is old (at
 * most every REFRESH_AFTER_MS); "all" reads every account anew now, which also tests that
 * each still works. `checked` says how each account came out.
 */
export async function readAccounts({ env = process.env, cli, dataDir = dataDirOf(env), now = Date.now(), refresh = 'none', renewals = new Map() } = {}) {
  if (dataDir === undefined) {
    return { accounts: [], known: [], problem: 'Cockpit Tools has no data on this computer' };
  }
  const listed = await instancesOf(dataDir);
  const instances = listed.filter((entry) => {
    const app = APP_OF_PLATFORM[entry.platform];
    // The usual account is not a folder of Cockpit's: which of its accounts that is, the operator says.
    return app !== undefined && entry.folder !== '' && entry.instance !== '__default__' && poolOf(entry.folder) !== USUAL_FOLDER[app];
  });
  const command = cli ?? (await findCli(env));
  const checked = [];
  const keyOf = (platform, id) => createHash('sha256').update(`${platform}/${id}`).digest('hex').slice(0, 6);
  let problem;
  let way;
  const told = new Map();
  if (command === undefined) {
    problem = 'the command line of Cockpit Tools was not found (set ACM_COCKPIT_CLI, or start Cockpit Tools)';
  } else {
    const tool = await askCockpit(command);
    way = tool.way;
    try {
      for (const platform of Object.keys(APP_OF_PLATFORM)) {
        const named = CLI_PLATFORM[platform] ?? platform;
        let listed;
        try {
          listed = await tool.list(named);
        } catch (error) {
          // An application nobody runs through Cockpit is no problem.
          if (instances.some((entry) => entry.platform === platform)) {
            problem = `Cockpit Tools did not answer for ${platform}: ${String(error.message).split('\n')[0].slice(0, 120)}`;
          }
          continue;
        }
        // The account Cockpit itself has selected for the application, where it says so.
        let selected;
        if (platform === 'codex') {
          try {
            selected = await tool.selected();
          } catch {
            selected = undefined;
          }
        }
        for (const account of (Array.isArray(listed) ? listed : []).slice(0, MAX_ACCOUNTS)) {
          if (typeof account?.id !== 'string' || told.size >= 2 * MAX_ACCOUNTS) {
            continue;
          }
          const key = keyOf(platform, account.id);
          const keyed = keyedAccount(account.id, account.plan);
          const entry = { app: APP_OF_PLATFORM[platform], key, account: keyed ? `API key ${key}` : shortName(account.email ?? account.name), plan: String(account.plan ?? '').toLowerCase().slice(0, 24) };
          const id = `${platform}/${account.id}`;
          let answer;
          let refreshed = false;
          try {
            answer = await tool.quota(named, account.id, false);
          } catch {
            answer = undefined;
          }
          // A prepaid key is read by Cockpit itself; its command line refuses to read one anew (quota_unsupported).
          if (QUOTA_READ.has(platform) && !keyed && (refresh === 'all' || (refresh === 'stale' && wantsRefresh(answer, now) && now - (refreshedAt.get(id) ?? 0) > REFRESH_AFTER_MS))) {
            refreshedAt.set(id, now);
            try {
              answer = await tool.quota(named, account.id, true);
              refreshed = true;
            } catch {
              // What Cockpit had before stands.
            }
          }
          const reading = answer === undefined ? {} : quotaOf(answer, now);
          if (reading.resets_at !== undefined) {
            reading.resets_at = steadyReset(resets.get(id), reading.resets_at);
            resets.set(id, reading.resets_at);
          }
          // A stale percentage must not clear a limit reported by the client.
          const problem = QUOTA_READ.has(platform) ? quotaProblem(answer, now) : {};
          // A sound reading says when it was taken too: a client's older word that the quota was
          // used up does not stand against it.
          const readAt = Object.keys(reading).length > 0 ? timeOf(answer?.quota?.updatedAt ?? answer?.quota?.updated_at) : undefined;
          Object.assign(entry, reading, problem, readAt === undefined ? {} : { read_at: readAt });
          checked.push({ app: entry.app, account: entry.account, ok: problem.problem === undefined, ...(problem.problem ? { problem: problem.problem } : {}), ...(refreshed ? { refreshed: true } : {}), ...(QUOTA_READ.has(platform) ? {} : { untested: true }) });
          if (account.id === selected) {
            entry.current = true;
          }
          told.set(`${platform}/${account.id}`, entry);
        }
      }
    } finally {
      tool.close();
    }
  }
  const accounts = [];
  const keeper = dataDir !== undefined && renewsByItself(dataDir);
  for (const entry of instances.slice(0, MAX_ACCOUNTS)) {
    const folder = { app: APP_OF_PLATFORM[entry.platform], pool: poolOf(entry.folder), home: entry.folder };
    if (entry.account_id !== '' && !entry.account_id.startsWith('__')) {
      const { app, current, ...known } = told.get(`${entry.platform}/${entry.account_id}`) ?? { key: keyOf(entry.platform, entry.account_id) };
      Object.assign(folder, known);
    }
    // A Codex folder without AGORA's MCP entry: tasks started there cannot use AGORA's tools.
    if (folder.app === 'codex' && lacksAgora(entry.folder)) folder.no_tools = true;
    // A prepaid key does not run out with time.
    if (folder.app === 'codex' && command !== undefined && !keyedAccount(entry.account_id, folder.plan)) {
      Object.assign(folder, signInOf({ folder: entry.folder, account: entry.account_id, renewal: renewals.get(entry.account_id), keeper, now }));
    }
    accounts.push(folder);
  }
  return { accounts, known: [...told.values()], problem, way, checked, complete: listed.complete === true && instances.length <= MAX_ACCOUNTS };
}

/** Whether a Codex folder's config.toml has no [mcp_servers.acm] table (a missing file counts as none). */
export function lacksAgora(folder) {
  try {
    return !/^\s*\[mcp_servers\.acm\][ \t]*(?:#.*)?$/m.test(readFileSync(join(folder, 'config.toml'), 'utf8'));
  } catch {
    return true;
  }
}

/**
 * Tells the control service every `intervalMs` what Cockpit says about its instance
 * folders. Quiet on a computer without Cockpit. Returns a function that stops it.
 */
export function startCockpitLink({ coreUrl, adminToken, intervalMs = 120_000, say, env = process.env }) {
  let busy = Promise.resolve();
  let running = false;
  let last = '';
  let told = false;
  // When Cockpit last answered in full, and whether its silence since was said.
  let answered = 0;
  let log;
  let signIns = [];
  let folders = [];
  async function round(refresh = 'stale') {
    if (running && refresh !== 'all' && refresh !== 'told') {
      return undefined;
    }
    // One reading at a time; one that was asked for waits for the one under way.
    const turn = busy.then(() => once(refresh));
    busy = turn.catch(() => undefined);
    return turn;
  }
  async function once(refresh) {
    running = true;
    try {
      const dataDir = dataDirOf(env);
      // Never there: nothing to say. Gone since: say so once, so that what was told is dropped.
      if (dataDir === undefined && !told) {
        return { checked: [], problem: 'Cockpit Tools has no data on this computer' };
      }
      log ??= dataDir === undefined ? undefined : renewalLog(dataDir);
      const { accounts, known, problem, way, checked, complete } = await readAccounts({ env, dataDir, refresh, renewals: await log?.read() });
      if (problem !== undefined && dataDir !== undefined && refresh === 'stale' && Date.now() - answered < KEEP_LAST_MS) {
        // Updating or restarting, most likely: the accounts told last stay until it has been silent for longer.
        if (last !== problem) {
          last = problem;
          say(`Cockpit Tools does not answer, what it said last stands for now: ${problem}`);
        }
        return undefined;
      }
      if (problem === undefined) {
        answered = Date.now();
      }
      folders = accounts;
      // One whose account has another folder with the current sign-in is an old instance, no trouble.
      const replaced = new Set(replacedInstances(accounts).map((entry) => entry.pool));
      signIns = accounts.filter((entry) => (entry.signed_out || entry.sign_in_until !== undefined) && !replaced.has(entry.pool)).map(({ pool, account, signed_out, sign_in_until }) => ({ pool, account, signed_out, sign_in_until }));
      const response = await fetch(`${coreUrl}/api/v1/running/accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() },
        // root: where Cockpit makes its instance folders; one of them it no longer has was deleted
        // there. Told only when the list is complete (read from its register), never from the older lists.
        body: JSON.stringify({ source: 'cockpit', accounts, known, problem, ...(dataDir === undefined || !complete ? {} : { root: join(dataDir, 'instances') }) }),
        signal: AbortSignal.timeout(10_000),
      });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new Error(`${envelope.error.code}: ${envelope.error.message}`);
      }
      told = dataDir !== undefined;
      const state = `${known.length} account(s) and ${accounts.length} account folder(s) of Cockpit Tools${way === 'mcp' ? ', read through its MCP server' : ''}${problem === undefined ? '' : `; ${problem}`}`;
      if (state !== last) {
        last = state;
        say(state);
      }
      return { checked, folders: accounts.length, ...(problem === undefined ? {} : { problem }) };
    } catch (error) {
      if (error.message !== last) {
        last = error.message;
        say(`Cockpit Tools link failed: ${error.message}`);
      }
      if (refresh === 'all') {
        throw error;
      }
      return undefined;
    } finally {
      running = false;
    }
  }
  const first = setTimeout(() => void round(), Math.min(3000, intervalMs));
  const timer = setInterval(() => void round(), intervalMs);
  first.unref();
  timer.unref();
  const stop = () => {
    clearTimeout(first);
    clearInterval(timer);
  };
  // The operator's "refresh and check": every account read anew at Cockpit now, and told at once.
  stop.refreshNow = () => round('all');
  // The register was changed: told anew at once, without asking the vendor.
  stop.tellNow = () => round('told');
  // The folders whose sign-in has run out or is about to: for the operator's alerts.
  stop.signIns = () => signIns;
  // What was told last of each folder.
  stop.folders = () => folders;
  return stop;
}
