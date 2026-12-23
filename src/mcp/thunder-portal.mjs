// Thunder's balance is shown on its web console only: its API refuses it to an API token. The operator
// signs in there once, in a plain Chrome window with a profile of its own (nothing drives that window:
// Google turns down a sign-in in a browser that is driven), and closes it. Later the same profile is
// opened without a window on the billing page, and what the page itself is told about the balance is
// read along. Neither the password nor the session is ever looked at; both stay in that profile.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { browserOf, openBrowser } from './hpc-portal.mjs';
import { steadyProxy } from './steady-proxy.mjs';
import { writeSaved } from './durable.mjs';

const CONSOLE = 'https://console.thundercompute.com';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// The site's session: only whether it is there and when it ends is ever looked at.
const SESSION = /(^|_)stytch_session$/;
// Without these no sign-in comes to an end.
const NEEDED = /(^|\.)(stytch\.com|thundercompute\.com|recaptcha\.net)$|^(accounts|www)\.google\.com$/;
const iso = () => new Date().toISOString();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
// Chrome itself is not to be signed in with the Google account the operator uses on the page: it would step in between with a question of its own.
const QUIET = '--allow-browser-signin=false';
const FLAGS = ['--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-mode', QUIET];

/** A window for the operator alone; `done` when it was closed. */
function plainWindow({ program, profile, url, flags = [] }) {
  const child = spawn(program, [`--user-data-dir=${profile}`, ...FLAGS, ...flags, '--new-window', '--window-size=1100,860', url], { stdio: 'ignore' });
  return {
    done: new Promise((done) => {
      child.on('error', done);
      child.on('exit', done);
    }),
    close: () => child.kill(),
  };
}

