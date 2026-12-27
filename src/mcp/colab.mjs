// Colab Playground for the sessions of this service: the Colab accounts, compute units and
// runtimes on this computer, read and operated through the desktop app the user has open
// (connectors/colab-playground), so that the sessions that dispatch work can see them,
// start and stop runtimes, and leave two kinds of standing work to the service:
//
//   grab         keep asking Colab for a runtime on one of the wanted kinds of hardware
//                until it gives one, or until the time given is up
//   keep alive   keep a runtime from stopping by itself for a given time: its auto-stop is
//                moved later when it comes close, and a no-op is run on it so that it is in use
//   auth         a Google sign-in for a runtime (Drive mount, or Drive API on the VM), one at
//                a time, with the user's own tools on this computer (see colab-auth.mjs)
//
// What programs may do stays the user's to say, in the app (Settings > Command line), and
// the app's own limits (spending cap, runtime limit, session limit) apply to every start.
// Whether sessions may use any of this is the operator's to say (the control service
// knows); every change a session makes is written to the event log there.
//
// How things stand is told to the control service at intervals, shortened: account names
// leave this process as "abc...@domain", never whole, and no history is passed on.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { systemNotification } from './alerts.mjs';
import { startOfficial } from './colab-official.mjs';
import { AUTH_KINDS, AUTH_MODES, LINK_LOOKBACK_MS, authCommands, driveAdvice, driveResult, filled, pendingDriveLink, runCommand, validRuntime, vmResult } from './colab-auth.mjs';
import { shortName } from './cockpit.mjs';
import { writeSaved } from './durable.mjs';

export const COLAB_TOOLS = new Set(['colab_status', 'colab_call', 'colab_grab', 'colab_keep_alive', 'colab_auth']);
export const HARDWARE = ['CPU', 'T4', 'L4', 'G4', 'A100', 'H100', 'V5E1', 'V6E1'];

const MAX_ACCOUNTS = 16;
// How many points of an account's past balances are passed on: enough for a line, not a history.
const TREND_POINTS = 16;
const MAX_RUNTIMES = 48;
// How many of the latest changes sessions asked for are kept to be shown: who, what, when.
const MAX_RECENT = 12;
const MAX_GRABS = 4;
const MAX_KEEPS = 8;
// Sign-ins waiting their turn: they run one after another, a few minutes each.
const MAX_AUTHS = 6;
const AUTH_TIMEOUT_MS = { drive: 7 * 60_000, vm: 6 * 60_000 };
// After Google asked for the user's phone or password, no Drive sign-in is tried for this long.
const REAUTH_PAUSE_MS = 30 * 60_000;
const MAX_DONE = 12;
const DONE_KEPT_MS = 3600_000;
// The longest text one answer of the app is passed on with; a longer one keeps its end.
const MAX_TEXT = 16_000;
// How long one start is followed before it is cancelled and the next is tried.
const START_FOLLOW_MS = 10 * 60_000;
// Shorter where Google's own service waits to be asked again.
const START_FOLLOW_BOTH_MS = 3 * 60_000;
// Codes of the app after which asking again changes nothing.
const FATAL = /^(control_off|changes_off|not_installed|unknown_tool|unsupported_version|wrong_backend|invalid.*)$/;

