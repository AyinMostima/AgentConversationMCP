// What a folder on this computer holds, and taking it away. Two rules run through all of it:
//
//   - A junction or a symbolic link is never entered. It is counted as a link, and taken away as
//     one; what it points at is somebody else's.
//   - Names come from the disk itself and paths are given in the long form (\\?\D:\...), so that a
//     path of 300 letters, a file named NUL and a name that ends in a dot are like any other.
import { createHash } from 'node:crypto';
import { createReadStream, promises as fs, realpath as realpathOf } from 'node:fs';
import { join, toNamespacedPath } from 'node:path';
import { promisify } from 'node:util';
import { CACHE_NAMES } from './place-policy.mjs';

/** A key or a path as the disk is asked: backslashes, long form. */
export const long = (path) => toNamespacedPath(path.replaceAll('/', '\\').replace(/^([a-z]):$/i, '$1:\\'));
const realpath = promisify(realpathOf.native);
const gone = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** What is there: 'dir' | 'file' | 'link' | undefined. */
export async function kindOf(path) {
  try {
    const seen = await fs.lstat(long(path));
    return seen.isSymbolicLink() ? 'link' : seen.isDirectory() ? 'dir' : 'file';
  } catch (error) {
    if (gone(error)) return undefined;
    throw error;
  }
}

/** Which thing on the disk this is, whatever its name: the volume and the number of the file. Undefined when nothing is there. */
export async function identity(path, { follow = false } = {}) {
  try {
    const seen = await (follow ? fs.stat : fs.lstat)(long(path), { bigint: true });
    return `${seen.dev}-${seen.ino}`;
  } catch (error) {
    if (gone(error)) return undefined;
    throw error;
  }
}

/** Where a path really lies: the links above it resolved, itself not (a link is a thing of its own). Undefined when it is not there. */
export async function realPlace(path) {
  const at = path.replaceAll('/', '\\').replace(/\\+$/, '');
  const cut = at.lastIndexOf('\\');
  try { return `${(await realpath(at.slice(0, cut).replace(/^([a-z]):$/i, '$1:\\'))).replace(/\\+$/, '')}\\${at.slice(cut + 1)}`; } catch (error) {
    if (gone(error)) return undefined;
    throw error;
  }
}

/** Names of files that say a program is at work: whatever their size, also none. */
const DEPENDENCIES = /^(uv|poetry|cargo|yarn|gemfile|composer|pdm|pixi|flake|pipfile|bun|deno|mix|podfile|packages|conda|environment|requirements)[\w.-]*\.lock$/i;
export const isLock = (name) => !DEPENDENCIES.test(name) && /(^|[._-])(lock|lck|pid)$|^~\$|^\.~lock|^lock([._-]|$)|\.lock\./i.test(name);

/**
 * Everything below `root`, without entering a link: {files, bytes, newest, links, dirs, locks,
 * repos, hard, fingerprint, entries?}. `newest` is the latest write, in milliseconds. `bytes`
 * counts a file with other names elsewhere (a hard link) in `hard` and not as room that would
 * come free. `skip(relative)` leaves a part out. `list(entry)` is told each file.
 * Throws when something cannot be read: what was not seen is not known to be empty.
 */