/** `parse`: the balance out of the page's answer; `onRead`: takes it. */
export function thunderPortal({ dir, parse, onRead, env = process.env, say = () => undefined, notifyUser = () => undefined, lookMs = 60_000, openWindow = plainWindow }) {
  const home = join(dir, 'portal');
  const profile = join(home, 'profile');
  const file = join(home, 'state.json');
  const base = env.ACM_THUNDER_CONSOLE_URL ?? CONSOLE;
  const { origin, hostname } = new URL(base);
  let state = { state: 'none' };
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch { /* never signed in */ }
  let work;
  let browser;
  let window;
  // One for as long as the service runs: a window brought to the front again keeps the one it has.
  let line;
  const steady = () => (line ??= steadyProxy({ env }));
  let stopping = false;
  const save = (next) => {
    state = next;
    mkdirSync(home, { recursive: true });
    writeSaved(file, JSON.stringify(state));
  };
  const program = () => {
    const found = browserOf(env);
    if (found === undefined) throw Object.assign(new Error('Chrome was not found on this computer'), { code: 'NO_BROWSER', status: 409 });
    return found;
  };
  /** Whether that is the page's question for the balance: to Thunder, or to where the test keeps it. */
  const isBalance = (url) => {
    try {
      const { pathname, hostname: name } = new URL(url);
      return pathname === '/v1/invoices/upcoming' && (name === hostname || name.endsWith('.thundercompute.com'));
    } catch {
      return false;
    }
  };

  /** Opens the billing page without a window. `usd`, or `out`: nobody is signed in there (any more). */
  async function visit() {
    mkdirSync(profile, { recursive: true });
    const { flag } = await steady();
    const asked = new Map();
    let status;
    let body;
    const here = openBrowser({
      program: program(), profile, shown: false, url: 'about:blank', flags: [flag, QUIET],
      event: ({ method, params, sessionId }) => {
        if (method === 'Network.responseReceived' && params.type !== 'Preflight' && isBalance(params.response.url)) asked.set(params.requestId, params.response.status);
        if (method !== 'Network.loadingFinished' || !asked.has(params.requestId)) return;
        status = asked.get(params.requestId);
        if (status === 200) here.ask('Network.getResponseBody', { requestId: params.requestId }, sessionId).then((answer) => { body = answer.base64Encoded ? Buffer.from(answer.body, 'base64').toString('utf8') : answer.body; }, () => undefined);
      },
    });
    browser = here;
    try {
      const { targetInfos } = await here.ask('Target.getTargets');
      const { sessionId } = await here.ask('Target.attachToTarget', { targetId: targetInfos.find((one) => one.type === 'page').targetId, flatten: true });
      await here.ask('Network.enable', {}, sessionId);
      await here.ask('Page.navigate', { url: `${base}/settings/billing` }, sessionId);
      // The end of the site's session, or undefined when it holds none.
      const session = async () => {
        const { cookies } = await here.ask('Storage.getCookies');
        const one = cookies.find((cookie) => SESSION.test(cookie.name));
        return one === undefined ? undefined : one.expires > 0 ? one.expires * 1000 : 0;
      };
      let offered = 0;
      for (const until = Date.now() + lookMs; Date.now() < until && !here.gone();) {
        await pause(500);
        if (body !== undefined) {
          let usd;
          try {
            usd = parse(JSON.parse(body));
          } catch { /* told below */ }
          if (usd === undefined) return { problem: 'UNREADABLE' };
          // The site may be renewing its sign-in behind the figures: closed at once, that would be lost.
          await pause(2000);
          const ends = await session().catch(() => undefined);
          return { usd, ends_at: ends > 0 ? new Date(ends).toISOString() : null, renew_ms: Math.min(HOUR, Math.max(5 * MINUTE, ends > 0 ? (ends - Date.now()) / 2 : HOUR)) };
        }
        if (status === 401) return { out: true };
        if (status === 403) return { problem: 'NOT_ALLOWED' };
        // Signed out, the page stays where it is, offers "Log in" and asks for no balance.
        const { result } = await here.ask('Runtime.evaluate', { expression: `location.origin === ${JSON.stringify(origin)} && (/^\\/(login|signup)/.test(location.pathname) || document.querySelector('a[href^="/login"]') !== null)`, returnByValue: true }, sessionId).catch(() => ({ result: {} }));
        offered = result?.value === true && asked.size === 0 ? offered + 1 : 0;
        // A page that could not reach the sign-in service offers "Log in" as well: with the session still
        // there that is the line's doing, and nobody was signed out.
        if (offered >= 16) return await session().catch(() => 0) === undefined ? { out: true } : { problem: 'NO_ANSWER' };
      }
      return { problem: 'NO_ANSWER' };
    } finally {
      await here.close();
      browser = undefined;
    }
  }

  /** `lost`: what the window could not reach while the operator signed in. */
  function read(lost = []) {
    work ??= (async () => {
      const before = state;
      try {
        const found = await visit();
        if (stopping) return;
        if (found.usd !== undefined) {
          if (before.state !== 'ok') say('[OK] Thunder balance is read from its web console');
          // Said once for every sign-in, some days before it ends.
          const soon = found.ends_at !== null && Date.parse(found.ends_at) - Date.now() < 3 * DAY && found.renew_ms >= HOUR;
          const told = Math.abs(Date.parse(before.told_end) - Date.parse(found.ends_at)) < DAY ? before.told_end : undefined;
          if (soon && told === undefined) notifyUser({ title: 'AGORA · Thunder', text: 'Thunder 网页登录将在 3 天内到期。请在控制台的「设置 → 云计算」重新登录，余额读取就不会中断。' });
          save({ state: 'ok', at: iso(), tried_at: iso(), renew_ms: found.renew_ms, ends_at: found.ends_at, told_end: told ?? (soon ? found.ends_at : undefined) });
          onRead(found.usd);
        } else if (found.out) {
          // Never got in: that is no sign-in that ran out.
          const had = before.state === 'ok' || before.state === 'signed_out';
          save({ ...before, state: had ? 'signed_out' : 'none', tried_at: iso(), ends_at: null, problem: had ? undefined : lost.length > 0 ? 'NETWORK' : 'NOT_SIGNED_IN' });
          if (before.state === 'ok') {
            say('[WARN] Thunder web console: the sign-in has run out');
            notifyUser({ title: 'AGORA · Thunder', text: 'Thunder 网页登录已过期，余额改为按记录的消耗推算。请在控制台的「设置 → 云计算」重新登录。' });
          }
        } else save({ ...before, state: before.state === 'none' ? 'none' : before.state, tried_at: iso(), problem: found.problem });
      } catch (error) {
        if (stopping) return;
        say(`[WARN] Thunder web console: ${String(error.message).slice(0, 160)}`);
        save({ ...before, tried_at: iso(), problem: error.code === 'NO_BROWSER' ? 'NO_BROWSER' : 'NO_ANSWER' });
      }
    })().finally(() => {
      work = undefined;
    });
    return work;
  }

  return {
    /** Whether the balance comes this way: signed in once, and not signed out by the operator. */
    on: () => state.state === 'ok' || state.state === 'signed_out',
    view: () => ({ state: window !== undefined ? 'signing_in' : state.state, reading: work !== undefined, at: state.at ?? null, ends_at: state.ends_at ?? null, problem: state.problem ?? null }),
    /** Opens the window and answers at once; when the operator closed it, the balance is read. */
    async signIn() {
      const chrome = program();
      const { flag, lost } = await steady();
      if (window !== undefined) {
        // Asked for again: the same profile brings the window that is open to the front.
        openWindow({ program: chrome, profile, url: `${base}/login`, flags: [flag] });
        return;
      }
      // The profile is one browser's at a time.
      await browser?.close();
      await work?.catch(() => undefined);
      mkdirSync(profile, { recursive: true });
      const since = Date.now();
      const mine = openWindow({ program: chrome, profile, url: `${base}/login`, flags: [flag] });
      window = mine;
      void mine.done.then(async () => {
        window = undefined;
        if (stopping) return;
        // Chrome writes its profile down in its last moment.
        await pause(1000);
        await read(lost(since).filter((host) => NEEDED.test(host)));
      });
    },
    /** Reads again when it is time: before half of the sign-in is over, and hourly at the latest. */
    refresh(maxAgeMs = HOUR) {
      if (work !== undefined) return work;
      if (window !== undefined || !existsSync(profile) || !this.on()) return Promise.resolve();
      const wait = state.state === 'signed_out' ? 6 * HOUR : state.problem ? 10 * MINUTE : state.renew_ms ?? HOUR;
      if (Date.now() - Date.parse(state.tried_at ?? 0) < Math.min(maxAgeMs, wait)) return Promise.resolve();
      return read();
    },
    /** Signs out here: the profile with its sign-in is removed from this computer. */
    async forget() {
      stopping = true;
      window?.close();
      await browser?.close();
      await window?.done;
      await work?.catch(() => undefined);
      rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
      state = { state: 'none' };
      stopping = false;
    },
    async stop() {
      stopping = true;
      window?.close();
      await browser?.close();
      await work?.catch(() => undefined);
      await (await line?.catch(() => undefined))?.close();
      line = undefined;
    },
  };
}
