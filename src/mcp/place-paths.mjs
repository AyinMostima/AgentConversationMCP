// How a path is named in the register of places and compared by its rules. One folder has one
// key however it was written: F:\Work\A, /f/work/a, /mnt/f/work/a/ and \\?\F:\work\a. are all
// f:/work/a. Keys of cloud stores keep their letters' case: b2:bucket/RUNS/x.
//
// Pure: what is on the disk is asked through the `disk` a caller hands in, where it matters.

/** Where a location lies: local, or one of the stores named by a prefix. */
export const STORES = ['b2', 'drive', 'hpc', 'colab', 'thunder'];
const STORE_PREFIX = /^(b2|drive|hpc|colab|thunder):(?![\\/]{0,2}$)/;

const tidy = (part) => part.replace(/:.*$/s, '').replace(/[. ]+$/, '');

function joined(head, rest, { strict = true } = {}) {
  const parts = [];
  for (const raw of rest.split('/')) {
    if (raw === '' || raw === '.') continue;
    if (raw === '..') {
      parts.pop();
      continue;
    }
    // Windows drops dots and spaces at the end of a name, and a stream belongs to its file.
    const part = strict ? tidy(raw) : raw;
    if (part !== '') parts.push(part);
  }
  return parts.length === 0 ? head : `${head}/${parts.join('/')}`;
}

/**
 * The key of a local path, or what is wrong with it:
 *   {key}                       an absolute path, or a relative one under `cwd` (a key)
 *   {bad: 'drive-relative'}     E:name, which lands in whatever folder drive E is at
 *   {bad: 'elsewhere'}          a path of another system (/usr/x, /home/x), /dev/null, a URL
 *   {bad: 'unresolved'}         relative, and the folder it is relative to is not known
 * `posix`: written for a Unix shell on Windows, where /f/x is a drive.
 */
export function localKey(text, { cwd, home, temp, posix = false } = {}) {
  let path = String(text).trim();
  if (path === '') return { bad: 'unresolved' };
  if (/^file:\/\/\//i.test(path)) { try { path = decodeURIComponent(path.slice(8)); } catch { return { bad: 'unresolved' }; } }
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(path)) return { bad: 'elsewhere' };
  path = path.replaceAll('\\', '/').replace(/^\/{1,2}[?.]\/(UNC\/)?/i, (_, unc) => (unc ? '//' : ''))
    // A drive by its share on this computer: \\localhost\F$\x.
    .replace(/^\/\/(?:localhost|127\.0\.0\.1|\.)\/([a-z])\$(?=\/|$)/i, '$1:');
  const lower = () => path.toLowerCase();
  if (/^(nul|con|prn|aux)$/i.test(path) || /^\/dev\//.test(path)) return { bad: 'elsewhere' };
  if (path === '~' || path.startsWith('~/')) {
    if (home === undefined) return { bad: 'unresolved' };
    path = `${home}${path.slice(1)}`.replaceAll('\\', '/');
  }
  const mounted = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?=\/|$)/i.exec(path);
  if (mounted !== null && (posix || path.startsWith('/mnt/') || path.startsWith('/cygdrive/'))) {
    path = `${mounted[1]}:${path.slice(mounted[0].length) || '/'}`;
  } else if (posix && (path === '/tmp' || path.startsWith('/tmp/'))) {
    if (temp === undefined) return { bad: 'elsewhere' };
    path = `${temp}${path.slice(4)}`.replaceAll('\\', '/');
  }
  const drive = /^([a-z]):(.*)$/is.exec(path);
  if (drive !== null) {
    if (drive[2] !== '' && !drive[2].startsWith('/')) return { bad: 'drive-relative' };
    return { key: joined(`${drive[1].toLowerCase()}:`, drive[2].toLowerCase()) };
  }
  if (path.startsWith('//')) return { key: joined('/', lower().slice(2)) };
  if (path.startsWith('/')) {
    // In PowerShell and cmd /x is x on the current drive; in a Unix shell it is the shell's own tree.
    if (posix || cwd === undefined || !/^[a-z]:/.test(cwd)) return { bad: 'elsewhere' };
    return { key: joined(cwd.slice(0, 2), lower()) };
  }
  if (cwd === undefined) return { bad: 'unresolved' };
  const at = cwd.indexOf('/');
  return { key: joined(at === -1 ? cwd : cwd.slice(0, at), `${at === -1 ? '' : cwd.slice(at)}/${lower()}`) };
}

