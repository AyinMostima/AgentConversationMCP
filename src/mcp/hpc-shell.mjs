// A shell on another machine that stays open between commands.
//
// The supercomputer tells its user about every login (a message or a mail), bans an address
// after repeated failures, and off campus may ask for a confirmation each time. So a login is
// kept and used again: at most two per host, closed after some idle minutes, and a login that
// was refused is not tried again by itself (that is for the caller to decide; see `kind`).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const MAX_OUT = 64 * 1024 * 1024;
const NEWLINE = 10;

/** Why a login failed, from what ssh said. */
export function classify(stderr, timedOut = false, letIn = false) {
  const text = String(stderr ?? '');
  // tabby-pipe.mjs: a login lent by Tabby.
  if (/^tabby: no session/m.test(text)) return 'no_session';
  if (/^tabby: (?:not|refused)/m.test(text)) return 'no_tabby';
  if (/UNPROTECTED PRIVATE KEY|bad permissions/i.test(text)) return 'key_permissions';
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(text)) return 'host_key';
  if (/invalid format|error in libcrypto|not accessible|No such file or directory.*(?:key|id_)/i.test(text) && /Permission denied/i.test(text)) return 'key_unreadable';
  if (/Permission denied|Too many authentication failures|certificate.*(?:expired|invalid)/i.test(text)) return 'denied';
  // Let in, and no shell yet: a busy login node takes its time over its profile scripts. There is
  // nothing to confirm, and trying again costs nothing (ssh says "Authenticated to" at LogLevel=VERBOSE).
  if (timedOut && (letIn || /^Authenticated to /m.test(text))) return 'slow';
  if (/timed out|refused|resolve hostname|unreachable|reset|closed by|lost connection|aborted/i.test(text)) return 'unreachable';
  // Connected, and nobody answered the login: the platform is waiting for a confirmation.
  if (timedOut) return 'confirm';
  return 'unreachable';
}

export class ShellError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

