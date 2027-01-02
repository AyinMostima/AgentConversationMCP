// The checks a folder on this computer has to pass before it is removed, and who decides. They
// are made twice: for the plan, and again at the moment of the removal, since a folder nobody
// used yesterday can be in use today.
//
//   1 whose it is, and that it is over       6 each file can be made again, or lies elsewhere
//   2 nothing protected in, at or above it   7 what exists only here is not removed by itself
//   3 no other's place, lock or worktree     8 no copy is the reason another one went
//   4 no process, no job, no fresh write     9 links are undone, not entered
//   5 no finished work or script reads it   10 nothing changed since the plan
//
// Each check: {n, ok, who, note}. `who` is who can let it pass: 'owner' (the window that answers
// for it, by confirming the plan), 'operator', or 'nobody' (it has to be put right first).
import { existsSync, lstatSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { checkout, holdsCommit } from './place-git.mjs';
import { identity, inventory, keptOf, kindOf, long, realPlace, sumOf } from './place-disk.mjs';
import { belowOf, inDriveRoot, isDriveRoot, localKey, shown, touches, within } from './place-paths.mjs';
import { CACHE_NAMES, SEALED_NAME } from './place-policy.mjs';
import { protectedIn, protectionOf } from './place-rules.mjs';

const GB = 1024 ** 3;
const RANK = ['auto', 'owner', 'operator', 'nobody'];
/** What a paper rests on: it goes by the operator's word alone, and with no folder above it. */
export const FINISHED = ['final', 'support'];
const more = (list, most = 4) => `${list.slice(0, most).join(', ')}${list.length > most ? ` and ${list.length - most} more` : ''}`;
const hours = (ms) => ms / 3_600_000;
/** Below these, in a place of its own, everything can be made again by running it again. */
const SCRATCH = /^(tmp|temp|cache|\.?pytest_tmp)(\/|$)/i;
const cachePath = (path) => path.toLowerCase().split('/').some((name) => CACHE_NAMES.includes(name));

/**
 * Looks at one folder. `target`: {root (as on the disk), key, place?, keep: [], copies: [{from, to}],
 * rebuild: [{path, by}]}. `deps`: {policy, places (live records), caller: {place ids it answers for} | 'operator',
 * processes(), jobs(key), references(key), relied(key), cloud(from, to, files), now}.
 * Returns {checks, verdict, size, files: [rows for the list], copies: [{for, by}], fingerprint, trees}.
 */
/** Whose a place is and whether it is over: [fine, what is to be said, who may decide otherwise]. `mine`: the caller answers for it, or is the operator. */
export function standing(place, mine) {
  if (place === undefined) return [false, 'nobody registered it', 'operator'];
  // In use is in use, whoever asks: its window closes it first.
  if (place.state === 'open' && place.session_id !== undefined) return [false, mine ? 'it is still in use: close it first' : `${place.owner ?? 'another window'} uses it: ask that window`, 'nobody'];
  if (!mine) return [false, `it is ${place.owner ?? 'nobody'}’s`, 'operator'];
  if (place.transition) return [false, 'it is from before the register: whose it is was not settled', 'operator'];
  if (place.adopted && place.adopted !== 'made') return [false, 'it was there before it was registered', 'operator'];
  if (place.state === 'kept') return [false, 'it was kept on purpose', 'operator'];
  if (place.state === 'open') return [false, 'nobody claimed it', 'operator'];
  if (FINISHED.includes(place.kind)) return [false, 'finished results', 'operator'];
  return [true, `${place.owner ?? ''}, over`];
}

/**
 * What speaks against it now and did not when the plan was made: whoever said yes to the plan did
 * not say it to that. Of files that are only here also which ones counts, as their note has it.
 */
export const worse = (then, now) => now.filter((each) => !each.ok && !then.some((before) => before.n === each.n && !before.ok && (each.n !== 7 || before.note === each.note))).map((each) => each.note);

/** Whether there is nothing of that name in the folder: only the disk saying so counts. */
function goneFrom(root, path) {
  try { lstatSync(long(join(root, path))); return false; } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return false; }
  // Nor when the folder itself is away just then.
  return existsSync(long(root));
}