export async function inventory(root, { skip = () => false, list, most = Infinity, signal } = {}) {
  const total = { files: 0, bytes: 0, newest: 0, links: [], dirs: 0, locks: [], repos: [], hard: { files: 0, bytes: 0 }, cut: false };
  const print = createHash('sha256');
  const names = new Map();
  const walk = async (path, relative) => {
    if (signal?.aborted) throw new Error('stopped');
    const entries = (await fs.readdir(path, { withFileTypes: true })).sort((left, right) => (left.name < right.name ? -1 : 1));
    for (let at = 0; at < entries.length; at += 64) {
      const some = entries.slice(at, at + 64);
      const seen = await Promise.all(some.map((entry) => (entry.isDirectory() ? null : fs.lstat(join(path, entry.name), { bigint: false }))));
      for (const [index, entry] of some.entries()) {
        const at2 = relative === '' ? entry.name : `${relative}/${entry.name}`;
        if (skip(at2)) continue;
        if (entry.isSymbolicLink() || seen[index]?.isSymbolicLink()) {
          total.links.push(at2);
          print.update(`L ${at2}\n`);
          continue;
        }
        if (entry.name.toLowerCase() === '.git') total.repos.push(relative === '' ? '.' : relative);
        if (entry.isDirectory()) {
          total.dirs += 1;
          if (isLock(entry.name)) total.locks.push(at2);
          print.update(`D ${at2}\n`);
          await walk(join(path, entry.name), at2);
          continue;
        }
        const file = seen[index];
        const time = Math.round(file.mtimeMs);
        total.files += 1;
        if (total.files > most) { total.cut = true; return; }
        if (isLock(entry.name)) total.locks.push(at2);
        if (file.nlink > 1) {
          total.hard.files += 1;
          const held = names.get(file.ino);
          names.set(file.ino, (held ?? 0) + 1);
          total.hard.bytes += held === undefined ? file.size : 0;
        } else {
          total.bytes += file.size;
        }
        total.newest = Math.max(total.newest, time);
        print.update(`F ${at2} ${file.size} ${time}\n`);
        list?.({ path: at2, bytes: file.size, modified: time, links: file.nlink });
      }
      if (total.cut) return;
    }
  };
  const kind = await kindOf(root);
  if (kind === undefined) return { ...total, missing: true, fingerprint: '' };
  if (kind === 'link') return { ...total, link: true, links: ['.'], fingerprint: 'link' };
  if (kind === 'file') {
    const file = await fs.lstat(long(root));
    print.update(`F . ${file.size} ${Math.round(file.mtimeMs)}\n`);
    list?.({ path: '', bytes: file.size, modified: Math.round(file.mtimeMs), links: file.nlink });
    return { ...total, files: 1, bytes: file.nlink > 1 ? 0 : file.size, hard: file.nlink > 1 ? { files: 1, bytes: file.size } : total.hard, newest: Math.round(file.mtimeMs), file: true, fingerprint: print.digest('hex') };
  }
  await walk(long(root), '');
  return { ...total, fingerprint: print.digest('hex') };
}

/** The size alone, for the rounds: gives up after `ms`. {files, bytes, cut?}. */
export async function measure(root, ms = 4000) {
  const end = Date.now() + ms;
  const total = { files: 0, bytes: 0 };
  const walk = async (path) => {
    for (const entry of await fs.readdir(path, { withFileTypes: true })) {
      if (Date.now() > end) { total.cut = true; return; }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { await walk(join(path, entry.name)).catch(() => { total.cut = true; }); continue; }
      const seen = await fs.lstat(join(path, entry.name)).catch(() => undefined);
      if (seen !== undefined && !seen.isSymbolicLink()) { total.files += 1; total.bytes += seen.size; }
    }
  };
  await walk(long(root)).catch((error) => { if (!gone(error)) total.cut = true; });
  return total;
}

/** The check value of a file, read from the disk. */
export function sumOf(path, method = 'sha256') {
  return new Promise((done, failed) => {
    const sum = createHash(method);
    createReadStream(long(path)).on('error', failed).on('data', (part) => sum.update(part)).on('end', () => done(sum.digest('hex')));
  });
}

/**
 * Takes one file or link away. Read-only is lifted first, and put back when the file stays.
 * True when it is gone, also when it was gone before.
 */
async function dropFile(path) {
  for (let attempt = 0; ; attempt += 1) {
    try { await fs.unlink(path); return true; } catch (error) {
      if (gone(error)) return true;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      const seen = await fs.lstat(path).catch(() => undefined);
      if (seen === undefined) return true;
      // Another name of the same file keeps the mark it had.
      if (attempt === 0 && !seen.isSymbolicLink() && (seen.mode & 0o200) === 0 && seen.nlink === 1) { await fs.chmod(path, 0o666).catch(() => undefined); continue; }
      if (attempt === 0 && !seen.isSymbolicLink() && seen.nlink > 1 && (seen.mode & 0o200) === 0) {
        await fs.chmod(path, 0o666);
        try { await fs.unlink(path); return true; } finally { await fs.chmod(path, seen.mode).catch(() => undefined); }
      }
      if (attempt >= 4) throw error;
      // A virus scanner or a folder in step with a cloud holds files for a moment.
      await pause(150 * (attempt + 1));
    }
  }
}

