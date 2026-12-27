// Clears away instances of Cockpit Tools that another one has replaced: Codex folders whose
// sign-in ran out (or is an outdated copy) while the same account has a folder with the current
// one. Asked for by the operator alone, one press at the console; nothing here runs by itself.
//
// An instance is a folder of its own (CODEX_HOME): settings, databases, the records of its
// sessions, and links to folders all instances share (skills, rules in ~/.codex). So:
//   - a folder is taken only from Cockpit's own place for instances, and only while nothing runs there;
//   - the session records can be moved to the folder that replaces it, where Codex resumes them;
//   - it is renamed before anything is deleted, which Windows refuses while a file in it is open;
//   - links are removed as links: what they point to is never entered;
//   - Cockpit's register loses the entry, under the register's own check of revisions, so that
//     Cockpit, running or not, neither shows it any more nor writes it back.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { appendFile, lstat, mkdir, readdir, readFile, rename, rmdir, unlink, chmod, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const SESSIONS = ['sessions', 'archived_sessions'];
// Out of use while its sessions are moved: put back should the service end then. Only what carries
// the second name, given once all is moved and the register is done, is ever deleted.
const ASIDE = '.agora-aside-';
const REMOVING = '.agora-removing-';
const REGISTRY = 'codex_instances.json';

export class CleanError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * The folders another one has replaced: [{pool, home, account, key, into: {pool, home}}]. `accounts`
 * is what the Cockpit link tells of the folders. A folder is only listed when the same account has one
 * that a task can be started under now.
 */
export function replacedInstances(accounts) {
  const usable = (entry) => entry.app === 'codex' && entry.key && !entry.signed_out && entry.sign_in_until === undefined && !entry.no_tools;
  return accounts
    .filter((entry) => entry.app === 'codex' && entry.key && (entry.signed_out === true || entry.sign_in_until !== undefined))
    .flatMap((entry) => {
      const into = accounts.find((other) => other.key === entry.key && usable(other));
      return into === undefined ? [] : [{ pool: entry.pool, home: entry.home, account: entry.account, key: entry.key, signed_out: entry.signed_out === true, into: { pool: into.pool, home: into.home } }];
    });
}

/** Whether a name in a folder is a link, or something else that is no ordinary file or folder (a socket): lstat fails on some. */
async function isPlain(path) {
  try {
    const seen = await lstat(path);
    return seen.isDirectory() ? 'folder' : seen.isFile() ? 'file' : 'other';
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    return 'other';
  }
}

/** Bytes and files below a folder, without following links; `only` limits it to names that match. */
async function measure(folder, only = () => true) {
  const sum = { bytes: 0, files: 0 };
  const names = await readdir(folder).catch(() => []);
  for (const name of names) {
    const path = join(folder, name);
    const kind = await isPlain(path);
    if (kind === 'folder') {
      const inner = await measure(path, only);
      sum.bytes += inner.bytes;
      sum.files += inner.files;
    } else if (kind === 'file' && only(name)) {
      sum.bytes += (await stat(path).catch(() => ({ size: 0 }))).size;
      sum.files += 1;
    }
  }
  return sum;
}

/** Deletes a folder with all that is in it. A link in it is removed, never what it points to. */
export async function removeTree(folder) {
  for (const name of await readdir(folder)) {
    const path = join(folder, name);
    if (await isPlain(path) === 'folder') {
      await removeTree(path);
      continue;
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        await unlink(path);
        break;
      } catch (error) {
        if (error.code === 'ENOENT') break;
        if (attempt >= 5) throw error;
        // Write-protected (git objects), or held for a moment by a sync or a virus scanner.
        await chmod(path, 0o666).catch(() => undefined);
        await new Promise((done) => setTimeout(done, 200 * (attempt + 1)));
      }
    }
  }
  await rmdir(folder);
}

/** Renames a folder. Something that only reads a file in it for a moment (AGORA's own look at the databases, a sync) is waited for. */
async function setAside(from, to, waitMs) {
  for (const until = Date.now() + waitMs; ; ) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || Date.now() >= until) throw error;
      await new Promise((done) => setTimeout(done, 250));
    }
  }
}

