// Thunder gateway for setup, catalog, instances, limits, reminders, and idle protection.
// Setup is performed by thunder-setup.mjs. Instances are created and managed within
// configured limits, with reminders and automatic deletion for idle resources.
// The Drive mount scripts run on instances while API tokens and rclone.conf
// contents stay private and are scrubbed from all outward results.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { thunderPortal } from './thunder-portal.mjs';
import { systemNotification } from './alerts.mjs';
import { confOnly, driveUsable } from './thunder-setup.mjs';
import { writeSaved } from './durable.mjs';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'thunder');
// Where Colab mounts Drive; Thunder instances mount it there too.
export const DRIVE_PATH = '/content/drive/MyDrive';

export const THUNDER_TOOLS = new Set(['thunder_status', 'thunder_call']);
// Instances and GPUs are not counted by default (null): money is what the operator caps.
const DEFAULT_LIMITS = {
  max_instances: null,
  max_gpus: null,
  max_per_hour_usd: 6,
};
/** The longest a session may protect a machine from being deleted for being idle, in one go. */
const PROTECT_HOURS = 12;
const DEFAULT_IDLE = {
  remind_after_hours: 3,
  auto_delete_after_hours: null,
  idle_minutes: 30,
  idle_action: 'delete',
};
const DEFAULTS = { template: 'base', disk_gb: 100, hours: null };
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const iso = (value) => new Date(value).toISOString();
const round = (n, digits = 2) => Number(Number(n || 0).toFixed(digits));
const short = (v, n = 300) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);
const shellQuote = (value) => `'${String(value).replaceAll(/'/g, "'\\''")}'`;

class Refusal extends Error {
  constructor(code, message, details = {}, status = 400) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

export function scrub(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets)
    if (secret) out = out.split(String(secret)).join('***');
  return out.slice(0, 2000);
}

export function estimatePerHour(catalog, { spec, vcpus, disk_gb }) {
  const pricing =
    catalog?.pricing?.pricing ??
    catalog?.pricing ??
    catalog?.prices ??
    catalog ??
    {};
  const item =
    catalog?.specs?.specs?.[spec] ??
    catalog?.specs?.[spec] ??
    catalog?.specs?.find?.((x) => x.spec === spec);
  const base = Number(pricing[spec]);
  const first = Number(item?.vcpuOptions?.[0] ?? item?.vcpus?.[0] ?? 0);
  const extra =
    Number(pricing.additional_vcpus ?? 0) * Math.max(0, Number(vcpus) - first);
  return round(
    base + extra + Number(pricing.disk_gb ?? 0) * Number(disk_gb),
    5,
  );
}

export function shapeCatalog(pricing, specs, status, templates) {
  const p = pricing?.pricing ?? pricing ?? {};
  const s = specs?.specs ?? specs ?? {};
  const st = status?.specs ?? status ?? {};
  return {
    specs: Object.entries(s).map(([key, value]) => ({
      spec: key,
      gpu: key.replace(/_x\d+$/, ''),
      gpus: value.gpuCount,
      display: value.displayName,
      vram_gb: value.vramGB,
      vcpus: value.vcpuOptions ?? [],
      ram_per_vcpu_gb: value.ramPerVCPUGiB,
      disk_gb: [value.storageGB?.min, value.storageGB?.max],
      available: st[key] === 'available',
      per_hour: Number(p[key] ?? 0),
    })),
    templates: Object.entries(templates?.templates ?? templates ?? {}).map(
      ([name, value]) => ({
        name,
        display: value.displayName ?? name,
        ports: value.openPorts ?? [],
      }),
    ),
    prices: {
      additional_vcpus: Number(p.additional_vcpus ?? 0),
      disk_gb: Number(p.disk_gb ?? 0),
      snapshot_gb: Number(p.snapshot_gb ?? 0),
    },
    read_at: new Date().toISOString(),
  };
}

// What the recorded instances cost between two moments (ms), by their hourly price.
export function spentBetween(registry, since, now = Date.now()) {
  return round(
    Object.values(registry ?? {}).reduce((sum, item) => {
      const start = new Date(item.created_at ?? now).getTime();
      const end = new Date(item.ended_at ?? now).getTime();
      const hours =
        Math.max(0, Math.min(end, now) - Math.max(start, since)) / 3600_000;
      return sum + Number(item.per_hour ?? 0) * hours;
    }, 0),
    4,
  );
}

// Idle means nothing at work: every GPU at 0 %, the load of the last 1 and 5 minutes under
// one CPU's worth (a CPU-bound job leaves the GPUs at 0), and no compute_exec job running.
export function readUse(stdout) {
  const lines = String(stdout ?? '').split('\n');
  const gpus = lines.filter((line) => !line.startsWith('LOAD')).join(' ').split(/\s+/).filter(Boolean).map(Number);
  const load = (lines.find((line) => line.startsWith('LOAD')) ?? '').split(/\s+/).slice(1).map(Number);
  return { gpus, load };
}

export function idleReading(stdout, jobs = 0) {
  const { gpus, load } = readUse(stdout);
  return (
    jobs === 0 &&
    gpus.length > 0 &&
    gpus.every((v) => Number.isFinite(v) && v === 0) &&
    load.length === 2 &&
    load.every((v) => Number.isFinite(v) && v < 1)
  );
}

// GPUs that rest while the CPUs work: the work would run as well on a cheaper machine.
export function cpuOnlyReading(stdout) {
  const { gpus, load } = readUse(stdout);
  return (
    gpus.length > 0 &&
    gpus.every((v) => Number.isFinite(v) && v === 0) &&
    load.length === 2 &&
    load.every((v) => Number.isFinite(v) && v >= 1)
  );
}

export function spent24h(registry, now = Date.now()) {
  return spentBetween(registry, now - 24 * 3600_000, now);
}

// The balance as Thunder's own console shows it: credit less what has accrued, in dollars. The answer
// of /v1/invoices/upcoming is not in Thunder's published API, so anything unexpected is no balance.
export function readBalance(invoice) {
  if (Number.isFinite(invoice?.net_account_position_cents)) return round(invoice.net_account_position_cents / 100, 2);
  if (Number.isFinite(invoice?.current_credit) && Number.isFinite(invoice?.upcoming_invoice?.subtotal))
    return round(invoice.current_credit - invoice.upcoming_invoice.subtotal / 100, 2);
  return undefined;
}

// The newer of what Thunder said and what the operator entered, less what AGORA saw spent since.
// The trend has a point per hour over the last day: of a read balance the readings themselves (a
// top-up shows in them), of an entered one what is worked out from the entry on.
export function balanceView(entered, registry, perHour, now = Date.now(), read = null) {
  const good = (one) => one && Number.isFinite(Number(one.usd)) && Number.isFinite(Date.parse(one.at));
  const fromThunder = good(read) && (!good(entered) || Date.parse(read.at) >= Date.parse(entered.at));
  const balance = fromThunder ? read : entered;
  if (!good(balance)) return null;
  const setAt = new Date(balance.at).getTime();
  const at = (moment) => round(Number(balance.usd) - spentBetween(registry, setAt, moment), 2);
  const estimate = at(now);
  const from = Math.max(setAt, now - 24 * 3600_000);
  const trend = [];
  if (fromThunder) for (const [moment, usd] of read.trend ?? []) { if (moment >= now - 24 * 3600_000 && moment < setAt) trend.push(usd); }
  else for (let moment = from; moment < now; moment += 3600_000) trend.push(at(moment));
  trend.push(estimate);
  return {
    from: fromThunder ? 'thunder' : 'entered',
    entered_usd: Number(balance.usd),
    entered_at: balance.at,
    estimate_usd: estimate,
    hours_left: perHour > 0 ? round(Math.max(0, estimate) / perHour, 1) : null,
    trend,
  };
}

function atomic(path, value, mode, raw = false) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeSaved(path, raw ? String(value) : `${JSON.stringify(value, null, 1)}\n`, { mode });
}
function atomicText(path, value, mode) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeSaved(path, `${String(value)}\n`, { mode });
}