/**
 * Takes `root` away with everything in it, the deepest first, entering no link. Can be called
 * again after it was broken off. `progress({files})` is told now and then. What cannot be
 * removed stays and is named: {files, left: [{path, error}]}.
 */
export async function removeTree(root, { progress, signal } = {}) {
  const done = { files: 0, left: [] };
  const drop = async (path) => {
    try { await dropFile(path); done.files += 1; if (done.files % 500 === 0) progress?.({ files: done.files }); } catch (error) { done.left.push({ path, error: error.code ?? error.message }); }
  };
  const walk = async (path) => {
    if (signal?.aborted) throw new Error('stopped');
    // Looked at again just before it is entered: it may have become a link since.
    const now = await fs.lstat(path).catch((error) => { if (gone(error)) return undefined; throw error; });
    if (now === undefined) return;
    if (now.isSymbolicLink() || !now.isDirectory()) { await drop(path); return; }
    const entries = await fs.readdir(path, { withFileTypes: true }).catch((error) => { if (gone(error)) return []; done.left.push({ path, error: error.code }); return undefined; });
    if (entries === undefined) return;
    const files = entries.filter((entry) => entry.isSymbolicLink() || !entry.isDirectory());
    for (let at = 0; at < files.length; at += 32) {
      if (signal?.aborted) throw new Error('stopped');
      await Promise.all(files.slice(at, at + 32).map((entry) => drop(join(path, entry.name))));
    }
    for (const entry of entries) if (!entry.isSymbolicLink() && entry.isDirectory()) await walk(join(path, entry.name));
    for (let attempt = 0; ; attempt += 1) {
      try { await fs.rmdir(path); break; } catch (error) {
        if (gone(error)) break;
        if (error.code === 'ENOTEMPTY' && done.left.length > 0) break;
        if (attempt === 0 && ['EPERM', 'EACCES'].includes(error.code)) await fs.chmod(path, 0o777).catch(() => undefined);
        if (attempt >= 5) { done.left.push({ path, error: error.code }); break; }
        await pause(100 * (attempt + 1));
      }
    }
  };
  await walk(long(root));
  return done;
}

/** What is to stay, as paths below the folder are compared. */
export const keptOf = (keep = []) => keep.map((each) => each.replaceAll('\\', '/').replace(/^\.\/|\/+$/g, '').toLowerCase()).filter((each) => each !== '');

/** The parts of `root` that go when `keep` (relative paths) stays: the largest ones that hold none of it. */
export async function partsWithout(root, keep) {
  const kept = keptOf(keep);
  if (kept.length === 0) return [''];
  const parts = [];
  const walk = async (relative) => {
    for (const entry of await fs.readdir(long(relative === '' ? root : `${root}/${relative}`), { withFileTypes: true })) {
      const at = relative === '' ? entry.name : `${relative}/${entry.name}`;
      const low = at.toLowerCase();
      if (kept.includes(low)) continue;
      if (kept.some((each) => each.startsWith(`${low}/`)) && entry.isDirectory() && !entry.isSymbolicLink()) await walk(at);
      else parts.push(at);
    }
  };
  await walk('');
  return parts;
}

/** Folders tools made and make again, below `root`, by their own names: not by a prefix, since a repository has folders named pytest_... of its own. */
export async function cachesIn(root) {
  const found = [];
  const walk = async (relative, depth) => {
    if (depth > 24) return;
    for (const entry of await fs.readdir(long(relative === '' ? root : `${root}/${relative}`), { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const at = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (CACHE_NAMES.includes(entry.name.toLowerCase())) found.push(at);
      else if (entry.name !== '.git' && entry.name !== 'node_modules') await walk(at, depth + 1);
    }
  };
  await walk('', 0);
  return found;
}
