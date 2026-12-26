// The account page of the supercomputer (my.hpc.sjtu.edu.cn): balance, state and prices are shown
// there and nowhere else. The operator signs in by hand, in a browser window with a profile of its
// own; AGORA never sees the password or a code. Later the same profile is opened without a window
// and the page read as it shows itself. The site keeps its sign-in in the tab (sessionStorage) and
// renews it itself while it is visited: what is in the tab is kept here, encrypted, put back before
// the next visit and kept anew whenever the site changed it. A sign-in that ran out is said, or, when
// the operator left account and password for it, made anew on the site's own form.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { passwordKeeper } from './hpc-secrets.mjs';
import { writeSaved } from './durable.mjs';

export const PORTAL = 'https://my.hpc.sjtu.edu.cn/dashboard/workplace';
const iso = () => new Date().toISOString();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const MINUTE = 60_000;
// The platform asks its user to allow each sign-in with a password: not oftener than this by itself.
const LOGIN_EVERY = 6 * 60 * MINUTE;
// A kept sign-in older than this is not tried any more once it failed.
const WORTH_TRYING = 3 * 24 * 60 * MINUTE;

/** How long what the tab holds can wait for its renewal: half of what the longest lasting token has left. */
export function renewAfter(tab, now = Date.now()) {
  const ends = [];
  for (const [, claims] of Object.values(tab).join('\n').matchAll(/\beyJ[\w-]+\.([\w-]+)\.[\w-]+/g)) {
    try {
      const { exp } = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'));
      if (Number.isFinite(exp)) ends.push(exp * 1000 - now);
    } catch { /* not such a token */ }
  }
  return ends.length > 0 ? Math.max(3 * MINUTE, Math.max(...ends) / 2) : 20 * MINUTE;
}

/** What the page says, from its text; undefined while the balance is not on it. */
export function parsePortal(text) {
  const told = (name, value) => new RegExp(`${name}\\s*[：:]\\s*${value}`).exec(text);
  const balance = told('账户余额', '[￥¥]?\\s*(-?\\s*[￥¥]?\\s*[\\d,]+(?:\\.\\d+)?)')?.[1];
  const account = told('主账户', '([\\w.-]{2,64})')?.[1];
  if (balance === undefined || account === undefined) return undefined;
  const stored = told('已用存储', '([\\d.]+)\\s*([KMGTP]?)B');
  const prices = {};
  const storage = {};
  for (const [, name, kind, price, unit] of text.matchAll(/([\w.|-]+)\s+(集群|分区|存储组)\s+([\d.]+)\s*元\s*\/\s*(核时|卡时|TB)/g)) {
    if (kind === '存储组') storage[name] = Number(price);
    else prices[name] = { yuan: Number(price), per: unit === '卡时' ? 'gpu' : 'core' };
  }
  return {
    account, balance: Number(balance.replace(/[,\s￥¥]/g, '')), status: told('账户状态', '([^\\s]{1,12})')?.[1] ?? null,
    ...(stored ? { storage_gb: Number(stored[1]) * 1024 ** (' KMGTP'.indexOf(stored[2] || ' ') - 3) } : {}),
    prices, storage,
  };
}

// Where the page gets the account from. Its text can show the balance of days ago, which it keeps
// from the last sign-in; this answer is the present one.
const ACCOUNT = '/api/auth/accounts/current';
const DAY = 24 * 60 * MINUTE;

/**
 * The balance as the site itself answers it, or undefined. The site settles once a night, by the
 * day a job ended (Beijing time), and is a day behind then: `settled_until` is the moment up to
 * which ended jobs are taken off.
 */
export function parseAccount(answer) {
  const { name, balance, update_datetime: updated } = answer?.data ?? {};
  const day = /^\d{4}-\d\d-\d\d/.exec(updated ?? '')?.[0];
  if (typeof name !== 'string' || balance === null || balance === undefined || balance === '' || !Number.isFinite(Number(balance)) || day === undefined) return undefined;
  return { account: name, balance: Number(balance), settled_until: new Date(Date.parse(`${day}T00:00:00+08:00`) - DAY).toISOString() };
}