const iso = (seconds) => (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null);
const round = (value, digits = 2) => (typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
const short = (value, limit) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

class Refusal extends Error {
  constructor(code, message, details = {}, status = 409) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

/** The app's own words for an agent of this service: its tools go by other names here. */
const reworded = (text) => String(text ?? '').replaceAll('playground_open', 'colab_call with tool "open"').replaceAll('playground_status', 'colab_status');

/** An answer of the app with every long text cut to its end, and whether anything was cut. */
export function bounded(value) {
  let cut = false;
  const walk = (entry, depth) => {
    if (typeof entry === 'string') {
      if (entry.length > MAX_TEXT) {
        cut = true;
        return entry.slice(-MAX_TEXT);
      }
      return entry;
    }
    if (Array.isArray(entry)) {
      if (entry.length > 200) {
        cut = true;
      }
      return entry.slice(-200).map((item) => walk(item, depth + 1));
    }
    if (entry !== null && typeof entry === 'object') {
      const copy = {};
      for (const [key, item] of Object.entries(entry)) {
        // Past balances are a long list nobody dispatches by: the last few say the trend.
        if (key === 'history' && Array.isArray(item) && item.length > 6) {
          cut = true;
          copy[key] = item.slice(-6);
        } else {
          copy[key] = depth > 12 ? null : walk(item, depth + 1);
        }
      }
      return copy;
    }
    return entry;
  };
  return { value: walk(value, 0), cut };
}

/**
 * How Colab stands, as the control service and its sessions are told: what the app lets
 * programs do, the compute units, the accounts (names shortened) and the runtimes.
 * `status` is the connector's probe; the others are the data of the app's get_status,
 * list_runtimes and get_usage, or undefined where that could not be read.
 */
export function shapeColab({ status, overview, runtimes, usage }, now = Date.now()) {
  const view = {
    app: {
      installed: status?.installed === true,
      running: status?.running ?? null,
      control: status?.control ?? null,
      changes: status?.changes ?? null,
      version: status?.version ?? null,
    },
    read_at: new Date(now).toISOString(),
  };
  const ready = status?.next_step === 'Ready.';
  if (!ready && status?.next_step) {
    view.app.next_step = reworded(status.next_step).slice(0, 500);
  }
  const total = usage?.total ?? overview?.usage;
  if (total !== undefined && total !== null) {
    const perHour = round(total.rate_cu_per_hour);
    view.units = {
      balance: round(total.balance_cu),
      per_hour: perHour,
      hours_left: perHour !== null && perHour > 0 && typeof total.balance_cu === 'number' ? round(total.balance_cu / perHour, 1) : null,
      unknown_accounts: total.unknown_accounts ?? 0,
      stale: total.stale === true,
    };
  }
  const listed = Array.isArray(runtimes?.runtimes) ? runtimes.runtimes : undefined;
  const active = overview?.accounts?.active?.id ?? usage?.accounts?.find((entry) => entry.active)?.account ?? null;
  if (Array.isArray(usage?.accounts)) {
    view.accounts = usage.accounts.slice(0, MAX_ACCOUNTS).map((entry) => {
      const balance = entry.snapshot?.balance_cu;
      const perHour = entry.snapshot?.rate_cu_per_hour;
      // The app's past readings of the balance: what was spent over them, and a few points of the line.
      const history = (Array.isArray(entry.history) ? entry.history : []).filter((point) => typeof point?.at === 'number' && typeof point?.balance_cu === 'number');
      const first = history[0];
      const last = history.at(-1);
      const step = Math.max(1, (history.length - 1) / (TREND_POINTS - 1));
      const trend = history.length < 2 ? [] : Array.from({ length: Math.min(TREND_POINTS, history.length) }, (_, index) => history[Math.min(history.length - 1, Math.round(index * step))]).map((point) => [point.at, round(point.balance_cu, 1)]);
      return {
        id: short(entry.account, 40),
        account: shortName(entry.email ?? entry.account),
        active: entry.active === true || entry.account === active,
        balance: round(balance),
        per_hour: round(perHour),
        hours_left: typeof entry.eta_secs === 'number' && entry.eta_secs > 0 ? round(entry.eta_secs / 3600, 1) : typeof perHour === 'number' && perHour > 0 && typeof balance === 'number' ? round(balance / perHour, 1) : null,
        runtimes: listed === undefined ? (entry.snapshot?.assignments ?? null) : listed.filter((runtime) => runtime.id?.account === entry.account).length,
        ...(first !== undefined && last !== undefined && last.at > first.at ? { spent: { units: round(Math.max(0, first.balance_cu - last.balance_cu)), hours: round((last.at - first.at) / 3600, 1) } } : {}),
        ...(trend.length > 1 ? { trend } : {}),
        ...(entry.stale === true || entry.error ? { stale: true } : {}),
      };
    });
  }
  if (listed !== undefined) {
    view.runtimes = listed.slice(0, MAX_RUNTIMES).map((runtime) => ({
      // What it is named by in every tool: its session name, or its label in the Colab CLI.
      name: short(runtime.id?.name ?? runtime.label ?? runtime.id?.endpoint, 80),
      endpoint: short(runtime.id?.endpoint, 80),
      account: short(runtime.id?.account, 40),
      on_active_account: runtime.on_active_account === true,
      hardware: short(runtime.hardware ?? runtime.accelerator, 16),
      ...(runtime.high_mem === true ? { high_mem: true } : {}),
      region: short(runtime.region, 32) || null,
      started_at: iso(runtime.started_at),
      auto_stop_at: iso(runtime.auto_stop_at),
      // Started by the app (it watches its limits) or elsewhere (the Colab CLI, a browser).
      managed: runtime.managed === true,
      ...(runtime.via === 'official' ? { via: 'official' } : {}),
      per_hour: round(runtime.estimated_rate_cu_per_hour),
      ...(typeof runtime.estimated_spend_cu === 'number' ? { spent: round(runtime.estimated_spend_cu) } : {}),
      ...(typeof runtime.gpu === 'string' && runtime.gpu !== '' ? { gpu: short(runtime.gpu, 24) } : {}),
      forwards: Array.isArray(runtime.tunnels) ? runtime.tunnels.length : 0,
      ...(runtime.stopping === true ? { stopping: true } : {}),
    }));
    view.runtimes_total = listed.length;
    if (Array.isArray(runtimes.unlisted_accounts) && runtimes.unlisted_accounts.length > 0) {
      view.unlisted_accounts = runtimes.unlisted_accounts.length;
    }
  }
  return view;
}

/**
 * Starts the Colab side of the service. Returns:
 *
 *   handle(token, tool, args, origin)   one colab_* tool of a session: a control-service envelope
 *   jobs()                              the standing work, as it is told
 *   stopJob(id, by)                     the operator ends one
 *   stop()                              ends the timers; standing work is kept for the next start
 *
 * `callCore(token, tool, args, origin)` is the service's own client; `connector` stands in
 * for connectors/colab-playground/app.mjs in a test.
 */
export function startColab({ coreUrl, adminToken, dataDir, callCore, intervalMs = 60_000, tickMs = 5000, minSeconds = 30, operationWait = 20, say = () => undefined, env = process.env, connector, notifyUser = env.ACM_ALERTS === 'off' ? () => undefined : systemNotification }) {
  const official = startOfficial({ dataDir, env, say });
  let app; // undefined until the connector could be loaded; null when it is not there
  const jobsFile = join(dataDir, 'colab-jobs.json');
  const jobs = new Map();
  // The latest changes sessions asked for, oldest first; kept in memory only.
  const recent = [];
  let stopped = false;
  let lastSaid = '';
  let syncing = false;
  let syncSoon;

  async function theApp() {
    if (app === undefined) {
      try {
        const module = connector ?? (await import('../../connectors/colab-playground/app.mjs'));
        app = module.createApp({ env });
      } catch {
        app = null;
      }
    }
    if (app === null) {
      throw new Refusal('CONNECTOR_UNAVAILABLE', 'the Colab Playground connector is not part of this installation', {}, 501);
    }
    return app;
  }

  // ---- standing work, kept across restarts ----------------------------------------------

  const active = (job) => job.state === 'waiting' || job.state === 'trying';
  function save() {
    try {
      mkdirSync(dataDir, { recursive: true });
      const saved = [...jobs.values()].filter(active);
      if (reauthUntil > Date.now()) saved.push({ kind: 'reauth_pause', until: reauthUntil });
      writeSaved(jobsFile, `${JSON.stringify(saved, null, 1)}\n`);
    } catch {
      // Kept in memory all the same; only a restart would lose it.
    }
  }
  function load() {
    try {
      if (!existsSync(jobsFile)) {
        return;
      }
      for (const job of JSON.parse(readFileSync(jobsFile, 'utf8'))) {
        if (job?.kind === 'reauth_pause' && job.until > Date.now()) reauthUntil = job.until;
        if (typeof job?.id === 'string' && job.kind === 'auth' && active(job)) {
          jobs.set(job.id, job);
        }
        if (typeof job?.id === 'string' && (job.kind === 'grab' || job.kind === 'keep_alive') && active(job) && (job.until > Date.now() || job.start)) {
          jobs.set(job.id, { ...job, state: 'waiting', next_at: Date.now() + 2000, resumed: true });
        }
      }
    } catch {
      // A file that cannot be read holds nothing to go on with.
    }
  }
  const viewOf = (job) => ({
    id: job.id,
    kind: job.kind,
    state: job.state,
    ...(job.kind === 'grab'
      ? { hardware: job.hardware, name: job.name, ...(job.accounts.length > 0 ? { accounts: job.accounts.length } : {}) }
      : job.kind === 'auth'
        ? { what: job.what, runtime: job.runtime, ...(job.mode === 'auth' ? {} : { mode: job.mode }) }
        : { runtime: job.runtime, ping: job.ping, extend: job.extend }),
    by: job.owner?.window ?? job.owner?.label ?? null,
    started_at: new Date(job.created_at).toISOString(),
    until: new Date(job.until).toISOString(),
    every_seconds: job.every_seconds,
    attempts: job.attempts,
    ...(job.last === undefined ? {} : { last: job.last }),
    ...(job.got === undefined ? {} : { got: job.got }),
    ...(job.ended_at === undefined ? {} : { ended_at: new Date(job.ended_at).toISOString() }),
  });
  function listJobs() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (!active(job) && now - (job.ended_at ?? now) > DONE_KEPT_MS) {
        jobs.delete(id);
      }
    }
    const done = [...jobs.values()].filter((job) => !active(job)).sort((one, other) => other.ended_at - one.ended_at);
    for (const job of done.slice(MAX_DONE)) {
      jobs.delete(job.id);
    }
    return [...jobs.values()].sort((one, other) => Number(active(other)) - Number(active(one)) || other.created_at - one.created_at).map(viewOf);
  }
  const note = (job, code, text) => {
    if (job.state === 'stopped' && code !== 'stopped') return;
    job.last = { at: new Date().toISOString(), code: short(code, 60), ...(text ? { note: short(text, 200) } : {}) };
  };

  /** Tells the session that asked for the work how it went, in its project's shared conversation, for it alone. */
  async function tell(job, body, urgent) {
    const owner = job.owner;
    if (!owner?.conversation_id || !owner.session_id) {
      return;
    }
    const send = (extra) => fetch(`${coreUrl}/api/v1/conversations/${encodeURIComponent(owner.conversation_id)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() },
      body: JSON.stringify({ body: `[Colab] ${body}`.slice(0, 1800), recipient_session_ids: [owner.session_id], idempotency_key: `colab-${job.id}-${job.state}`, ...extra }),
      signal: AbortSignal.timeout(10_000),
    }).then((response) => response.json()).catch(() => ({ ok: false }));
    // The window that asked is named when it still is one; otherwise the session reads it at its next check.
    const named = owner.window ? await send({ to_windows: [owner.window], urgent }) : { ok: false };
    if (!named.ok) {
      await send({});
    }
  }

  function end(job, state, text, urgent = true) {
    if (!active(job) || stopped) return;
    job.state = state;
    job.ended_at = Date.now();
    delete job.next_at;
    save();
    say(`Colab ${job.kind} ${job.id} ${state}: ${text}`);
    void tell(job, text, urgent).catch(() => undefined);
    soon();
  }

  // ---- reading -----------------------------------------------------------------------------

  /** How things stand now, read from the app. */
  async function read() {
    const target = await theApp();
    const status = await target.status();
    const parts = { status };
    if (status.running === true && status.control === 'on') {
      const [overview, runtimes, usage] = await Promise.all([target.call('get_status'), target.call('list_runtimes'), target.call('get_usage')]);
      parts.overview = overview.ok ? overview.data : undefined;
      parts.runtimes = runtimes.ok ? { ...runtimes.data, runtimes: official.timed(runtimes.data?.runtimes) } : undefined;
      parts.usage = usage.ok ? usage.data : undefined;
    }
    return { ...shapeColab(parts), jobs: listJobs(), ...(recent.length > 0 ? { recent: [...recent] } : {}) };
  }

  /** Tells the control service how things stand; quiet where the app was never installed. */
  let installed = true;
  let lookedAt = 0;
  async function sync(force = false) {
    if (syncing || stopped) {
      return;
    }
    // Where the app is not installed, looking for it once in a while is enough.
    if (!force && !installed && jobs.size === 0 && Date.now() - lookedAt < 10 * 60_000) {
      return;
    }
    syncing = true;
    try {
      lookedAt = Date.now();
      const state = await read();
      void official.round(state.app.running === true && !state.unlisted_accounts ? state.runtimes?.map((one) => ({ id: { endpoint: one.endpoint } })) : undefined, (one, text) => void tell({ id: one.id, state: 'stopped', owner: one.owner }, text, true).catch(() => undefined)).catch(() => undefined);
      const wasInstalled = installed;
      installed = state.app.installed;
      if (!installed && !wasInstalled && !force) {
        return;
      }
      const response = await fetch(`${coreUrl}/api/v1/running/colab`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() },
        body: JSON.stringify(state),
        signal: AbortSignal.timeout(10_000),
      });
      const envelope = await response.json();
      if (!envelope.ok) {
        throw new Error(`${envelope.error.code}: ${envelope.error.message}`);
      }
      const line = !state.app.installed ? 'Colab Playground is not installed' : state.app.running !== true ? 'Colab Playground is not running' : state.app.control !== 'on' ? 'Colab Playground runs; control from programs is off' : `Colab Playground: ${state.accounts?.length ?? 0} account(s), ${state.runtimes_total ?? 0} runtime(s), changes ${state.app.changes ?? 'unknown'}`;
      if (line !== lastSaid) {
        lastSaid = line;
        say(line);
      }
    } catch (error) {
      const line = `Colab Playground link failed: ${error.message}`;
      if (!(error instanceof Refusal) && line !== lastSaid) {
        lastSaid = line;
        say(line);
      }
    } finally {
      syncing = false;
    }
  }
  function soon() {
    clearTimeout(syncSoon);
    syncSoon = setTimeout(() => void sync(true), 400);
    syncSoon.unref();
  }

  // ---- the two kinds of standing work ----------------------------------------------------------

  const sameAccount = (one, other) => String(one ?? '').toLowerCase() === String(other ?? '').toLowerCase();
  const isIt = (runtime, name) => runtime.id?.name === name || runtime.label === name || runtime.id?.endpoint === name || `${runtime.id?.account}.${runtime.id?.name ?? runtime.id?.endpoint}` === name;

  /** Follows a change until it ended or the time is up: the operation as the app tells it last. */
  async function follow(target, id, job, maxMs) {
    const until = Date.now() + maxMs;
    let operation = { id, state: 'running' };
    while (operation.state === 'running') {
      if (job.state === 'stopped' || stopped || Date.now() > until) {
        await target.call('cancel_operation', { id, yes: true });
        return { ...operation, state: job.state === 'stopped' ? 'cancelled' : stopped ? 'left' : 'timeout' };
      }
      const answer = await target.call('get_operation', { id, wait: operationWait });
      if (!answer.ok) {
        return { id, state: job.start ? 'unconfirmed' : 'failed', error: answer.error };
      }
      operation = answer.data?.operation ?? { id, state: job.start ? 'unconfirmed' : 'failed', error: { code: 'no_answer', message: 'the app told nothing about the operation' } };
    }
    return operation;
  }

  // A failed poll says nothing about whether the start succeeded.
  async function finishStart(target, job) {
    const { id, hardware, account, until } = job.start;
    const operation = await follow(target, id, job, until - Date.now());
    if (job.state !== 'trying' || stopped) {
      if (operation.state !== 'unconfirmed') delete job.start;
      return true;
    }
    if (operation.state === 'unconfirmed') {
      note(job, operation.error?.code, operation.error?.message);
      // The app no longer knows the operation. Check the runtime list before retrying.
      if (operation.error?.code === 'unknown_operation') delete job.start;
      return true;
    }
    delete job.start;
    if (operation.state === 'succeeded') {
      const again = await target.call('list_runtimes');
      const mine = again.ok && (again.data?.runtimes ?? []).find((runtime) => (runtime.id?.name === job.name || runtime.label === job.name)
        && (!account || sameAccount(runtime.id?.account, account)));
      got(job, mine || { hardware, id: { account, name: job.name } }, false);
      return true;
    }
    if (operation.state === 'cancelled' || operation.state === 'left') return true;
    note(job, operation.error?.code ?? operation.state, `${hardware}: ${operation.error?.message ?? `the start ended ${operation.state}`}`);
    return operation.state === 'timeout';
  }

  async function grabOnce(job) {
    const target = await theApp();
    if (job.start && await finishStart(target, job)) return;
    if (job.state !== 'trying' || stopped) return;
    if (Date.now() >= job.until) {
      await home(target, job);
      end(job, 'gave_up', `No ${job.hardware.join(' / ')} runtime could be had for "${job.name}" in the time given (${job.attempts} start(s) tried${job.last ? `, last answer: ${job.last.code}` : ''}). Nothing runs for it; ask again with colab_grab if it is still wanted.`);
      return;
    }
    let status = await target.status();
    if (!status.installed) {
      end(job, 'failed', `Colab Playground is not installed on this computer, so no runtime can be asked for ("${job.name}").`);
      return;
    }
    if (status.running === false) {
      await target.open();
      status = await target.status();
    }
    if (status.control === 'off' || status.changes === 'off') {
      end(job, 'failed', `Colab Playground does not let programs ${status.control === 'off' ? 'control it' : 'make changes'}, so "${job.name}" cannot be started. Only the user can allow that, in the app under Settings > Command line; ask the user, then ask again with colab_grab.`);
      return;
    }
    if (status.running !== true || status.changes !== 'on') {
      note(job, 'not_ready', status.next_step);
      return;
    }
    const listed = await target.call('list_runtimes');
    if (!listed.ok) {
      note(job, listed.error.code, listed.error.message);
      return;
    }
    const runtimes = listed.data?.runtimes ?? [];
    // Also after a restart in the middle of a start: a runtime of that name is the one asked for.
    const there = runtimes.find((runtime) => (runtime.id?.name === job.name || runtime.label === job.name)
      && (job.accounts.length === 0 || job.accounts.some((account) => sameAccount(runtime.id?.account, account) || sameAccount(runtime.account_email, account))));
    if (there !== undefined) {
      got(job, there, job.attempts === 0);
      return;
    }
    const saved = await target.call('list_accounts');
    let current = saved.ok ? saved.data?.active : undefined;
    if (job.accounts.length > 0 && !current) {
      // Without an active account we cannot tell whether a switch is needed.
      note(job, saved.error?.code ?? 'no_account', saved.error?.message);
      return;
    }
    const known = saved.ok ? (saved.data?.accounts ?? []) : [];
    const idOf = (named) => known.find((entry) => sameAccount(entry.id, named) || sameAccount(entry.email, named))?.id ?? named;
    if (job.home_account === undefined && current !== undefined) {
      job.home_account = current;
      if (job.accounts.length > 0) save();
    }
    for (const wanted of job.accounts.length > 0 ? job.accounts.map(idOf) : [current]) {
      if (job.state !== 'trying' || stopped || Date.now() >= job.until) {
        return;
      }
      if (wanted !== undefined && current !== undefined && !sameAccount(wanted, current)) {
        // Switching closes the port forwards of the account that is left.
        if (runtimes.some((runtime) => runtime.on_active_account && (runtime.tunnels?.length ?? 0) > 0)) {
          note(job, 'forwards_open', 'the active account has port forwards open, so no other account was tried');
          continue;
        }
        const switched = await target.call('switch_account', { account: wanted, yes: true });
        if (!switched.ok) {
          note(job, switched.error.code, switched.error.message);
          if (FATAL.test(switched.error.code)) {
            end(job, 'failed', `"${job.name}" cannot be started: ${switched.error.message}${switched.hint ? ` ${reworded(switched.hint)}` : ''}`);
            return;
          }
          continue;
        }
        current = wanted;
      }
      const way = current !== undefined && known.length <= 1 ? official.via() : 'playground';
      // Google's own service answers within a minute, the app may take many: all that is wanted is asked there first.
      for (const hardware of way === 'playground' ? [] : job.hardware) {
        if (job.state !== 'trying' || stopped || Date.now() >= job.until) return;
        job.attempts += 1;
        if (await startOfficially(target, job, hardware, current)) return;
      }
      if (way === 'official') continue;
      for (const hardware of job.hardware) {
        if (job.state !== 'trying' || stopped || Date.now() >= job.until) {
          return;
        }
        job.attempts += 1;
        const begin = () => (job.state !== 'trying' || stopped ? undefined : target.call('start_runtime', { hardware, name: job.name, yes: true }));
        const started = await (roams(job) ? begin() : exclusive(begin));
        if (started === undefined) return;
        if (!started.ok) {
          note(job, started.error.code, `${hardware}: ${started.error.message}`);
          if (FATAL.test(started.error.code)) {
            await home(target, job);
            end(job, 'failed', `"${job.name}" cannot be started: ${started.error.message}${started.hint ? ` ${reworded(started.hint)}` : ''}`);
            return;
          }
          continue;
        }
        job.start = { id: started.data?.operation?.id, hardware, account: current, until: Math.min(job.until, Date.now() + (way === 'both' ? START_FOLLOW_BOTH_MS : START_FOLLOW_MS)) };
        save();
        if (await finishStart(target, job)) return;
      }
    }
  }

  /**
   * Asks Google's own service for it. True when the job is over (it runs, or it was called off). The
   * app says first whether it would start one now: how many run at a time and what may be spent is set there.
   */
  async function startOfficially(target, job, hardware, account) {
    const allowed = await target.call('start_runtime', { hardware, name: job.name });
    if (!allowed.ok) {
      note(job, allowed.error.code, `${hardware}: ${allowed.error.message}`);
      return false;
    }
    const answer = await official.start({ hardware, name: job.name, account, owner: job.owner });
    if (!answer.ok) {
      note(job, `official_${answer.code}`, `${hardware}: ${answer.message ?? ''}`);
      return false;
    }
    if (job.state !== 'trying') {
      await target.call('refresh', { yes: true });
      await target.call('stop_runtime', { runtime: answer.runtime.endpoint, account, yes: true });
      return true;
    }
    await target.call('refresh', { yes: true });
    got(job, { hardware, id: { account, name: job.name }, auto_stop_at: answer.runtime.stop_at / 1000 }, false);
    return true;
  }

  function got(job, runtime, wasThere) {
    if (job.state !== 'trying' || stopped) return;
    job.got = { hardware: short(runtime.hardware ?? runtime.accelerator, 16), account: short(runtime.id?.account, 40), name: job.name, auto_stop_at: iso(runtime.auto_stop_at) };
    const kept = job.keep_alive_hours > 0 ? startKeepAlive({ runtime: job.name, for_hours: job.keep_alive_hours }, job.owner, runtime, false) : undefined;
    end(job, 'got', `${wasThere ? 'A runtime named' : 'Got a runtime:'} "${job.name}" ${wasThere ? 'already runs' : 'runs'} on ${job.got.hardware || 'the hardware asked for'}${job.got.auto_stop_at ? `, stopping by itself at ${job.got.auto_stop_at}` : ''}. It bills compute units from now until it is stopped (colab_call with tool "stop_runtime")${kept ? `; it is kept alive for ${job.keep_alive_hours} h (${kept.id})` : ''}. Run code on it with colab_call, tool "run_code".`);
  }

  /** After a search that went through other accounts ended without a runtime: back to the account it began on. */
  async function home(target, job) {
    if (job.home_account === undefined || job.accounts.length === 0) {
      return;
    }
    const saved = await target.call('list_accounts');
    if (saved.ok && saved.data?.active !== undefined && !sameAccount(saved.data.active, job.home_account)) {
      await target.call('switch_account', { account: job.home_account, yes: true });
    }
  }

  async function keepOnce(job) {
    const target = await theApp();
    if (Date.now() >= job.until) {
      end(job, 'done', `Keeping "${job.runtime}" alive has ended as asked. It keeps running and billing until it is stopped or stops by itself; ask again with colab_keep_alive if it is still needed.`, false);
      return;
    }
    let status = await target.status();
    if (status.installed && status.running === false) {
      await target.open();
      status = await target.status();
    }
    const listed = await target.call('list_runtimes');
    if (job.state !== 'trying' || stopped) return;
    if (!listed.ok) {
      note(job, listed.error.code, listed.error.message);
      if (FATAL.test(listed.error.code)) {
        end(job, 'failed', `"${job.runtime}" can no longer be kept alive: ${listed.error.message}${listed.hint ? ` ${reworded(listed.hint)}` : ''}`);
      }
      return;
    }
    const runtime = official.timed(listed.data?.runtimes).find((entry) => isIt(entry, job.runtime) && (job.account === undefined || sameAccount(entry.id?.account, job.account) || sameAccount(entry.account_email, job.account)));
    if (runtime === undefined) {
      // An account whose runtimes could not be listed says nothing about this one.
      if ((listed.data?.unlisted_accounts?.length ?? 0) > 0) {
        note(job, 'unlisted', 'the runtimes of an account could not be listed');
        return;
      }
      job.misses = (job.misses ?? 0) + 1;
      if (job.misses >= 2) {
        end(job, 'ended', `The runtime "${job.runtime}" is gone: it stopped, was stopped or was taken back by Colab. What was on it is lost; nothing is billed for it any more.`);
      } else {
        note(job, 'not_listed', 'the runtime is not listed; looked at once more before it is taken as gone');
      }
      return;
    }
    job.misses = 0;
    job.attempts += 1;
    const done = [];
    const account = runtime.id?.account;
    if (job.extend && typeof runtime.auto_stop_at === 'number' && runtime.auto_stop_at * 1000 - Date.now() < Math.max(2 * job.every_seconds * 1000, 15 * 60_000)) {
      const extended = official.extend(runtime) !== undefined ? { ok: true } : await target.call('extend_auto_stop', { runtime: job.runtime, ...(account ? { account } : {}), yes: true });
      done.push(extended.ok ? 'auto-stop moved later' : `extend: ${extended.error.code}`);
    }
    if (job.state !== 'trying' || stopped) return;
    if (job.ping) {
      if (runtime.on_active_account === false) {
        done.push('not on the active account: no code can be run on it');
      } else {
        const ran = await target.call('run_code', { runtime: job.runtime, ...(account ? { account } : {}), language: 'bash', code: 'true', yes: true });
        done.push(ran.ok ? 'in use' : `ping: ${ran.error.code}`);
        if (!ran.ok && FATAL.test(ran.error.code)) {
          end(job, 'failed', `"${job.runtime}" can no longer be kept alive: ${ran.error.message}${ran.hint ? ` ${reworded(ran.hint)}` : ''}`);
          return;
        }
      }
    }
    note(job, 'kept', done.join('; ') || 'listed');
  }

  // ---- sign-ins, one at a time ----------------------------------------------------------------

  const commands = authCommands(env);
  let authRunning; // { job, kill }
  let reauthUntil = 0;

  function urlFileFor(job) {
    // The sign-in tool takes no path with a space in it.
    for (const folder of [join(dataDir, 'colab-auth'), join(tmpdir(), 'acm-colab-auth')]) {
      if (!/\s/.test(folder)) {
        mkdirSync(folder, { recursive: true });
        return join(folder, `${job.id}.url`);
      }
    }
    throw new Refusal('AUTH_UNAVAILABLE', 'no folder without a space in its path for the sign-in link');
  }

  async function signInDrive(job) {
    const read = runCommand(filled(commands.history, { runtime: job.runtime }), { timeoutMs: 30_000 });
    authRunning.kill = read.kill;
    const history = await read.done;
    if (job.state !== 'trying') {
      return;
    }
    const link = pendingDriveLink(history.out, job.since);
    if (link.uri === undefined && link.reason !== 'foreign' && commands.mount) {
      await mountDrive(job);
      return;
    }
    if (link.uri === undefined) {
      const since = new Date(job.since).toISOString();
      const why = {
        none: `No drivemount of "${job.runtime}" asked for a sign-in at or after ${since} (its colab-cli history says so). Start colab drivemount on it, then call colab_auth again while it waits.`,
        done: `The last drivemount of "${job.runtime}" is signed in already: press Enter in it if it still waits, else check for "Mounted at".`,
        foreign: `The link the drivemount of "${job.runtime}" waits on is not a Google sign-in page, so it is not opened. Ask the user.`,
        stale: `The drivemount of "${job.runtime}" asked at ${link.at ? new Date(link.at).toISOString() : since}, too long ago: it has given up or is about to. Run it again, then call colab_auth again at once.`,
      }[link.reason];
      note(job, `link_${link.reason}`);
      end(job, 'failed', why);
      return;
    }
    const file = urlFileFor(job);
    writeFileSync(file, `${link.uri}\n`);
    try {
      const flow = runCommand(filled(commands.drive, { url_file: file }), { timeoutMs: AUTH_TIMEOUT_MS.drive });
      authRunning.kill = flow.kill;
      const ran = await flow.done;
      if (job.state !== 'trying') {
        return;
      }
      let code = driveResult(ran.out) ?? (ran.timedOut ? 'TIMEOUT' : 'NO_RESULT');
      if (code === 'SUCCESS' && (ran.timedOut || ran.code !== 0)) {
        code = ran.timedOut ? 'TIMEOUT' : 'FAILED';
      }
      note(job, code);
      if (code === 'SUCCESS') {
        end(job, 'got', `Drive sign-in for "${job.runtime}" went through. Press Enter in the drivemount that waits now (it gives up about 10 minutes after it asked); it is done once it prints "Mounted at". If it gave up or says mount failed, run drivemount again, press Enter at once, and call colab_auth again only if it asks for a sign-in.`);
      } else if (code.startsWith('NEED_REAUTH')) {
        needsUser(job, code === 'NEED_REAUTH_PHONE' ? 'phone' : 'password');
      } else {
        end(job, 'failed', `Drive sign-in for "${job.runtime}" did not go through (${code}). ${driveAdvice(code)}`);
      }
    } finally {
      try {
        unlinkSync(file);
      } catch {
        // Gone already.
      }
    }
  }

  /** No drivemount waits for its sign-in: the whole of it is done here. */
  async function mountDrive(job) {
    const run = runCommand(filled(commands.mount, { runtime: job.runtime }), { timeoutMs: AUTH_TIMEOUT_MS.drive });
    authRunning.kill = run.kill;
    const ran = await run.done;
    if (job.state !== 'trying') {
      return;
    }
    const result = vmResult(ran.out);
    const code = ran.timedOut ? 'TIMEOUT' : ran.code === 0 ? result.code ?? 'NO_RESULT' : 'FAILED';
    note(job, code, result.why);
    if (result.reauth) {
      needsUser(job, result.reauth);
    } else if (code === 'SUCCESS') {
      end(job, 'got', `Google Drive is mounted on "${job.runtime}" at /content/drive (your files are below /content/drive/MyDrive). Nothing else is to be done: no drivemount, no Enter.`);
    } else {
      end(job, 'failed', `Google Drive could not be mounted on "${job.runtime}" (${reasonOf(code, result.why)}). ${adviceFor(result.why)}`);
    }
  }
  const reasonOf = (code, why) => (code === 'NO_RESULT' ? 'it reported no result' : code === 'TIMEOUT' ? 'it took too long' : `${code}${why ? ` ${why}` : ''}`);
  const adviceFor = (why) => (/^NO_SESSION/.test(why ?? '')
    ? 'No running runtime of that name is known on this computer: take the name colab_status lists, or start one with colab_call start_runtime.'
    : 'Check that the runtime runs (colab_status), then try once more; if it fails again, ask the user.');

  async function signInVm(job) {
    const run = runCommand(filled(commands.vm, { runtime: job.runtime, mode: job.mode }), { timeoutMs: AUTH_TIMEOUT_MS.vm });
    authRunning.kill = run.kill;
    const ran = await run.done;
    if (job.state !== 'trying') {
      return;
    }
    const result = vmResult(ran.out);
    const completed = ran.code === 0 && !ran.timedOut;
    const preview = job.mode === 'show' && (result.code === 'SUCCESS' || (result.shown.length > 0 && [null, 'SHOW', 'SHOWN'].includes(result.code)));
    let code = result.code ?? 'NO_RESULT';
    if (!completed) code = ran.timedOut ? 'TIMEOUT' : 'FAILED';
    else if (!preview && code === 'SUCCESS' && !result.api) code = 'NO_API';
    note(job, code, result.why);
    if (result.reauth) {
      needsUser(job, result.reauth);
    } else if (completed && preview) {
      end(job, 'got', `What an authorization of "${job.runtime}" would approve (nothing was approved): ${result.shown.join(' | ') || 'nothing was reported'}`, false);
    } else if (code === 'SUCCESS') {
      end(job, 'got', job.mode === 'check'
        ? `The Drive API answers on "${job.runtime}".`
        : `"${job.runtime}" may call the Drive API now (DRIVE_API_OK). In code use google.auth.default() and do not set GOOGLE_APPLICATION_CREDENTIALS. The token lasts about an hour and has been renewed by itself so far (seen up to about 70 minutes): retry on 401 in long jobs, and colab_auth with mode "check" tells whether it still works.`);
    } else {
      const why = reasonOf(code, result.why);
      end(job, 'failed', `${job.mode === 'check' ? 'The Drive API does not answer' : 'Authorizing the Drive API did not go through'} on "${job.runtime}" (${why}). ${job.mode === 'check' ? 'Authorize it again with colab_auth kind "vm".' : adviceFor(result.why)}`);
    }
  }

  function needsUser(job, how) {
    reauthUntil = Date.now() + REAUTH_PAUSE_MS;
    end(job, 'needs_user', `Google asks the user to confirm the account again (${how === 'phone' ? 'on the phone' : 'with the password'}) before it signs anything in. Stop here and ask the user; do not try again. No Drive sign-in is tried for 30 minutes.`);
    // Already queued Drive links will expire before the pause ends.
    for (const queued of jobs.values()) {
      if (queued.kind === 'auth' && queued.what === 'drive' && queued.state === 'waiting') {
        note(queued, 'NEEDS_USER');
        end(queued, 'needs_user', `Drive sign-in for "${queued.runtime}" was not tried. Google asks the user to confirm the account again. Stop here and ask the user.`);
      }
    }
    notifyUser({ title: 'AGORA · Colab', text: how === 'phone' ? '谷歌要求在手机上确认账号，Colab 授权已暂停。请在本机 Chrome 中完成确认。' : '谷歌要求重新输入密码，Colab 授权已暂停。请在本机 Chrome 中重新登录。' });
  }

  /** Starts the next sign-in in line, when none runs. */
  function nextAuth() {
    if (authRunning !== undefined || stopped) {
      return;
    }
    const job = [...jobs.values()].filter((entry) => entry.kind === 'auth' && entry.state === 'waiting').sort((one, other) => one.created_at - other.created_at)[0];
    if (job === undefined) {
      return;
    }
    job.state = 'trying';
    job.attempts = 1;
    note(job, 'started');
    authRunning = { job, kill: () => undefined };
    save();
    soon();
    void (job.what === 'drive' ? signInDrive(job) : signInVm(job))
      .catch((error) => {
        if (job.state === 'trying') {
          end(job, 'failed', `The sign-in for "${job.runtime}" broke off: ${short(error.message, 200)}`);
        }
      })
      .finally(() => {
        authRunning = undefined;
        nextAuth();
      });
  }

  function startAuth(args, owner) {
    const what = String(args.kind ?? '');
    if (!AUTH_KINDS.includes(what)) {
      throw new Refusal('INVALID_ARGUMENT', 'kind is "drive" (the sign-in a colab drivemount waits on) or "vm" (Drive API for programs on the runtime)', {}, 400);
    }
    const runtime = String(args.runtime ?? '').trim();
    if (!validRuntime(runtime)) {
      throw new Refusal('INVALID_ARGUMENT', 'runtime is the colab-cli session name of your own runtime: 1 to 63 letters, digits, ".", "_" or "-"', {}, 400);
    }
    const mode = what === 'vm' ? String(args.mode ?? 'auth') : 'auth';
    if (!AUTH_MODES.includes(mode)) {
      throw new Refusal('INVALID_ARGUMENT', 'mode is "auth", "check" or "show"', {}, 400);
    }
    if (commands[what] === null || (what === 'drive' && commands.history === null)) {
      throw new Refusal('AUTH_UNAVAILABLE', `${what === 'drive' ? 'Drive mount' : 'VM'} sign-ins are not set up on this computer; ask the user`, {}, 501);
    }
    if (what === 'drive' && Date.now() < reauthUntil) {
      throw new Refusal('NEEDS_USER', `Google asked the user to confirm the account again; no Drive sign-in is tried until ${new Date(reauthUntil).toISOString()}. Ask the user.`, {}, 409);
    }
    const same = [...jobs.values()].find((job) => job.kind === 'auth' && active(job) && job.what === what && job.runtime === runtime);
    if (same !== undefined) {
      throw new Refusal('ALREADY_ASKED', `a ${what} sign-in for ${runtime} is ${same.state === 'trying' ? 'under way' : 'waiting its turn'} already (${same.id}); you are written to when it is done`);
    }
    if (count('auth') >= MAX_AUTHS) {
      throw new Refusal('TOO_MANY_JOBS', `${MAX_AUTHS} sign-ins wait already; try again in a few minutes`);
    }
    const sinceGiven = typeof args.since === 'string' ? Date.parse(args.since) : NaN;
    const job = {
      id: newId(),
      kind: 'auth',
      what,
      runtime,
      mode,
      state: 'waiting',
      // A drivemount is taken from this moment on: what the session says, at most ten minutes back.
      since: Math.max(Number.isFinite(sinceGiven) ? sinceGiven : 0, Date.now() - LINK_LOOKBACK_MS),
      every_seconds: 0,
      created_at: Date.now(),
      until: Date.now() + AUTH_TIMEOUT_MS[what] * (count('auth') + 1),
      attempts: 0,
      owner,
    };
    jobs.set(job.id, job);
    save();
    say(`Colab auth ${job.id} for ${owner.window ?? owner.label}: ${what}${mode === 'auth' ? '' : ` ${mode}`} ${runtime}`);
    const ahead = count('auth') - 1;
    nextAuth();
    return {
      job: viewOf(job),
      note: `${ahead > 0 ? `${ahead} sign-in(s) go first. ` : ''}It takes ${what === 'drive' ? 'up to a few minutes' : 'about 80 seconds'}; you are written to (urgently) when it is done. Do not wait in this turn${what === 'drive' ? '; a drivemount that waits is left waiting' : ''}.`,
    };
  }

  let chain = Promise.resolve();
  const exclusive = (work) => {
    const done = chain.then(work);
    chain = done.then(() => undefined, () => undefined);
    return done;
  };
  // A search that goes through several accounts has the app to itself; one that stays on the active
  // account takes its turn for the moment of asking only. A start the app follows for minutes holds up nobody.
  const roams = (job) => job.kind !== 'grab' || job.accounts.length > 0;
  function tick() {
    const now = Date.now();
    for (const job of jobs.values()) {
      if (job.kind === 'auth' || job.state !== 'waiting' || (job.next_at ?? 0) > now) {
        continue;
      }
      job.state = 'trying';
      const work = async () => {
        if (job.state !== 'trying' || stopped) {
          return;
        }
        try {
          await (job.kind === 'grab' ? grabOnce(job) : keepOnce(job));
        } catch (error) {
          note(job, error.code ?? 'error', error.message);
        }
        if (job.state === 'trying') {
          job.state = 'waiting';
          job.next_at = Math.min(job.until, job.start?.until ?? Infinity, Date.now() + job.every_seconds * 1000);
        }
        save();
        soon();
      };
      // One at a time: two changes at once in one app would get in each other's way.
      void (roams(job) ? exclusive(work) : work());
    }
  }

  const newId = () => `cj_${randomBytes(3).toString('hex')}`;
  const count = (kind) => [...jobs.values()].filter((job) => job.kind === kind && active(job)).length;
  const within = (value, least, most, otherwise) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(most, Math.max(least, value)) : otherwise);

  function startKeepAlive(args, owner, match, strict = true) {
    const runtime = short(args.runtime, 120);
    if (runtime === '') {
      throw new Refusal('INVALID_ARGUMENT', 'name the runtime to keep alive (runtime): its name as colab_status lists it', {}, 400);
    }
    const account = match.id?.account ?? args.account;
    const same = [...jobs.values()].find((job) => job.kind === 'keep_alive' && active(job) && isIt(match, job.runtime)
      && (job.account === undefined || sameAccount(job.account, account) || sameAccount(job.account, match.account_email)));
    const until = Date.now() + within(args.for_hours, 0.1, 24, 2) * 3600_000;
    if (same !== undefined) {
      if (same.owner?.session_id !== owner.session_id) {
        if (!strict) return undefined;
        throw new Refusal('NOT_YOURS', `${same.id} was asked for by ${same.owner?.window ?? 'another session'}; only that session can change it`, {}, 403);
      }
      if (account) same.account = account;
      // Asked again for the same runtime: the time and the manner are set anew.
      same.until = until;
      same.ping = args.ping !== false;
      same.extend = args.extend !== false;
      if (args.every_minutes !== undefined) {
        same.every_seconds = Math.round(within(args.every_minutes, minSeconds / 60, 60, 10) * 60);
      }
      if (same.state === 'waiting') {
        same.next_at = Date.now();
      }
      save();
      return same;
    }
    if (count('keep_alive') >= MAX_KEEPS) {
      if (!strict) {
        return undefined;
      }
      throw new Refusal('TOO_MANY_JOBS', `${MAX_KEEPS} runtimes are kept alive already; stop one first (colab_keep_alive with action "stop")`);
    }
    const job = {
      id: newId(),
      kind: 'keep_alive',
      state: 'waiting',
      runtime,
      ...(account ? { account } : {}),
      ping: args.ping !== false,
      extend: args.extend !== false,
      every_seconds: Math.round(within(args.every_minutes, minSeconds / 60, 60, 10) * 60),
      created_at: Date.now(),
      until,
      next_at: Date.now(),
      attempts: 0,
      owner,
    };
    jobs.set(job.id, job);
    save();
    return job;
  }

  function stopJob(id, by, sessionId) {
    const job = jobs.get(String(id ?? ''));
    if (job === undefined || !active(job)) {
      throw new Refusal('UNKNOWN_JOB', `no standing Colab work with id ${short(id, 40)} is under way`, { choices: [...jobs.values()].filter(active).map((entry) => entry.id) }, 404);
    }
    if (sessionId !== undefined && job.owner?.session_id !== sessionId) {
      throw new Refusal('NOT_YOURS', `${job.id} was asked for by ${job.owner?.window ?? 'another session'}; it or the operator ends it`, {}, 403);
    }
    job.state = 'stopped';
    if (job.kind === 'grab') {
      // A search may also be stopped between rounds on another account.
      chain = chain.then(async () => {
        const target = await theApp();
        if (job.start) await target.call('cancel_operation', { id: job.start.id, yes: true });
        await home(target, job);
      }).catch((error) => say(`Colab grab ${job.id} stop: ${short(error.message, 200)}`));
    }
    job.ended_at = Date.now();
    if (authRunning?.job === job) {
      authRunning.kill();
    }
    note(job, 'stopped', `ended by ${by}`);
    save();
    say(`Colab ${job.kind} ${job.id} stopped by ${by}`);
    soon();
    return viewOf(job);
  }

  // ---- the tools ------------------------------------------------------------------------------

  async function run(tool, args, who) {
    const owner = { session_id: who.session_id, label: who.label, window: who.window ?? undefined, conversation_id: who.conversation_id ?? undefined };
    if (tool === 'colab_auth') {
      const action = args.action ?? (args.job_id !== undefined ? 'stop' : args.kind !== undefined ? 'start' : 'list');
      const mine = () => listJobs().filter((job) => job.kind === 'auth');
      if (action === 'list') {
        return { jobs: mine() };
      }
      if (action === 'stop') {
        return { stopped: stopJob(args.job_id, who.window ?? who.label, who.session_id), jobs: mine() };
      }
      return startAuth(args, owner);
    }
    const target = await theApp();
    if (tool === 'colab_status') {
      const state = await read();
      void sync(true);
      return state;
    }
    if (tool === 'colab_call') {
      const name = String(args.tool ?? '');
      const given = args.args !== undefined && args.args !== null && typeof args.args === 'object' && !Array.isArray(args.args) ? args.args : {};
      if (name === 'open') {
        const opened = await target.open();
        soon();
        return { tool: 'open', ok: true, data: { ...opened, next_step: reworded(opened.next_step) } };
      }
      const offered = await target.tools();
      if (!offered.includes(name)) {
        const status = offered.length === 0 ? await target.status() : undefined;
        throw new Refusal(offered.length === 0 ? 'COLAB_UNAVAILABLE' : 'UNKNOWN_COLAB_TOOL', offered.length === 0 ? `Colab Playground cannot be asked now. ${reworded(status?.next_step ?? '')}`.trim() : `Colab Playground has no tool named ${short(name, 40)}`, { choices: ['open', ...offered] }, 400);
      }
      if (name === 'start_runtime' && (typeof given.name !== 'string' || given.name.trim() === '' || /^(unknown|unnamed|untitled)$/i.test(given.name.trim()))) {
        throw new Refusal('NAME_REQUIRED', 'give the runtime a name that says what it is for (args.name), also for a preview: one without a meaningful name is not started here', {}, 400);
      }
      if (name === 'start_runtime' && given.yes === true && official.via() === 'official') {
        // It may take minutes and find none at first: asked for like a grab, and told when it runs.
        const asked = await run('colab_grab', { action: 'start', hardware: given.hardware, name: given.name, for_minutes: 15 }, who);
        return { tool: name, ok: true, data: asked, note: 'Started through Google\'s own Colab service: you are written to when it runs or when none could be had in 15 minutes.' };
      }
      if ((name === 'extend_auto_stop' || name === 'set_auto_stop') && typeof given.runtime === 'string') {
        const listed = await target.call('list_runtimes');
        const one = official.timed(listed.data?.runtimes).find((entry) => isIt(entry, given.runtime) && entry.via === 'official');
        if (one !== undefined) {
          const at = given.yes === true ? official.extend(one) : one.auto_stop_at * 1000 + 2 * 3600_000;
          soon();
          return { tool: name, ok: true, data: { runtime: given.runtime, ...(given.yes === true ? {} : { preview: true }), auto_stop_at: new Date(at).toISOString() } };
        }
      }
      const answer = await target.call(name, given);
      if (answer.ok && name === 'list_runtimes') {
        answer.data = { ...answer.data, runtimes: official.timed(answer.data?.runtimes) };
      }
      if (!answer.ok) {
        throw new Refusal('COLAB_REFUSED', `${answer.error.message}${answer.hint ? ` ${reworded(answer.hint)}` : ''}`, { code: answer.error.code, tool: name });
      }
      if (given.yes === true) {
        soon();
      }
      const { value, cut } = bounded(answer.data);
      return { tool: name, ok: true, data: value, ...(cut ? { cut: true } : {}) };
    }
    if (tool === 'colab_grab') {
      const action = args.action ?? (args.job_id !== undefined ? 'stop' : args.hardware !== undefined ? 'start' : 'list');
      if (action === 'list') {
        return { jobs: listJobs().filter((job) => job.kind === 'grab') };
      }
      if (action === 'stop') {
        return { stopped: stopJob(args.job_id, who.window ?? who.label, who.session_id), jobs: listJobs().filter((job) => job.kind === 'grab') };
      }
      const hardware = [...new Set((Array.isArray(args.hardware) ? args.hardware : [args.hardware]).map((entry) => String(entry ?? '').toUpperCase()))];
      if (hardware.length === 0 || hardware.length > HARDWARE.length || hardware.some((entry) => !HARDWARE.includes(entry))) {
        throw new Refusal('INVALID_ARGUMENT', `hardware is one or several of ${HARDWARE.join(', ')}, most wanted first`, {}, 400);
      }
      const name = String(args.name ?? '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name) || /^(unknown|unnamed|untitled)$/i.test(name)) {
        throw new Refusal('NAME_REQUIRED', 'name the runtime (name): 1 to 63 letters, digits, ".", "_" or "-", starting with a letter or digit, saying what it is for', {}, 400);
      }
      // What a start would be, as the app sees it now: a name or a setting it refuses is told at once.
      const preview = await target.call('start_runtime', { hardware: hardware[0], name });
      if (!preview.ok && preview.error.code !== 'not_running') {
        throw new Refusal('COLAB_REFUSED', `${preview.error.message}${preview.hint ? ` ${reworded(preview.hint)}` : ''}`, { code: preview.error.code, tool: 'start_runtime' });
      }
      if ([...jobs.values()].some((job) => job.kind === 'grab' && active(job) && job.name === name)) {
        throw new Refusal('ALREADY_ASKED', `a runtime named ${name} is being asked for already; colab_grab with action "list" shows it`);
      }
      if (count('grab') >= MAX_GRABS) {
        throw new Refusal('TOO_MANY_JOBS', `${MAX_GRABS} runtimes are being asked for already; stop one first (colab_grab with action "stop")`);
      }
      const job = {
        id: newId(),
        kind: 'grab',
        state: 'waiting',
        hardware,
        name,
        accounts: (Array.isArray(args.accounts) ? args.accounts : []).slice(0, MAX_ACCOUNTS).map((entry) => short(entry, 120)).filter((entry) => entry !== ''),
        every_seconds: Math.round(within(args.every_seconds, minSeconds, 3600, Math.max(60, minSeconds))),
        keep_alive_hours: within(args.keep_alive_hours, 0, 24, 0),
        created_at: Date.now(),
        until: Date.now() + within(args.for_minutes, 0.05, 24 * 60, 60) * 60_000,
        next_at: Date.now(),
        attempts: 0,
        owner,
      };
      jobs.set(job.id, job);
      save();
      say(`Colab grab ${job.id} for ${owner.window ?? owner.label}: ${hardware.join(' / ')} as ${name}`);
      tick();
      soon();
      const shown = preview.ok ? bounded(preview.data?.preview ?? {}).value : undefined;
      if (shown?.account?.email !== undefined) {
        shown.account = { id: shown.account.id, account: shortName(shown.account.email) };
      }
      return {
        job: viewOf(job),
        ...(shown === undefined ? {} : { preview: shown }),
        note: 'The service keeps asking and writes to you (urgently, so an idle conversation is woken) once a runtime runs or the time is up. Do not wait in this turn; colab_grab with action "list" shows how it goes. A runtime that was got bills compute units until it is stopped.',
      };
    }
    if (tool === 'colab_keep_alive') {
      const action = args.action ?? (args.job_id !== undefined ? 'stop' : args.runtime !== undefined ? 'start' : 'list');
      if (action === 'list') {
        return { jobs: listJobs().filter((job) => job.kind === 'keep_alive') };
      }
      if (action === 'stop') {
        return { stopped: stopJob(args.job_id, who.window ?? who.label, who.session_id), jobs: listJobs().filter((job) => job.kind === 'keep_alive') };
      }
      const listed = await target.call('list_runtimes');
      if (!listed.ok) {
        throw new Refusal('COLAB_REFUSED', `${listed.error.message}${listed.hint ? ` ${reworded(listed.hint)}` : ''}`, { code: listed.error.code, tool: 'list_runtimes' });
      }
      const matches = (listed.data?.runtimes ?? []).filter((entry) => isIt(entry, String(args.runtime ?? '')) && (args.account === undefined || sameAccount(entry.id?.account, args.account) || sameAccount(entry.account_email, args.account)));
      if (matches.length !== 1) {
        throw new Refusal(matches.length === 0 ? 'UNKNOWN_RUNTIME' : 'AMBIGUOUS_RUNTIME', matches.length === 0 ? `no runtime named ${short(args.runtime, 80)} runs; colab_status lists them` : `${matches.length} runtimes go by ${short(args.runtime, 80)}: name it by its endpoint, or say the account`, { choices: (listed.data?.runtimes ?? []).slice(0, 20).map((entry) => entry.id?.name ?? entry.id?.endpoint) }, 404);
      }
      const job = startKeepAlive(args, owner, matches[0]);
      tick();
      soon();
      return {
        job: viewOf(job),
        note: `Kept alive until ${new Date(job.until).toISOString()}: ${job.extend ? 'an auto-stop that comes close is moved later' : 'its auto-stop is left as it is'}${job.ping ? ', and a no-op is run on it at intervals so that it counts as in use' : ''}. It bills compute units all that time. You are written to when it is gone or the time is up; stop the runtime itself with colab_call, tool "stop_runtime".`,
      };
    }
    throw new Refusal('UNKNOWN_TOOL', `tool ${tool} is not available`, {}, 404);
  }

  /** Whether a call changes anything, and what is written down about it. */
  function useOf(tool, args) {
    if (tool === 'colab_call') {
      const name = short(args?.tool, 40);
      const given = args?.args ?? {};
      const about = [given.runtime, given.name, given.hardware, given.account === undefined ? undefined : shortName(given.account), given.port === undefined ? undefined : `port ${given.port}`, given.id].filter((part) => part !== undefined && part !== null).map((part) => short(part, 60)).join(' ');
      return { tool: `colab_call:${name}`, changes: name === 'open' || given.yes === true, detail: about };
    }
    const action = args?.action ?? (args?.job_id !== undefined ? 'stop' : tool === 'colab_grab' ? (args?.hardware !== undefined ? 'start' : 'list') : tool === 'colab_auth' ? (args?.kind !== undefined ? 'start' : 'list') : args?.runtime !== undefined ? 'start' : 'list');
    if (tool === 'colab_status' || action === 'list') {
      return { tool, changes: false, detail: '' };
    }
    const about = tool === 'colab_grab'
      ? `${[].concat(args?.hardware ?? []).join('/')} ${args?.name ?? ''} ${args?.job_id ?? ''}`
      : tool === 'colab_auth'
        ? `${action === 'start' ? `${args?.kind ?? ''}${args?.mode && args.mode !== 'auth' ? ` ${args.mode}` : ''} ` : ''}${args?.runtime ?? ''} ${args?.job_id ?? ''}`
        : `${args?.runtime ?? ''} ${args?.job_id ?? ''}`;
    return { tool: `${tool}:${action}`, changes: true, detail: short(about, 120) };
  }

  async function handle(token, tool, args, origin) {
    // What is plainly not a request is not put to anyone, nor written down as one.
    if (tool === 'colab_call' && args?.tool === 'start_runtime' && (typeof args.args?.name !== 'string' || args.args.name.trim() === '' || /^(unknown|unnamed|untitled)$/i.test(args.args.name.trim()))) {
      return { status: 400, ok: false, error: { code: 'NAME_REQUIRED', message: 'give the runtime a name that says what it is for (args.name), also for a preview: one without a meaningful name is not started here', details: {} } };
    }
    // Who asks, and whether sessions may: the control service says, and writes a change down.
    const use = useOf(tool, args ?? {});
    if (use.detail.trim() === '') {
      delete use.detail;
    }
    const who = await callCore(token, 'colab_use', use, origin);
    if (!who.ok) {
      return who;
    }
    // A change is kept for the operator to see: who asked for what, and whether it was taken.
    const noted = (outcome) => {
      if (use.changes === true) {
        recent.push({ at: new Date().toISOString(), tool: use.tool, ...(use.detail ? { detail: short(use.detail, 80) } : {}), by: short(who.result.window ?? who.result.label ?? '', 40), ...outcome });
        recent.splice(0, Math.max(0, recent.length - MAX_RECENT));
        soon();
      }
    };
    try {
      const result = await run(tool, args ?? {}, who.result);
      noted({ ok: true });
      return { status: 200, ok: true, result };
    } catch (error) {
      if (error instanceof Refusal) {
        noted({ ok: false, code: short(error.code === 'COLAB_REFUSED' ? (error.details?.code ?? error.code) : error.code, 40) });
        return { status: error.status, ok: false, error: { code: error.code, message: error.message, details: error.details } };
      }
      noted({ ok: false, code: 'COLAB_FAILED' });
      return { status: 502, ok: false, error: { code: 'COLAB_FAILED', message: short(error.message, 300), details: {} } };
    }
  }

  load();
  // A sign-in may already have gone through. Report the interruption without replaying it.
  // Load the whole queue first since end() saves the remaining work.
  for (const job of jobs.values()) {
    if (job.kind === 'auth') {
      note(job, 'INTERRUPTED');
      const outcome = job.state === 'waiting' ? 'It was still queued and did not start.' : 'Check whether it went through before asking again.';
      end(job, 'failed', `The service restarted during the ${job.what} sign-in request for "${job.runtime}". ${outcome}`);
    }
  }
  const first = setTimeout(() => void sync(), Math.min(3000, intervalMs));
  const timer = setInterval(() => void sync(), intervalMs);
  const ticker = setInterval(tick, tickMs);
  first.unref();
  timer.unref();
  ticker.unref();

  // A shell on a runtime for compute_exec: bash through run_code, followed to its end.
  async function sh(runtime, script, { timeoutMs = 15 * 60_000, account } = {}) {
    const target = await theApp();
    const begun = await target.call('run_code', { runtime, ...(account ? { account } : {}), language: 'bash', code: script, yes: true });
    if (!begun.ok) {
      throw new Refusal('COLAB_REFUSED', `${begun.error?.message ?? 'run_code was refused'}${begun.hint ? ` ${reworded(begun.hint)}` : ''}`, { code: begun.error?.code }, ['unknown_runtime', 'no_such_runtime'].includes(begun.error?.code) ? 404 : 409);
    }
    const id = begun.data?.operation?.id;
    const job = { state: 'running' };
    const operation = await follow(target, id, job, timeoutMs);
    const outcome = operation.outcome ?? operation.result ?? operation;
    const out = String(outcome.output ?? '');
    const exit = Number.isInteger(outcome.exit_code) ? outcome.exit_code : operation.state === 'succeeded' ? 0 : 1;
    if (operation.state === 'timeout' || operation.state === 'cancelled') {
      return { code: 124, out: `${out}\n(${operation.state})` };
    }
    if (operation.state === 'failed' && outcome.exit_code === undefined) {
      return { code: 1, out: `${out}${operation.error?.message ? `\n${operation.error.message}` : ''}` };
    }
    return { code: exit, out, ...(outcome.output_skipped_bytes ? { skipped: outcome.output_skipped_bytes } : {}) };
  }

  return {
    handle,
    /** The operator's choice of the way to a runtime. */
    official: { view: official.view, check: official.check, set: official.set },
    sh,
    jobs: listJobs,
    stopJob: (id) => stopJob(id, 'the operator'),
    // Tells the control service how things stand now, rather than at the next round.
    told: () => sync(true).catch(() => undefined),
    async stop() {
      stopped = true;
      authRunning?.kill();
      clearTimeout(first);
      clearTimeout(syncSoon);
      clearInterval(timer);
      clearInterval(ticker);
      save();
      await app?.close?.().catch(() => undefined);
    },
  };
}
