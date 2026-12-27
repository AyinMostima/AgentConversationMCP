// The second way to a Colab runtime: Google's own service (colaboratory.googleapis.com/mcp), asked
// with the sign-in of the Colab CLI (connectors/colab-official). What it starts is handed to Colab
// Playground under its name, so every tool works with it; but the app sets no auto-stop on what it
// did not start itself, so that is kept here: every such runtime has a time at which it is stopped.
//
// The operator chooses the way at the console: both (this one first, then the app), this one
// alone, or the app alone. It needs a Google Cloud project with the Colab API enabled.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from './colab-auth.mjs';
import { writeSaved } from './durable.mjs';
import { proxyFor } from './wake.mjs';

export const WAYS = ['both', 'official', 'playground'];
// As long as the app lets a runtime of its own run unless told otherwise.
const LASTS_MS = 15 * 3600_000;
const LONGER_MS = 2 * 3600_000;
const START_MS = 200_000;
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** The command that asks the service, or null where it cannot be asked on this computer. */
export function officialCommand(env = process.env) {
  if (env.ACM_COLAB_OFFICIAL_COMMAND) {
    try {
      const given = JSON.parse(env.ACM_COLAB_OFFICIAL_COMMAND);
      return Array.isArray(given) && given.length > 0 && given.every((part) => typeof part === 'string') ? given : null;
    } catch {
      return null;
    }
  }
  // A stand-in for the app (tests) has no real service beside it.
  if (process.platform !== 'win32' || env.COLAB_PLAYGROUND_EXE) return null;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  if (!existsSync(join(root, '..', 'colab-cli', 'venv'))) return null;
  const inWsl = (path) => path.replace(/^([A-Za-z]):[\\/]/, (_, drive) => `/mnt/${drive.toLowerCase()}/`).replaceAll('\\', '/');
  return ['wsl.exe', '-d', env.ACM_COLAB_WSL_DISTRO || 'Ubuntu', '-e', 'bash', inWsl(join(root, 'connectors', 'colab-official', 'run.sh'))];
}

/** The answer of the command: its last OFFICIAL= line. */
export function officialAnswer(ran) {
  const line = [...String(ran.out ?? '').matchAll(/^OFFICIAL=(\{.*\})\s*$/gm)].at(-1)?.[1];
  try {
    const answer = JSON.parse(line);
    if (typeof answer?.ok === 'boolean') return answer;
  } catch { /* none, or cut off */ }
  return { ok: false, code: ran.timedOut ? 'timeout' : 'failed', message: ran.timedOut ? 'it took too long' : 'it gave no answer' };
}

/** Forward host proxy and optional helper overrides across WSL without hardcoding local ports. */
export function officialEnv(env = process.env) {
  const next = { ...env };
  const proxy = proxyFor('https://colaboratory.googleapis.com/mcp', env);
  if (proxy !== undefined && !next.ACM_COLAB_PROXY) {
    next.ACM_COLAB_PROXY = proxy.href.replace(/\/$/, '');
  }
  const pass = ['ACM_COLAB_PROXY', 'COLAB_PROXY_PORT', 'COLAB_CLI_PYTHON'];
  const list = (next.WSLENV ?? '').split(':').filter(Boolean);
  let changed = false;
  for (const key of pass) {
    if (next[key] && !list.some((item) => item.split('/')[0] === key)) {
      list.push(key);
      changed = true;
    }
  }
  if (changed) next.WSLENV = list.join(':');
  return next;
}