/** What lies below MyDrive has one name, with or without that word: here as in the bucket (storePath in b2.mjs). */
const belowDrive = (key) => key.replace(/^(b2:[^/]+\/|drive:)(?:(?:content\/drive\/)?MyDrive\/)+/, '$1');
/** The place itself: an account of the supercomputer is a way in, and no other place, and MyDrive is no folder. For comparing; what is read keeps its account. */
export const samePlace = (key) => belowDrive(key).replace(/^hpc:([^:@/]+)@[^:/]*:/, 'hpc:$1:');
/** The key of any location: a local path, or `b2:bucket/x`, `drive:...`, `hpc:...`, `colab:...`, `thunder:...`. */
export function locationKey(text, options = {}) {
  const store = STORE_PREFIX.exec(String(text).trim());
  if (store !== null) {
    const rest = String(text).trim().slice(store[0].length).replaceAll('\\', '/').replace(/^\/+/, '');
    return { store: store[1], key: belowDrive(joined(`${store[1]}:`, rest, { strict: false }).replace(/^(\w+:)\//, '$1')) };
  }
  const local = localKey(text, options);
  return local.key === undefined ? local : { store: 'local', key: local.key };
}

/** How a person writes a local key: F:\work\a. */
export const shown = (key) => (/^[a-z]:/.test(key) ? `${key[0].toUpperCase()}${key.slice(1).replaceAll('/', '\\')}${key.length === 2 ? '\\' : ''}` : key);

/** `key` is `parent` or lies below it. */
export const within = (key, parent) => key === parent || key.startsWith(parent.endsWith(':') && !/^[a-z]:$/.test(parent) ? parent : `${parent}/`);
export const isDriveRoot = (key) => /^[a-z]:$/.test(key);
/** A direct child of a drive's root. */
export const inDriveRoot = (key) => /^[a-z]:\/[^/]+$/.test(key);
export const parentOf = (key) => key.slice(0, Math.max(key.lastIndexOf('/'), 0)) || key;
export const nameOf = (key) => key.slice(key.lastIndexOf('/') + 1);

const hasGlob = (part) => /[*?[]/.test(part);
function partMatches(pattern, name) {
  if (!hasGlob(pattern)) return pattern === name;
  let source = '';
  for (let at = 0; at < pattern.length; at += 1) {
    const letter = pattern[at];
    if (letter === '*') source += '.*';
    else if (letter === '?') source += '.';
    else if (letter === '[') {
      const end = pattern.indexOf(']', at + 2);
      if (end === -1) source += '\\[';
      else {
        source += `[${pattern.slice(at + 1, end).replace(/^!/, '^').replaceAll('\\', '\\\\')}]`;
        at = end;
      }
    } else source += letter.replace(/[\\^$.|+(){}]/g, '\\$&');
  }
  try {
    return new RegExp(`^${source}$`, 's').test(name);
  } catch {
    return true;
  }
}

/** Whether removing what `target` names (a key, possibly with wildcards) removes `key`, or something of it. */
export function touches(target, key) {
  const wanted = target.split('/');
  const held = key.split('/');
  const shared = Math.min(wanted.length, held.length);
  for (let at = 0; at < shared; at += 1) {
    if (wanted[at] === '**') return true;
    if (!partMatches(wanted[at], held[at])) return false;
  }
  return true;
}
/** Everything `target` can name lies in `parent` (below it, or it itself). */
export function confined(target, parent) {
  const fixed = target.split('/').findIndex(hasGlob);
  const sure = fixed === -1 ? target : target.split('/').slice(0, fixed).join('/');
  return within(sure, parent) && (fixed === -1 || sure.length >= parent.length);
}

/** The highest folder or file of `key` that is not there yet, or undefined when all of it is. */
export function firstMissing(key, exists) {
  if (hasGlob(key) || exists(key)) return undefined;
  let missing = key;
  for (let above = parentOf(key); above !== missing && !isDriveRoot(above) && /\//.test(above); above = parentOf(above)) {
    if (exists(above)) return missing;
    missing = above;
  }
  return missing;
}

/** A file an owner names, below the folder `target` ({root, key}) it is in, or undefined: it is not in it. '' is the folder. */
export function belowOf(path, target) {
  const plain = path.replaceAll('\\', '/').split('/').filter((part, at) => part !== '.' && (part !== '' || at === 0)).join('/');
  const full = /^(?:[a-z]:|\/|[a-z]\w*:)/i.test(plain) ? locationKey(plain).key : undefined;
  if (full === undefined) return /^\/|^[a-z]\w*:|(^|\/)\.\.(\/|$)/i.test(plain) ? undefined : plain;
  if (!within(full, target.key)) return undefined;
  return full.slice(target.key.length + 1);
}