/** The price of a queue among the page's: its own line first, then the one of its cluster. */
export function portalPrice(prices, cluster, queue, spec) {
  const short = { pi: 'pi', siyuan: 'sy' }[cluster];
  const per = spec?.gpus > 0 ? 'gpu' : 'core';
  // A queue nobody described is billed as its cluster is, as the site's own bills show.
  const family = spec?.own_price || (spec === undefined && /arm/.test(queue)) ? undefined : per === 'gpu' ? 'ai' : spec?.arm ? 'arm' : short;
  const found = [`ai.${queue}`, `arm.${queue}`, `${short}.${queue}`, family].map((name) => prices?.[name]).find((one) => one !== undefined && one.per === per);
  return found?.yuan ?? null;
}

/** Chrome, the one that takes its orders over pipes (Edge ends at once when asked to). */
export function browserOf(env) {
  // A copy of the environment is no longer blind to upper and lower case.
  const named = Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toLowerCase(), value]));
  const roots = [named.programfiles, named['programfiles(x86)'], named.localappdata].filter(Boolean);
  return [env.ACM_HPC_BROWSER, ...roots.map((root) => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')), '/usr/bin/google-chrome', '/usr/bin/chromium'].find((path) => path && existsSync(path));
}

/** A browser on the profile, spoken to over two pipes that only this process holds: no port is open. `event` hears what it tells unasked; what the address `listen` answers a page can be read with heard(). */
export function openBrowser({ program, profile, shown, url, flags = [], event = () => undefined, listen }) {
  const child = spawn(program, [
    `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-mode',
    ...(shown ? ['--new-window', '--window-size=1100,860'] : ['--headless=new', '--mute-audio']), ...flags, url,
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: !shown });
  const waiting = new Map();
  const calls = new Set();
  let last;
  let count = 0;
  let rest = Buffer.alloc(0);
  let gone = false;
  const over = new Promise((done) => {
    const end = () => {
      gone = true;
      for (const one of waiting.values()) one.reject(new Error('the browser was closed'));
      waiting.clear();
      done();
    };
    child.on('error', end);
    child.on('exit', end);
  });
  for (const pipe of [child.stdio[3], child.stdio[4]]) pipe?.on('error', () => undefined);
  child.stdio[4]?.on('data', (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
      const message = JSON.parse(rest.subarray(0, end).toString('utf8'));
      rest = rest.subarray(end + 1);
      if (message.id === undefined) {
        if (listen !== undefined && message.method === 'Network.loadingFinished' && calls.has(message.params.requestId)) last = { requestId: message.params.requestId, session: message.sessionId };
        if (listen !== undefined && message.method === 'Network.responseReceived' && message.params.response.url === listen && message.params.response.status === 200) calls.add(message.params.requestId);
        event(message);
        continue;
      }
      const one = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) one?.reject(new Error(message.error.message));
      else one?.resolve(message.result);
    }
  });
  const ask = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (gone) {
      reject(new Error('the browser was closed'));
      return;
    }
    const id = count += 1;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`no answer to ${method}`));
    }, 15_000);
    const settle = (go) => (value) => {
      clearTimeout(timer);
      go(value);
    };
    waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
    child.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
  const sessions = new Map();
  return {
    /** What `listen` answered the page last, or undefined. */
    async heard() {
      if (last === undefined) return undefined;
      try {
        const { body, base64Encoded } = await ask('Network.getResponseBody', { requestId: last.requestId }, last.session);
        return JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
      } catch {
        return undefined;
      }
    },
    ask,
    over,
    gone: () => gone,
    /** Every open tab: its address, its text, and the way to send it elsewhere. */
    async pages() {
      const { targetInfos } = await ask('Target.getTargets');
      const list = [];
      for (const { targetId } of targetInfos.filter((one) => one.type === 'page')) {
        try {
          const known = sessions.has(targetId);
          if (!known) sessions.set(targetId, (await ask('Target.attachToTarget', { targetId, flatten: true })).sessionId);
          const session = sessions.get(targetId);
          if (!known && listen !== undefined) await ask('Network.enable', {}, session);
          // What the site wrote under the same name for good belongs to it: whether somebody is signed in.
          const { result } = await ask('Runtime.evaluate', { expression: 'JSON.stringify([location.href, (document.body?.innerText ?? "").slice(0, 200000), ...(location.protocol === "about:" ? [{}, {}] : [{ ...sessionStorage }, Object.fromEntries(Object.keys(sessionStorage).map((key) => [key, localStorage.getItem(key)]).filter(([, value]) => value !== null))])])', returnByValue: true }, session);
          const [at, text, tab, local] = JSON.parse(result.value);
          list.push({
            at, text, tab, local,
            run: async (expression) => (await ask('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session)).result.value,
            go: (to) => ask('Page.navigate', { url: to }, session),
            /** Puts back what the tab of an earlier visit held, before any script of the site runs; for that site only. */
            async hold(origin, kept, local) {
              await ask('Page.enable', {}, session);
              await ask('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.origin === ${JSON.stringify(origin)} && !sessionStorage.getItem('agora.back')) { for (const [key, value] of Object.entries(${JSON.stringify(kept)})) sessionStorage.setItem(key, value); for (const [key, value] of Object.entries(${JSON.stringify(local)})) localStorage.setItem(key, value); sessionStorage.setItem('agora.back', '1'); }` }, session);
            },
          });
        } catch { /* between two pages */ }
      }
      return list;
    },
    async close() {
      if (!gone) await Promise.race([ask('Browser.close').catch(() => undefined), pause(3000)]);
      await Promise.race([over, pause(5000)]);
      if (!gone) {
        child.kill();
        await Promise.race([over, pause(5000)]);
      }
    },
  };
}

