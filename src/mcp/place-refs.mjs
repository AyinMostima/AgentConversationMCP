#!/usr/bin/env node
// Which folders the projects' scripts, tables and reports name. Before a folder is removed it has
// to be known that no finished work reads it; to look through some gigabytes of text at that
// moment would take minutes, so the names are collected beforehand, and only what changed is
// read again.
//
//   node place-refs.mjs --config FILE --out FILE     makes the list
//   node place-refs.mjs --ask --out FILE             answers from it: {id, key} a line, {id, files, tasks} a line
//
// A program of its own, for both: reading that much inside the service would hold up every
// session. The config: {at, scope, roots: [folders], skip: [keys not worth keeping], own: [keys of
// the projects], within: [finished things that lie in folders named temporary], tasks: true}. Two
// files come of it. FILE is the list: names, and where they stand. FILE.seen is what was read
// already, so that the next time is short; it is written now and then while the work goes on, and
// one that was stopped goes on from there. Both hold paths and nothing else of what was read.
//
// A project may have hundreds of worktrees of one repository. What git knows to be the same
// content (one blob, not changed on disk) is read once, whatever number of trees hold it.
//
// A name that is lost here makes a folder in use look unused. So what could not be read is said
// (`unread`), no file is left out for its size, and a text is read in the way it was written.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { evened } from './place-check.mjs';
import { within } from './place-paths.mjs';