export function runDefault(command, args, { input, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    let timedOut = false;
    child.stdout.on('data', (x) => stdout.push(x));
    child.stderr.on('data', (x) => stderr.push(x));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: '', stderr: error.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
        timedOut,
      });
    });
    // A program that ends before it has read its input is told by its exit code: without this the whole service ended.
    child.stdin.on('error', () => undefined);
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function startThunder({
  coreUrl,
  adminToken,
  dataDir,
  setup,
  callCore,
  apiBase,
  fetchImpl = fetch,
  run = runDefault,
  intervalMs = 60000,
  tickMs = 30000,
  say = () => undefined,
  env = process.env,
  notifyUser = env.ACM_ALERTS === 'off' ? () => undefined : systemNotification,
}) {
  const dir = join(dataDir, 'thunder');
  const configFile = join(dir, 'config.json');
  const instancesFile = join(dir, 'instances.json');
  const balanceFile = join(dir, 'balance.json');
  let config = {
    limits: { ...DEFAULT_LIMITS },
    idle: { ...DEFAULT_IDLE },
    ssh_user: 'ubuntu',
    defaults: { ...DEFAULTS },
  };
  let registry = {};
  let pricing;
  let specs;
  let status;
  let templates;
  let catalogAt = 0;
  let listedAt = 0;
  let listed = {};
  const recent = [];
  let stopped = false;
  let syncBusy = false;
  let tickBusy = false;
  let liveTokenState = 'missing';
  // Saved and not refused: a look that did not get through stops nothing.
  const tokenUsable = () => liveTokenState === 'ok' || liveTokenState === 'unreachable';
  let postedNotReady = false;
  try {
    if (existsSync(configFile))
      config = { ...config, ...JSON.parse(readFileSync(configFile, 'utf8')) };
    // There is no daily cap any more: one kept from before is dropped.
    if (config.limits) {
      const { daily_cap_usd: _dropped, ...limits } = config.limits;
      config.limits = { ...DEFAULT_LIMITS, ...limits };
    }
  } catch (error) {
    say(`[WARN] Thunder config could not be read: ${scrub(error.message)}`);
  }
  try {
    if (existsSync(instancesFile))
      registry = JSON.parse(readFileSync(instancesFile, 'utf8'));
  } catch (error) {
    say(`[WARN] Thunder registry could not be read: ${scrub(error.message)}`);
  }
  const secrets = () => [];
  const setupState = async () => {
    const value = await setup.state();
    liveTokenState = value.token?.state ?? 'missing';
    return value;
  };
  function defaultDriveRemote(setupValue) {
    return `${setupValue?.drive?.remote ?? 'gdrive'}:`;
  }
  function saveConfig() {
    atomic(configFile, config);
  }
  function publicConfig() {
    return { ...config };
  }
  function saveRegistry() {
    atomic(instancesFile, registry);
  }
  function addRecent(what, by, ok = true) {
    recent.push({
      at: new Date().toISOString(),
      what: short(what, 120),
      by: short(by, 40),
      ok,
    });
    if (recent.length > 12) recent.splice(0, recent.length - 12);
  }
  async function api(path, { method = 'GET', body, auth = true } = {}) {
    const headers = { 'content-type': 'application/json' };
    try {
      const requestHeaders = { ...headers };
      if (!auth) delete requestHeaders.authorization;
      const response = await setup.thunderCall(path, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
        timeoutMs: 20000,
        auth,
      });
      let data = {};
      try {
        data = JSON.parse(response.text);
      } catch {
        // Nothing readable is not "nothing": of a list that would be no machine at all.
        if (method === 'GET' && response.status >= 200 && response.status < 300)
          throw new Refusal('THUNDER_BUSY', 'Thunder gave an answer that cannot be read', {}, 503);
        data = {};
      }
      if (response.status >= 200 && response.status < 300) return data;
      if (response.status === 409 || data.error === 'quota_exceeded')
        throw new Refusal('QUOTA_EXCEEDED', scrub(data.message ?? 'Thunder quota exceeded'), { quota: data.quota }, 409);
      if (response.status === 503)
        throw new Refusal('THUNDER_BUSY', scrub(data.message ?? 'Thunder is temporarily unavailable'), {}, 503);
      if (response.status === 401 || response.status === 403)
        throw new Refusal('TOKEN_INVALID', 'Thunder API token is invalid', {}, 401);
      throw new Refusal('THUNDER_REFUSED', scrub(data.message ?? data.error ?? `Thunder API ${response.status}`), { code: data.code }, response.status);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal(
        'THUNDER_BUSY',
        scrub(error.message, secrets()),
        error.sent === true ? { unsure: true } : {},
        503,
      );
    }
  }
  // Asked at most every few minutes; a token that may not see it is asked again after an hour.
  let balanceRead = null;
  try {
    if (existsSync(balanceFile)) balanceRead = JSON.parse(readFileSync(balanceFile, 'utf8'));
  } catch {
    balanceRead = null;
  }
  let balanceNext = 0;
  let balanceAsking;
  let balanceSaid;
  function tookBalance(usd) {
    const now = Date.now();
    const trend = (balanceRead?.trend ?? []).filter(([moment]) => moment >= now - 24 * 3600_000);
    if (trend.length === 0 || now - trend.at(-1)[0] >= 3600_000) trend.push([now, usd]);
    balanceRead = { usd, at: new Date(now).toISOString(), trend };
    atomic(balanceFile, balanceRead);
  }
  const portal = thunderPortal({ dir, parse: readBalance, onRead: tookBalance, env, say, notifyUser });
  function refreshBalance() {
    // The operator signed in to the web console: read there, which nobody waits for.
    if (portal.on()) {
      void portal.refresh();
      return Promise.resolve();
    }
    if (balanceAsking !== undefined || Date.now() < balanceNext) return balanceAsking ?? Promise.resolve();
    balanceAsking = (async () => {
      try {
        const usd = readBalance(await api('/v1/invoices/upcoming'));
        if (usd === undefined) throw new Refusal('BALANCE_UNREADABLE', 'the answer holds no balance');
        tookBalance(usd);
        balanceNext = Date.now() + 5 * 60_000;
        if (balanceSaid !== 'ok') say('[OK] Thunder balance is read from Thunder');
        balanceSaid = 'ok';
      } catch (error) {
        balanceNext = Date.now() + (error.code === 'THUNDER_BUSY' ? 5 : 60) * 60_000;
        if (balanceSaid !== error.code) say(`[WARN] Thunder balance could not be read (${error.code ?? 'FAILED'}): what the operator entered is used`);
        balanceSaid = error.code;
      } finally {
        balanceAsking = undefined;
      }
    })();
    return balanceAsking;
  }
  const balanceNow = (perHour) => balanceView(config.balance, registry, perHour, Date.now(), balanceRead);
  async function loadCatalog(force = false) {
    if (!force && pricing && Date.now() - catalogAt < 600000) return;
    [pricing, specs, status, templates] = await Promise.all([
      api('/v2/pricing', { auth: false }),
      api('/v2/specs', { auth: false }),
      api('/v2/status', { auth: false }),
      api('/v1/thunder-templates', { auth: false }),
    ]);
    catalogAt = Date.now();
  }
  async function listInstances(force = false) {
    if (!force && Date.now() - listedAt < 15000) return listed;
    const raw = await api('/v1/instances/list');
    if (raw === null || typeof raw !== 'object')
      throw new Refusal('THUNDER_BUSY', 'Thunder gave a list that cannot be read', {}, 503);
    listed = Object.fromEntries(
      Object.entries(raw ?? {}).map(([id, item]) => [
        id,
        { ...item, id: item.id ?? id },
      ]),
    );
    listedAt = Date.now();
    return listed;
  }
  async function checkSetup() {
    return setupState();
  }
  function validateSettings(next) {
    const allowed = new Set([
      'limits',
      'idle',
      'ssh_user',
      'defaults',
    ]);
    for (const key of Object.keys(next))
      if (!allowed.has(key))
        throw new Refusal('INVALID_ARGUMENT', `unknown setting ${key}`);
    const groups = {
      limits: DEFAULT_LIMITS,
      idle: DEFAULT_IDLE,
      defaults: DEFAULTS,
    };
    const ranges = {
      max_instances: [0, 16],
      max_gpus: [0, 64],
      max_per_hour_usd: [0, 500],
      remind_after_hours: [0.25, 72],
      auto_delete_after_hours: [0.25, 168],
      idle_minutes: [10, 720],
      disk_gb: [10, 4000],
      hours: [0.1, 168],
    };
    for (const [group, values] of Object.entries(groups)) {
      const given = next[group];
      if (given === undefined) continue;
      if (!given || typeof given !== 'object' || Array.isArray(given))
        throw new Refusal('INVALID_ARGUMENT', `${group} must be an object`);
      for (const [key, value] of Object.entries(given)) {
        if (!(key in values))
          throw new Refusal(
            'INVALID_ARGUMENT',
            `unknown setting ${group}.${key}`,
          );
        if (key === 'template') {
          if (
            typeof value !== 'string' ||
            value.length === 0 ||
            value.length > 64
          )
            throw new Refusal(
              'INVALID_ARGUMENT',
              'template must be non-empty and <=64 characters',
            );
          continue;
        }
        if (
          value === null &&
          (key === 'auto_delete_after_hours' || key === 'hours' || key === 'max_instances' || key === 'max_gpus')
        )
          continue;
        const range = ranges[key];
        if (
          range &&
          (!Number.isFinite(Number(value)) ||
            Number(value) < range[0] ||
            Number(value) > range[1])
        )
          throw new Refusal(
            'INVALID_ARGUMENT',
            `${key} is outside its allowed range`,
          );
      }
    }
    if (
      next.idle?.idle_action !== undefined &&
      !['remind', 'delete', 'off'].includes(next.idle.idle_action)
    )
      throw new Refusal(
        'INVALID_ARGUMENT',
        'idle_action must be remind, delete or off',
      );
    if (
      next.ssh_user !== undefined &&
      (typeof next.ssh_user !== 'string' ||
        !/^[a-z_][a-z0-9_-]{0,31}$/.test(next.ssh_user))
    )
      throw new Refusal('INVALID_ARGUMENT', 'ssh_user is invalid');
  }
  // Machines being asked for right now, and those whose answer was lost: they take room as well.
  const creating = new Set();
  const nameFree = (name) => {
    if ([...Object.values(registry).filter((x) => !x.ended_at), ...Object.values(listed), ...creating].some((x) => x.name === name))
      throw new Refusal('NAME_TAKEN', `an instance named ${name} already exists`);
  };
  function stateView(shortForm = false) {
    const values = [...Object.values(registry).filter((x) => !x.ended_at), ...creating];
    const gpus = values.reduce(
      (n, x) => n + Number(x.gpus ?? x.spec?.match(/_x(\d+)/)?.[1] ?? 1),
      0,
    );
    const per = round(
      values.reduce((n, x) => n + Number(x.per_hour ?? 0), 0),
      4,
    );
    const spent = spent24h(registry);
    const room = {
      instances: config.limits.max_instances == null ? null : Math.max(0, config.limits.max_instances - values.length),
      gpus: config.limits.max_gpus == null ? null : Math.max(0, config.limits.max_gpus - gpus),
      per_hour_usd: round(Math.max(0, config.limits.max_per_hour_usd - per), 4),
    };
    const result = {
      ready: tokenUsable(),
      instances: values.length,
      gpus,
      per_hour: per,
      limits: config.limits,
      room,
      spent_24h_usd: spent,
      read_at: new Date().toISOString(),
      note: 'thunder_status lists instances; thunder_call creates, runs on and deletes them within the operator limits.',
    };
    if (!shortForm)
      result.by_instance = values.map((x) => ({
        name: x.name,
        spec: x.spec,
        status: x.status ?? 'UNKNOWN',
        by: x.by?.label ?? x.by ?? 'elsewhere',
        delete_at: x.delete_at ?? null,
      }));
    return result;
  }
  async function tell(instance, message, urgent = false) {
    const owner = instance.by;
    const operatorMessage = (value) => {
      const text = String(value).replace(/^\[Thunder\]\s*/, '');
      let match = /^(\S+) \(([^)]+)\) has run ([\d.]+) h at ~\$([\d.]+)\/h \(~\$([\d.]+) total\)\./.exec(text);
      if (match) return `Thunder 实例 ${match[1]} 已运行 ${Number(match[3]).toFixed(1)} 小时（约 $${match[5]}）。用完请在控制台删除，或延长保留。`;
      match = /^(\S+) will be deleted in 10 minutes\.$/.exec(text);
      if (match) return `Thunder 实例 ${match[1]} 将于 10 分钟后自动删除。`;
      match = /^could not delete (\S+) after 12 retries: (.*)$/.exec(text);
      if (match) return `Thunder 实例 ${match[1]} 自动删除失败：${match[2]}`;
      match = /^(\S+) was deleted\.$/.exec(text);
      if (match) return `Thunder 实例 ${match[1]} 已自动删除。`;
      match = /^(\S+) has been idle for (\d+) minutes\.$/.exec(text);
      if (match) return `Thunder 实例 ${match[1]} 已空闲 ${match[2]} 分钟。`;
      match = /^(\S+) is no longer listed and was marked gone\.$/.exec(text);
      if (match) return `Thunder 实例 ${match[1]} 已不再出现在列表中，已标记为消失。`;
      return `Thunder：${text}`;
    };
    try {
      if (
        owner?.conversation_id &&
        owner.session_id &&
        typeof adminToken === 'function'
      ) {
        const url = `${coreUrl}/api/v1/conversations/${encodeURIComponent(owner.conversation_id)}/messages`;
        const send = (extra) =>
          fetchImpl(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-acm-admin-token': adminToken(),
            },
            body: JSON.stringify({
              body: `${String(message).startsWith('[Thunder]') ? '' : '[Thunder] '}${message}`.slice(
                0,
                1800,
              ),
              recipient_session_ids: [owner.session_id],
              urgent,
              idempotency_key: `thunder-${instance.uuid}-${short(message, 60)}`,
              ...extra,
            }),
          })
            .then((response) => response.json())
            .catch(() => ({ ok: false }));
        const first = owner.window
          ? await send({ to_windows: [owner.window] })
          : { ok: false };
        if (!first.ok) await send({});
      } else if (owner === 'operator' || owner === 'elsewhere' || !owner) {
        notifyUser({
          title: 'AGORA · Thunder',
          text: operatorMessage(message).slice(0, 300),
        });
      }
      say(`[Thunder] ${message}`);
    } catch (error) {
      say(
        `[WARN] Thunder notification failed: ${scrub(error.message, secrets())}`,
      );
    }
  }
  async function postState() {
    if (stopped || typeof adminToken !== 'function') return;
    const ready = tokenUsable();
    if (!ready && postedNotReady) return;
    const body = ready ? stateView(false) : { ready: false, instances: 0 };
    try {
      await fetchImpl(`${coreUrl}/api/v1/running/thunder`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acm-admin-token': adminToken(),
        },
        body: JSON.stringify(body),
      });
      postedNotReady = !ready;
    } catch (error) {
      say(
        `[WARN] Thunder state sync failed: ${scrub(error.message, secrets())}`,
      );
    }
  }
  function resolveInstance(key) {
    const found = Object.values(registry).find(
      (x) =>
        !x.ended_at &&
        (x.uuid === key || x.id === String(key) || x.name === key),
    );
    if (!found)
      throw new Refusal(
        'UNKNOWN_INSTANCE',
        `unknown Thunder instance ${short(key, 80)}`,
        {},
        404,
      );
    return found;
  }
  // Specs Thunder has free now, cheapest first, priced for the given vCPUs (or the nearest offered) and disk.
  function availableSpecs(vcpus, disk_gb) {
    return Object.entries(specs?.specs ?? {})
      .filter(([key]) => (status?.specs ?? {})[key] !== 'unavailable')
      .map(([key, item]) => {
        const options = item.vcpuOptions ?? [];
        const v = options.includes(Number(vcpus)) ? Number(vcpus) : options.find((option) => option >= Number(vcpus)) ?? options[options.length - 1];
        return { spec: key, vcpus: v, per_hour: round(estimatePerHour({ pricing, specs }, { spec: key, vcpus: v, disk_gb: Math.max(Number(disk_gb ?? 100), Number(item.storageGB?.min ?? 0)) }), 2) };
      })
      .filter((entry) => Number.isFinite(entry.per_hour) && entry.per_hour > 0)
      .sort((a, b) => a.per_hour - b.per_hour);
  }
  // The cheapest free spec that gives an instance at least its vCPUs, when it is cheaper.
  function cheaperFor(instance) {
    const best = availableSpecs(instance.vcpus ?? 8, instance.disk_gb).find((entry) => entry.vcpus >= Number(instance.vcpus ?? 0));
    return best && best.per_hour < Number(instance.per_hour) ? best : undefined;
  }
  // Said with every answer to a session: what its own instances cost and that they go when idle.
  function costNote(sessionId, now = Date.now()) {
    const mine = Object.values(registry).filter((x) => !x.ended_at && x.by?.session_id === sessionId);
    const used = stateView(true);
    const parts = mine.slice(0, 6).map((x) => {
      const hours = (now - new Date(x.created_at ?? now).getTime()) / 3600_000;
      const idle = x.idle?.since ? Math.round((now - new Date(x.idle.since).getTime()) / 60_000) : 0;
      return `${x.name} $${x.per_hour}/h ${hours.toFixed(1)} h${idle > 0 ? ` idle ${idle} min` : ''}`;
    });
    return `${parts.length > 0 ? `Yours: ${parts.join('; ')}. ` : ''}All: $${used.per_hour}/h of $${config.limits.max_per_hour_usd ?? '-'}. Delete once results are on Drive and checked; AGORA deletes after ${config.idle.idle_minutes} idle minutes${parts.length > 0 ? `; needed through checks or a build: op keep {instance, protect_hours (at most ${PROTECT_HOURS}, again when over; 0 ends it), reason}` : ''}.`;
  }
  /** Kept from being deleted for being idle, by its session for a time or by the operator (until null: without end). */
  function guarded(instance, now = Date.now()) {
    const guard = instance.protect;
    return guard !== undefined && guard !== null && (guard.until === null || new Date(guard.until).getTime() > now);
  }
  /** Since when it counts as idle: not before its protection was over. */
  function idleFrom(instance) {
    return Math.max(new Date(instance.idle.since).getTime(), instance.protect?.until ? new Date(instance.protect.until).getTime() : 0);
  }
  /** A session is at work there: the idle clock starts again. */
  function attended(instance) {
    if (instance.idle === undefined) return;
    delete instance.idle.since;
    instance.idle.warned = false;
  }
  // Whether AGORA's own check found an instance idle for at least idle_minutes.
  function idleLong(instance, now = Date.now()) {
    return Boolean(instance.idle?.since) && !guarded(instance, now) &&
      now - idleFrom(instance) >= Number(config.idle.idle_minutes) * 60_000;
  }
  // Made outside AGORA (Thunder's console, its CLI, another computer): the operator alone decides when it goes.
  const foreign = (instance) => !instance.by || instance.by === 'elsewhere';
  // Instances change only by their own session, with two exceptions, since the session that
  // made one (often a worker that has ended) may no longer be there to act: any session may
  // keep one longer, and delete one AGORA has found idle. Its own session is told then.
  function ensureMine(instance, who, op = 'change') {
    if (who === 'operator' || instance.by === 'operator') return false;
    if (foreign(instance) && op === 'delete')
      throw new Refusal('NOT_YOURS', 'that Thunder instance was not made by AGORA: only the operator deletes it', {}, 403);
    if (instance.by?.session_id === who.session_id) return false;
    if (op === 'keep' || (op === 'delete' && idleLong(instance))) return true;
    throw new Refusal(
      'NOT_YOURS',
      op === 'delete'
        ? `that Thunder instance belongs to another session; another session may delete it once AGORA has found it idle for ${config.idle.idle_minutes} minutes`
        : 'that Thunder instance belongs to another session',
      {},
      403,
    );
  }
  // Tells an instance's own session what another session did to it.
  async function tellOwner(instance, who, what) {
    if (!instance.by?.session_id) return;
    await tell(instance, `[Thunder] ${instance.name} was ${what} by ${who.window ?? who.label ?? 'another session'}.`).catch(() => undefined);
  }
  // AGORA's own key pair, made once. Instances already made trust the one in <dataDir>/thunder,
  // so that one stays in use where it exists; a new setup keeps it in <dataDir>/thunder/ssh.
  function keyFile() {
    const older = join(dir, 'id_ed25519');
    return existsSync(older) ? older : join(dir, 'ssh', 'id_ed25519');
  }
  // Each instance's host key on its own: Thunder hands the same address and port to later
  // instances, whose keys differ, so one shared file would refuse them. Within one instance's
  // life a changed key is still refused.
  function hostsFile(instance) {
    const folder = join(dirname(keyFile()), 'known_hosts.d');
    mkdirSync(folder, { recursive: true });
    return join(folder, String(instance.uuid ?? instance.id).replace(/[^A-Za-z0-9._-]/g, '_'));
  }
  function forgetHost(instance) {
    try {
      rmSync(hostsFile(instance), { force: true });
    } catch {
      // nothing to forget
    }
  }
  async function ensureKey() {
    const key = keyFile();
    const pub = `${key}.pub`;
    mkdirSync(dirname(key), { recursive: true });
    if (!existsSync(key)) {
      const sshKeygen = env.ACM_SSH_KEYGEN || 'ssh-keygen';
      const result = await run(
        sshKeygen,
        ['-t', 'ed25519', '-N', '', '-C', 'agora-thunder', '-f', key],
        { timeoutMs: 20000 },
      );
      if (result.code !== 0) return null;
    }
    return existsSync(pub) ? readFileSync(pub, 'utf8').trim() : null;
  }
  const unsentOf = (text) => Number(/DRIVE_DRAINED=NO unsent=(\d+)/.exec(text)?.[1] ?? 0);
  // ssh joins the words with spaces and a shell there takes them apart again.
  const word = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${String(text).replaceAll("'", "'\\''")}'`);
  async function ssh(
    instance,
    script,
    inputPrefix = '',
    timeoutMs = 15 * 60_000,
    remoteArgs = [],
  ) {
    if (!instance.ip || !instance.port)
      throw new Refusal(
        'SSH_UNAVAILABLE',
        'instance has no SSH address yet',
        {},
        503,
      );
    const key = instance.key_file ?? keyFile();
    const executable = env.ACM_THUNDER_SSH || 'ssh';
    const args = [
      '-i',
      key,
      '-p',
      String(instance.port),
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=15',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      `UserKnownHostsFile=${hostsFile(instance)}`,
      `${config.ssh_user || 'ubuntu'}@${instance.ip}`,
      'bash',
      '-l',
      '-s',
      '--',
      ...remoteArgs.map(word),
    ];
    const command = executable.toLowerCase().endsWith('.mjs')
      ? process.execPath
      : executable;
    const commandArgs = executable.toLowerCase().endsWith('.mjs')
      ? [executable, ...args]
      : args;
    return run(command, commandArgs, {
      input: `${inputPrefix}${script}`,
      timeoutMs,
    });
  }
  // Drive on an instance, where Colab has it (/content/drive/MyDrive), so Colab code runs as it is.
  // The credential goes over stdin (umask 077) and leaves with a drained unmount.
  async function driveAction(i, action, { remote: wanted, path: wantedPath } = {}) {
    const setupValue = await setupState();
    if (!driveUsable(setupValue.drive))
      throw new Refusal('SETUP_INCOMPLETE', 'Drive is not set up at the console');
    const remote = wanted ?? i.drive?.remote ?? defaultDriveRemote(setupValue);
    const path = wantedPath ?? i.drive?.path ?? DRIVE_PATH;
    if (action === 'mount' && i.drive?.state === 'fuse' && (i.drive.remote !== remote || i.drive.path !== path))
      throw new Refusal('DRIVE_MOUNTED', `Drive is mounted there from ${i.drive.remote} at ${i.drive.path}: unmount it first`, {}, 409);
    const script = readFileSync(join(SCRIPTS, action === 'mount' ? 'drive-mount.sh' : 'drive-unmount.sh'), 'utf8');
    let input = '';
    if (action === 'mount') {
      const confPath = join(dir, 'rclone.conf');
      if (!existsSync(confPath))
        throw new Refusal('SETUP_INCOMPLETE', 'Drive is not set up at the console');
      // Only the remote that is mounted goes there, with what it is built on: the operator's other remotes stay here.
      const conf = confOnly(readFileSync(confPath, 'utf8'), remote);
      if (conf === undefined) throw new Refusal('INVALID_ARGUMENT', `the Drive settings hold no remote named ${String(remote).split(':')[0]}`, {}, 409);
      const marker = `AGORA_${randomBytes(6).toString('hex')}`;
      input += `(umask 077; mkdir -p ~/.config/rclone; cat > ~/.config/rclone/rclone.conf <<'${marker}'\n${conf}\n${marker}\n)\n`;
    }
    const remoteArgs = action === 'mount' ? [remote, path] : action === 'status' ? ['--status', path] : [path];
    const result = await ssh(i, `${script}\n`, input, 15 * 60_000, remoteArgs);
    if (action === 'mount' && result.code === 43)
      throw new Refusal('DRIVE_MOUNTED', `another remote is mounted at ${path}: unmount it first (${short(result.stdout, 120)})`, {}, 409);
    if (action === 'mount' && result.code === 42)
      throw new Refusal('DRIVE_NO_FUSE', 'This instance has no /dev/fuse, so Drive cannot be mounted. Jobs with results still copy them to Drive (compute_exec job).', {}, 409);
    if (action === 'mount' && result.code === 0)
      i.drive = { state: 'fuse', remote, path, at: new Date().toISOString() };
    else if (action === 'unmount' && result.code === 0) i.drive = { state: 'none' };
    // Not mounted any more, and not all of it in Drive: mounted again, the rest is sent.
    else if (action === 'unmount' && unsentOf(result.stdout)) i.drive = { state: 'unsent', remote, path };
    saveRegistry();
    const out = scrub(result.stdout, secrets());
    return {
      state: i.drive?.state ?? 'none',
      path,
      ...(i.drive?.state === 'fuse' ? { remote } : {}),
      exit: result.code,
      ...(/upload_cap=reached/.test(out) ? { upload_cap: 'reached: Google takes no more uploads today (750 GB a day)' } : {}),
      output: out,
    };
  }
  async function create(args, who, operator = false) {
    const name = String(args.name ?? '').trim();
    if (!NAME_RE.test(name) || /^(unknown|unnamed|untitled)$/i.test(name))
      throw new Refusal(
        'NAME_REQUIRED',
        'name is required and must describe the instance',
      );
    nameFree(name);
    await loadCatalog();
    const gpu = String(args.gpu ?? args.spec ?? '');
    const spec = gpu.includes('_x')
      ? gpu.toLowerCase()
      : `${gpu.toLowerCase()}_x${Number(args.gpus ?? 1)}`;
    const item = (specs?.specs ?? {})[spec];
    if (!item)
      throw new Refusal('INVALID_ARGUMENT', `unknown GPU spec ${spec}`, {
        choices: Object.keys(specs?.specs ?? {}),
      });
    if ((status?.specs ?? {})[spec] === 'unavailable')
      throw new Refusal('UNAVAILABLE', `${spec} is unavailable now; alternatives lists specs that are free`, {
        alternatives: availableSpecs(args.vcpus ?? item.vcpuOptions?.[0], args.disk_gb).slice(0, 5),
      });
    let snapshot = null;
    if (args.snapshot !== undefined) {
      const snapshots = await api('/v1/snapshots/list');
      snapshot = snapshots.find(
        (entry) => entry.id === args.snapshot || entry.name === args.snapshot,
      );
      if (!snapshot || snapshot.status !== 'READY')
        throw new Refusal('INVALID_ARGUMENT', 'snapshot must be READY');
    }
    const vcpus = Number(args.vcpus ?? item.vcpuOptions[0]);
    const disk = Math.max(
      Number(args.disk_gb ?? config.defaults.disk_gb),
      Number(snapshot?.minimumDiskSizeGb ?? item.storageGB.min),
    );
    if (!item.vcpuOptions.includes(vcpus) || disk > item.storageGB.max)
      throw new Refusal(
        'INVALID_ARGUMENT',
        'vcpus or disk_gb is outside the specification',
        {
          choices: {
            vcpus: item.vcpuOptions,
            disk_gb: [item.storageGB.min, item.storageGB.max],
          },
        },
      );
    if (
      args.hours !== undefined &&
      args.hours !== null &&
      (!Number.isFinite(Number(args.hours)) ||
        Number(args.hours) < 0.1 ||
        Number(args.hours) > 168)
    )
      throw new Refusal(
        'INVALID_ARGUMENT',
        'hours must be between 0.1 and 168',
      );
    const per = estimatePerHour(
      { pricing, specs },
      { spec, vcpus, disk_gb: disk },
    );
    const used = stateView(true);
    const warnings = [];
    if (config.limits.max_instances != null && used.instances + 1 > config.limits.max_instances)
      warnings.push('max_instances');
    if (config.limits.max_gpus != null && used.gpus + item.gpuCount > config.limits.max_gpus)
      warnings.push('max_gpus');
    if (used.per_hour + per > config.limits.max_per_hour_usd)
      warnings.push('max_per_hour_usd');
    if (!operator && warnings.length)
      throw new Refusal(
        'OVER_LIMIT',
        'the instance exceeds the operator limits',
        {
          limit: config.limits,
          used,
          asked: { instances: 1, gpus: item.gpuCount, per_hour: per },
        },
      );
    const preview = {
      spec,
      per_hour: per,
      room_after: {
        instances: config.limits.max_instances == null ? null : Math.max(
          0,
          config.limits.max_instances - used.instances - 1,
        ),
        gpus: config.limits.max_gpus == null ? null : Math.max(0, config.limits.max_gpus - used.gpus - item.gpuCount),
        per_hour_usd: round(
          Math.max(0, config.limits.max_per_hour_usd - used.per_hour - per),
          4,
        ),
      },
      warnings,
    };
    if (args.yes !== true) return preview;
    // Nothing is awaited between the look at the limits and this: two at once see each other.
    nameFree(name);
    const entry = {
      name,
      spec,
      gpus: item.gpuCount,
      vcpus,
      disk_gb: disk,
      per_hour: per,
      by: operator
        ? 'operator'
        : {
            session_id: who.session_id,
            label: who.label,
            window: who.window,
            conversation_id: who.conversation_id,
          },
      created_at: new Date().toISOString(),
      remind_at: new Date(
        Date.now() + config.idle.remind_after_hours * 3600_000,
      ).toISOString(),
      delete_at: args.hours
        ? new Date(Date.now() + Number(args.hours) * 3600_000).toISOString()
        : config.idle.auto_delete_after_hours
          ? new Date(
              Date.now() + config.idle.auto_delete_after_hours * 3600_000,
            ).toISOString()
          : null,
      drive: { state: 'none' },
    };
    creating.add(entry);
    try {
      return await make(entry, { item, snapshot, args, who, operator });
    } finally {
      // One whose answer was lost keeps its room until it is found or given up.
      if (!entry.expected_until) creating.delete(entry);
    }
  }
  /** The entry of a machine that was asked for without an answer, when one like it turns up. */
  function expected(item, spec) {
    for (const entry of creating) {
      if (!entry.expected_until || entry.spec !== spec || entry.vcpus !== Number(item.cpuCores)) continue;
      creating.delete(entry);
      delete entry.expected_until;
      return Object.assign(entry, { uuid: item.uuid });
    }
    return undefined;
  }
  async function make(entry, { item, snapshot, args, who, operator }) {
    const { name, spec, vcpus, disk_gb: disk, per_hour: per } = entry;
    const pub = await ensureKey();
    const body = {
      cpu_cores: vcpus,
      disk_size_gb: disk,
      gpu_type: spec.replace(/_x\d+$/, ''),
      num_gpus: item.gpuCount,
      template: snapshot?.name ?? args.template ?? config.defaults.template,
      ...(pub ? { public_key: pub } : {}),
    };
    let created;
    try {
      created = await api('/v1/instances/create', { method: 'POST', body });
    } catch (error) {
      // Thunder had no free GPU of the kind after all: say which ones it has.
      if (error instanceof Refusal && /capacity|no (?:available|free)|unavailable|out of stock|insufficient/i.test(error.message)) {
        await loadCatalog(true).catch(() => undefined);
        throw new Refusal('UNAVAILABLE', `${spec} could not be had now (${short(error.message, 120)}); alternatives lists specs that are free`, {
          alternatives: availableSpecs(vcpus, disk).filter((entry) => entry.spec !== spec).slice(0, 5),
        }, 409);
      }
      if (error.details?.unsure !== true) throw error;
      // The request went out and no answer came: Thunder may have made the machine. It is looked
      // for, now and by every later sync, and never asked for again.
      entry.expected_until = Date.now() + 10 * 60_000;
      for (let n = 0; n < 4 && !stopped; n += 1) {
        await sync();
        if (entry.uuid) {
          return { instance: { id: entry.id, uuid: entry.uuid, name, status: entry.status ?? 'CREATING' }, per_hour: per, note: 'Thunder did not answer, and the machine is there.' };
        }
        await new Promise((go) => setTimeout(go, Math.min(5000, intervalMs)));
      }
      throw new Refusal('CREATE_UNSURE', `Thunder did not answer, and ${name} is not in its list yet. Do not ask again: if it appears within ten minutes it is yours under that name (thunder_status)`, {}, 502);
    }
    const uuid = String(created.uuid);
    Object.assign(entry, { uuid, id: String(created.identifier) });
    if (!pub && typeof created.key === 'string' && created.key !== '') {
      const keyDir = join(dir, 'keys');
      mkdirSync(keyDir, { recursive: true });
      const keyFile = join(keyDir, uuid);
      atomicText(keyFile, created.key, 0o600);
      entry.key_file = keyFile;
    }
    // Written down before anything else is waited for: a restart must not make it nobody's.
    registry[uuid] = entry;
    creating.delete(entry);
    saveRegistry();
    try {
      const refreshed = await listInstances(true);
      Object.assign(entry, refreshed[entry.id] ?? {});
      entry.name = name;
      entry.spec = spec;
      entry.per_hour = per;
      entry.by = operator ? 'operator' : entry.by;
    } catch (error) {
      say(
        `[WARN] Thunder instance refresh failed: ${scrub(error.message, secrets())}`,
      );
    }
    saveRegistry();
    addRecent(`create ${name} ${spec}`, operator ? 'operator' : who.label);
    await postState();
    return {
      instance: {
        id: entry.id,
        uuid,
        name,
        status: entry.status ?? 'CREATING',
      },
      per_hour: per,
      note: 'Run code and long jobs with compute_exec (target thunder:<name>); Drive mounts at /content/drive/MyDrive as on Colab.',
    };
  }
  // Jobs that compute_exec still runs on an instance (set by the exec layer).
  let jobsOn = () => [];
  // Where files Drive did not take are put meanwhile: the supercomputer (set by the service).
  let parker;
  // Instances being deleted: no new work goes to them.
  const deleting = new Set();
  async function remove(args, who, operator = false) {
    const { uuid } = resolveInstance(args.instance);
    if (args.yes !== true) return removeNow(args, who, operator);
    if (deleting.has(uuid)) throw new Refusal('BEING_DELETED', 'it is being deleted already', {}, 409);
    deleting.add(uuid);
    try {
      return await removeNow(args, who, operator);
    } finally {
      deleting.delete(uuid);
    }
  }
  async function removeNow(args, who, operator = false) {
    const instance = resolveInstance(args.instance);
    const forOther = !operator && ensureMine(instance, who, 'delete');
    const running = jobsOn(instance);
    if (args.yes !== true)
      return {
        name: instance.name,
        per_hour: instance.per_hour,
        drive: instance.drive?.state ?? 'none',
        will_drain: instance.drive?.state === 'fuse',
        ...(running.length > 0 ? { running_jobs: running } : {}),
      };
    if (running.length > 0 && args.force !== true)
      throw new Refusal('JOB_RUNNING', `jobs still run there (${running.join(', ')}): stop them (compute_exec stop) or pass force true`, { run_ids: running }, 409);
    if (
      instance.drive?.state &&
      instance.drive.state !== 'none' &&
      args.force !== true
    ) {
      const script = readFileSync(
        join(SCRIPTS, 'drive-unmount.sh'),
        'utf8',
      );
      const result = await ssh(
        instance,
        `${script}\n`,
        '',
        15 * 60_000,
        instance.drive.path ? [instance.drive.path] : [],
      );
      if (result.code !== 0) {
        const unsent = unsentOf(result.stdout);
        if (unsent) instance.drive = { ...instance.drive, state: 'unsent' };
        throw new Refusal(
          'DRIVE_BUSY',
          unsent
            ? (instance.parked?.state === 'checked' ? `${unsent} files written there never reached Drive; ${instance.parked.files} were parked on the supercomputer (${instance.parked.to}) at ${instance.parked.at}, checked there, and go on to Drive from there: force true loses nothing written before then.` : instance.parked?.state === 'parking' ? `${unsent} files written there never reached Drive and are being parked on the supercomputer (${instance.parked.to}): wait for AGORA's word that they are checked there.` : `${unsent} files written there never reached Drive: op park puts them on the supercomputer (they go on to Drive from there), mount Drive again (op drive) to send them, or pass force true to lose them.`)
            : 'Drive uploads are still pending. Retry later or pass force true to lose pending uploads.',
        );
      }
      instance.drive = { state: 'none' };
      // That may have taken minutes, and a job may have begun just before.
      const late = jobsOn(instance);
      if (late.length > 0)
        throw new Refusal('JOB_RUNNING', `jobs run there (${late.join(', ')}): stop them (compute_exec stop) or pass force true`, { run_ids: late }, 409);
    }
    try {
      await api(`/v1/instances/${encodeURIComponent(instance.id)}/delete`, {
        method: 'POST',
      });
    } catch (error) {
      if (error.status !== 404 || instance.uuid === instance.id) throw error;
      await api(`/v1/instances/${encodeURIComponent(instance.uuid)}/delete`, {
        method: 'POST',
      });
    }
    instance.ended_at = new Date().toISOString();
    forgetHost(instance);
    saveRegistry();
    addRecent(`delete ${instance.name}`, operator ? 'operator' : who.label);
    if (forOther) await tellOwner(instance, who, `deleted after AGORA found it idle for ${config.idle.idle_minutes} minutes`);
    await postState();
    await tell(instance, `${instance.name} was deleted.`);
    return { deleted: true, name: instance.name };
  }
  async function callOp(args, who, operator = false) {
    const requestedOp = args?.op;
    if (requestedOp !== 'catalog' && !tokenUsable())
      throw new Refusal(
        'SETUP_INCOMPLETE',
        'the operator has not finished Thunder setup at the console',
      );
    const op = args?.op;
    const a = args?.args && typeof args.args === 'object' ? args.args : args;
    if (op === 'create') return create(a, who, operator);
    if (op === 'delete') return remove(a, who, operator);
    if (op === 'keep') {
      const i = resolveInstance(a.instance);
      const forOther = !operator && ensureMine(i, who, 'keep');
      if (!operator && foreign(i) && a.hours != null)
        throw new Refusal('NOT_YOURS', 'that Thunder instance was not made by AGORA: only the operator sets when it is deleted (keep without hours is fine)', {}, 403);
      const guard = a.protect_hours === undefined ? undefined : Number(a.protect_hours);
      const reason = short(typeof a.reason === 'string' ? a.reason.trim() : '', 160);
      if (guard !== undefined && (!Number.isFinite(guard) || guard < 0 || guard > PROTECT_HOURS))
        throw new Refusal('INVALID_ARGUMENT', `protect_hours is 0 to ${PROTECT_HOURS}; ask again when it is over`);
      if (guard > 0 && reason === '')
        throw new Refusal('INVALID_ARGUMENT', 'reason says what the machine is kept for (the operator sees it)');
      // Kept on purpose: the idle clock starts again.
      attended(i);
      if (guard === undefined || a.hours !== undefined)
        i.delete_at =
          a.hours == null
            ? null
            : new Date(Date.now() + Number(a.hours) * 3600_000).toISOString();
      if (guard === 0) delete i.protect;
      else if (guard !== undefined) {
        i.protect = { until: new Date(Date.now() + guard * 3600_000).toISOString(), reason, by: operator ? 'operator' : (who.window ?? who.label), at: new Date().toISOString() };
        // A time set for its end before that gives way.
        if (i.delete_at && i.delete_at < i.protect.until) {
          i.delete_at = i.protect.until;
          delete i.warned_at;
        }
      } else if (operator) i.protect = { until: i.delete_at, reason: '', by: 'operator', at: new Date().toISOString() };
      i.remind_at = new Date(
        Date.now() + config.idle.remind_after_hours * 3600_000,
      ).toISOString();
      saveRegistry();
      await postState();
      if (forOther) await tellOwner(i, who, guard !== undefined ? (guard === 0 ? 'no longer protected from being deleted when idle' : `protected from being deleted when idle for ${guard} h (${reason})`) : a.hours == null ? 'kept without an end' : `kept for ${a.hours} more hours`);
      return { instance: i };
    }
    if (op === 'run') {
      const i = resolveInstance(a.instance);
      if (!operator) {
        ensureMine(i, who);
        attended(i);
      }
      const timeoutSec = Math.min(
        900,
        Math.max(1, Number(a.timeout_sec ?? 120)),
      );
      const result = await ssh(
        i,
        String(a.command ?? ''),
        '',
        timeoutSec * 1000,
      );
      return {
        exit: result.code,
        stdout: scrub(result.stdout, secrets()).slice(-8000),
        stderr: scrub(result.stderr, secrets()).slice(-8000),
        note: 'For long jobs use compute_exec job: it keeps running, is followed, and its results are checked on Drive.',
      };
    }
    if (op === 'drive') {
      const i = resolveInstance(a.instance);
      if (!operator) ensureMine(i, who);
      if (!['mount', 'status', 'unmount'].includes(a.action))
        throw new Refusal('INVALID_ARGUMENT', 'drive action is mount, status or unmount');
      return driveAction(i, a.action, { remote: a.remote, path: a.path });
    }
    if (op === 'park') {
      // Files written to Drive there that Drive did not take (its daily limit): put on the
      // supercomputer through the operator's server, and sent on to Drive from there later.
      const i = resolveInstance(a.instance);
      if (!operator) ensureMine(i, who);
      if (parker === undefined) throw new Refusal('NOT_SET_UP', 'the supercomputer is not set up in AGORA', {}, 409);
      const running = jobsOn(i);
      if (running.length > 0 && a.force !== true) throw new Refusal('JOB_RUNNING', `jobs still run there (${running.join(', ')}) and may still write: park once they have ended, or pass force true`, { run_ids: running }, 409);
      const mount = String(i.drive?.remote ?? defaultDriveRemote(await setupState())).split(':')[0];
      const listed = async (hash) => {
        const result = await ssh(i, `[ -d "$HOME/.cache/rclone/vfsMeta" ] || { echo PARK_LISTED; exit 0; }
cd "$HOME/.cache/rclone" || { echo 'PARK_BAD the cache of rclone cannot be read'; exit 0; }
L=$(grep -rlE '"Dirty": *true' vfsMeta); [ $? -le 1 ] || { echo 'PARK_BAD the list of unsent files cannot be read'; exit 0; }
printf '%s\\n' "$L" | while IFS= read -r M; do
  [ -n "$M" ] || continue
  R="\${M#vfsMeta/}"; F="vfs/$R"
  [ -f "$F" ] || { printf 'PARK_BAD no data for %s\\n' "$R"; continue; }
  S=$(stat -c %s "$F") || { printf 'PARK_BAD unreadable %s\\n' "$R"; continue; }
  if [ ${hash ? 1 : 0} = 1 ]; then H=$(nice -n 10 sha256sum "$F" | cut -c1-64); [ \${#H} = 64 ] || { printf 'PARK_BAD unreadable %s\\n' "$R"; continue; }; else H=-; fi
  printf 'F %s %s %s\\n' "$S" "$H" "$R"
done
echo PARK_LISTED\n`, '', (hash ? 4 * 3600 : 300) * 1000);
        if (!/PARK_LISTED/.test(result.stdout)) throw new Refusal('UNREACHABLE', `the instance did not answer: ${short(result.stderr, 200)}`, {}, 502);
        const bad = result.stdout.split('\n').filter((line) => line.startsWith('PARK_BAD ')).map((line) => line.slice(9));
        const files = result.stdout.split('\n').flatMap((line) => {
          const one = /^F (\d+) ([0-9a-f]{64}|-) (.+)$/.exec(line);
          return one && one[3].startsWith(`${mount}/`) ? [{ size: Number(one[1]), sha256: one[2], path: one[3] }] : [];
        });
        // Nothing is parked while a file it should take cannot be read: it would be left behind unsaid.
        if (hash && bad.length > 0) throw new Error(`${bad.length} unsent files there cannot be read: ${bad.slice(0, 3).join('; ')}`);
        return Object.assign(files, { bad });
      };
      const found = await listed(false);
      if (found.bad.length > 0) throw new Refusal('UNREADABLE', `${found.bad.length} unsent files there cannot be read, so they cannot be parked: ${found.bad.slice(0, 3).join('; ')}`, { unreadable: found.bad.slice(0, 20) }, 409);
      const gb = Math.round(found.reduce((sum, one) => sum + one.size, 0) / 1e7) / 100;
      if (found.length === 0) return { files: 0, note: 'every file written to Drive there has reached it: nothing to park' };
      const to = String(a.to ?? 'hpc:pi');
      if (a.yes !== true) {
        return { preview: { instance: i.name, files: found.length, gb, to, way: "the operator's server copies them from the instance to the supercomputer's data node; nothing passes this computer", note: 'the instance keeps its files. AGORA writes when they are on the supercomputer, checked; from then on stopping or deleting the instance loses nothing of them, and they go on to Drive by themselves once Drive takes uploads again' } };
      }
      const machine = { host: i.ip, port: i.port, user: config.ssh_user || 'ubuntu', key: readFileSync(i.key_file ?? keyFile(), 'utf8'), known: existsSync(hostsFile(i)) ? readFileSync(hostsFile(i), 'utf8') : '' };
      if (!machine.host || !machine.port || machine.known.trim() === '') throw new Refusal('SSH_UNAVAILABLE', 'the instance has not been reached by ssh from here yet: run a command there first (op run)', {}, 409);
      // Said to be safe only once the supercomputer has checked them.
      const settled = (state) => {
        if (i.parked?.parking === started?.parking) {
          i.parked = { ...i.parked, state };
          saveRegistry();
        }
      };
      let started;
      started = await parker({ place: to, name: i.name, machine, root: '.cache/rclone/vfs', list: () => listed(true), owner: who, by: who.label ?? who.window ?? 'session', settled: (state) => setImmediate(() => settled(state)) });
      i.parked = { ...started, state: 'parking', files: found.length, gb, at: new Date().toISOString() };
      saveRegistry();
      return { ...started, files: found.length, gb, note: "runs on: the instance's files are hashed there, copied and checked on the supercomputer; AGORA writes when that is done" };
    }
    if (op === 'ports') {
      const i = resolveInstance(a.instance);
      if (!operator) ensureMine(i, who);
      return api(`/v1/instances/${encodeURIComponent(i.id)}/ports`, {
        method: 'PATCH',
        body: { add_ports: a.add ?? [], remove_ports: a.remove ?? [] },
      });
    }
    if (op === 'snapshot') {
      const i = resolveInstance(a.instance);
      if (!operator) ensureMine(i, who);
      // A snapshot would keep the Drive credential that a mount needs: unmount first.
      if (i.drive?.state === 'fuse')
        throw new Refusal('DRIVE_MOUNTED', 'unmount Drive first (op drive, action unmount): a snapshot must not keep its credential', {}, 409);
      if (a.yes === true && a.force !== true) {
        const left = await ssh(i, '[ -e ~/.config/rclone/rclone.conf ] && echo CONF=PRESENT || echo CONF=NONE\n', '', 60_000);
        if (/CONF=PRESENT/.test(left.stdout))
          throw new Refusal('DRIVE_MOUNTED', 'a Drive credential is still on the instance: unmount Drive first, so the snapshot does not keep it', {}, 409);
        if (!/CONF=NONE/.test(left.stdout))
          throw new Refusal('SNAPSHOT_UNCHECKED', 'could not check over SSH that no Drive credential is on the instance; pass force true to take the snapshot anyway', {}, 409);
      }
      if (a.yes !== true) return { instance: i.name, name: a.name };
      return api('/v1/snapshots/create', {
        method: 'POST',
        body: { instanceId: i.id, name: a.name },
      });
    }
    if (op === 'delete_snapshot') {
      if (a.yes !== true) return { id: a.snapshot };
      return api(`/v1/snapshots/${encodeURIComponent(a.snapshot)}`, {
        method: 'DELETE',
      });
    }
    if (op === 'catalog') {
      await loadCatalog();
      return shapeCatalog(pricing, specs, status, templates);
    }
    if (op === 'sandboxes') return api('/v1/sandboxes?limit=100');
    if (op === 'stop_sandbox') {
      if (a.yes !== true) return { id: a.id };
      return api(`/v1/sandboxes/${encodeURIComponent(a.id)}/stop`, {
        method: 'POST',
      });
    }
    throw new Refusal(
      'UNKNOWN_OP',
      `unknown Thunder operation ${short(op, 40)}`,
      {},
      400,
    );
  }
  function useOf(tool, args) {
    const op = tool === 'thunder_call' ? String(args?.op ?? '') : 'status';
    const values = args?.args ?? args ?? {};
    const subject = values.instance ?? values.name ?? values.spec ?? '';
    return {
      tool: tool === 'thunder_call' ? `thunder_call:${op}` : tool,
      changes:
        tool === 'thunder_call' &&
        (values.yes === true || ['keep', 'run', 'drive'].includes(op)),
      detail: short(`${op} ${subject}`, 80),
    };
  }
  async function handle(tokenArg, tool, args = {}, origin = {}) {
    let use;
    try {
      use = useOf(tool, args);
      const who = await callCore(tokenArg, 'thunder_use', use, origin);
      if (!who.ok) return who;
      // A session may change instances: the console reads them anew next time.
      if (tool === 'thunder_call') consoleStale = true;
      if (tool === 'thunder_status') {
        const setup = await checkSetup();
        if (liveTokenState !== 'missing') {
          try {
            await listInstances();
          } catch (error) {
            say(
              `[WARN] Thunder status refresh failed: ${scrub(error.message, secrets())}`,
            );
          }
        }
        if (setup.ready) await refreshBalance();
        const left = balanceNow(stateView(true).per_hour);
        return {
          status: 200,
          ok: true,
          result: setup.ready
            ? {
                setup,
                limits: config.limits,
                used: stateView(true),
                room: stateView(true).room,
                ...(left === null ? {} : { balance: { usd: left.estimate_usd, hours_left: left.hours_left, from: left.from, at: left.entered_at } }),
                instances: Object.values(listed).map((x) =>
                  shapeInstance(x, who.result.session_id),
                ),
                note: 'Thunder setup is completed at the console.',
                reminder: costNote(who.result.session_id),
              }
            : {
                setup,
                note: 'the operator has not finished Thunder setup at the console',
              },
        };
      }
      if (
        tool === 'thunder_call' &&
        args?.op !== 'catalog' &&
        liveTokenState !== 'ok'
      )
        await checkSetup();
      const answer = await callOp(args, who.result);
      const result = answer && typeof answer === 'object' && !Array.isArray(answer) && args?.op !== 'catalog'
        ? { ...answer, reminder: costNote(who.result.session_id) }
        : answer;
      if (use.changes)
        addRecent(
          use.tool,
          who.result.label ?? who.result.window ?? 'session',
          true,
        );
      await postState();
      return { status: 200, ok: true, result };
    } catch (error) {
      if (use?.changes)
        addRecent(use.tool, 'session', false, error.code ?? 'THUNDER_REFUSED');
      const err =
        error instanceof Refusal
          ? error
          : new Refusal(
              'THUNDER_REFUSED',
              scrub(error.message, [tokenArg, ...secrets()]),
              {},
              502,
            );
      return {
        status: err.status,
        ok: false,
        error: {
          code: err.code,
          message: scrub(err.message, [tokenArg, ...secrets()]),
          details: err.details,
        },
      };
    }
  }
  async function sync() {
    if (syncBusy || stopped || !tokenUsable()) return;
    syncBusy = true;
    try {
      await loadCatalog();
      await listInstances(true);
      liveTokenState = 'ok';
      const present = new Set();
      for (const [id, item] of Object.entries(listed)) {
      const spec = `${String(item.gpuType ?? '').toLowerCase()}_x${Number(item.numGpus ?? 1)}`;
        const existing = registry[item.uuid] ?? expected(item, spec);
        // Given up for gone because lists did not name it, and there all the same: it is billed.
        if (existing?.gone) {
          delete existing.gone;
          delete existing.ended_at;
          await tell(existing, `${existing.name} is listed again and still billed.`, true);
        }
        const entry = existing ?? {
          uuid: item.uuid,
          by: 'elsewhere',
          created_at: item.createdAt || new Date().toISOString(),
          drive: { state: 'none' },
        };
        Object.assign(entry, {
          id,
          name: (existing?.name ?? item.name) || `tnr-${id}`,
          status: item.status,
          ip: item.ip,
          port: item.port,
          httpPorts: item.httpPorts,
          cpuCores: Number(item.cpuCores),
          vcpus: Number(item.cpuCores),
          storage: Number(item.storage),
          disk_gb: Number(item.storage),
          template: item.template,
          gpuType: item.gpuType,
          numGpus: Number(item.numGpus),
          gpus: Number(item.numGpus),
          spec,
          per_hour:
            existing?.per_hour ||
            estimatePerHour(
              { pricing, specs },
              {
                spec,
                vcpus: Number(item.cpuCores),
                disk_gb: Number(item.storage),
              },
            ),
        });
        if (!entry.remind_at)
          entry.remind_at = new Date(
            new Date(entry.created_at).getTime() +
              Number(config.idle.remind_after_hours) * 3600_000,
          ).toISOString();
        registry[item.uuid] = entry;
        present.add(item.uuid);
      }
      for (const entry of creating) if (entry.expected_until < Date.now()) creating.delete(entry);
      for (const entry of Object.values(registry)) {
        if (!entry.ended_at && !present.has(entry.uuid)) {
          entry.missing_lists = Number(entry.missing_lists || 0) + 1;
          if (entry.missing_lists >= 2) {
            entry.ended_at = new Date().toISOString();
            entry.gone = true;
            forgetHost(entry);
            await tell(
              entry,
              `${entry.name} is no longer listed and was marked gone.`,
              true,
            );
          }
        } else if (present.has(entry.uuid)) delete entry.missing_lists;
      }
      saveRegistry();
      await postState();
    } catch (error) {
      say(`[WARN] Thunder sync failed: ${scrub(error.message, secrets())}`);
    } finally {
      syncBusy = false;
    }
  }
  async function tick() {
    if (tickBusy || stopped) return;
    tickBusy = true;
    // Read while nobody looks, too: that is what the trend is drawn from.
    if (portal.on()) void portal.refresh();
    else if (liveTokenState === 'ok' && !(Date.now() - Date.parse(balanceRead?.at) < 30 * 60_000)) void refreshBalance();
    const now = Date.now();
    try {
      for (const item of Object.values(registry)) {
        if (item.ended_at) continue;
        if (
          item.remind_at &&
          now >= new Date(item.remind_at).getTime() &&
          item.reminded_at !== item.remind_at
        ) {
          const hours = Math.max(
            0,
            (now - new Date(item.created_at).getTime()) / 3600_000,
          );
          await tell(
            item,
            `[Thunder] ${item.name} (${item.spec}) has run ${round(hours, 1)} h at ~$${item.per_hour}/h (~$${round(hours * Number(item.per_hour), 2)} total). Delete it with thunder_call delete when done, or keep it with thunder_call keep.`,
          );
          item.reminded_at = item.remind_at;
          item.remind_at = new Date(
            now + Number(config.idle.remind_after_hours) * 3600_000,
          ).toISOString();
          saveRegistry();
        }
        if (
          item.delete_at &&
          !item.warned_at &&
          now >= new Date(item.delete_at).getTime() - 600000
        ) {
          item.warned_at = new Date().toISOString();
          await tell(item, `${item.name} will be deleted in 10 minutes.`, true);
        }
        if (item.delete_at && now >= new Date(item.delete_at).getTime()) {
          try {
            await remove({ instance: item.uuid, yes: true }, 'operator', true);
          } catch (error) {
            item.delete_failures = Number(item.delete_failures || 0) + 1;
            if (item.delete_failures <= 12)
              item.delete_at = new Date(now + 5 * 60_000).toISOString();
            else
              await tell(
                item,
                `could not delete ${item.name} after 12 retries: ${scrub(error.message, secrets())}`,
                true,
              );
            saveRegistry();
          }
        }
        const idleCheckMs = Math.min(
          5 * 60_000,
          Math.max(1000, Number(config.idle.idle_minutes) * 60_000),
        );
        if (
          item.status === 'RUNNING' &&
          existsSync(keyFile()) &&
          (!item.idle?.checked_at ||
            now - new Date(item.idle.checked_at).getTime() >= idleCheckMs)
        ) {
          item.idle ??= {};
          // Idle is judged by GPUs, load and jobs (rule 2) since 2026-12-20: a time counted under
          // the GPU-only rule before does not count towards deleting.
          if (item.idle.rule !== 2) {
            delete item.idle.since;
            item.idle.rule = 2;
          }
          item.idle.checked_at = new Date(now).toISOString();
          try {
            const result = await ssh(
              item,
              'nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits; echo LOAD $(cut -d" " -f1,2 /proc/loadavg)',
            );
            const idle = idleReading(result.stdout, jobsOn(item).length);
            if (idle) item.idle.since ??= new Date(now).toISOString();
            else {
              delete item.idle.since;
              item.idle.warned = false;
            }
            // Ten minutes before it is deleted for being idle, its session hears so once.
            const idleFor = item.idle.since ? (now - idleFrom(item)) / 60_000 : 0;
            const limitMinutes = Number(config.idle.idle_minutes);
            // One made outside AGORA is never deleted for being idle: the operator hears of it once.
            // One its session (or the operator) protects stays too.
            const action = guarded(item, now) ? 'off' : config.idle.idle_action === 'delete' && foreign(item) ? 'remind' : config.idle.idle_action;
            if (idle && action === 'delete' && !item.idle.warned && idleFor >= Math.max(5, limitMinutes - 10) && idleFor < limitMinutes) {
              item.idle.warned = true;
              await tell(item, `${item.name} has been idle for ${Math.round(idleFor)} minutes and will be deleted in about ${Math.round(limitMinutes - idleFor)} minutes. Delete it now if its results are on Drive; if it must stay, for checks or a build say, thunder_call keep {instance, protect_hours (at most ${PROTECT_HOURS}), reason} protects it.`);
            }
            // A GPU machine running CPU work only, for half an hour: said once, with a cheaper choice.
            item.use ??= {};
            if (cpuOnlyReading(result.stdout)) {
              item.use.cpu_only_since ??= new Date(now).toISOString();
              if (!item.use.hinted && now - new Date(item.use.cpu_only_since).getTime() >= 30 * 60_000) {
                item.use.hinted = true;
                const cheaper = cheaperFor(item);
                await tell(item, `${item.name} has used no GPU for 30 minutes while its CPUs work. For CPU-only work a cheaper machine does${cheaper ? `: ${cheaper.spec} with ${cheaper.vcpus} vCPUs costs about $${cheaper.per_hour}/h against $${item.per_hour}/h` : ''}. Next time size it so.`);
              }
            } else delete item.use.cpu_only_since;
            if (
              idle &&
              item.idle.since &&
              now - idleFrom(item) >=
                Number(config.idle.idle_minutes) * 60_000
            ) {
              if (action === 'delete')
                await remove(
                  { instance: item.uuid, yes: true },
                  'operator',
                  true,
                );
              else if (
                action === 'remind' &&
                !item.idle.reminded
              ) {
                item.idle.reminded = true;
                await tell(
                  item,
                  `[Thunder] ${item.name} has been idle for ${config.idle.idle_minutes} minutes.`,
                );
              }
            } else if (!idle) item.idle.reminded = false;
            saveRegistry();
          } catch (error) {
            say(
              `[WARN] Thunder idle check failed for ${item.name}: ${scrub(error.message, secrets())}`,
            );
          }
        }
      }
    } finally {
      tickBusy = false;
    }
  }
  // The console view (full) adds what its rows act on and show; sessions get the short form.
  function shapeInstance(item, ownerSessionId, full = false) {
    const entry = registry[item.uuid];
    const createdAt =
      entry?.created_at ?? item.createdAt ?? new Date().toISOString();
    const hours = Math.max(
      0,
      (Date.now() - new Date(createdAt).getTime()) / 3600000,
    );
    const gpuCount = Number(item.numGpus ?? entry?.gpus ?? 1);
    const spec =
      entry?.spec ?? `${String(item.gpuType ?? '').toLowerCase()}_x${gpuCount}`;
    return {
      id: item.id,
      name: entry?.name ?? item.name ?? `tnr-${item.id}`,
      spec,
      vcpus: Number(item.cpuCores ?? entry?.vcpus ?? 0),
      disk_gb: Number(item.storage ?? entry?.disk_gb ?? 0),
      status: item.status,
      per_hour: Number(
        entry?.per_hour ??
          estimatePerHour(
            { pricing, specs },
            {
              spec,
              vcpus: Number(item.cpuCores ?? entry?.vcpus ?? 0),
              disk_gb: Number(item.storage ?? entry?.disk_gb ?? 0),
            },
          ),
      ),
      up_hours: round(hours, 3),
      mine: entry?.by?.session_id === ownerSessionId,
      by: entry?.by?.label ?? entry?.by ?? 'elsewhere',
      delete_at: entry?.delete_at ?? null,
      remind_at: entry?.remind_at ?? null,
      drive: full ? (entry?.drive ?? { state: 'none' }) : (entry?.drive?.state ?? 'none'),
      display: specs?.specs?.[spec]?.displayName ?? spec,
      gpus: gpuCount,
      http_ports: item.httpPorts ?? entry?.httpPorts ?? [],
      spent_usd: round(hours * Number(entry?.per_hour ?? 0), 2),
      idle_since: entry?.idle?.since ?? null,
      ...(entry && guarded(entry) ? { protected: { until: entry.protect.until, reason: entry.protect.reason, by: entry.protect.by } } : {}),
      tnr: `tnr connect ${item.id}`,
      ssh:
        item.ip && item.port
          ? `ssh -i ${entry?.key_file ?? keyFile()} -p ${item.port} ${config.ssh_user} @${item.ip}`.replace(
              ' @',
              '@',
            )
          : null,
      ...(full
        ? {
            key: item.uuid ?? item.id,
            uuid: item.uuid ?? null,
            template: item.template ?? entry?.template ?? null,
            ip: item.ip ?? null,
            port: item.port == null ? null : Number(item.port),
            created_at: createdAt,
          }
        : {}),
    };
  }
  // The console's view of Thunder. Several API calls go into it, so it is kept: a read answers
  // with the last one at once and builds a new one behind it once that is 30 s old. After any
  // change (a console action, a session's thunder_call) the next read waits for a fresh one.
  let consoleView = null;
  let consoleAt = 0;
  let consoleStale = true;
  let consoleBuilding = null;
  async function buildConsoleView() {
    await loadCatalog();
    const setupValue = await setupState();
    const finder = process.platform === 'win32' ? 'where.exe' : 'which';
    const sshProbe = await run(finder, ['ssh'], { timeoutMs: 5000 });
    const setup = {
      ...setupValue,
      ssh: {
        found: sshProbe.code === 0,
        key: existsSync(keyFile()),
      },
    };
    const used = stateView(true);
    if (setup.ready) await listInstances(true);
    const snapshots = setup.ready ? await api('/v1/snapshots/list') : [];
    let sandboxes = null;
    let creditAlert = null;
    if (setup.ready) {
      await refreshBalance();
      try {
        sandboxes = (await api('/v1/sandboxes?limit=100')).sandboxes ?? [];
      } catch {
        sandboxes = null;
      }
      try {
        creditAlert = (await api('/v1/credit-alert')).alert ?? null;
      } catch {
        creditAlert = null;
      }
    }
    return {
        setup,
        settings: publicConfig(),
        used,
        room: used.room,
        instances: Object.values(listed).map((item) => shapeInstance(item, undefined, true)),
        snapshots: snapshots.map((snapshot) => ({
          id: snapshot.id,
          name: snapshot.name,
          status: snapshot.status,
          gb: snapshot.minimumDiskSizeGb,
          created_at: snapshot.createdAt,
          per_hour:
            Number(snapshot.minimumDiskSizeGb) *
            Number(pricing?.pricing?.snapshot_gb ?? 0),
        })),
        templates: templates
          ? Object.keys(templates.templates ?? templates)
          : [],
        recent,
        catalog: pricing
          ? shapeCatalog(pricing, specs, status, templates)
          : null,
        sandboxes,
        credit_alert: creditAlert,
        balance: balanceNow(used.per_hour),
        read_at: new Date().toISOString(),
    };
  }
  function rebuildConsoleView() {
    consoleBuilding ??= buildConsoleView().then((view) => {
      consoleView = view;
      consoleAt = Date.now();
      return view;
    }).finally(() => {
      consoleBuilding = null;
    });
    return consoleBuilding;
  }
  async function consoleViewNow() {
    if (consoleView === null || consoleStale) {
      consoleStale = false;
      return rebuildConsoleView();
    }
    if (Date.now() - consoleAt >= 30000) {
      void rebuildConsoleView().catch(() => undefined);
    }
    return consoleView;
  }

  async function consoleCall({ method, path, body } = {}) {
    const parts = path.split('/').filter(Boolean);
    if (method !== 'GET') consoleStale = true;
    try {
      if (method === 'GET' && path === '/connectors/thunder') {
        // The view is some seconds old; a sign-in under way and the balance it brings are not.
        return { status: 200, body: { ...await consoleViewNow(), portal: portal.view(), balance: balanceNow(stateView(true).per_hour) } };
      }
      if (path === '/connectors/thunder/settings' && method === 'POST') {
        validateSettings(body ?? {});
        config = {
          ...config,
          ...body,
          limits: { ...config.limits, ...(body?.limits ?? {}) },
          idle: { ...config.idle, ...(body?.idle ?? {}) },
          defaults: { ...config.defaults, ...(body?.defaults ?? {}) },
        };
        saveConfig();
        return { status: 200, body: { settings: publicConfig() } };
      }
      if (path === '/connectors/thunder/instances' && method === 'POST')
        return {
          status: 200,
          body: await create(
            body ?? {},
            { session_id: 'operator', label: 'operator' },
            true,
          ),
        };
      if (parts[2] === 'portal' && method === 'POST') {
        if (parts[3] === 'login') await portal.signIn();
        else if (parts[3] === 'forget') await portal.forget();
        else if (parts[3] === 'read') await Promise.race([portal.refresh(0), new Promise((go) => setTimeout(go, 4000))]);
        else throw new Refusal('NOT_FOUND', 'portal takes login, read and forget', {}, 404);
        return { status: 200, body: { portal: portal.view() } };
      }
      if (path === '/connectors/thunder/balance' && method === 'PUT') {
        const usd = body?.usd;
        if (usd !== null && (!Number.isFinite(Number(usd)) || Number(usd) < 0 || Number(usd) > 1_000_000))
          throw new Refusal('INVALID_ARGUMENT', 'usd is the account balance in dollars, or null to clear it');
        config = { ...config, balance: usd === null ? null : { usd: round(Number(usd), 2), at: new Date().toISOString() } };
        saveConfig();
        return { status: 200, body: { balance: balanceNow(stateView(true).per_hour) } };
      }
      if (path === '/connectors/thunder/credit-alert' && method === 'PUT')
        return {
          status: 200,
          body:
            body?.amount_cents == null
              ? await api('/v1/credit-alert', { method: 'DELETE' })
              : await api('/v1/credit-alert', {
                  method: 'PUT',
                  body: { amount_cents: body.amount_cents },
                }),
        };
      const key = decodeURIComponent(parts[3] ?? '');
      if (
        parts[2] === 'instances' &&
        parts[4] === 'delete' &&
        method === 'POST'
      )
        return {
          status: 200,
          body: await remove(
            { instance: key, ...(body ?? {}), yes: true },
            'operator',
            true,
          ),
        };
      if (parts[2] === 'instances' && parts[4] === 'keep' && method === 'POST')
        return {
          status: 200,
          body: await callOp(
            { op: 'keep', args: { instance: key, ...(body ?? {}) } },
            { session_id: 'operator' },
            true,
          ),
        };
      if (parts[2] === 'instances' && parts[4] === 'ports' && method === 'POST')
        return {
          status: 200,
          body: await callOp(
            {
              op: 'ports',
              args: { instance: key, ...(body ?? {}), yes: true },
            },
            { session_id: 'operator' },
            true,
          ),
        };
      if (parts[2] === 'instances' && parts[4] === 'drive' && method === 'POST')
        return {
          status: 200,
          body: await callOp(
            { op: 'drive', args: { instance: key, ...(body ?? {}) } },
            { session_id: 'operator' },
            true,
          ),
        };
      if (
        parts[2] === 'snapshots' &&
        parts[3] === undefined &&
        method === 'POST'
      )
        return {
          status: 200,
          body: await callOp(
            { op: 'snapshot', args: { ...(body ?? {}), yes: true } },
            { session_id: 'operator' },
            true,
          ),
        };
      if (
        parts[2] === 'snapshots' &&
        parts[4] === 'delete' &&
        method === 'POST'
      )
        return {
          status: 200,
          body: await callOp(
            { op: 'delete_snapshot', args: { snapshot: parts[3], yes: true } },
            { session_id: 'operator' },
            true,
          ),
        };
      if (parts[2] === 'sandboxes' && parts[4] === 'stop' && method === 'POST')
        return {
          status: 200,
          body: await callOp(
            { op: 'stop_sandbox', args: { id: parts[3], yes: true } },
            { session_id: 'operator' },
            true,
          ),
        };
      throw new Refusal(
        'NOT_FOUND',
        'no such Thunder connector endpoint',
        {},
        404,
      );
    } catch (error) {
      const e =
        error instanceof Refusal
          ? error
          : new Refusal(
              'THUNDER_REFUSED',
              scrub(error.message, secrets()),
              {},
              502,
            );
      return {
        status: e.status,
        body: {
          ok: false,
          error: { code: e.code, message: scrub(e.message, secrets()) },
        },
      };
    }
  }
  const first = setTimeout(() => void sync(), Math.min(3000, intervalMs));
  const timer = setInterval(() => void sync(), intervalMs);
  const ticker = setInterval(() => void tick(), tickMs);
  first.unref();
  timer.unref();
  ticker.unref();
  return {
    handle,
    console: consoleCall,
    told: () => postState(),
    parkWith(fn) {
      parker = fn;
    },
    // What compute_exec needs: an instance of the caller, a shell on it, Drive where Colab has it.
    exec: {
      instance(key, who) {
        const i = resolveInstance(key);
        if (who !== 'operator') {
          ensureMine(i, who);
          if (deleting.has(i.uuid)) throw new Refusal('BEING_DELETED', `${i.name} is being deleted`, {}, 409);
        }
        if (!i.ip || !i.port) throw new Refusal('SSH_UNAVAILABLE', `${i.name} has no SSH address yet`, {}, 503);
        return i;
      },
      sh: (i, script, { input = '', timeoutMs = 15 * 60_000, args: remoteArgs = [] } = {}) => ssh(i, `${script}\n`, input, timeoutMs, remoteArgs),
      async ensureDrive(i) {
        if (i.drive?.state === 'fuse') return { state: 'fuse', path: i.drive.path, remote: i.drive.remote };
        const setupValue = await setupState();
        if (!driveUsable(setupValue.drive)) return { state: 'none', why: 'Drive is not set up at the console' };
        try {
          return await driveAction(i, 'mount');
        } catch (error) {
          return { state: 'none', why: error.message };
        }
      },
      /** A session ran, sent or fetched something there. */
      attended(name) {
        attended(resolveInstance(name));
      },
      secrets: () => secrets(),
      jobsOn(fn) {
        jobsOn = fn;
      },
    },
    async stop() {
      stopped = true;
      await portal.stop();
      clearTimeout(first);
      clearInterval(timer);
      clearInterval(ticker);
      saveRegistry();
    },
  };
}