/** Moves the session records to the same place under another folder. What is there already and as long stays. */
export async function moveSessions(from, to) {
  const moved = { files: 0, kept: 0 };
  const walk = async (place) => {
    for (const name of await readdir(join(from, place)).catch(() => [])) {
      const path = join(place, name);
      const kind = await isPlain(join(from, path));
      if (kind === 'folder') {
        await walk(path);
        continue;
      }
      if (kind !== 'file' || !/\.jsonl(\.\w+)?$/.test(name)) continue;
      const target = join(to, path);
      await mkdir(dirname(target), { recursive: true });
      const there = await stat(target).catch(() => undefined);
      if (there !== undefined) {
        // The same session went on there (codex-move copies it): the longer record is the whole one.
        if (there.size >= (await stat(join(from, path))).size) {
          moved.kept += 1;
          continue;
        }
        await rename(target, `${target}.before-${Date.now()}`);
      }
      await rename(join(from, path), target);
      moved.files += 1;
    }
  };
  for (const place of SESSIONS) await walk(place);
  // The names of the sessions, one line each; the later line of a session counts.
  const names = await readFile(join(from, 'session_index.jsonl'), 'utf8').catch(() => '');
  if (names.trim() !== '') await appendFile(join(to, 'session_index.jsonl'), `${names.trimEnd()}\n`).catch(() => undefined);
  return moved;
}

/** Takes one instance out of Cockpit's register. False when it is not in there. */
export async function unregister(dataDir, home) {
  const file = join(dataDir, 'instance_registry.sqlite');
  if (!existsSync(file)) throw new CleanError('NO_REGISTER', 'the register of Cockpit Tools was not found', 503);
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(file);
  try {
    database.exec('PRAGMA busy_timeout = 3000');
    if (database.prepare('PRAGMA user_version').get().user_version !== 1) throw new CleanError('REGISTER_UNKNOWN', 'this version of Cockpit Tools keeps its register in another way: delete the instance there', 501);
    database.exec('BEGIN IMMEDIATE');
    try {
      const row = database.prepare('SELECT active, state FROM instance_registry WHERE registry = ?').get(REGISTRY);
      const state = row === undefined ? undefined : JSON.parse(row.state);
      if (state?.active !== true || !Number.isSafeInteger(state.revision)) throw new CleanError('REGISTER_UNKNOWN', 'the register of Cockpit Tools is being rebuilt: try again later', 409);
      const entry = database.prepare('SELECT position, user_data_dir FROM instance_profiles WHERE registry = ?').all(REGISTRY).find((one) => sameFolder(one.user_data_dir, home));
      if (entry === undefined) {
        database.exec('ROLLBACK');
        return false;
      }
      database.prepare('DELETE FROM instance_profiles WHERE registry = ? AND position = ?').run(REGISTRY, entry.position);
      // Cockpit refuses to save over a list that is newer than the one it read.
      database.prepare('UPDATE instance_registry SET state = ? WHERE registry = ?').run(JSON.stringify({ ...state, revision: state.revision + 1 }), REGISTRY);
      database.exec('COMMIT');
      return true;
    } catch (error) {
      if (database.isTransaction) database.exec('ROLLBACK');
      throw error;
    }
  } finally {
    database.close();
  }
}

const plain = (path) => resolve(String(path)).replace(/[\\/]+$/, '');
const sameFolder = (a, b) => (process.platform === 'win32' ? plain(a).toLowerCase() === plain(b).toLowerCase() : plain(a) === plain(b));

/** Where Cockpit keeps what the desktop program of an instance writes, named by the folder's path. */
function appDataOf(dataDir, home) {
  let real = home;
  try {
    real = realpathSync.native(home);
  } catch { /* as it is written */ }
  // As Rust writes a resolved path on Windows.
  const named = process.platform === 'win32' && !real.startsWith('\\\\?\\') ? `\\\\?\\${real}` : real;
  return join(dataDir, 'instances', 'codex-app-data', createHash('md5').update(named.replaceAll('/', '\\').toLowerCase()).digest('hex'));
}

/**
 * `accounts()` is what the Cockpit link told last; `running()` resolves to the folders (pool names)
 * under which something of Codex runs now; `inherit(old, into)` hands on what the operator set for it.
 */
