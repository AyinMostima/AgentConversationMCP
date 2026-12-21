// Moves a Codex command-line session to another account when its own can no
// longer be used (an API key that answers 429, a used-up quota or balance, an
// account taken out of use).
//
// Codex keeps a session per account folder (CODEX_HOME): its record of turns is
//   <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl
// and its first line (session_meta) names the model provider the session was
// made with (model_provider, e.g. "openai_http" for a ChatGPT subscription,
// "codex_local_access" for an API-key relay). The record carries that
// provider's encrypted reasoning and is scoped to its account
// (account_scoped). So:
//
//   resume   The new account uses the same provider at the same address: the
//            record is copied to the same place under the new folder and the
//            session goes on there (codex exec resume). Seen to work between
//            two subscription accounts.
//   handoff  Any other case, an API-key session moved to a subscription above
//            all: a new session in the same worktree, told the original card,
//            the requests of the rounds since, this round's task and what is
//            committed already (author) or the review record to go on writing
//            (review). Bounded in bytes (MOVE_LIMITS).
//
// Every move is written to <data dir>/codex-moves.json (by old thread: moved
// out, to which account, which thread took over) and appended to
// codex-moves.jsonl. The dispatcher hands a message for a moved thread to the
// thread that took over. Credentials are never read: only config.toml's
// provider lines and the session records themselves.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';

/** Byte limits of what a handoff session is handed. */
export const MOVE_LIMITS = { prompt: 40_000, card: 20_000, round: 3_000, rounds: 6, current: 10_000, report: 2_000, commits: 30, reviewLogs: 5 };

// What Codex itself puts into the conversation as a user message: not a request of the caller.
const INJECTED = /^\s*(?:# AGENTS\.md instructions|<environment_context>|<user_instructions>|<permissions instructions>|<turn_aborted>|<user_shell_command>|<collaboration_mode>|<skill>|<subagent_notification>|<world_state>)/;
// A request kept while reading: enough for any limit above; the card whole (up to 1 MB), for its file.
const KEEP_BYTES = 64 * 1024;
const CARD_KEEP_BYTES = 1024 * 1024;
const PLAIN_ID = /^[0-9a-f][0-9a-f-]{7,63}$/i;

const cut = (text, bytes) => {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  return buffer.length <= bytes ? String(text ?? '') : buffer.subarray(0, bytes).toString('utf8').replace(/\uFFFD$/, '');
};
const size = (text) => Buffer.byteLength(String(text ?? ''), 'utf8');
/** Whether two folders are the same, as Windows compares them (case, separators, a trailing slash). */
export const samePath = (a, b) => {
  const plain = (value) => resolve(String(value)).replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return process.platform === 'win32' ? plain(a).toLowerCase() === plain(b).toLowerCase() : plain(a) === plain(b);
};

/** The account folder Codex uses for a home ("" or undefined: the user's own). */
export function codexHome(home, env = process.env) {
  return home && home !== '' ? home : join(env.USERPROFILE ?? homedir(), '.codex');
}

/**
 * The session record of a thread in any of the given account folders:
 * {pool, home, file} or undefined. Looks at most `days` day folders per account,
 * newest first, and at archived sessions.
 */
export function findRollout(accounts, thread, { days = 400 } = {}) {
  if (!PLAIN_ID.test(thread ?? '')) {
    return undefined;
  }
  const suffix = `-${thread}.jsonl`;
  const sorted = (dir) => {
    try {
      return readdirSync(dir).sort().reverse();
    } catch {
      return [];
    }
  };
  for (const account of accounts) {
    const home = codexHome(account.home);
    let looked = 0;
    const root = join(home, 'sessions');
    for (const year of sorted(root)) {
      for (const month of sorted(join(root, year))) {
        for (const day of sorted(join(root, year, month))) {
          if (looked++ >= days) break;
          const name = sorted(join(root, year, month, day)).find((entry) => entry.endsWith(suffix));
          if (name !== undefined) {
            return { pool: account.pool, home: account.home, file: join(root, year, month, day, name) };
          }
        }
      }
    }
    const archived = sorted(join(home, 'archived_sessions')).find((entry) => entry.endsWith(suffix));
    if (archived !== undefined) {
      return { pool: account.pool, home: account.home, file: join(home, 'archived_sessions', archived) };
    }
  }
  return undefined;
}

/**
 * What a session record says, read line by line and kept small: the session's
 * meta, its settings, the requests of each round (Codex's own context left out,
 * one request repeated by a resume kept once) and the last report.
 */
export async function readRollout(file) {
  const found = { file, bytes: statSync(file).size, meta: {}, settings: {}, rounds: [], report: '' };
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    // Only the kinds of line wanted are parsed; the large ones (world state, tool output) are not.
    if (!/"(?:session_meta|turn_context|thread_settings_applied|message|task_complete)"/.test(line.slice(0, 400))) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = record.payload ?? {};
    if (record.type === 'session_meta' && found.meta.id === undefined) {
      found.meta = { id: payload.id, cwd: payload.cwd, model_provider: payload.model_provider, commit: payload.git?.commit_hash, branch: payload.git?.branch, source: payload.source, started_at: payload.timestamp ?? record.timestamp };
    } else if (record.type === 'turn_context') {
      found.settings = { ...found.settings, model: payload.model ?? found.settings.model, effort: payload.effort ?? found.settings.effort, approval: payload.approval_policy ?? found.settings.approval, sandbox: payload.sandbox_policy?.type ?? payload.sandbox_policy?.mode ?? found.settings.sandbox };
    } else if (record.type === 'event_msg' && payload.type === 'thread_settings_applied') {
      const said = payload.thread_settings ?? {};
      found.settings = { ...found.settings, model: said.model ?? found.settings.model, effort: said.reasoning_effort ?? found.settings.effort, approval: said.approval_policy ?? found.settings.approval, provider: said.model_provider_id ?? found.settings.provider };
    } else if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      const text = (payload.content ?? []).filter((part) => typeof part?.text === 'string' && !INJECTED.test(part.text)).map((part) => part.text).join('\n').trim();
      if (text !== '' && text !== found.rounds.at(-1)) {
        found.rounds.push(cut(text, found.rounds.length === 0 ? CARD_KEEP_BYTES : KEEP_BYTES));
      }
    } else if (record.type === 'event_msg' && payload.type === 'task_complete' && typeof payload.last_agent_message === 'string' && payload.last_agent_message !== '') {
      found.report = cut(payload.last_agent_message, MOVE_LIMITS.report * 2);
    }
  }
  return found;
}