const SKIPPED = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.venv', 'venv', 'site-packages', '.mypy_cache', '.ruff_cache']);
const TEXT = /\.(py|pyw|ps1|psm1|sh|bash|bat|cmd|r|rmd|m|jl|slurm|sbatch|ipynb|md|txt|tex|ya?ml|toml|ini|cfg|mjs|js|json|csv|tsv)$/i;
/** A folder for what is temporary, by its name: nothing finished in it, unless something in it is registered or protected. */
export const TEMPORARY = /(^|\/)(\.?te?mp|pytest-of-[^/]*|pytest_?te?mp)(\/|$)/i;
// Up to here a text is read whole; a longer one in pieces that overlap by more than a path has.
const WHOLE = 32 * 1024 * 1024;
const PIECE = 8 * 1024 * 1024;
const OVERLAP = 8 * 1024;
const TREES_AT_ONCE = 3;
const MOST_KEYS = 400;
const LONGEST = 12;
// How a text with more names than that is kept: with another number those texts are read anew, and no others.
const CUT = 2;
const SAVE_MS = 3 * 60_000;
// Of the files written here: another number makes them anew. The one before is still read.
const FORM = 6;
// Where a name ends in running text. A folder may have these in its own name: see `named`.
const ENDS = '\\s"\'`<>|*?;,()[\\]{}，。；：、（）《》「」“”‘’！？【】';
const PATH = new RegExp(`(?<![\\w])([a-z]:\\/[^${ENDS}]+)`, 'g');
// A folder of Drive or the bucket, by the top folders of the standard: kept as cloud/40_runs/....
const CLOUD = new RegExp(`(?<![\\w])((?:00_index|10_raw|20_staged|30_gee_exports|40_runs|50_results|60_code_env|70_coordination|80_sealed|90_archive|99_inbox)\\/[^${ENDS}]+)`, 'g');
const END = new RegExp(`^[${ENDS}]`);
// Whether a piece may hold a name at all: most of a long table is numbers.
const ANY = /(?<!\w)[a-z]:[\\/]|(?:^|[\s"'=,;(])\/(?:mnt\/|cygdrive\/)?[a-z]\/|\d\d_(?:index|raw|staged|gee_exports|runs|results|code_env|coordination|sealed|archive|inbox)[\\/]/i;

/**
 * The folders a text names, each as a key. A long one is cut, and ends in "/*": it may name
 * anything below. A text that names very many is kept in shorter ones, so that none is left out.
 */
export const keysIn = (text, keep = () => true) => shortened(allKeys(text).filter(keep));
function allKeys(text) {
  const all = new Set();
  const even = evened(text);
  for (const match of even.matchAll(CLOUD)) { const key = `cloud/${match[1].replace(/[.:/]+$/, '')}`; if (key.split('/').length > 2) all.add(key); }
  for (const match of even.matchAll(PATH)) { const key = match[1].replace(/[.:/]+$/, ''); if (key.length > 3) all.add(key); }
  return [...all];
}
/**
 * At most MOST_KEYS names for one text. Where many lie together they become "folder/*", and a name that lies
 * alone stays as it is: it says nothing of what lies beside it. None is lost, and none is cut above its third part.
 */
function shortened(all) {
  const cut = new Set(all.map((key) => { const parts = key.split('/'); return parts.length <= LONGEST ? key : `${parts.slice(0, LONGEST).join('/')}/*`; }));
  if (cut.size <= MOST_KEYS) return [...cut];
  const node = () => ({ here: false, whole: false, folded: false, below: new Map() });
  const top = node();
  for (const key of cut) {
    const whole = key.endsWith('/*');
    let at = top;
    for (const part of (whole ? key.slice(0, -2) : key).split('/')) { if (!at.below.has(part)) at.below.set(part, node()); at = at.below.get(part); }
    if (whole) at.whole = true; else at.here = true;
  }
  /** How many names are left when every folder with more than `most` of them becomes one, from the lowest up. */
  const fold = (at, depth, most) => {
    let count = at.here ? 1 : 0;
    for (const each of at.below.values()) count += fold(each, depth + 1, most);
    at.folded = depth >= 3 && count > most;
    return at.folded || at.whole ? 1 : count;
  };
  // The way that leaves the most names, for those say it most exactly.
  const [best] = [2, 5, 10, 20, 40, 80, 160].map((most) => [most, fold(top, 0, most)]).filter(([, left]) => left <= MOST_KEYS).sort((left, right) => right[1] - left[1]);
  fold(top, 0, best?.[0] ?? 1);
  const names = [];
  const say = (at, path) => {
    if (at.whole || at.folded) { names.push(`${path}/*`); return; }
    if (at.here) names.push(path);
    for (const [part, each] of at.below) say(each, path === undefined ? part : `${path}/${part}`);
  };
  say(top);
  return names;
}
/** How `keysIn` names a place of the bucket or of Drive, or undefined for one it cannot know. */
export function cloudKey(key) {
  const at = /(?:^|[/:])(\d\d_[a-z_]+\/.+)$/.exec(key.toLowerCase());
  return at === null ? undefined : `cloud/${at[1]}`;
}
/** How much of a name running text gives: "40_RUNS/my run/x" is collected as "40_RUNS/my". */
export const spoken = (key) => { const at = [...key].findIndex((each) => END.test(each)); return (at < 0 ? key : [...key].slice(0, at).join('')).replace(/[.:/]+$/, ''); };
/** Whether a collected name may mean `key` or something in it. In doubt: yes. */
export const means = (each, key) => {
  if (each.endsWith('/*')) { const cut = each.slice(0, -2); return within(cut, key) || within(key, cut); }
  // "F:/My data/x" reads as "f:/my" in running text, and "F:/runs/(v2)/x" as "f:/runs".
  return within(each, key) || (key.startsWith(each) && (END.test(key.slice(each.length)) || each === spoken(key)));
};

const CHINESE = new TextDecoder('gb18030');
/** How a text is written: PowerShell and Notepad write UTF-16, with a mark or without one; a path in it has zeros then. */
function formOf(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'be';
  return bytes.includes(0) ? 'unknown' : 'plain';
}
export function textOf(bytes, form = formOf(bytes)) {
  if (form === 'le') return bytes.toString('utf16le');
  if (form === 'be') return Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2))).swap16().toString('utf16le');
  // No mark, and zeros in it: UTF-16 in either order, or in parts of it only, after something else. Every reading is kept.
  if (form === 'unknown') return [bytes, bytes.subarray(1)].flatMap((from) => [textOf(from, 'le'), textOf(from, 'be')]).concat(textOf(Buffer.from(bytes.filter((each) => each !== 0)), 'plain')).join('\n');
  const text = bytes.toString('utf8');
  // Not UTF-8: as a Chinese Windows writes it. Both readings are kept.
  return text.includes('\uFFFD') ? `${text}\n${CHINESE.decode(bytes)}` : text;
}
/** Whether these bytes are what git keeps under this number, as they are or with the line ends of Windows. */
function isBlob(bytes, blob) {
  const hash = (data) => createHash(blob.length === 64 ? 'sha256' : 'sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
  return hash(bytes) === blob || (bytes.includes('\r\n') && hash(Buffer.from(bytes.latin1Slice().replaceAll('\r\n', '\n'), 'latin1')) === blob);
}
/** Whether a piece can name anything: every name has a slash, and most of a long table has none. */
const empty = (bytes) => (!bytes.includes(0x2f) && !bytes.includes(0x5c)) || !ANY.test(bytes.latin1Slice());
const keysOf = (bytes, form = formOf(bytes)) => (form === 'plain' && empty(bytes) ? [] : allKeys(textOf(bytes, form)));
/** What a file names: {keys, same}; `same`: it was read as git has it. */
function readKeys(path, size, blob) {
  if (size <= WHOLE) { const bytes = readFileSync(path); return { keys: keysOf(bytes), same: blob !== undefined && isBlob(bytes, blob) }; }
  const all = new Set();
  const file = openSync(path, 'r');
  try {
    const piece = Buffer.allocUnsafe(PIECE);
    let form;
    for (let held = 0; ;) {
      const got = readSync(file, piece, held, PIECE - held, null);
      if (got === 0) break;
      const part = piece.subarray(0, held + got);
      // A mark is at the start alone, and holds for the whole.
      form ??= ['le', 'be'].includes(formOf(part)) ? formOf(part) : 'unmarked';
      for (const key of keysOf(part, form === 'unmarked' ? undefined : form)) all.add(key);
      held = Math.min(OVERLAP, part.length);
      piece.copyWithin(0, part.length - held, part.length);
    }
  } finally { closeSync(file); }
  return { keys: [...all], same: false };
}
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** `act()`, tried again while something else has the file; {gone: true} when nothing is there, {fault} when it cannot be read. */
function trying(act) {
  for (let tries = 0; ; tries += 1) {
    try { return { value: act() }; } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return { gone: true };
      if (tries >= 3) return { fault: error.code ?? error.message };
      pause(60 * (tries + 1));
    }
  }
}