export function instanceCleaner({ dataDir, accounts, running, inherit = async () => undefined, backups, say = () => undefined, patienceMs = 12_000 }) {
  const root = () => join(dataDir(), 'instances', 'codex');
  const removing = new Map();
  let turn = Promise.resolve();
  const own = (home) => sameFolder(dirname(home), root()) && !basename(home).startsWith('.agora-');
  function erase(path) {
    if (removing.has(path)) return;
    removing.set(path, removeTree(path).then(() => say(`[OK] old instance deleted: ${basename(path)}`), (error) => say(`[WARN] an old instance is not deleted whole (${basename(path)}): ${error.message}; tried again at the next start`)).finally(() => removing.delete(path)));
  }
  async function clean(pools, { keepSessions }) {
    const list = replacedInstances(accounts()).filter((entry) => own(entry.home));
    const busy = await running();
    const done = [];
    for (const pool of pools) {
      const entry = list.find((one) => one.pool === pool);
      try {
        if (entry === undefined) throw new CleanError('NOT_REPLACED', 'it is not an old instance with a usable one beside it (any more)');
        if (busy.has(pool)) throw new CleanError('IN_USE', 'something still runs in it');
        if (!existsSync(entry.home)) {
          await unregister(dataDir(), entry.home);
          done.push({ pool, ok: true, sessions: 0 });
          continue;
        }
        const appData = appDataOf(dataDir(), entry.home);
        if (backups !== undefined) {
          mkdirSync(backups, { recursive: true });
          copyFileSync(join(dataDir(), 'instance_registry.sqlite'), join(backups, `cockpit-instances-${new Date().toISOString().replace(/\W/g, '')}.sqlite`));
        }
        const away = join(root(), `${ASIDE}${pool}`);
        try {
          await setAside(entry.home, away, patienceMs);
        } catch (error) {
          throw new CleanError('IN_USE', `a file in it is still open (${error.code}): close what uses this instance`);
        }
        let moved = { files: 0 };
        try {
          if (keepSessions) moved = await moveSessions(away, entry.into.home);
          await unregister(dataDir(), entry.home);
        } catch (error) {
          // As it was: what was moved already is safe in the folder that replaces it.
          await setAside(away, entry.home, patienceMs).catch(() => undefined);
          throw error;
        }
        const doomed = join(root(), `${REMOVING}${pool}-${Date.now()}`);
        await setAside(away, doomed, patienceMs);
        await inherit(entry).catch(() => undefined);
        erase(doomed);
        if (existsSync(appData)) {
          const gone = join(dirname(appData), `${REMOVING}${pool}-${Date.now()}`);
          await setAside(appData, gone, patienceMs).then(() => erase(gone), () => say(`[WARN] the desktop data of ${pool} is in use and stays: ${appData}`));
        }
        say(`[OK] old instance ${pool} cleared by the operator; ${keepSessions ? `${moved.files} session records moved to ${entry.into.pool}` : 'its session records are deleted with it'}`);
        done.push({ pool, ok: true, sessions: moved.files, into: entry.into.pool });
      } catch (error) {
        done.push({ pool, ok: false, code: error.code ?? 'FAILED', error: String(error.message).slice(0, 200) });
      }
    }
    return { done };
  }
  return {
    /** The old instances with what they hold, for the operator to decide by. */
    async list() {
      const busy = await running();
      return Promise.all(replacedInstances(accounts()).filter((entry) => own(entry.home) && existsSync(entry.home)).map(async (entry) => {
        const [all, records] = await Promise.all([measure(entry.home), Promise.all(SESSIONS.map((place) => measure(join(entry.home, place), (name) => /\.jsonl(\.\w+)?$/.test(name))))]);
        return {
          pool: entry.pool, account: entry.account ?? null, home: entry.home, signed_out: entry.signed_out, into: entry.into.pool, in_use: busy.has(entry.pool),
          bytes: all.bytes, session_bytes: records[0].bytes + records[1].bytes, sessions: records[0].files + records[1].files,
        };
      }));
    },
    /** Clears the named ones, one after the other; the files go in the background once the folder is out of use. */
    clean(pools, options) {
      const run = turn.then(() => clean(pools, options));
      turn = run.catch(() => undefined);
      return run;
    },
    /** Goes on with what an earlier run of the service did not finish deleting. */
    async resume() {
      if (dataDir() === undefined) return;
      for (const name of await readdir(root()).catch(() => [])) {
        if (name.startsWith(ASIDE) && !existsSync(join(root(), name.slice(ASIDE.length)))) await rename(join(root(), name), join(root(), name.slice(ASIDE.length))).catch(() => undefined);
      }
      for (const place of [root(), join(dataDir(), 'instances', 'codex-app-data')]) {
        for (const name of await readdir(place).catch(() => [])) if (name.startsWith(REMOVING)) erase(join(place, name));
      }
    },
    /** For whoever waits for the files to be gone. */
    settled: () => Promise.all([...removing.values()]),
  };
}