class Connection {
  constructor(executable, args, { loginMs, slowMs = 0, env }) {
    this.busy = true;
    this.dead = false;
    this.usedAt = Date.now();
    this.stderr = '';
    this.waiting = undefined;
    this.child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(env ? { env } : {}) });
    this.child.stdin.on('error', () => undefined);
    this.child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-4000);
      if (!this.letIn && /^Authenticated to /m.test(this.stderr)) this.letIn = true;
    });
    this.child.stdout.on('data', (chunk) => this.take(chunk));
    this.child.on('error', (error) => {
      this.stderr += error.message;
      this.end();
    });
    this.child.on('close', () => this.end());
    const mark = `AGORA_${randomBytes(9).toString('hex')}`;
    // Once let in, the shell is waited for longer: what is slow then is the node, not the login.
    this.ready = this.expect(mark, loginMs, () => (this.letIn ? slowMs : 0)).then((seen) => {
      if (seen.ok) return;
      this.close();
      const said = this.stderr.trim().split('\n').filter((line) => !/^(?:Authenticated to |Transferred: |Bytes per second: )/.test(line)).slice(-3).join(' ').slice(0, 300);
      throw new ShellError(classify(this.stderr, seen.timedOut, this.letIn), said || (seen.timedOut ? (this.letIn ? 'let in, and no shell started in time' : 'the login was not answered') : 'the connection closed'));
    });
    this.child.stdin.write(`printf '\\n${mark} 0 \\n'\n`);
  }

  end() {
    if (this.dead) return;
    this.dead = true;
    this.waiting?.done({ ok: false });
  }

  close() {
    this.child.stdin.end();
    this.child.kill();
    this.end();
  }

  // Collects output until the line that starts with `mark`: "<mark> <exit> <stderr, base64>".
  // `more()`: asked once when the time is up, how much longer to wait (0: no longer).
  expect(mark, timeoutMs, more = () => 0) {
    return new Promise((resolve) => {
      let timer;
      const arm = (ms, last) => {
        timer = setTimeout(() => {
          const extra = last ? 0 : more();
          if (extra > 0) arm(extra, true);
          else this.waiting?.done({ ok: false, timedOut: true });
        }, ms);
      };
      arm(timeoutMs, false);
      const waiting = {
        mark: Buffer.from(`\n${mark} `),
        chunks: [],
        bytes: 0,
        tail: Buffer.alloc(0),
        done: (value) => {
          if (this.waiting !== waiting) return;
          this.waiting = undefined;
          clearTimeout(timer);
          resolve(value);
        },
      };
      this.waiting = waiting;
      if (this.dead) waiting.done({ ok: false });
    });
  }

  take(chunk) {
    const waiting = this.waiting;
    if (waiting === undefined) return;
    waiting.chunks.push(chunk);
    waiting.bytes += chunk.length;
    if (waiting.bytes > MAX_OUT) {
      waiting.done({ ok: false, tooLong: true });
      this.close();
      return;
    }
    // The closing line is short (a capped stderr): looking at the last part is enough.
    waiting.tail = Buffer.concat([waiting.tail, chunk]).subarray(-16384);
    const near = waiting.tail.indexOf(waiting.mark);
    if (near < 0 || waiting.tail.indexOf(NEWLINE, near + waiting.mark.length) < 0) return;
    const all = Buffer.concat(waiting.chunks);
    const at = all.lastIndexOf(waiting.mark);
    const line = all.subarray(at + waiting.mark.length, all.indexOf(NEWLINE, at + waiting.mark.length)).toString('utf8');
    const [exit, err = '', used = ''] = line.trim().split(' ');
    // The shell's children so far, user and system: what this command took is the growth.
    const total = [...used.matchAll(/(\d+)m([\d.,]+)s/g)].reduce((sum, [, m, sec]) => sum + Number(m) * 60 + Number(sec.replace(',', '.')), 0);
    const cpu = Math.max(0, total - (this.cpuSeen ?? 0));
    if (used !== '') this.cpuSeen = total;
    waiting.done({ ok: true, code: Number(exit), stdout: all.subarray(0, at).toString('utf8'), stderr: Buffer.from(err, 'base64').toString('utf8'), cpu: Math.round(cpu * 100) / 100 });
  }

  async run(script, timeoutMs) {
    const mark = `AGORA_${randomBytes(9).toString('hex')}`;
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const seen = this.expect(mark, timeoutMs + 20_000);
    const text = Buffer.from(script, 'utf8').toString('base64').replace(/(.{1,4000})/g, '$1\n');
    // The script comes as a private file, so that nothing it starts can read the shell's own input.
    this.child.stdin.write(`S=$(mktemp "\${TMPDIR:-/tmp}/agora.XXXXXX") && base64 -d > "$S" <<'${mark}'
${text}${mark}
if [ $? = 0 ]; then timeout -k 5 ${seconds} bash "$S" </dev/null 2>"$S.err"; E=$?; times > "$S.t" 2>/dev/null; printf '\\n${mark} %s ' "$E"; tail -c 4000 "$S.err" 2>/dev/null | base64 | tr -d '\\n'; printf ' %s\\n' "$(tail -1 "$S.t" 2>/dev/null | tr ' ' _)"
else printf '\\n${mark} 125 '; printf '%s' 'the command could not be written to the temporary folder there (is it full?) and did not run' | base64 | tr -d '\\n'; echo; fi; [ -z "$S" ] || rm -f "$S" "$S.err" "$S.t"
`);
    const result = await seen;
    this.usedAt = Date.now();
    if (result.ok) return result;
    this.close();
    if (result.tooLong) throw new ShellError('too_long', 'the command printed more than 64 MB');
    throw new ShellError(result.timedOut ? 'timeout' : 'lost', result.timedOut ? `no answer within ${seconds} s` : `the connection broke off ${this.stderr.trim().split('\n').at(-1) ?? ''}`.trim());
  }
}

/**
 * Shells by host. `launch(host)` gives [executable, args, {env, loginMs}?] of a command that starts
 * bash there. `connect(host, attempt)` may stand around a login: it calls attempt(launched), and
 * again if it likes. `dear(host)`: somebody may have to approve a login there, so one is made at a
 * time, a second only for who has waited `patienceMs` for the first, and it is kept `dearIdleMs`.
 * run(host, script) answers { code, stdout, stderr, cpu (seconds the command took there) }, or throws a ShellError whose kind says why:
 * denied, confirm, host_key, key_permissions, key_unreadable, unreachable (no login); lost,
 * timeout, too_long (it may have run). `retry`: run it once more on a new login when it was lost.
 */