/** Enters account and password on the site's own form, as a person would; on that site only. */
const FILL = (origin, login) => `(async () => {
  if (location.origin !== ${JSON.stringify(origin)}) return 'elsewhere';
  const secret = document.querySelector('form input[type=password]');
  const form = secret?.closest('form');
  const name = [...form?.querySelectorAll('input') ?? []].find((one) => one.type === 'text');
  const button = form?.querySelector('button.el-button--primary, button[type=submit]');
  if (!name || !button) return 'no form';
  const { user, password } = ${JSON.stringify(login)};
  for (const [field, text] of [[name, user], [secret, password]]) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await new Promise((done) => setTimeout(done, 300));
  button.click();
  return 'sent';
})()`;
const ASKED = `JSON.stringify([document.querySelector('form button.is-loading') !== null, (document.querySelector('.el-message, .el-form-item__error')?.innerText ?? '').trim().slice(0, 120)])`;

/** `passwordOf`: the saved password of an account of the platform, which is the one this page takes too. */
export function portalReader({ dir, env = process.env, say = () => undefined, notifyUser = () => undefined, lookMs = 40_000, loginMs = 5 * MINUTE, passwordOf = async () => undefined }) {
  const home = join(dir, 'portal');
  const profile = join(home, 'profile');
  const file = join(home, 'state.json');
  const autoFile = join(home, 'auto.json');
  const url = env.ACM_HPC_PORTAL_URL ?? PORTAL;
  const { host, hostname, origin } = new URL(url);
  // What ends with the browser, cookies and the contents of the tab: the profile does not keep it,
  // this does, encrypted.
  const cookies = passwordKeeper({ dir: home, env, name: 'session.json' });
  let state = { state: 'none' };
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch { /* never signed in */ }
  // The account to sign in with by itself; its password, when it has one of its own, is in the keeper.
  let auto;
  try {
    auto = JSON.parse(readFileSync(autoFile, 'utf8'));
  } catch { /* the operator signs in by hand */ }
  const saveAuto = (next) => {
    auto = next;
    mkdirSync(home, { recursive: true });
    writeSaved(autoFile, JSON.stringify(auto));
  };
  let open;
  let work;
  let stopping = false;
  // Signing in by itself, and whether the site is waiting for the operator to allow it.
  let alone = false;
  let allow = false;
  // The operator asked to sign in while the page was being read: the window comes right after.
  let queued = false;
  const save = (next) => {
    state = next;
    mkdirSync(home, { recursive: true });
    writeSaved(file, JSON.stringify(state));
  };
  const onPortal = (at) => {
    try {
      return new URL(at).host === host;
    } catch {
      return false;
    }
  };
  /** The site asks to sign in: on its own page for that, or on the one of the university. */
  const asksToSignIn = (at) => {
    try {
      const { host: there, hostname: name, pathname } = new URL(at);
      return (there === host && /^\/(login|auth)\b/i.test(pathname)) || /^jaccount\./i.test(name);
    } catch {
      return false;
    }
  };
  /**
   * Looks until the page shows the same twice, so that nothing half loaded is taken for the balance.
   * `seen` hears what every look found and may end it; a page that goes on asking to sign in ends it
   * too, unless somebody is about to.
   */
  async function watch(browser, until, lead, seen) {
    let last;
    let idle = Date.now();
    let asked = 0;
    while (Date.now() < until && !browser.gone()) {
      await pause(1000);
      const pages = await browser.pages().catch(() => []);
      if (await seen(pages)) return undefined;
      asked = pages.some((one) => asksToSignIn(one.at)) ? asked + 1 : 0;
      if (!lead && asked >= 8) return undefined;
      const found = pages.filter((one) => onPortal(one.at)).map((one) => parsePortal(one.text)).find(Boolean);
      if (found !== undefined && JSON.stringify(found) === last && (Object.keys(found.prices).length > 0 || Date.now() - idle > 8000)) return found;
      if (found === undefined) {
        // Signed in but on another page of the portal: on to the one with the balance.
        const lost = pages.find((one) => onPortal(one.at) && !/login|auth|callback|sso/i.test(one.at));
        if (lead && lost !== undefined && Date.now() - idle > 8000) {
          idle = Date.now();
          await lost.go(url).catch(() => undefined);
        }
        last = undefined;
      } else {
        if (last === undefined) idle = Date.now();
        last = JSON.stringify(found);
      }
    }
    return undefined;
  }
  async function keepSession(browser, tab, local) {
    const { cookies: all } = await browser.ask('Storage.getCookies');
    const mine = all.filter((one) => one.session && (`.${hostname}`.endsWith(`.${one.domain.replace(/^\./, '')}`) || /(^|\.)sjtu\.edu\.cn$/.test(one.domain)))
      .map(({ name, value, domain, path, secure, httpOnly, sameSite }) => ({ name, value, domain, path, secure, httpOnly, ...(sameSite ? { sameSite } : {}) }));
    if (mine.length > 0 || Object.keys(tab).length > 0) await cookies.set('session', JSON.stringify({ cookies: mine, tab, local }));
    else cookies.drop('session');
  }
  /** What was kept; an older version kept the cookies alone. */
  async function keptSession() {
    try {
      const kept = JSON.parse(await cookies.get('session') ?? 'null');
      return Array.isArray(kept) ? { cookies: kept, tab: {}, local: {} } : kept === null ? undefined : { local: {}, ...kept };
    } catch {
      return undefined;
    }
  }
  /** Opens the page and reads it: `read`, whether the site `came` at all, and what it said to a `login`. */
  async function visit(shown, ms, login) {
    const program = browserOf(env);
    if (program === undefined) throw Object.assign(new Error('Chrome was not found on this computer'), { code: 'NO_BROWSER' });
    mkdirSync(profile, { recursive: true });
    const kept = shown || login !== undefined ? undefined : await keptSession();
    const browser = openBrowser({ program, profile, shown: shown && env.ACM_HPC_PORTAL_HIDDEN !== '1', url: kept === undefined ? url : 'about:blank', listen: `${origin}${ACCOUNT}` });
    open = browser;
    let came = false;
    let tab = {};
    let local = {};
    let held = kept === undefined ? undefined : JSON.stringify([kept.tab, kept.local]);
    let sent = false;
    let idle = 0;
    let waited = 0;
    let said = '';
    /** Fills in the form once, then tells whether the site turned it down. */
    async function enter(pages) {
      const form = pages.find((one) => onPortal(one.at) && asksToSignIn(one.at));
      if (form === undefined) return false;
      if (!sent) {
        sent = await form.run(FILL(origin, login)).catch(() => undefined) === 'sent';
        return false;
      }
      const [busy, words] = JSON.parse(await form.run(ASKED).catch(() => undefined) ?? '[true,""]');
      if (words !== '') said = words;
      idle = busy ? 0 : idle + 1;
      waited += 1;
      if (busy && waited === 6) {
        allow = true;
        if (!shown) notifyUser({ title: 'AGORA · 超算', text: '计费网页正在自动重新登录，请在交我办 App（或邮箱）中点击允许。' });
      }
      // With a window the operator goes on from there.
      return !shown && idle >= 3;
    }
    let signedIn = false;
    // The site may renew its sign-in and then show no figures, for it is slow or looks different: the
    // renewed one is told from one that was taken away by everything of the old still being there.
    const renewed = () => kept !== undefined && Object.keys(kept.tab).length > 0 && Object.entries(kept.tab).every(([key, value]) => typeof tab[key] === 'string' && tab[key].length * 2 >= String(value).length);
    const keep = async () => {
      const now = JSON.stringify([tab, local]);
      if (Object.keys(tab).length === 0 || now === held) return;
      await keepSession(browser, tab, local);
      held = now;
    };
    try {
      if (kept !== undefined) {
        if (kept.cookies.length > 0) await browser.ask('Storage.setCookies', { cookies: kept.cookies });
        for (const page of await browser.pages()) {
          if (Object.keys(kept.tab).length > 0) await page.hold(origin, kept.tab, kept.local);
          await page.go(url);
        }
      }
      const look = async (pages) => {
        const here = pages.filter((one) => onPortal(one.at));
        const asked = pages.some((one) => asksToSignIn(one.at));
        came ||= asked || here.length > 0;
        const on = here.find((one) => !asksToSignIn(one.at));
        if (login !== undefined && asked && await enter(pages)) return true;
        if (asked || on === undefined) return false;
        const { 'agora.back': _, ...rest } = on.tab;
        tab = rest;
        local = on.local;
        signedIn ||= parsePortal(on.text) !== undefined;
        // The site renewed its sign-in: the one before may be worth nothing from now on, so the new
        // one is kept at once and not only when all went well to the end.
        if (signedIn || renewed()) await keep().catch(() => undefined);
        return false;
      };
      let read = await watch(browser, Date.now() + ms, shown || login !== undefined, look);
      if (read !== undefined) {
        // The site may be fetching a new sign-in behind the figures: closed now, that one would be lost.
        await pause(2000);
        await look(await browser.pages().catch(() => []));
        await keepSession(browser, tab, local).catch(() => undefined);
        // Not heard this time: what the site answered before is still nearer than the page's text.
        const { account, balance, settled_until } = state.read ?? {};
        const known = settled_until !== undefined && account === read.account ? { balance, settled_until } : {};
        read = { ...read, ...(parseAccount(await browser.heard()) ?? known) };
      }
      return { read, came, said, renew_ms: renewAfter(tab) };
    } finally {
      await browser.close();
      open = undefined;
    }
  }
  const good = ({ read, renew_ms }) => {
    save({ state: 'ok', at: iso(), renew_ms, read: { ...read, at: iso() } });
  };
  /** Writes down how it went with an account, unless another was entered meanwhile. */
  const mark = (who, part) => {
    if (auto !== undefined && auto.at === who.at) saveAuto({ ...auto, ...part });
  };
  const passwordFor = async (user) => (auto?.own === true && auto.user === user ? cookies.get('login') : passwordOf(user));
  const mayLogin = () => auto !== undefined && auto.held !== true && Date.now() - Date.parse(auto.tried_at ?? 0) >= LOGIN_EVERY;
  /** Signs in by itself, without a window. Tells whether the page was read after it. */
  async function logIn() {
    const who = auto;
    const password = await passwordFor(who.user).catch(() => undefined);
    if (password === undefined) {
      mark(who, { held: true, said: '没有可用的密码' });
      return false;
    }
    mark(who, { tried_at: iso() });
    alone = true;
    try {
      const found = await visit(false, loginMs, { user: who.user, password });
      if (found.read !== undefined) {
        good(found);
        mark(who, { said: undefined });
      }
      // Left in the middle by the service ending: that was no try.
      else if (stopping) mark(who, { tried_at: who.tried_at });
      // A wrong password is not sent again: the platform locks who goes on with it.
      else mark(who, { held: /密码|账号|帐号|账户|password|user/i.test(found.said), said: found.said || undefined });
      return found.read !== undefined;
    } finally {
      alone = false;
      allow = false;
    }
  }
  const once = (job) => {
    work ??= job().finally(() => {
      work = undefined;
    });
    return work;
  };
  return {
    url,
    /** What the console shows: never a cookie or anything else of the sign-in. */
    view: () => ({ auto: auto === undefined ? null : { user: auto.user, held: auto.held === true, said: auto.said ?? null }, allow, state: queued || alone || (work !== undefined && state.state === 'signing_in') ? 'signing_in' : state.state === 'signing_in' ? 'none' : state.state, reading: work !== undefined, at: state.at ?? null, problem: state.problem ?? null, read: state.read ?? null }),
    read: () => state.read,
    /** Opens the window and answers at once; the rest is the operator's. */
    signIn() {
      if (browserOf(env) === undefined) throw Object.assign(new Error('Chrome was not found on this computer'), { code: 'NO_BROWSER' });
      if (work !== undefined) {
        if (state.state === 'signing_in' || queued) return;
        queued = true;
        const go = () => {
          if (!queued) return;
          queued = false;
          this.signIn();
        };
        void work.then(go, go).catch((error) => say(`[WARN] supercomputer account page: ${error.message.slice(0, 160)}`));
        return;
      }
      const before = state;
      state = { ...state, state: 'signing_in' };
      once(async () => {
        // Filled in for the operator, who sees the window and can change it; not what was turned down before.
        const who = auto?.held === true ? undefined : auto;
        const password = who === undefined ? undefined : await passwordFor(who.user).catch(() => undefined);
        if (password !== undefined) mark(who, { tried_at: iso() });
        const found = await visit(true, 15 * MINUTE, password === undefined ? undefined : { user: who.user, password }).finally(() => { allow = false; });
        if (found.read !== undefined) good(found);
        else save({ ...before, state: before.state === 'ok' ? 'ok' : before.read ? 'signed_out' : 'none' });
        // Turned down first, whatever the operator did by hand after it.
        if (password !== undefined && !stopping) mark(who, { held: found.said !== '', said: found.said || undefined });
      }).catch((error) => {
        state = { ...before, problem: error.message };
        say(`[WARN] supercomputer account page: ${error.message.slice(0, 160)}`);
      });
    },
    /** The operator leaves account and password, or the account alone when its password is saved already. */
    async setLogin({ user, password }) {
      if (typeof user !== 'string' || !/^[\w.@-]{1,64}$/.test(user)) throw Object.assign(new Error('enter the account of the platform'), { code: 'INVALID_ARGUMENT', status: 400 });
      if (password !== undefined && (typeof password !== 'string' || password.length > 512 || /[\0\r\n]/.test(password))) throw Object.assign(new Error('that is not a password'), { code: 'INVALID_ARGUMENT', status: 400 });
      const given = typeof password === 'string' && password !== '';
      const own = given || (auto?.own === true && auto.user === user);
      if (!own && await passwordOf(user).catch(() => undefined) === undefined) throw Object.assign(new Error('enter the password of that account'), { code: 'PASSWORD_NEEDED', status: 400 });
      if (given) await cookies.set('login', password);
      else if (!own) cookies.drop('login');
      saveAuto({ user, own, at: iso() });
      if (state.state !== 'ok') this.signIn();
    },
    dropLogin() {
      auto = undefined;
      cookies.drop('login');
      rmSync(autoFile, { force: true });
    },
    /**
     * Reads the page again without a window, at the latest before the sign-in would need its renewal.
     * One that failed is tried again for some days, for the site may only have been out of order;
     * then, or when it is over, the account left for it signs in anew.
     */
    refresh(maxAgeMs) {
      if (work !== undefined) return work;
      const out = state.state === 'signed_out';
      const usable = state.state === 'ok' || (out && Date.now() - Date.parse(state.at ?? 0) < WORTH_TRYING && cookies.has('session'));
      if (!usable && !(out && mayLogin())) return Promise.resolve();
      const wait = out && !mayLogin() ? 60 * MINUTE : Math.min(maxAgeMs, out || state.misses > 0 ? 5 * MINUTE : state.renew_ms ?? 20 * MINUTE);
      if (Date.now() - Date.parse(state.tried_at ?? state.at ?? 0) < wait) return Promise.resolve();
      return once(async () => {
        const found = usable ? await visit(false, lookMs) : { came: true };
        if (found.read !== undefined) {
          good(found);
          return;
        }
        if (stopping) return;
        // A page that does not come is the network's doing and is looked for again. The sign-in is
        // over when the page came twice and had no balance to show.
        const misses = (state.misses ?? 0) + (found.came ? 1 : 0);
        const over = out || misses >= 2;
        if (over && found.came && mayLogin() && await logIn()) return;
        if (stopping) return;
        save({ ...state, tried_at: iso(), misses, state: over ? 'signed_out' : 'ok' });
        if (over && !out) notifyUser({ title: 'AGORA · 超算', text: '计费网页的登录已过期，余额不再自动更新。请在控制台的「设置 → 交我算」重新登录。' });
      }).catch((error) => {
        state = { ...state, tried_at: iso(), problem: error.message };
      });
    },
    /** Signs out here: the profile, its cookies and what was read are removed from this computer. */
    async forget() {
      queued = false;
      await open?.close();
      await work?.catch(() => undefined);
      cookies.drop('session');
      cookies.drop('login');
      auto = undefined;
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      state = { state: 'none' };
    },
    async stop() {
      stopping = true;
      queued = false;
      await open?.close();
      await work?.catch(() => undefined);
    },
  };
}
