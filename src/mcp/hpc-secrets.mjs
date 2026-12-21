// Passwords for the supercomputer: kept encrypted, and handed only to whom they are for.
//
// On Windows the file holds what DPAPI made of them, which this Windows account alone can open;
// elsewhere it is a file only the user can read. A password leaves this process over a pipe of
// this computer, to one of two askers: the ssh that AGORA itself started (a token good for one
// answer), or the Tabby plugin (the token of its bridge.json, the hosts listed there only).
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ASKPASS = join(dirname(fileURLToPath(import.meta.url)), 'hpc-askpass.cjs');
const WINDOWS = process.platform === 'win32';

function dpapi(verb, data, env) {
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${verb}($b,$null,'CurrentUser')))`;
  return new Promise((resolve, reject) => {
    const child = execFile(join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 30_000 }, (error, stdout) => {
      // Never the program's own words: they could hold what went in.
      if (error || stdout.trim() === '') reject(new Error('Windows could not encrypt or open the saved password'));
      else resolve(Buffer.from(stdout.trim(), 'base64'));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(data.toString('base64'));
  });
}

export function passwordKeeper({ dir, env = process.env, name = 'passwords.json' }) {
  const file = join(dir, name);
  const open = new Map();
  let kept = {};
  try {
    kept = JSON.parse(readFileSync(file, 'utf8'));
  } catch { /* none yet */ }
  // Written down first: what could not be kept is not used either, and what could not be removed stays known.
  const save = (next) => {
    mkdirSync(dir, { recursive: true });
    if (Object.keys(next).length === 0) rmSync(file, { force: true });
    else {
      writeFileSync(`${file}.part`, JSON.stringify(next), { mode: 0o600 });
      renameSync(`${file}.part`, file);
    }
    kept = next;
  };
  return {
    has: (id) => kept[id] !== undefined,
    /** Changes with the password: a login refused with the old one is tried again with the new one. */
    stamp: (id) => kept[id]?.at ?? '',
    async set(id, text) {
      const data = Buffer.from(text, 'utf8');
      const sealed = WINDOWS ? await dpapi('Protect', data, env) : data;
      save({ ...kept, [id]: { by: WINDOWS ? 'dpapi' : 'file', data: sealed.toString('base64'), at: new Date().toISOString() } });
      open.set(id, text);
    },
    async get(id) {
      for (;;) {
        const one = kept[id];
        if (one === undefined) return undefined;
        if (open.has(id)) return open.get(id);
        const sealed = Buffer.from(one.data, 'base64');
        const text = (one.by === 'dpapi' ? await dpapi('Unprotect', sealed, env) : sealed).toString('utf8');
        // Replaced while it was being opened: the new one counts.
        if (kept[id] === one) open.set(id, text);
      }
    },
    drop(id) {
      if (kept[id] === undefined) return;
      const { [id]: gone, ...rest } = kept;
      save(rest);
      open.delete(id);
    },
  };
}

const same = (a, b) => {
  const [x, y] = [Buffer.from(String(a)), Buffer.from(String(b))];
  return x.length === y.length && timingSafeEqual(x, y);
};
const pipeName = (dir, name) => (WINDOWS ? `\\\\.\\pipe\\${name}` : join(dir, `${name}.sock`));

/** One question a connection, {token, ...} on a line; `answer` gives the text, or undefined for no. */
function serve(path, answer) {
  let closed = false;
  const server = createServer((socket) => {
    let text = '';
    const timer = setTimeout(() => socket.destroy(), 10_000);
    socket.on('error', () => undefined);
    socket.on('close', () => clearTimeout(timer));
    socket.on('data', (chunk) => {
      text += chunk;
      if (text.length > 8192) socket.destroy();
      if (!text.includes('\n')) return;
      socket.removeAllListeners('data');
      Promise.resolve().then(() => answer(JSON.parse(text))).catch(() => undefined)
        .then((value) => socket.end(`${JSON.stringify(value === undefined ? { ok: false } : { ok: true, value })}\n`));
    });
  });
  const listen = () => {
    if (closed) return;
    if (!WINDOWS) rmSync(path, { force: true });
    server.listen(path);
  };
  // After a restart the service before this one may hold the name a moment longer.
  server.on('error', () => setTimeout(listen, 2000).unref());
  listen();
  server.unref();
  return () => {
    closed = true;
    server.close();
  };
}

/**
 * Who may ask. `ticket(id, onAsk)` gives the environment for one ssh: the first time it is asked
 * for the password it is told; a second question means that it was wrong, and gets no answer, so
 * that a wrong password counts once against the ban and not three times.
 */
export function passwordDesk({ dir, keeper, bridge, mayTell }) {
  const name = pipeName(dir, `agora-ask-${randomBytes(8).toString('hex')}`);
  const tickets = new Map();
  mkdirSync(dir, { recursive: true });
  const closers = [serve(name, async ({ token, prompt = '' }) => {
    const ticket = tickets.get(String(token));
    if (ticket === undefined) return undefined;
    const text = String(prompt).slice(0, 500);
    // A one-time code is not something to answer with the password.
    const wanted = /password|passphrase|密码|口令/i.test(text) || !/code|token|otp|verif|验证码|动态码/i.test(text);
    const recent = ticket.times.filter((at) => Date.now() - at < 3600_000);
    const answered = wanted && recent.length < ticket.most && ticket.may();
    if (answered) ticket.times = [...recent, Date.now()];
    ticket.onAsk({ prompt: text, answered });
    return answered ? keeper.get(ticket.id) : undefined;
  })];
  let lent;
  const paper = (token) => ({
    SSH_ASKPASS: process.execPath, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'agora',
    NODE_OPTIONS: `--require "${ASKPASS.replaceAll('\\', '/')}"`, AGORA_ASK_PIPE: name, AGORA_ASK_TOKEN: token,
  });
  return {
    /** `may`: answered only while that holds. */
    ticket(id, onAsk, may = () => true) {
      const token = randomBytes(24).toString('hex');
      tickets.set(token, { id, onAsk, times: [], most: 1, may });
      setTimeout(() => tickets.delete(token), 5 * 60_000).unref();
      return paper(token);
    },
    /**
     * For a program that makes its logins itself (rclone), until `end()`: each ssh it starts may
     * ask once, `most` times an hour in all, and none once `may` says no.
     */
    standing(id, { most, may }) {
      const token = randomBytes(24).toString('hex');
      tickets.set(token, { id, onAsk: () => undefined, times: [], most, may });
      return { env: paper(token), end: () => tickets.delete(token) };
    },
    /** Answers the Tabby plugin from now on, when it is installed. */
    lend() {
      const now = bridge();
      if (now === undefined || lent === now.pipe) return;
      lent = now.pipe;
      closers.push(serve(`${now.pipe}-ask`, async ({ token, host, user }) => {
        const current = bridge();
        if (current === undefined || !same(token, current.token) || !current.hosts.includes(host) || !mayTell(String(user), host)) return undefined;
        return keeper.get(String(user));
      }));
    },
    stop() {
      for (const close of closers) close();
    },
  };
}