export function shellPool({ launch, connect = (host, attempt) => attempt(launch(host)), dear = () => false, idleMs = 5 * 60_000, dearIdleMs = 4 * 3600_000, patienceMs = 15_000, perHost = 2, loginMs = 75_000, slowMs = 0, keptMs = () => undefined }) {
  const hosts = new Map();
  let stopped = false;
  const of = (host) => {
    if (!hosts.has(host)) hosts.set(host, { open: [], queue: [], opening: new Set(), loginAt: 0, timer: undefined });
    return hosts.get(host);
  };
  const sweep = setInterval(() => {
    for (const [host, entry] of hosts) {
      for (const one of entry.open) {
        if (!one.busy && Date.now() - one.usedAt > (dear(host) ? dearIdleMs : keptMs(host) ?? idleMs)) one.close();
      }
      entry.open = entry.open.filter((one) => !one.dead);
    }
  }, Math.min(idleMs, 30_000));
  sweep.unref();

  // First come, first served: a free shell, else a new login, else it waits.
  const take = (host) => new Promise((resolve, reject) => {
    // What was cut off by the stop and would run once more must not log in again.
    if (stopped) throw new ShellError('lost', 'closed');
    of(host).queue.push({ resolve, reject, since: Date.now() });
    pump(host);
  });

  function pump(host) {
    const entry = of(host);
    clearTimeout(entry.timer);
    entry.open = entry.open.filter((one) => !one.dead);
    while (entry.queue.length > 0) {
      const free = entry.open.find((one) => !one.busy);
      if (free !== undefined) {
        free.busy = true;
        entry.queue.shift().resolve(free);
        continue;
      }
      if (entry.open.length + entry.opening.size >= perHost) return;
      if (dear(host)) {
        if (entry.opening.size > 0) return;
        const wait = entry.open.length === 0 ? 0 : patienceMs - (Date.now() - Math.max(entry.queue[0].since, entry.loginAt));
        if (wait > 0) {
          entry.timer = setTimeout(() => pump(host), wait);
          entry.timer.unref();
          return;
        }
      }
      void logIn(host, entry.queue.shift());
    }
  }

  async function logIn(host, waiting) {
    const entry = of(host);
    const opening = { closed: false, made: undefined, close() { this.closed = true; this.made?.close(); } };
    entry.opening.add(opening);
    const attempt = async ([executable, args, own = {}]) => {
      if (opening.closed) throw new ShellError('lost', 'closed');
      opening.made = new Connection(executable, args, { loginMs: own.loginMs ?? loginMs, slowMs, env: own.env });
      try {
        await opening.made.ready;
      } catch (error) {
        throw opening.closed ? new ShellError('lost', 'closed') : error;
      }
      return opening.made;
    };
    try {
      const made = await connect(host, attempt);
      entry.opening.delete(opening);
      entry.open.push(made);
      entry.loginAt = Date.now();
      waiting.resolve(made);
    } catch (error) {
      entry.opening.delete(opening);
      // Whoever waits for a place would only meet the same refusal.
      for (const one of [waiting, ...entry.queue.splice(0)]) one.reject(error);
    }
    pump(host);
  }

  function give(host, connection) {
    connection.busy = false;
    pump(host);
  }

  async function run(host, script, { timeoutMs = 120_000, retry = false } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      const connection = await take(host);
      try {
        // A login that lay idle may be gone without a word: asked first, since a command
        // that went to a dead one cannot be told from one that ran.
        if (Date.now() - connection.usedAt > 45_000) await connection.run(':', 10_000);
      } catch {
        give(host, connection);
        if (attempt < 2) continue;
        throw new ShellError('unreachable', 'the connection does not answer');
      }
      try {
        const { code, stdout, stderr, cpu } = await connection.run(script, timeoutMs);
        return { code, stdout, stderr, cpu };
      } catch (error) {
        if (!(retry && error.kind === 'lost' && attempt < 1)) throw error;
      } finally {
        give(host, connection);
      }
    }
  }

  return {
    run,
    open: (host) => of(host).open.filter((one) => !one.dead).length + of(host).opening.size,
    closeAll() {
      for (const entry of hosts.values()) {
        clearTimeout(entry.timer);
        for (const one of [...entry.open, ...entry.opening]) one.close();
        for (const waiting of entry.queue.splice(0)) waiting.reject(new ShellError('lost', 'closed'));
        entry.open = [];
      }
    },
    /** Closes what the test says of a host's name; commands under way on it are cut off. */
    close(test) {
      for (const [host, entry] of hosts) if (test(host)) for (const one of [...entry.open, ...entry.opening]) one.close();
    },
    stop() {
      stopped = true;
      clearInterval(sweep);
      this.closeAll();
    },
  };
}