/**
 * The provider an account folder's config.toml starts sessions with, and that
 * provider's address: {id, url, openai_auth}. Only config.toml is read, and
 * only these keys. A provider the file does not define is Codex's built-in one;
 * without a readable file the address is unknown.
 */
export function homeProvider(home, wanted) {
  let text;
  try {
    text = readFileSync(join(codexHome(home), 'config.toml'), 'utf8');
  } catch {
    return { id: wanted ?? 'unknown', url: 'unknown', openai_auth: false };
  }
  const top = text.split(/^\s*\[/m)[0];
  const [, chosen] = /^\s*model_provider\s*=\s*"([^"]+)"/m.exec(top) ?? [];
  const id = wanted ?? chosen ?? 'openai';
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const section = new RegExp(`^\\s*\\[model_providers\\.(?:"${escaped}"|${escaped})\\]\\s*$([\\s\\S]*?)(?=^\\s*\\[|$(?![\\s\\S]))`, 'm').exec(text)?.[1];
  if (section === undefined) {
    return id === 'openai' ? { id, url: 'builtin', openai_auth: true } : { id, url: 'unknown', openai_auth: false };
  }
  const [, given] = /^\s*base_url\s*=\s*"([^"]*)"/m.exec(section) ?? [];
  let url = 'unknown';
  try {
    const parsed = new URL(given);
    url = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    // Left unknown: no address to compare.
  }
  return { id, url, openai_auth: /^\s*requires_openai_auth\s*=\s*true/m.test(section) };
}

/**
 * Whether the session can go on as itself under the new account:
 * {mode: 'resume'|'handoff', reason}.
 */
