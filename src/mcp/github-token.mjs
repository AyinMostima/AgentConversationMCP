// One GitHub token for every code source, entered once in the console and used everywhere:
// by this machine's mirrors (git fetch), by syncing and publishing (push), and, through the
// exec layer, by compute VMs (Colab, Thunder), which get it in their process environment
// only, never on disk or in an answer. The check says per repository whether it can write.
//
// It lives in <dataDir>/github (C:\Users\<you>\.acm\github on this machine), outside the
// program folder:
//   token        the token itself (a classic token with the repo scope covers every owner)
//   state.json   when it was saved and how the last check came out (no secret)
//
// The token never leaves this module except through value() and gitEnv(), which only the
// gateway's own code calls. Answers carry states, counts, the expiry and the repositories it
// can read, never the token or the full account name.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { httpCall } from './thunder-setup.mjs';
import { proxyFor } from './wake.mjs';

const API = 'https://api.github.com';
// A read checks again when the last check is older than this.
const CHECK_FRESH_MS = 60 * 60 * 1000;
// The console warns this long before the token expires.
const EXPIRY_WARN_MS = 7 * 24 * 60 * 60 * 1000;

export class TokenError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const readText = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

const atomicWrite = (path, text) => {
  // A name of its own per write, so that two writes close together never share one.
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, path);
};

// owner/repo of a github.com address, or undefined for another host.
export const githubRepo = (url) => {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(String(url ?? ''));
  return match ? `${match[1]}/${match[2]}` : undefined;
};