/** The names in what git answered with -z, one by one. */
function* namesIn(pieces) {
  let rest = [];
  for (const piece of pieces) {
    let from = 0;
    for (let end = piece.indexOf(0); end !== -1; end = piece.indexOf(0, from)) {
      const name = rest.length === 0 ? piece.toString('utf8', from, end) : Buffer.concat([...rest, piece.subarray(from, end)]).toString('utf8');
      rest = [];
      if (name !== '') yield name;
      from = end + 1;
    }
    if (from < piece.length) rest.push(piece.subarray(from));
  }
  if (rest.length > 0) yield Buffer.concat(rest).toString('utf8');
}
/**
 * What git knows of a working tree: {blobs: {path below it: blob} of the files that are as git has
 * them, loose: [paths to be read on the disk], others: the paths it does not track, a folder that
 * is a repository itself with a slash at its end, inner: [such folders it does track]}, or undefined.
 */
async function tracked(folder) {
  // What it says is kept as it came, and taken apart name by name: a repository may have a million files it does not track.
  const git = (...args) => new Promise((done) => {
    const pieces = [];
    const child = spawn('git', ['-c', 'safe.directory=*', '-C', folder, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    const limit = setTimeout(() => child.kill(), 180_000);
    child.stdout.on('data', (piece) => pieces.push(piece));
    child.on('error', () => { clearTimeout(limit); done(undefined); });
    child.on('close', (code) => { clearTimeout(limit); done(code === 0 ? pieces : undefined); });
  });
  // The last: what lies on the disk as git keeps it. A filter (LFS, a template) writes something else there and calls it the same.
  const [listed, changed, others, unfiltered] = await Promise.all([git('ls-files', '-v', '-s', '-z'), git('diff-files', '--name-only', '-z'), git('ls-files', '-o', '-z'), git('ls-files', '-z', ':(attr:!filter !ident !working-tree-encoding)')]);
  if ([listed, changed, others, unfiltered].includes(undefined)) return undefined;
  const plain = new Set(namesIn(unfiltered));
  const blobs = new Map();
  const loose = new Set();
  const inner = [];
  // "H mode blob stage<TAB>path"; another letter: git was told not to look at it, or it is in conflict.
  for (const line of namesIn(listed)) {
    const at = line.indexOf('\t');
    const [tag, mode, blob, stage] = line.slice(0, at).split(' ');
    const path = line.slice(at + 1);
    if (mode === '160000') inner.push(path);
    else if (mode?.startsWith('100')) { if (tag === 'H' && stage === '0' && plain.has(path)) blobs.set(path, blob); else loose.add(path); }
  }
  for (const path of namesIn(changed)) if (blobs.delete(path)) loose.add(path);
  return { blobs, loose, others, inner };
}

/**
 * The files of a folder as one text, "name/time/size/names/...", numbers to the base 36: there are
 * more than a million of them, and as an object each they take half a gigabyte. A name has no slash.
 */
const asText = (files) => { const parts = []; for (const [name, [time, size, names]] of files) parts.push(name, time.toString(36), size.toString(36), names.toString(36)); return parts.join('/'); };
function unpacked(text) {
  const files = new Map();
  if (text === undefined || text === '') return files;
  const parts = text.split('/');
  for (let at = 0; at < parts.length; at += 4) files.set(parts[at], [parseInt(parts[at + 1], 36), parseInt(parts[at + 2], 36), parseInt(parts[at + 3], 36)]);
  return files;
}

/** Lines of a file, piece by piece: as one text it would be held twice. */
function* linesOf(path) {
  const file = openSync(path, 'r');
  try {
    const piece = Buffer.allocUnsafe(4 * 1024 * 1024);
    let rest = [];
    for (;;) {
      const got = readSync(file, piece, 0, piece.length, null);
      if (got === 0) break;
      let from = 0;
      for (let end = piece.indexOf(10); end !== -1 && end < got; end = piece.indexOf(10, from)) { yield Buffer.concat([...rest, piece.subarray(from, end)]).toString('utf8'); rest = []; from = end + 1; }
      if (from < got) rest.push(Buffer.from(piece.subarray(from, got)));
    }
    if (rest.length > 0) yield Buffer.concat(rest).toString('utf8');
  } finally { closeSync(file); }
}
/** What was read already: a first line with all but the folders, then a line for each folder. */
export function keepSeen(path, by, { folders, blobs, sets, keys }) {
  const file = openSync(`${path}.part`, 'w');
  try {
    let lines = [JSON.stringify({ form: FORM, cut: CUT, by, blobs: Object.fromEntries(blobs), sets, keys })];
    let size = lines[0].length;
    for (const entry of folders) {
      const line = JSON.stringify(entry);
      lines.push(line);
      size += line.length;
      if (size > 4 * 1024 * 1024) { writeSync(file, `${lines.join('\n')}\n`); lines = []; size = 0; }
    }
    // The last line says that none is missing.
    writeSync(file, `${[...lines, JSON.stringify({ folders: folders.size })].join('\n')}\n`);
  } finally { closeSync(file); }
  renameSync(`${path}.part`, path);
}
/** The same, read back; {} when it is not there, is broken off, or was made for other projects. */
export function seenBefore(path, by) {
  try {
    let first;
    let whole = false;
    const folders = new Map();
    for (const line of linesOf(path)) {
      if (line === '') continue;
      const value = JSON.parse(line);
      if (first === undefined) {
        first = value;
        // As it was written before: one object for all.
        if (value.form === undefined) return value.by === by(FORM - 1) ? { ...value, folders: new Map(Object.entries(value.folders).map(([folder, files]) => [folder, asText(Object.entries(files))])), blobs: new Map(Object.entries(value.blobs)) } : {};
        if (value.form !== FORM || value.by !== by(FORM)) return {};
      } else if (Array.isArray(value)) folders.set(value[0], value[1]);
      else whole = value.folders === folders.size;
    }
    if (!whole) return {};
    const seen = { folders, blobs: new Map(Object.entries(first.blobs)), sets: first.sets, keys: first.keys };
    return first.cut === CUT ? seen : withoutCut(seen);
  } catch { return {}; }
}
/** Without the texts whose names were cut short: they are read again. */
function withoutCut({ folders, blobs, sets, keys }) {
  const short = new Set(keys.flatMap((key, at) => (key.endsWith('/*') ? [at] : [])));
  const again = new Set(sets.flatMap((set, at) => (Array.isArray(set) && set.some((each) => short.has(each)) ? [at] : [])));
  const kept = new Map();
  for (const [folder, text] of folders) { const files = unpacked(text); const all = files.size; for (const [name, [, , names]] of files) if (again.has(names)) files.delete(name); kept.set(folder, files.size === all ? text : asText(files)); }
  return { folders: kept, blobs: new Map([...blobs].filter(([, names]) => !again.has(names))), sets, keys };
}

/**
 * Goes through the roots. `seen` is what was read before: {folders: Map(folder -> its files,
 * packed), blobs: Map(blob -> names)}, where names is 0 or a number in `sets`, and a set is a list
 * of numbers in `keys`. `save(seen)` is called now and then. Gives {index, seen, read}.
 */
export async function collect({ roots, skip = [], own = [], within: finished = [] }, seen = {}, save = () => undefined) {
  const before = { folders: seen.folders ?? new Map(), blobs: seen.blobs ?? new Map() };
  const keys = seen.keys ?? [];
  const sets = seen.sets ?? [0];
  const keyed = new Map(keys.map((each, at) => [each, at]));
  const sign = (set) => createHash('sha1').update(set.join()).digest('base64');
  // Number 0 is "names nothing", and no set.
  const numbers = new Map(sets.slice(1).map((each, at) => [sign(each), at + 1]));
  // A piece of a text holds the whole text in memory: what is kept is a copy.
  const numberOf = (key) => { if (!keyed.has(key)) { const copy = Buffer.from(key, 'utf8').toString('utf8'); keyed.set(copy, keys.length); keys.push(copy); } return keyed.get(key); };
  const now = { folders: new Map(), blobs: new Map(), sets, keys };
  // The folder that is looked at just now, as objects: what it held before, and what it holds.
  let open;
  const leave = () => {
    if (open === undefined) return;
    if (open.now.size > 0) { const text = asText(open.now); now.folders.set(open.folder, text === before.folders.get(open.folder) ? before.folders.get(open.folder) : text); }
    open = undefined;
  };
  const enter = (folder) => {
    if (open?.folder === folder) return open;
    leave();
    open = { folder, before: unpacked(before.folders.get(folder)), now: unpacked(now.folders.get(folder)) };
    return open;
  };
  const index = { files: [], trees: [], shared: [], unread: [] };
  const shared = new Map();
  const waiting = [];
  let read = 0;
  let saved = Date.now();
  const keyOf = (path) => path.toLowerCase().replaceAll('\\', '/');
  const unread = (path) => index.unread.push(path);
  // The projects' own folders are named in them on every page: they are kept apart, so that they crowd nothing out.
  const among = (key, list) => list.some((each) => within(key, each));
  const numbered = (found) => {
    read += 1;
    const all = found.filter((key) => !among(key, skip));
    if (all.length === 0) return 0;
    const set = [...shortened(all.filter((key) => !among(key, own))), ...shortened(all.filter((key) => among(key, own)))].map(numberOf);
    const as = sign(set);
    if (!numbers.has(as)) { numbers.set(as, sets.length); sets.push(set); }
    return numbers.get(as);
  };
  // What tools put there, and what is temporary: left out, unless something finished lies in it.
  const left = (folder, name) => {
    if (SKIPPED.has(name.toLowerCase())) return true;
    if (!TEMPORARY.test(name)) return false;
    const key = keyOf(folder);
    return !finished.some((each) => within(each, key) || within(key, each));
  };
  const keep = () => {
    if (Date.now() - saved <= SAVE_MS) return;
    leave();
    save({ folders: new Map([...before.folders, ...now.folders]), blobs: new Map([...before.blobs, ...now.blobs]), sets, keys });
    saved = Date.now();
  };
  /** A file as it is on the disk: what it names, or undefined when it is not there. With a blob: kept for all trees when it is that. */
  const onDisk = (folder, name, blob) => {
    const path = join(folder, name);
    const held = enter(folder);
    const old = held.now.get(name) ?? held.before.get(name);
    const is = trying(() => lstatSync(path));
    if (is.gone || (is.value !== undefined && !is.value.isFile())) return undefined;
    let names = old?.[2] ?? 0;
    if (is.fault !== undefined) { unread(path); return names; }
    const { mtimeMs, size } = is.value;
    const time = Math.round(mtimeMs);
    if (old === undefined || old[0] !== time || old[1] !== size) {
      const found = trying(() => readKeys(path, size, blob));
      if (found.gone) return undefined;
      // What it named before is better than nothing, and is not enough.
      if (found.fault !== undefined) { unread(path); return names; }
      names = numbered(found.value.keys);
      if (found.value.same) { now.blobs.set(blob, names); keep(); return names; }
    }
    // Files that name nothing are kept as well: they need not be read again.
    held.now.set(name, [time, size, names]);
    keep();
    return names;
  };
  const loose = (folder, name) => { const names = onDisk(folder, name); if (names !== undefined && names !== 0) index.files.push([join(folder, name), names]); };
  const walk = (folder, plain = false) => {
    const listed = trying(() => readdirSync(folder, { withFileTypes: true }));
    if (listed.gone) return;
    if (listed.fault !== undefined) { unread(`${folder}\\`); return; }
    if (!plain && listed.value.some((entry) => entry.name === '.git')) { waiting.push(folder); return; }
    for (const entry of listed.value) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { const path = join(folder, entry.name); if (!left(path, entry.name)) walk(path); } else if (TEXT.test(entry.name)) loose(folder, entry.name);
    }
  };
  const tree = (folder, known) => {
    // No repository that git can read: as any other folder.
    if (known === undefined) { walk(folder, true); return; }
    const at = index.trees.push(folder) - 1;
    const out = new Map();
    // Whether the folder a file lies in is left out, or one above it.
    const aside = (path) => {
      if (path === '.') return false;
      if (!out.has(path)) { const up = dirname(path); out.set(path, aside(up) || left(join(folder, path), path.slice(up === '.' ? 0 : up.length + 1))); }
      return out.get(path);
    };
    const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1);
    for (const [path, blob] of known.blobs) {
      if (!TEXT.test(path) || aside(dirname(path))) continue;
      let names = now.blobs.get(blob) ?? before.blobs.get(blob);
      if (names === undefined) {
        names = onDisk(join(folder, dirname(path)), nameOf(path), blob);
        if (names !== undefined && names !== 0 && !now.blobs.has(blob)) { index.files.push([join(folder, path), names]); continue; }
      } else now.blobs.set(blob, names);
      if (names === undefined || names === 0) continue;
      const as = `${names} ${path}`;
      if (!shared.has(as)) shared.set(as, [path, names, []]);
      shared.get(as)[2].push(at);
    }
    const take = (path) => { if (TEXT.test(path) && !aside(dirname(path))) loose(join(folder, dirname(path)), nameOf(path)); };
    for (const path of known.loose) take(path);
    for (const path of namesIn(known.others)) { if (path.endsWith('/')) known.inner.push(path.slice(0, -1)); else take(path); }
    for (const path of known.inner) if (!aside(path)) walk(join(folder, path));
  };
  for (const root of roots) {
    const path = resolve(root);
    // A drive that is not there now is no empty project.
    if (!existsSync(path) && !existsSync(parse(path).root)) unread(`${path}\\`);
    else walk(path);
  }
  // Git is asked about some at a time; they are taken in their order, so that the same projects give the same list.
  const asked = [];
  while (waiting.length > 0 || asked.length > 0) {
    while (waiting.length > 0 && asked.length < TREES_AT_ONCE) { const folder = waiting.shift(); asked.push([folder, tracked(folder)]); }
    const [folder, known] = asked.shift();
    tree(folder, await known);
  }
  leave();
  index.shared = [...shared.values()];
  // Only the sets that are still used, each name once.
  const used = new Map();
  const names = new Map();
  index.sets = [];
  const packed = (number) => {
    if (!used.has(number)) { used.set(number, index.sets.length); index.sets.push(sets[number].map((at) => { if (!names.has(at)) names.set(at, names.size); return names.get(at); })); }
    return used.get(number);
  };
  for (const each of [...index.files, ...index.shared]) each[1] = packed(each[1]);
  index.keys = [...names.keys()].map((at) => keys[at]);
  return { index, seen: now, read };
}