export function startOfficial({ dataDir, env = process.env, say = () => undefined, command = officialCommand(env) }) {
  const file = join(dataDir, 'colab-official.json');
  let kept = { via: 'both', project: null, runtimes: [] };
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    kept = { via: WAYS.includes(saved.via) ? saved.via : 'both', project: PROJECT.test(saved.project ?? '') ? saved.project : null, runtimes: Array.isArray(saved.runtimes) ? saved.runtimes : [] };
  } catch { /* nothing chosen yet */ }
  const save = () => {
    mkdirSync(dataDir, { recursive: true });
    writeSaved(file, JSON.stringify(kept, null, 1));
  };
  let checked;
  let turn = Promise.resolve();
  const ask = (args, timeoutMs) => runCommand([...command, ...args], { timeoutMs, env: officialEnv(env) }).done.then(officialAnswer);
  const ready = () => command !== null && kept.project !== null;
  const mine = (runtime) => kept.runtimes.find((one) => !one.pending && (one.endpoint !== undefined ? one.endpoint === runtime?.id?.endpoint : one.name === runtime?.id?.name));

  async function drop(one) {
    const gone = await ask(['stop', one.project ?? kept.project, one.id], 60_000);
    if (!gone.ok && gone.code !== 'not_found') return gone;
    kept.runtimes = kept.runtimes.filter((other) => other !== one);
    save();
    return { ok: true };
  }
  async function start({ hardware, name, account, owner }) {
    const id = `agora-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '')}-${randomBytes(3).toString('hex')}`.replace(/-{2,}/g, '-');
    // Written down before it is asked for: a start that is cut off is taken back at the next round.
    const one = { id, name, hardware, project: kept.project, owner, pending: true, started_at: Date.now(), stop_at: Date.now() + LASTS_MS };
    kept.runtimes.push(one);
    save();
    const answer = await ask(['start', kept.project, hardware, name, id, randomUUID(), account], START_MS);
    if (answer.ok) {
      Object.assign(one, { endpoint: answer.endpoint });
      delete one.pending;
      save();
      say(`Colab: ${hardware} "${name}" started through Google's own service`);
      return { ok: true, runtime: one };
    }
    if (['timeout', 'failed', 'still_creating'].includes(answer.code)) {
      // It may be there all the same.
      one.started_at = 0;
      await drop(one);
    } else {
      kept.runtimes = kept.runtimes.filter((other) => other !== one);
      save();
    }
    return answer;
  }
  return {
    via: () => (ready() ? kept.via : 'playground'),
    view: () => ({ via: kept.via, project: kept.project, possible: command !== null, ready: ready(), ways: WAYS, ...(checked ? { checked } : {}) }),
    /** One start at a time: the service gives an account few, and a start may take a minute. */
    start(args) {
      const run = turn.then(() => start(args));
      turn = run.catch(() => undefined);
      return run;
    },
    async set({ via, project }) {
      if (via !== undefined && !WAYS.includes(via)) throw Object.assign(new Error(`via is one of ${WAYS.join(', ')}`), { code: 'INVALID_ARGUMENT', status: 400 });
      const next = project === undefined ? kept.project : project === null || project === '' ? null : String(project).trim();
      if (next !== null && !PROJECT.test(next)) throw Object.assign(new Error('that is not the id of a Google Cloud project'), { code: 'INVALID_ARGUMENT', status: 400 });
      if (next !== kept.project) checked = undefined;
      kept = { ...kept, via: via ?? kept.via, project: next };
      save();
    },
    /** Whether the service answers for the project, and what it offers. */
    async check() {
      if (command === null) checked = { ok: false, code: 'no_cli' };
      else if (kept.project === null) checked = { ok: false, code: 'no_project' };
      else {
        const { ok, code, hardware } = await ask(['check', kept.project], 60_000);
        checked = ok ? { ok, hardware } : { ok, code };
      }
      checked.at = new Date().toISOString();
      return checked;
    },
    /** The runtimes as the app lists them, with the times this module keeps for its own. */
    timed: (runtimes) => (runtimes ?? []).map((runtime) => {
      const one = mine(runtime);
      return one === undefined ? runtime : { ...runtime, started_at: runtime.started_at ?? one.started_at / 1000, auto_stop_at: one.stop_at / 1000, via: 'official' };
    }),
    /** Lets one of its own run longer; undefined for any other. */
    extend(runtime) {
      const one = mine(runtime);
      if (one === undefined) return undefined;
      one.stop_at = Math.max(one.stop_at, Date.now()) + LONGER_MS;
      save();
      return one.stop_at;
    },
    /** Each round, with what the app lists: stops what has had its time, takes back what was cut off, forgets what is gone. */
    async round(runtimes, told = () => undefined) {
      if (command === null) return;
      for (const one of [...kept.runtimes]) {
        if (one.pending) {
          if (Date.now() - one.started_at > START_MS + 30_000) await drop(one);
          continue;
        }
        if (Date.now() >= one.stop_at) {
          const gone = await drop(one);
          say(gone.ok ? `Colab: "${one.name}" stopped at its time` : `[WARN] Colab: "${one.name}" could not be stopped at its time (${gone.code}); tried again`);
          if (gone.ok) told(one, `"${one.name}" (${one.hardware}) was stopped: it had run the ${Math.round((Date.now() - one.started_at) / 3600_000)} hours a runtime is given. What was on it is lost; ask for a new one if the work goes on, and extend it in time (colab_keep_alive, or colab_call extend_auto_stop).`);
          continue;
        }
        if (runtimes === undefined) continue;
        // Stopped by its session or taken back by Colab: seen twice, for a list can be short once.
        one.missed = runtimes.some((runtime) => runtime.id?.endpoint === one.endpoint) ? 0 : (one.missed ?? 0) + 1;
        if (one.missed >= 3) {
          kept.runtimes = kept.runtimes.filter((other) => other !== one);
          save();
        }
      }
    },
  };
}