// GitHub's expiry header, "2027-03-01 00:00:00 UTC" or "... +0800", as ISO; undefined if odd.
const expiresAt = (header) => {
  const at = Date.parse(String(header ?? '').trim().replace(/ UTC$/, 'Z').replace(' ', 'T').replace(/ ([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
};

// abc...: enough to tell accounts apart, not the full name.
const shorten = (login) => (typeof login === 'string' && login.length > 3 ? `${login.slice(0, 3)}...` : login ?? null);

/**
 * @param {{ dataDir: string, env?: object, call?: Function, now?: () => number, sources?: () => {name: string, url: string}[] }} options
 */
export function githubToken({ dataDir, env = process.env, call = httpCall, now = () => Date.now(), sources = () => [] }) {
  const dir = join(dataDir, 'github');
  const files = { token: join(dir, 'token'), state: join(dir, 'state.json') };
  const apiBase = env.ACM_GITHUB_API ?? API;
  let checking = null;

  const value = () => readText(files.token)?.trim() || undefined;
  const record = () => {
    try {
      return JSON.parse(readText(files.state) ?? '{}');
    } catch {
      return {};
    }
  };
  const remember = (change) => {
    mkdirSync(dir, { recursive: true });
    atomicWrite(files.state, JSON.stringify({ ...record(), ...change }, null, 2));
  };
  const iso = () => new Date(now()).toISOString();
  const ask = async (path, token, hops = 0) => {
    const proxy = proxyFor(apiBase, env);
    let last;
    for (const route of proxy === undefined ? [undefined] : [undefined, proxy]) {
      try {
        const answer = await call(`${apiBase}${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'agora-acm', 'x-github-api-version': '2022-11-28' }, proxy: route });
        // A renamed or moved repository answers with a redirect to its new address: followed,
        // on GitHub's API only, at most twice.
        if ([301, 302, 307, 308].includes(answer.status) && typeof answer.location === 'string' && answer.location.startsWith(`${apiBase}/`) && hops < 2) {
          return ask(answer.location.slice(apiBase.length), token, hops + 1);
        }
        return answer;
      } catch (error) {
        last = error;
      }
    }
    throw last;
  };

  // Who the token is, until when, and which connected github.com sources it can read.
  const check = async (task) => {
    const { token } = task;
    if (token === undefined) {
      remember({ check: null });
      return;
    }
    let result;
    try {
      const user = await ask('/user', token);
      if (user.status === 401 || user.status === 403) {
        result = { state: 'invalid', at: iso(), detail: `HTTP ${user.status}` };
      } else if (user.status !== 200) {
        result = { state: 'unreachable', at: iso(), detail: `HTTP ${user.status}` };
      } else {
        let login = null;
        try {
          login = JSON.parse(user.text).login ?? null;
        } catch {
          login = null;
        }
        const expiry = user.headers?.['github-authentication-token-expiration'];
        // A classic token names its scopes; a fine-grained one does not send this header.
        const scopeHeader = user.headers?.['x-oauth-scopes'];
        const scopes = typeof scopeHeader === 'string' ? scopeHeader.split(',').map((scope) => scope.trim()).filter(Boolean).slice(0, 40) : undefined;
        const repos = [];
        for (const source of sources()) {
          const repo = githubRepo(source.url);
          if (repo === undefined) {
            continue;
          }
          const answer = await ask(`/repos/${repo}`, token).catch(() => ({ status: 0, text: '' }));
          let body = null;
          try {
            body = answer.status === 200 ? JSON.parse(answer.text) : null;
          } catch {
            body = null;
          }
          // permissions.push: whether syncing and publishing can write to it with this token.
          repos.push({
            source: source.name,
            readable: answer.status === 200,
            ...(body !== null ? { private: body.private === true, writable: body.permissions?.push === true } : {}),
          });
        }
        result = {
          state: 'ok',
          at: iso(),
          account: shorten(login),
          kind: token.startsWith('github_pat_') ? 'fine-grained' : token.startsWith('ghp_') ? 'classic' : 'other',
          ...(expiresAt(expiry) ? { expires_at: expiresAt(expiry) } : {}),
          ...(scopes ? { scopes } : {}),
          repos,
        };
      }
    } catch (error) {
      result = { state: 'unreachable', at: iso(), detail: String(error.code ?? error.name ?? 'error').slice(0, 40) };
    }
    if (checking === task && value() === token) {
      remember({ check: result });
    }
  };

  const refresh = () => {
    const token = value();
    if (checking === null || checking.token !== token) {
      const task = { token };
      checking = task;
      task.done = check(task).catch(() => undefined).finally(() => {
        // Both callers read the current state, so wait for a replacement too.
        if (checking !== task) return checking?.done;
        checking = null;
      });
    }
    return checking.done;
  };

  /** What the console shows: no secret. A stale check is started again in the background. */
  const state = () => {
    const saved = record();
    const token = value();
    if (token === undefined) {
      return { state: 'missing' };
    }
    const last = saved.check ?? null;
    if (last === null || now() - Date.parse(last.at) > CHECK_FRESH_MS) {
      void refresh();
    }
    const expiresAt = last?.expires_at;
    return {
      state: last?.state ?? 'unchecked',
      saved_at: saved.saved_at ?? null,
      ...(last ? { checked_at: last.at } : {}),
      ...(last?.account ? { account: last.account } : {}),
      ...(last?.kind ? { kind: last.kind } : {}),
      ...(last?.scopes ? { scopes: last.scopes } : {}),
      ...(expiresAt ? { expires_at: expiresAt, ...(Date.parse(expiresAt) - now() < EXPIRY_WARN_MS ? { expiring: true } : {}) } : {}),
      ...(last?.repos ? { repos: last.repos } : {}),
      ...(last?.detail ? { detail: last.detail } : {}),
    };
  };

  const save = async (token) => {
    const text = typeof token === 'string' ? token.trim() : '';
    if (text === '' || text.length > 512 || /\s/.test(text) || !/^[A-Za-z0-9_]+$/.test(text)) {
      throw new TokenError('INVALID_ARGUMENT', 'the token is one line of letters, digits and "_" (e.g. github_pat_...)');
    }
    mkdirSync(dir, { recursive: true });
    atomicWrite(files.token, text);
    remember({ saved_at: iso(), check: null });
    await refresh();
    return state();
  };

  const remove = () => {
    rmSync(files.token, { force: true });
    remember({ saved_at: null, check: null });
    return state();
  };

  /**
   * Environment for git on this machine: the token as an HTTP header for github.com only,
   * through GIT_CONFIG_* so that it never appears on a command line. Nothing when no token
   * is saved or the last check found it invalid; git's own credential helper then answers.
   */
  const gitEnv = (base = env) => {
    const token = value();
    if (token === undefined || record().check?.state === 'invalid') {
      return {};
    }
    const index = Number.parseInt(base.GIT_CONFIG_COUNT ?? '0', 10) || 0;
    return {
      GIT_CONFIG_COUNT: String(index + 1),
      [`GIT_CONFIG_KEY_${index}`]: 'http.https://github.com/.extraheader',
      [`GIT_CONFIG_VALUE_${index}`]: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    };
  };

  return { state, save, remove, check: refresh, value, gitEnv };
}