export function moveMode(session, fromHome, toHome) {
  const made = session.meta?.model_provider ?? session.settings?.provider;
  const before = homeProvider(fromHome, made);
  const after = homeProvider(toHome);
  if (made === undefined) {
    return { mode: 'handoff', reason: 'its record does not say which provider it was made with' };
  }
  if (before.id === after.id && before.url === after.url && before.url !== 'unknown' && before.openai_auth === after.openai_auth) {
    return { mode: 'resume', reason: `both accounts use provider "${after.id}" (${after.url})` };
  }
  return {
    mode: 'handoff',
    reason: `the session was made with provider "${before.id}" (${before.url}) and the new account uses "${after.id}" (${after.url}); its history (that provider's encrypted reasoning, an account-scoped thread) cannot be continued there`,
  };
}

/** Commits made in the worktree since the session started, and how many files are changed: bounded. */
export function gitProgress(cwd, since, run = spawnSync) {
  const git = (args) => {
    try {
      const done = run('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 256 * 1024 });
      return done.status === 0 ? String(done.stdout ?? '') : undefined;
    } catch {
      return undefined;
    }
  };
  const ranged = since && /^[0-9a-f]{7,40}$/i.test(since) ? git(['log', '--oneline', '--no-decorate', `-n${MOVE_LIMITS.commits + 1}`, `${since}..HEAD`]) : undefined;
  const listed = ranged ?? git(['log', '--oneline', '--no-decorate', '-n10']);
  const commits = (listed ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  const status = git(['status', '--porcelain']);
  return {
    since: ranged === undefined ? undefined : since,
    commits: commits.slice(0, MOVE_LIMITS.commits),
    more: commits.length > MOVE_LIMITS.commits,
    changed: status === undefined ? undefined : status.split('\n').filter((line) => line.trim() !== '').length,
    readable: listed !== undefined,
  };
}

/** Absolute paths of review records named in the texts that exist: at most MOVE_LIMITS.reviewLogs. */
export function reviewLogsIn(texts, exists = existsSync) {
  const found = [];
  for (const text of texts) {
    for (const [path] of String(text ?? '').matchAll(/(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|*?]+?\.(?:md|txt|json)\b/g)) {
      const clean = path.replace(/[),.;:]+$/, '');
      if (/review|审查|复核/i.test(clean.split(/[\\/]/).slice(-2).join('/')) && !found.includes(clean) && exists(clean)) {
        found.push(clean);
      }
    }
  }
  return found.slice(0, MOVE_LIMITS.reviewLogs);
}

/** Whether the card is a review: a read-only sandbox, or the card says so at its head. */
export function inferKind(card, settings = {}) {
  if (settings.sandbox === 'read-only') {
    return 'review';
  }
  // The card's title: its first heading (a coordinator's header may come before it), else its first line;
  // without quoting or heading marks: "Independent review of ...", "TASK-02 review".
  const lines = String(card ?? '').split('\n').slice(0, 200).map((line) => line.replace(/^[\s>]+/, ''));
  const heading = lines.find((line) => /^#{1,3}\s/.test(line)) ?? lines.find((line) => line.trim() !== '') ?? '';
  const title = heading.replace(/^[\s#*_-]+/, '').trim();
  return /^(?:independent\s+)?(?:code\s+)?review(?:er)?\b|^\S{0,40}\s?(?:审查|复核|复审)(?!意见)/i.test(title) ? 'review' : 'author';
}

/**
 * The prompt of a handoff session, within MOVE_LIMITS.prompt bytes. `cardFile`
 * is where the whole card is kept when it had to be cut.
 */
export function handoffPrompt({ kind, thread, fromPool, toPool, cwd, card, earlier = [], current, progress, reviewLogs = [], report, cardFile, reason }) {
  const header = `[AGORA handoff] You continue a ${kind === 'review' ? 'review' : 'task'} in a NEW Codex session. The earlier session ${thread} ran under account "${fromPool}", which can no longer be used, and cannot be resumed under "${toPool}" (${reason}). Same worktree: ${cwd}.`;
  let work;
  if (kind === 'review') {
    work =
      reviewLogs.length > 0
        ? `Go on writing the existing review record${reviewLogs.length > 1 ? 's' : ''}: ${reviewLogs.join(', ')}. Read ${reviewLogs.length > 1 ? 'them' : 'it'} first; keep what is there, check what it still lists as open, add to it and finish it. Do not start a new record and do not change the code under review.`
        : 'No review record of the earlier session was found: check the card for its path, open any existing record there, and continue appending to it. Keep the code under review unchanged.';
  } else {
    const lines = (progress?.commits ?? []).map((line) => cut(line, 160));
    const head = progress?.since ? `Committed since the session started (${progress.since.slice(0, 12)}):` : 'Recent commits in the worktree:';
    work = [
      'Do not redo committed work. First run `git status` and `git log --oneline -10` in the worktree; treat uncommitted changes as a colleague\'s draft: keep what is right, fix what is not, rerun every test you report.',
      lines.length > 0 ? `${head}\n${lines.join('\n')}${progress.more ? '\n(more: see git log)' : ''}` : progress?.readable ? 'No commits since the session started.' : '',
      progress?.changed > 0 ? `Uncommitted: ${progress.changed} changed path(s).` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  const thisRound = `## This round\n${current ? (size(current) > MOVE_LIMITS.current ? `${cut(current, MOVE_LIMITS.current)}\n[cut]` : current) : 'Finish the card above.'}`;
  const end = 'End with the final report the card asks for.';
  // What must be there comes first; the card, the rounds since (newest first) and the last report share what is left.
  let room = MOVE_LIMITS.prompt - size([header, work, thisRound, end].join('\n\n')) - 16;
  const take = (text) => {
    room -= size(text) + 2;
    return text;
  };
  const cardLimit = Math.max(0, Math.min(MOVE_LIMITS.card, room - 200));
  const cardText = card === undefined ? '(not found in the record)' : size(card) > cardLimit ? `${cut(card, cardLimit)}\n[cut at ${cardLimit} bytes; the whole card: ${cardFile}]` : card;
  const cardPart = take(`## Original card\n${cardText}`);
  const rounds = [];
  const recent = earlier.slice(-MOVE_LIMITS.rounds);
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const text = recent[index];
    const entry = `### Round ${earlier.length - recent.length + index + 2}\n${size(text) > MOVE_LIMITS.round ? `${cut(text, MOVE_LIMITS.round)}\n[cut]` : text}`;
    if (size(entry) + 120 > room) break;
    rounds.unshift(take(entry));
  }
  const left = earlier.length - rounds.length;
  const roundsPart = rounds.length > 0 ? `## Requests of the rounds since (oldest first${left > 0 ? `; ${left} earlier round(s) left out` : ''})\n${rounds.join('\n\n')}` : earlier.length > 0 ? `(${earlier.length} earlier round(s) left out)` : '';
  room -= 100;
  const reportText = report ? `The earlier session's last report (cut):\n${cut(report, MOVE_LIMITS.report)}` : '';
  const reportPart = reportText !== '' && size(reportText) <= room ? reportText : '';
  return [header, work, reportPart, cardPart, roundsPart, thisRound, end].filter(Boolean).join('\n\n');
}

/** The flags that start a session like the earlier one: model, effort, sandbox and approvals. */
export function sessionFlags(settings = {}) {
  const flags = [];
  if (typeof settings.model === 'string' && /^[\w.:-]{1,80}$/.test(settings.model)) flags.push('-m', settings.model);
  if (typeof settings.effort === 'string' && /^[a-z]{1,20}$/.test(settings.effort)) flags.push('-c', `model_reasoning_effort=${settings.effort}`);
  if (['read-only', 'workspace-write', 'danger-full-access'].includes(settings.sandbox)) flags.push('-c', `sandbox_mode=${settings.sandbox}`);
  if (['never', 'on-request', 'on-failure', 'untrusted'].includes(settings.approval)) flags.push('-c', `approval_policy=${settings.approval}`);
  return flags;
}

// ---- the record of moves -------------------------------------------------------

const ledgerFile = (dataDir) => join(dataDir, 'codex-moves.json');

export function readMoves(dataDir) {
  let text;
  try {
    text = readFileSync(ledgerFile(dataDir), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { threads: {} };
    throw new MoveError('LEDGER_UNREADABLE', `the record of moves cannot be read: ${error.message}`);
  }
  const stored = JSON.parse(text);
  if (stored === null || typeof stored.threads !== 'object' || stored.threads === null || Array.isArray(stored.threads)) {
    throw new MoveError('LEDGER_UNREADABLE', 'the record of moves is not what it should be');
  }
  return stored;
}

/** Runs `work` holding `<file>.lock` (made with O_EXCL; one older than `staleMs` is taken over). */
function withLock(file, work, { tries = 100, staleMs = 30_000 } = {}) {
  const lock = `${file}.lock`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > staleMs) rmSync(lock, { force: true });
      } catch {
        // Gone meanwhile.
      }
      if (attempt >= tries) throw new MoveError('BUSY', `${lock} is held by another move`);
      spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},100)'], { windowsHide: true });
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
}

function writeMove(dataDir, thread, record) {
  mkdirSync(dataDir, { recursive: true });
  const file = ledgerFile(dataDir);
  withLock(file, () => {
    const moves = readMoves(dataDir);
    moves.threads[thread] = record;
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(moves, null, 2)}\n`);
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(temporary, file);
        break;
      } catch (error) {
        // A sync program may hold the file a moment (EPERM): try again.
        if (attempt >= 20) {
          rmSync(temporary, { force: true });
          throw error;
        }
        spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},200)'], { windowsHide: true });
      }
    }
    appendFileSync(join(dataDir, 'codex-moves.jsonl'), `${JSON.stringify({ thread, ...record })}\n`);
  });
}

/**
 * The thread a started move runs in: for a handoff, the thread.started event at
 * the head of its own output (stdout only, one JSON event per line).
 */
export function newThreadOf(record) {
  if (record?.new_thread) {
    return record.new_thread;
  }
  try {
    const handle = openSync(record.log, 'r');
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const read = readSync(handle, buffer, 0, buffer.length, 0);
      for (const line of buffer.subarray(0, read).toString('utf8').split('\n')) {
        try {
          const event = JSON.parse(line);
          if (event?.type === 'thread.started' && PLAIN_ID.test(event.thread_id ?? '')) return event.thread_id;
        } catch {
          // Not an event.
        }
      }
      return undefined;
    } finally {
      closeSync(handle);
    }
  } catch {
    return undefined;
  }
}

/**
 * Where a message for `thread` goes now: {thread, home, pool} of the session
 * that took it over; {pending: true} while the one that takes over has not said
 * its thread yet; undefined when it was not moved. Follows a chain of moves.
 */
export function followMove(dataDir, thread) {
  if (dataDir === undefined) return undefined;
  let threads;
  try {
    ({ threads } = readMoves(dataDir));
  } catch {
    return undefined;
  }
  let at = thread;
  let found;
  const seen = new Set();
  while (threads[at]?.status === 'moved_out' && !seen.has(at)) {
    seen.add(at);
    const next = newThreadOf(threads[at]);
    if (next === undefined) return { pending: true };
    found = { thread: next, home: threads[at].to_home ?? '', pool: threads[at].to_pool };
    at = next;
  }
  return found;
}

// ---- planning and starting ------------------------------------------------------

export class MoveError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Plans a move from what running_load says (`load`: its codex application) and
 * the session's record. Throws MoveError when it cannot be done.
 */
export async function planMove({ thread, load, processes = [], to, kind, task, reviewLogs, dataDir, fromHome, now = Date.now(), env = process.env, progressOf = gitProgress }) {
  if (!PLAIN_ID.test(thread ?? '')) {
    throw new MoveError('INVALID_ARGUMENT', 'give the thread (session) id the session printed, e.g. 01a29236-a19e-7aa3-a49c-38493dc62a4a');
  }
  const earlierMove = readMoves(dataDir).threads[thread];
  // A session resumed under another account goes on as itself there: it can be moved on from there.
  const resumedThere = earlierMove?.status === 'moved_out' && earlierMove.mode === 'resume';
  if (earlierMove?.status === 'moved_out' && !resumedThere) {
    const next = newThreadOf(earlierMove);
    throw new MoveError('ALREADY_MOVED', `this session was moved out at ${earlierMove.at} to account "${earlierMove.to_pool}"${next ? `; move thread ${next} instead` : '; its new session has not said its thread yet (see its log)'}`);
  }
  const pools = load?.pools ?? [];
  const accounts = [
    ...(fromHome ? [{ pool: 'given', home: fromHome }] : []),
    ...(resumedThere ? [{ pool: earlierMove.to_pool, home: earlierMove.to_home ?? '' }] : []),
    ...pools.map((pool) => ({ pool: pool.pool, home: pool.home ?? '' })),
  ];
  if (!accounts.some((account) => (account.home ?? '') === '')) {
    accounts.push({ pool: 'default', home: '' });
  }
  const source = findRollout(accounts, thread);
  if (source === undefined) {
    throw new MoveError('NOT_FOUND', `no record of session ${thread} under any codex account folder`);
  }
  if (now - statSync(source.file).mtimeMs < 60_000) {
    throw new MoveError('STILL_RUNNING', 'the session wrote to its record within the last minute: it still runs. Stop it first, or wait.');
  }
  const fromPool = pools.find((pool) => samePath(codexHome(pool.home ?? '', env), codexHome(source.home ?? '', env)));
  // Only where the operator's order says the next codex tasks go: start_under, or another account of start_order.
  const allowed = [load?.start_under, ...(load?.start_order ?? [])].filter(Boolean);
  const targetName = to ?? load?.start_under;
  if (!targetName) {
    throw new MoveError('NO_ACCOUNT', 'running_load names no account to start codex under now');
  }
  if (!allowed.includes(targetName)) {
    throw new MoveError('NOT_IN_ORDER', `running_load does not start codex tasks under "${targetName}" now; it names ${[...new Set(allowed)].join(', ') || 'none'}`);
  }
  const target = pools.find((pool) => pool.pool === targetName);
  if (target === undefined) {
    throw new MoveError('NO_ACCOUNT', `account "${targetName}" is not one of codex's accounts`);
  }
  if (samePath(codexHome(target.home ?? '', env), codexHome(source.home ?? '', env)) || (target.account_key && target.account_key === fromPool?.account_key)) {
    throw new MoveError('SAME_ACCOUNT', `the session is under that account already ("${target.pool}")`);
  }
  if (!(target.room > 0) || target.out_of_balance) {
    throw new MoveError('NO_ROOM', `account "${target.pool}" takes no task now (room ${target.room ?? 0}${target.out_of_balance ? ', out of balance' : ''}); running_load says which one does`);
  }
  if (target.home && !existsSync(target.home)) {
    throw new MoveError('NO_ACCOUNT', `the folder of account "${target.pool}" does not exist`);
  }
  const session = await readRollout(source.file);
  const cwd = session.meta.cwd;
  if (!cwd || !existsSync(cwd)) {
    throw new MoveError('NO_WORKTREE', `the session's worktree ${cwd ?? '(unknown)'} does not exist any more`);
  }
  // A Codex process of the old account still at work in that worktree: the session may still run.
  const sourcePool = fromPool?.pool ?? source.pool;
  if (processes.some((process) => process.app === 'codex' && typeof process.cwd === 'string' && samePath(process.cwd, cwd) && (process.pool ?? 'default') === sourcePool)) {
    throw new MoveError('STILL_RUNNING', `a codex process of account "${sourcePool}" still runs in ${cwd}: stop it first`);
  }
  const { mode, reason } = moveMode(session, source.home, target.home);
  const [card, ...later] = session.rounds;
  const given = typeof task === 'string' && task.trim() !== '' ? task.trim() : undefined;
  const current = given ?? (later.length > 0 ? later.at(-1) : undefined);
  const earlier = given ? later : later.slice(0, -1);
  const sort = kind ?? inferKind(card, session.settings);
  // One name per attempt: a retry never reads an earlier attempt's output.
  const stamp = `${new Date(now).toISOString().replace(/[-:.]/g, '')}-${process.pid}-${Math.random().toString(16).slice(2, 6)}`;
  const folder = join(dataDir, 'codex-moves');
  const base = join(folder, `${thread}-${stamp}`);
  const plan = {
    thread,
    mode,
    reason,
    kind: sort,
    cwd,
    from: { pool: fromPool?.pool ?? source.pool, home: source.home ?? '', file: source.file, provider: session.meta.model_provider },
    to: { pool: target.pool, home: target.home ?? '' },
    settings: session.settings,
    rounds: session.rounds.length,
    log: `${base}.log`,
    prompt_file: `${base}.prompt.md`,
  };
  if (mode === 'resume') {
    plan.prompt = cut(
      `[AGORA] This session was moved from account "${plan.from.pool}" to "${plan.to.pool}" because "${plan.from.pool}" can no longer be used. Nothing is wrong with your work. Continue where you stopped: run \`git status\` and \`git log --oneline -10\` first and do not redo committed work.\n\n${current && given ? `This round:\n${cut(current, MOVE_LIMITS.current)}` : 'Finish the round you were in, and end with the report your card asks for.'}`,
      MOVE_LIMITS.prompt,
    );
  } else {
    // Records named by the caller are the ones; otherwise those the card and the rounds name that exist.
    const logs = sort !== 'review' ? [] : reviewLogs?.length > 0 ? reviewLogs.slice(0, MOVE_LIMITS.reviewLogs) : reviewLogsIn([card, ...later, session.report]);
    plan.review_logs = logs;
    plan.card_file = size(card) > MOVE_LIMITS.card ? `${base}.card.md` : undefined;
    plan.card = card;
    plan.prompt = handoffPrompt({
      kind: sort,
      thread,
      fromPool: plan.from.pool,
      toPool: plan.to.pool,
      cwd,
      card,
      earlier,
      current,
      progress: sort === 'review' ? undefined : progressOf(cwd, session.meta.commit),
      reviewLogs: logs,
      report: session.report,
      cardFile: plan.card_file,
      reason,
    });
  }
  plan.prompt_bytes = size(plan.prompt);
  return plan;
}

/** The command that runs Codex: ACM_CODEX_ENTRY (a .js run with node, or a program), else the npm install. */
export function codexCommand(env = process.env) {
  const entry = env.ACM_CODEX_ENTRY && env.ACM_CODEX_ENTRY !== '' ? env.ACM_CODEX_ENTRY : join(env.APPDATA ?? '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  return /\.[cm]?js$/i.test(entry) ? { file: process.execPath, prefix: [entry] } : { file: entry, prefix: [] };
}

/**
 * Starts the planned move, detached: copies the record for a resume, writes the
 * prompt, starts Codex under the new account with the prompt on its input, and
 * records the move. Resolves to the record once Codex said which thread it
 * runs in, ended, or `waitMs` passed.
 */
export async function startMove(plan, { dataDir, env = process.env, spawnImpl = spawn, waitMs = 30_000, settleMs = 8_000, extraEnv = {} }) {
  mkdirSync(dirname(plan.prompt_file), { recursive: true });
  // One start per session at a time, across processes.
  const lock = join(dirname(plan.prompt_file), `${plan.thread}.starting`);
  try {
    closeSync(openSync(lock, 'wx'));
  } catch (error) {
    let age = Infinity;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {
      // Gone meanwhile.
    }
    if (error.code !== 'EEXIST' || age < 10 * 60_000) {
      throw new MoveError('MOVE_IN_PROGRESS', `another move of this session is starting (${lock})`);
    }
    writeFileSync(lock, '');
  }
  try {
    return await startLocked(plan, { dataDir, env, spawnImpl, waitMs, settleMs, extraEnv });
  } finally {
    rmSync(lock, { force: true });
  }
}

async function startLocked(plan, { dataDir, env, spawnImpl, waitMs, settleMs, extraEnv }) {
  if (readMoves(dataDir).threads[plan.thread]?.status === 'moved_out' && readMoves(dataDir).threads[plan.thread].mode !== 'resume') {
    throw new MoveError('ALREADY_MOVED', 'this session was moved meanwhile');
  }
  if (plan.card_file) {
    writeFileSync(plan.card_file, plan.card ?? '');
  }
  writeFileSync(plan.prompt_file, plan.prompt);
  const command = codexCommand(env);
  const flags = sessionFlags(plan.settings);
  let args;
  if (plan.mode === 'resume') {
    const relativePath = relative(codexHome(plan.from.home, env), plan.from.file);
    const target = join(codexHome(plan.to.home, env), relativePath);
    if (isAbsolute(relativePath) || relativePath.startsWith('..')) {
      throw new MoveError('NOT_FOUND', 'the session record is not inside its account folder');
    }
    mkdirSync(dirname(target), { recursive: true });
    // A copy left there by an earlier move is replaced by the newer record.
    if (!existsSync(target) || statSync(target).mtimeMs < statSync(plan.from.file).mtimeMs) {
      copyFileSync(plan.from.file, target);
    }
    args = [...command.prefix, 'exec', 'resume', '--skip-git-repo-check', '--json', ...flags, plan.thread, '-'];
  } else {
    args = [...command.prefix, 'exec', '--skip-git-repo-check', '--json', ...flags, '-C', plan.cwd, '-'];
  }
  const childEnv = { ...env, ...extraEnv };
  if (plan.to.home) {
    childEnv.CODEX_HOME = plan.to.home;
  } else {
    delete childEnv.CODEX_HOME;
  }
  const input = openSync(plan.prompt_file, 'r');
  // Its events (stdout) apart from what it says on stderr, so only a real event can name the thread.
  const output = openSync(plan.log, 'wx');
  const errors = openSync(`${plan.log}.err`, 'wx');
  let child;
  try {
    child = spawnImpl(command.file, args, { cwd: plan.cwd, env: childEnv, detached: true, windowsHide: true, stdio: [input, output, errors] });
  } finally {
    closeSync(input);
    closeSync(output);
    closeSync(errors);
  }
  const record = {
    status: 'moved_out',
    mode: plan.mode,
    kind: plan.kind,
    reason: plan.reason,
    at: new Date().toISOString(),
    from_pool: plan.from.pool,
    from_home: plan.from.home,
    to_pool: plan.to.pool,
    to_home: plan.to.home,
    cwd: plan.cwd,
    prompt_file: plan.prompt_file,
    prompt_bytes: plan.prompt_bytes,
    log: plan.log,
    pid: child.pid,
    review_logs: plan.review_logs,
    new_thread: plan.mode === 'resume' ? plan.thread : undefined,
  };
  const ended = new Promise((done) => {
    child.once?.('exit', (code) => done({ code }));
    child.once?.('error', (error) => done({ code: null, error: error.message }));
  });
  child.unref?.();
  const deadline = Date.now() + waitMs;
  const said = () => newThreadOf({ log: plan.log });
  let exit;
  while (Date.now() < deadline) {
    exit = await Promise.race([ended, new Promise((done) => setTimeout(() => done(undefined), 500))]);
    if (exit !== undefined || said() !== undefined) {
      break;
    }
  }
  // A turn that fails at once (a refused resume, an account that answers 429) ends within seconds of starting.
  if (exit === undefined) {
    exit = await Promise.race([ended, new Promise((done) => setTimeout(() => done(undefined), settleMs))]);
  }
  const seen = said();
  // A resume goes on in the same thread; a handoff runs in the one Codex said.
  if (seen !== undefined && plan.mode !== 'resume') {
    record.new_thread = seen;
  }
  if (plan.mode === 'resume' && seen !== undefined && seen !== plan.thread) {
    exit ??= { code: 1, error: `codex resumed unexpected thread ${seen} (expected ${plan.thread})` };
  }
  if (exit !== undefined && exit.code !== 0) {
    // It did not take over: the session stays where it was, and can be moved again.
    record.status = 'failed';
    record.detail = exit.error ?? `codex ended with exit code ${exit.code}: ${tailOf(`${plan.log}.err`) || tailOf(plan.log)}`;
  }
  writeMove(dataDir, plan.thread, record);
  return { thread: plan.thread, ...record };
}

function tailOf(file) {
  try {
    const text = readFileSync(file, 'utf8');
    return text.slice(-400).replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}