/** What the scheduled tasks start: [name, keys] each; undefined when it could not be read whole. */
export function tasksIn(out) {
  // In the code page of the console; sent into a file it may be UTF-16.
  const form = formOf(out);
  const text = textOf(out, form === 'unknown' ? (out[0] === 0 ? 'be' : 'le') : form);
  if (!/<\/Tasks>\s*$/.test(text)) return undefined;
  const tasks = [];
  for (const part of text.split(/(?=<!--\s*\\)/)) {
    const name = /^<!--\s*(\\.*?)\s*-->/.exec(part)?.[1];
    if (name === undefined || /^\\Microsoft\\/i.test(name)) continue;
    const actions = /<Actions[\s\S]*?<\/Actions>/.exec(part)?.[0] ?? '';
    const plain = actions.replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&').replace(/%(\w+)%/g, (whole, variable) => process.env[variable] ?? whole);
    tasks.push([name, keysIn(plain)]);
  }
  return tasks;
}
const scheduled = () => new Promise((done) => {
  execFile('schtasks.exe', ['/query', '/xml', 'ONE'], { windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer', timeout: 120_000 }, (error, out) => done(error === null ? tasksIn(out) : undefined));
});

/** The files of the list that name `key`, or something in it, and are not in it themselves; and the scheduled tasks. */
export function naming(index, key) {
  const names = index.keys.map((each) => means(each, key));
  const sets = index.sets.map((each) => each.some((at) => names[at]));
  const files = [];
  const add = (path) => { const at = path.toLowerCase().replaceAll('\\', '/'); if (!within(at, key)) files.push(at); };
  for (const [path, set] of index.files) if (sets[set]) add(path);
  for (const [below, set, trees] of index.shared) if (sets[set]) for (const tree of trees) add(`${index.trees[tree]}/${below}`);
  return { at: index.at, scope: index.scope, files, unread: (index.unread ?? []).map((path) => path.toLowerCase().replaceAll('\\', '/')).filter((path) => !within(path, key)), tasks: index.tasks === null ? null : index.tasks.filter(([, keys]) => keys.some((each) => means(each, key))).map(([name]) => name) };
}

// So many files that have one name are told apart; of a name that is in more it is only said that it is.
const MOST = 2000;
/** Every name of something below one of `roots`, or that may mean it, with the files that have it: {names: [name, numbers of files, true when there are more], files}. */
export function namesUnder(index, roots) {
  const wanted = new Map();
  const more = new Set();
  // Each file is written once, whatever number of names it has.
  const files = [];
  const numbers = new Map();
  const numbered = (path) => { const file = path.toLowerCase().replaceAll('\\', '/'); if (!numbers.has(file)) { numbers.set(file, files.length); files.push(file); } return numbers.get(file); };
  index.keys.forEach((key, at) => { const cut = key.endsWith('/*') ? key.slice(0, -2) : undefined; if (roots.some((root) => within(key, root) || (cut !== undefined && within(root, cut)))) wanted.set(at, []); });
  if (wanted.size > 0) {
    const sets = index.sets.map((each) => each.filter((at) => wanted.has(at)));
    const add = (set, path) => { let file; for (const at of sets[set]) if (wanted.get(at).length < MOST) wanted.get(at).push(file ??= numbered(path())); else more.add(at); };
    for (const [path, set] of index.files) add(set, () => path);
    for (const [below, set, trees] of index.shared) for (const tree of trees) add(set, () => `${index.trees[tree]}/${below}`);
  }
  return { at: index.at, scope: index.scope, files, names: [...wanted].map(([at, those]) => [index.keys[at], those, ...(more.has(at) ? [true] : [])]), unread: (index.unread ?? []).map((path) => path.toLowerCase().replaceAll('\\', '/')) };
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const option = (name) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
  const out = option('--out');
  if (process.argv.includes('--ask')) {
    // Until its input ends: a plan asks about many folders, and the list is long to load.
    const index = JSON.parse(readFileSync(out, 'utf8'));
    for await (const line of createInterface({ input: process.stdin })) {
      if (line.trim() === '') continue;
      const { id, key, under } = JSON.parse(line);
      process.stdout.write(`${JSON.stringify({ id, ...(under === undefined ? naming(index, key) : namesUnder(index, under)) })}\n`);
    }
  } else {
    const config = JSON.parse(readFileSync(option('--config'), 'utf8'));
    const whole = (path, value) => { writeFileSync(`${path}.part`, JSON.stringify(value)); renameSync(`${path}.part`, path); };
    // What the names were sorted by is part of it: with other projects the texts are read anew.
    const by = (form) => JSON.stringify([form, config.skip, config.own]);
    const began = new Date();
    const made = await collect(config, seenBefore(`${out}.seen`, by), (now) => keepSeen(`${out}.seen`, by(FORM), now));
    // Not to be read just now is not "none": null, which answers nothing.
    const tasks = config.tasks === false ? [] : ((await scheduled()) ?? null);
    keepSeen(`${out}.seen`, by(FORM), made.seen);
    // As it was when the work began: what was written since may be missing.
    // For the console: which scheduled task starts what.
    if (tasks !== null) whole(join(dirname(out), 'tasks.json'), { at: config.at ?? began.toISOString(), tasks: tasks.filter(([, keys]) => keys.length > 0) });
    whole(out, { at: config.at ?? began.toISOString(), scope: config.scope, ...made.index, tasks });
    console.log(JSON.stringify({ files: made.index.files.length, shared: made.index.shared.length, trees: made.index.trees.length, sets: made.index.sets.length, keys: made.index.keys.length, read: made.read, unread: made.index.unread.slice(0, 20), tasks: tasks?.length, ms: Date.now() - began }));
  }
}