/** Why a folder stays whoever asks: set so at the console, protected itself, or holding what is; undefined when it may go. */
export function protectedBy(key, place, policy, marked = () => []) {
  const set = marked(key) ?? [];
  if (set.length > 0) return `the operator set it to stay at the console: ${more(set)}`;
  const guard = protectionOf(key, policy);
  if (guard !== undefined && !(guard.level === 'tree' && place !== undefined && place.created_here === true && guard.key !== key)) return `protected: ${guard.note ?? shown(guard.key)}`;
  const inside = protectedIn(key, policy);
  return inside.length > 0 ? `holds what is protected: ${more(inside.map((each) => shown(each.key)))}` : undefined;
}

export async function examine(target, deps) {
  const { root, key, place, keep = [] } = target;
  const { policy, places } = deps;
  const now = deps.now ?? Date.now();
  const checks = [];
  const check = (n, ok, note, who = 'nobody') => checks.push({ n, ok, ...(ok ? {} : { who }), note });
  const end = (extra = {}) => {
    const held = checks.filter((each) => !each.ok);
    const worst = held.reduce((rank, each) => Math.max(rank, RANK.indexOf(each.who)), extra.least ?? 1);
    return { checks, verdict: RANK[worst], copies: [], files: [], trees: [], size: { files: 0, bytes: 0 }, fingerprint: '', ...extra };
  };

  // Paths that are no folder of anybody's.
  if (typeof key !== 'string' || !/^[a-z]:\//.test(key) || localKey(key).key !== key || localKey(root).key !== key || /[*?]/.test(key) || key.split('/').includes('..')) { check(2, false, 'this is no single folder on this computer'); return end(); }
  if (isDriveRoot(key) || policy.work_roots.includes(key) || policy.projects.some((each) => within(each.key, key))) { check(2, false, 'a drive, a work area or a project is not removed'); return end(); }

  // The name of a folder behind a link is not where its files lie: what is protected there would not be seen.
  const real = await realPlace(root);
  if (real !== undefined && localKey(real).key !== key) { check(2, false, `it lies behind a link, and is really ${real}: name it by that path`); return end(); }

  // 2. Protected: at it, above it, below it.
  const held = protectedBy(key, place, policy, deps.marked);
  check(2, held === undefined, held ?? 'nothing protected');
  const guard = held === undefined || (deps.marked?.(key) ?? []).length > 0 ? undefined : protectionOf(key, policy);
  if (guard !== undefined && guard.level !== 'all' && guard.fixed !== true) checks.at(-1).way = true;

  // 1. Whose, and over.
  const mine = deps.caller === 'operator' || (place !== undefined && deps.answers(place));
  const whose = standing(place, mine);
  // Let go by name by the user, in the window that asks: that it is from before, or nobody's, is settled then.
  const settled = !whose[0] && whose[2] === 'operator' && (place === undefined || mine) && !FINISHED.includes(place?.kind) && deps.letGo?.(key) === true;
  check(1, ...(settled ? [true, 'the user let it go by name'] : whose));

  const kind = await kindOf(root);
  if (kind === undefined) {
    // A drive that is not there just now is no folder that is gone.
    if (!existsSync(root.slice(0, 3))) { check(9, false, 'its drive is not there just now'); return end(); }
    // Nothing would go, so the operator is not asked whose it was. One in use, and a result that is gone, is told all the same.
    const own = checks.find((each) => each.n === 1);
    if (!own.ok && own.who === 'operator' && place !== undefined && place.state !== 'kept' && !FINISHED.includes(place.kind)) Object.assign(own, { ok: true, who: undefined, note: 'nothing is there to ask about' });
    check(9, true, 'nothing is there any more');
    return end({ missing: true });
  }

  // What is in it. Everything is read: what cannot be seen is not known to be worthless.
  const kept = keptOf(keep);
  const stays = (path) => kept.some((each) => within(path.toLowerCase(), each));
  const files = [];
  // Said after the plan was made, or in a place inside it.
  const said = staysIn(key, places, place?.data?.keep);
  if (said.includes('')) check(3, false, 'all of it is to stay: so said the owner of the folder around it');
  const unheard = said.filter((each) => each !== '' && !stays(each));
  if (unheard.length > 0) check(3, false, `${more(unheard)} is to stay, as its owner said, and this plan does not say so: make a new plan`);
  let seen;
  try { seen = await inventory(root, { skip: stays, list: (file) => files.push(file) }); } catch (error) { check(6, false, `it could not be read whole (${error.code ?? error.message}): what was not seen is not removed`); return end(); }
  const size = { files: seen.files, bytes: seen.bytes, newest: seen.newest, links: seen.links.length, hard: seen.hard };
  const sealed = files.find((file) => file.path.toLowerCase().includes(SEALED_NAME));
  if (sealed !== undefined) check(2, false, `holds sealed data: ${sealed.path}`);
  check(9, true, seen.links.length + seen.hard.files === 0 ? 'no links' : `${seen.links.length} link(s) are undone and not entered; ${seen.hard.files} hard link(s), ${(seen.hard.bytes / GB).toFixed(2)} GB that does not come free`);

  // 3. Others' places, locks, worktrees.
  const others = places.filter((each) => each.key !== key && within(each.key, key) && !stays(each.key.slice(key.length + 1)));
  const finished = others.filter((each) => FINISHED.includes(each.kind));
  const foreign = others.filter((each) => deps.caller === 'operator' ? each.state === 'open' : !deps.answers(each) || each.state === 'open' || each.state === 'kept');
  const trees = [];
  for (const repo of seen.repos) {
    const at = repo === '.' ? root : `${root}/${repo}`;
    trees.push({ at: repo === '.' ? '' : repo, root: at, ...(await checkout(at)) });
  }
  const tracked = (path) => trees.some((tree) => (tree.at === '' || within(path, tree.at)) && !tree.loose?.some((loose) => within(path, tree.at === '' ? loose : `${tree.at}/${loose}`)));
  const locks = seen.locks.filter((path) => !tracked(path) && !/(^|\/)\.git\//.test(path) && !cachePath(path));
  const gitLocks = seen.locks.filter((path) => /(^|\/)\.git\/(index|HEAD|config|packed-refs|shallow)\.lock$/.test(path));
  const hanging = trees.flatMap((tree) => (tree.hangs ?? []).filter((each) => !within(localKey(each).key ?? '', key)));
  // A worktree is one thing to git: it goes whole, or stays whole.
  const split = trees.filter((tree) => tree.kind === 'worktree').map((tree) => kept.find((each) => tree.at === '' || within(each, tree.at.toLowerCase()))).find((each) => each !== undefined);
  if (deps.cut === true) check(3, false, 'the register could not be read whole: what is registered in it is not known');
  else if (finished.length > 0) check(3, false, `holds finished results: ${more(finished.map((each) => `${each.id} (${shown(each.key)})`))}. Move them out, or name them in keep`);
  else if (split !== undefined) check(3, false, `“${split}” is to stay and lies in a worktree, which goes whole: move it to out first, or keep the whole worktree`);
  else if (foreign.length > 0) check(3, false, `holds ${foreign.length} place(s) of others or in use: ${more(foreign.map((each) => `${each.id} (${each.owner ?? 'nobody'})`))}`);
  else if (locks.length + gitLocks.length > 0) check(3, false, `lock file(s), also an empty one counts: ${more([...locks, ...gitLocks])}. Is a program at work there? If not, remove the lock itself first`);
  else if (hanging.length > 0) check(3, false, `worktrees elsewhere hang on its repository: ${more(hanging)}`);
  else check(3, true, 'no place of others, no lock, no worktree of others');

  // 4. In use: processes, jobs, a fresh write.
  const running = await deps.processes();
  const busy = running.filter((each) => names(each.text, key));
  const jobs = await deps.jobs(key);
  const quiet = policy.quiet_hours ?? 24;
  const fresh = seen.newest > 0 && hours(now - seen.newest) < quiet;
  // Its own, made by the register and ended by its owner: the fresh write is the end of its work.
  const justOver = place !== undefined && place.created_here === true && place.state !== 'open' && (deps.caller === 'operator' || deps.answers(place));
  if (running.some((each) => each.unknown === true)) check(4, false, 'which programs are running could not be read: whether one uses it is not known');
  else if (busy.length > 0) check(4, false, `in use by ${more(busy.map((each) => `${each.name} (${each.pid})`))}`);
  else if (jobs.length > 0) check(4, false, `job(s) read or write it: ${more(jobs)}`);
  else if (fresh && !justOver) check(4, false, `written ${hours(now - seen.newest).toFixed(1)} h ago, less than ${quiet} h`);
  else check(4, true, 'no process, no job');

  // 5. Read by finished work.
  const reads = await deps.references(key);
  if (reads.pending) check(5, false, `the list of what scripts and reports read is being made (${reads.pending}): plan again in a few minutes`);
  else if (reads.hard.length > 0) check(5, false, `read or named by finished work: ${more(reads.hard.map(shown))}. Move the files there first`);
  else check(5, true, reads.soft.length === 0 ? 'nothing names it' : `named in ${reads.soft.length} other file(s): ${more(reads.soft.map(shown), 3)}`);

  // 6 and 7. Every file: made again, or the same elsewhere, or only here.
  const row = new Map();
  const scratch = place !== undefined && place.created_here === true;
  // The temporary folders of the places AGORA made in it for sub-agents are that as well.
  const inner = others.filter((each) => each.created_here === true).map((each) => each.key.slice(key.length + 1));
  const temporary = (low) => SCRATCH.test(low) || inner.some((each) => low.startsWith(`${each}/`) && SCRATCH.test(low.slice(each.length + 1)));
  const disposable = place !== undefined && ['cache', 'trial'].includes(place.kind) && scratch;
  const replaced = await replacedBy(place, places);
  const rebuilt = [];
  for (const given of target.rebuild ?? []) {
    const path = given.path.replaceAll('\\', '/').replace(/^\.\/|\/+$/g, '').toLowerCase();
    // Said of what went since, with the folder of a sub-agent for one: nothing rests on it any more. An empty folder is there, and one that cannot be looked at may be.
    if (path !== '' && !files.some((file) => within(file.path.toLowerCase(), path)) && goneFrom(root, given.path)) continue;
    const found = await provenBy(given.by, key);
    if (found === undefined) check(6, false, `“${given.by}” is no file outside the folder and no commit that can be found: say what makes ${given.path || 'it'} again`);
    else rebuilt.push({ path, by: found });
  }
  const marks = new Map(trees.map((tree) => [tree, { loose: (tree.loose ?? []).map((each) => each.toLowerCase()), edited: new Set((tree.edited ?? []).map((each) => each.toLowerCase())) }]));
  for (const file of files) {
    const low = file.path.toLowerCase();
    const tree = trees.filter((each) => each.at === '' || within(low, each.at.toLowerCase())).sort((left, right) => right.at.length - left.at.length)[0];
    const own = tree === undefined ? undefined : tree.at === '' ? file.path : file.path.slice(tree.at.length + 1);
    if (cachePath(file.path)) row.set(file, ['cache', 'made again by its tool']);
    else if (tree !== undefined && tree.safe && (own === '.git' || own.startsWith('.git/'))) row.set(file, ['code', `git, ${tree.kind} at ${tree.head?.slice(0, 10)}`]);
    else if (tree !== undefined && tree.safe && !marks.get(tree).loose.some((loose) => within(own.toLowerCase(), loose)) && !marks.get(tree).edited.has(own.toLowerCase())) row.set(file, ['code', `commit ${tree.head.slice(0, 10)}`]);
    else if (scratch && temporary(low)) row.set(file, ['scratch', 'temporary by its place']);
    else if (scratch && /(^|\/)place\.json$/.test(low) && (low === 'place.json' || others.some((each) => each.key === `${key}/${low.slice(0, -11)}`))) row.set(file, ['scratch', 'AGORA’s mark']);
    else if (disposable) row.set(file, [place.kind, `registered as ${place.kind}`]);
    else {
      const by = rebuilt.find((each) => each.path === '' || within(low, each.path));
      if (by !== undefined) row.set(file, ['made', `made again by ${by.by}`]);
    }
  }
  const copies = [];
  for (const given of target.copies ?? []) {
    const from = given.from.replaceAll('\\', '/').replace(/^\.\/|\/+$/g, '');
    const wanted = files.filter((file) => !row.has(file) && (from === '' || within(file.path.toLowerCase(), from.toLowerCase())));
    if (wanted.length === 0) continue;
    const local = localKey(given.to);
    // The plan reserved this copy by name before the last look; one that is found only now was not.
    const proven = local.key === undefined ? await deps.cloud(root, from, given.to, wanted) : await sameOnDisk(root, from, given.to, local.key, key, wanted);
    for (const [file, how] of proven.same) row.set(file, ['copy', how]);
    if (proven.same.size > 0) copies.push({ for: key, by: proven.key });
    if (proven.fault !== undefined) check(6, false, `${given.to}: ${proven.fault}`);
  }
  const alone = files.filter((file) => !row.has(file));
  const weight = alone.reduce((sum, file) => sum + file.bytes, 0);
  if (trees.some((tree) => !tree.safe)) check(6, false, `git: ${trees.filter((tree) => !tree.safe).map((tree) => `${tree.at || 'the folder'}: ${tree.why}`).join('; ')}`);
  else if (trees.some((tree) => tree.edited?.length > 0)) check(6, false, `git: ${trees.filter((tree) => tree.edited?.length > 0).map((tree) => `${tree.edited.length} changed file(s) in ${tree.at || 'the checkout'} (${more(tree.edited, 2)})`).join('; ')}: commit them on a branch, or undo them, first`);
  else if (alone.length === 0) check(6, true, 'every file can be made again or lies elsewhere with the same check value');
  if (alone.length > 0) {
    const what = `${alone.length} file(s), ${(weight / GB).toFixed(2)} GB, are only here: ${more(alone.map((file) => file.path || shown(key)), 3)}`;
    if (replaced) check(7, false, `${what}. ${place.superseded_by} took their place`, 'owner');
    else check(7, false, `${what}. Say where the same files are (copies), what makes them again (rebuild), keep them, or back them up`, 'operator');
  } else check(7, true, 'nothing is only here');

  // 8. What went because of this copy.
  const leaning = await deps.relied(key);
  if (leaning.length > 0) check(8, false, `this copy is why ${more(leaning.map((each) => each.removed))} was or is to be removed: it is the one that stays`);
  else check(8, true, 'no other copy was given up for this one');

  const reasons = new Set([...row.values()].map(([name]) => name));
  const plain = alone.length === 0 && [...reasons].every((name) => ['cache', 'code', 'scratch'].includes(name)) && trees.every((tree) => tree.merged) && (place?.kind === 'worktree' || place?.kind === 'cache' || place?.kind === 'work' || place?.kind === 'trial');
  return end({
    least: plain || place?.kind === 'cache' ? 0 : 1,
    size, copies, trees, fingerprint: seen.fingerprint,
    files: files.map((file) => ({ ...file, class: row.get(file)?.[0] ?? 'only here', why: row.get(file)?.[1] ?? '' })),
  });
}

/** Whether something newer took the place of this one and is there to this day. */
export async function replacedBy(place, places) {
  if (place?.superseded_by === undefined || FINISHED.includes(place.kind)) return false;
  const next = places.find((each) => each.id === place.superseded_by);
  if (next === undefined || ['removed', 'cleaning'].includes(next.state)) return false;
  return (next.store ?? 'local') !== 'local' || await kindOf(next.root) !== undefined;
}

/**
 * What owners said stays in the folder `key`, as paths below it: `own`, of its own place, and what
 * was said of the places in it and of those around it. '' means all of it.
 */
export function staysIn(key, places, own = []) {
  const said = [];
  const add = (path, at) => {
    const below = belowOf(path, { key: at }) ?? path;
    const full = below === '' ? at : `${at}/${below}`;
    if (within(key.toLowerCase(), full.toLowerCase())) said.push('');
    else if (within(full.toLowerCase(), key.toLowerCase())) said.push(full.slice(key.length + 1));
  };
  for (const path of Array.isArray(own) ? own : []) add(path, key);
  for (const each of places) {
    if (each.key === key || each.state === 'removed' || !Array.isArray(each.data?.keep) || !(within(each.key, key) || within(key, each.key))) continue;
    for (const path of each.data.keep) add(path, each.key);
  }
  return said.filter((path, at) => said.findIndex((each) => each.toLowerCase() === path.toLowerCase()) === at);
}

/** A command line or a text as keys are written: lower-case, forward slashes, every way to say a drive the same. */
export const evened = (text) => String(text ?? '').toLowerCase().replace(/[\\/]+/g, '/').replace(/\/(?:mnt|cygdrive)\/([a-z])(?=\/)/g, '$1:').replace(/(^|[\s"'=,;(])\/([a-z])(?=\/)/g, '$1$2:');
/** Whether an evened text names a folder, or something in it; a longer name that only begins alike does not count. */
export function names(text, key) {
  for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
    const next = text[at + key.length];
    if (next === undefined || !/[\p{L}\p{N}_.$~@+-]/u.test(next) || (next === '.' && !/[\p{L}\p{N}]/u.test(text[at + key.length + 1] ?? ''))) return true;
  }
  return false;
}

/** What says how something is made again: a file outside the folder, or repo@commit. */
async function provenBy(by, key) {
  const text = String(by ?? '').trim();
  const commit = /^(.*)@([0-9a-f]{7,40})$/i.exec(text);
  if (commit !== null) return localKey(commit[1]).key !== undefined && !within(localKey(commit[1]).key, key) && (await holdsCommit(commit[1], commit[2])) ? text : undefined;
  const at = localKey(text);
  return at.key !== undefined && /^[a-z]:\//.test(at.key) && !within(at.key, key) && !touches(at.key, key) && existsSync(text) ? text : undefined;
}

/** The files of `wanted` that lie below `to` with the same content, read on both sides. */
async function sameOnDisk(root, from, to, toKey, key, wanted) {
  const same = new Map();
  if (within(toKey, key)) return { same, key: toKey, fault: 'a copy inside the folder itself is none' };
  if (within(key, toKey)) return { same, key: toKey, fault: 'the folder above it is no copy' };
  // By another name for the folder itself, or for something in it, every file is "the same".
  const real = await realPlace(to);
  const end = real === undefined ? undefined : localKey(await fs.realpath(to).catch(() => real)).key;
  if (end !== undefined && (within(end, key) || within(key, end))) return { same, key: toKey, fault: `${to} leads back into the folder itself: that is no copy` };
  const single = (await kindOf(to)) === 'file';
  let other = 0;
  for (const file of wanted) {
    const below = from === '' ? file.path : file.path.slice(from.length).replace(/^\//, '');
    const there = single ? to : `${to}/${below}`;
    try {
      const seen = await inventory(there);
      // The same file under another name (a hard link, a folder behind a link) is no second copy, and a link is no file.
      if (!seen.file || seen.bytes + seen.hard.bytes !== file.bytes || await identity(there, { follow: true }) === await identity(file.path === '' ? root : `${root}/${file.path}`, { follow: true })) { other += 1; continue; }
      const [here, far] = await Promise.all([sumOf(file.path === '' ? root : `${root}/${file.path}`), sumOf(there)]);
      if (here === far) same.set(file, `${shown(localKey(there).key)} sha256 ${here.slice(0, 16)}`);
      else other += 1;
    } catch { other += 1; }
  }
  return { same, key: toKey, ...(other > 0 ? { fault: `${other} of ${wanted.length} file(s) are not there with the same content (the same name and size is not enough)` } : {}) };
}

/** Whether the folder a plan was made for may be a new folder in a drive's root: for the words of a plan. */
export const rootLevel = (key) => inDriveRoot(key);
