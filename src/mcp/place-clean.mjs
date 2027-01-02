// Plans and removals. A plan is a list with a number; a removal takes only that number, looks at
// everything again, and does nothing else. What it is doing stands in a journal before it is
// done, so that a removal broken off half-way is finished, or undone, at the next start.
//
//   plan    every check (place-check.mjs), the sizes, who decides, and for large folders a list of
//           every file (CSV) with one page for people (Markdown), in AGORA's own data folder
//   clean   reserve the copies it relies on -> check again -> mark the record (one of two cleaners
//           wins) -> move the parts aside (a folder in use cannot be moved: that is the last check)
//           -> look that nothing new is in them -> settle the copies for good -> remove -> record
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, promises as fs } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { examine, staysIn, worse } from './place-check.mjs';
import { identity, inventory, keptOf, kindOf, long, partsWithout, removeTree } from './place-disk.mjs';
import { pruneWorktrees, removeWorktree } from './place-git.mjs';
import { shown, within } from './place-paths.mjs';

const DAY = 86_400_000;
const PLAN_MS = DAY;
const KEEP_LISTS_MS = 60 * DAY;
const GB = 1024 ** 3;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
export const ASIDE = '.acm-clean-';
const size = (bytes) => (bytes >= GB ? `${(bytes / GB).toFixed(2)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`);

/** Why one stays whose removal was ordered: said of it since. */
export const OTHER_WORD = 'something else was said of it while it was looked at';
export class PlaceError extends Error {
  constructor(code, message, status = 409, details = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** Text into a file in one step: a reader never sees half of it. */
export function writeWhole(path, text) {
  const part = `${path}.${process.pid}.part`;
  writeFileSync(part, text);
  for (let attempt = 0; ; attempt += 1) {
    try { renameSync(part, path); return; } catch (error) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) { rmSync(part, { force: true }); throw error; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
    }
  }
}

/**
 * `deps`: what place-check needs, as `facts(who)`; `register`: {get(id), find(key), add(fields),
 * change(id, version, action, set, detail), vouch(entry)}; `guarded(key, place)`: why it stays by what is set just now (protectedBy); `big()`: the size from which a list is written.
 */
export function startCleaner({ dir, facts, guarded = () => undefined, register, big = () => ({ bytes: GB, files: 5000 }), ledger = async () => undefined, say = () => undefined, now = () => Date.now(), fault = () => undefined }) {
  const plans = join(dir, 'plans');
  const lists = join(dir, 'lists');
  const journals = join(dir, 'journal');
  for (const each of [plans, lists, journals]) mkdirSync(each, { recursive: true });
  const running = new Map();
  const planFile = (id) => join(plans, `${id}.json`);
  const journalFile = (id, index) => join(journals, `${id}-${index}.json`);
  // Every file that may go, for a removal that is taken up again: what is not in it came later.
  const knownFile = (id, index) => join(journals, `${id}-${index}.known`);
  const forget = (id, index) => { for (const file of [journalFile(id, index), knownFile(id, index)]) rmSync(file, { force: true }); };
  const stamp = (file) => `${file.bytes} ${file.modified}`;
  const read = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
  const store = (doc) => writeWhole(planFile(doc.plan_id), JSON.stringify(doc));

  function load(id) {
    if (!/^pln_[0-9a-f]{10}$/.test(String(id ?? ''))) throw new PlaceError('INVALID_ARGUMENT', 'clean takes the number of a plan (pln_…): a path, a name or a pattern is not one', 400);
    const doc = read(planFile(id));
    if (doc === undefined) throw new PlaceError('NOT_FOUND', `there is no plan ${id}: it was carried out long ago, or never made`, 404);
    return doc;
  }

  /** The list of every file and the page for people. */
  async function writeLists(id, looked) {
    const csv = createWriteStream(join(lists, `${id}.csv`), { encoding: 'utf8' });
    const cell = (value) => (/[",\r\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value));
    csv.write('\uFEFFpath,bytes,files,last_write,class,copy_and_check,named_by,decision,reason\n');
    const page = [`# 待清目录 / Folders to remove: ${id}`, '', '| 目录 Folder | 大小 Size | 文件 Files | 是什么 What | 能否恢复 Can it come back | 建议 Advice |', '|---|---:|---:|---|---|---|'];
    for (const { target, found } of looked) {
      const named = found.checks.find((check) => check.n === 5)?.note ?? '';
      const go = found.verdict === 'nobody' ? 'stays' : found.verdict === 'operator' ? 'the operator decides' : 'removed';
      const groups = new Map();
      for (const file of found.files) {
        if (!csv.write(`${[shown(target.key) + (file.path === '' ? '' : `\\${file.path.replaceAll('/', '\\')}`), file.bytes, 1, new Date(file.modified).toISOString(), file.class, file.why, '', go, ''].map(cell).join(',')}\n`)) await once(csv, 'drain');
        const first = file.path.includes('/') ? file.path.split('/')[0] : '.';
        const group = groups.get(first) ?? { bytes: 0, files: 0, classes: new Map() };
        group.bytes += file.bytes; group.files += 1;
        group.classes.set(file.class, (group.classes.get(file.class) ?? 0) + 1);
        groups.set(first, group);
      }
      const held = found.checks.filter((check) => !check.ok).map((check) => check.note);
      csv.write(`${[shown(target.key), found.size.bytes, found.size.files, found.size.newest ? new Date(found.size.newest).toISOString() : '', 'total', '', named, go, held.join('; ')].map(cell).join(',')}\n`);
      const words = { 'only here': '只此一份 only here', code: 'git 里有 in git', cache: '缓存 cache', scratch: '临时 scratch', copy: '别处有相同副本 same copy elsewhere', made: '可重新生成 can be made again', trial: '试跑 trial' };
      const back = (classes) => (classes.has('only here') ? '**不能 no**' : classes.has('copy') ? '从副本 from the copy' : '重新生成 by running it again');
      for (const [name, group] of [...groups].sort((left, right) => right[1].bytes - left[1].bytes).slice(0, 12)) {
        page.push(`| ${shown(target.key)}${name === '.' ? '' : `\\${name}`} | ${size(group.bytes)} | ${group.files} | ${[...group.classes.keys()].map((each) => words[each] ?? each).join(', ')} | ${back(group.classes)} | ${go === 'removed' ? '可清 remove' : go === 'stays' ? '先保留 keep for now' : '请决定 decide'} |`);
      }
      if (held.length > 0) page.push('', `${shown(target.key)}:`, ...held.map((each) => `- ${each}`), '');
    }
    csv.end();
    await once(csv, 'finish');
    writeFileSync(join(lists, `${id}.md`), `${page.join('\n')}\n`);
    return { list: join(lists, `${id}.csv`), page: join(lists, `${id}.md`) };
  }

  /**
   * Looks at `targets` ({root, key, place?, keep, copies, rebuild}) for `who` ('operator' or
   * {name, answers(place)}) and keeps what was found under a number.
   */
  async function plan(targets, who, { note } = {}) {
    const looked = [];
    for (const target of targets) looked.push({ target, found: await examine(target, await facts(who)) });
    const id = `pln_${randomBytes(5).toString('hex')}`;
    const total = { bytes: looked.reduce((sum, { found }) => sum + found.size.bytes, 0), files: looked.reduce((sum, { found }) => sum + found.size.files, 0) };
    const limit = big();
    const files = total.bytes >= limit.bytes || total.files >= limit.files ? await writeLists(id, looked) : {};
    const doc = {
      plan_id: id, made_at: new Date(now()).toISOString(), by: who === 'operator' ? 'operator' : who.name, ...(note === undefined ? {} : { note }), ...files, total,
      targets: looked.map(({ target, found }) => ({
        place_id: target.place?.id, root: target.root, key: target.key, keep: target.keep ?? [], copies_given: target.copies ?? [], rebuild: target.rebuild ?? [],
        verdict: found.verdict, checks: found.checks, size: found.size, fingerprint: found.fingerprint, copies: found.copies, missing: found.missing === true,
      })),
    };
    store(doc);
    return doc;
  }

  /** What a plan says, for whoever asked for it. */
  function brief(doc) {
    return {
      plan_id: doc.plan_id, ...(doc.list === undefined ? {} : { list: doc.list, page: doc.page }),
      targets: doc.targets.map((target) => ({
        ...(target.place_id === undefined ? {} : { place: target.place_id }), path: shown(target.key), files: target.size.files, size: size(target.size.bytes),
        decides: { auto: 'nobody: it goes by itself', owner: 'you: place clean with this plan', operator: 'the operator (place clean asks them)', nobody: 'nothing to decide yet: put right what holds it' }[target.verdict],
        ...(target.checks.some((check) => !check.ok) ? { holds: target.checks.filter((check) => !check.ok).map((check) => check.note) } : {}),
        // What is on the list of what stays is no dead end: the user can let it go by name.
        ...(target.checks.some((check) => check.way === true) ? { way: `ask the user in this conversation; with their yes: place config ${JSON.stringify({ unprotect: [shown(target.key)], user_said: 'their words' })}` } : {}),
        ...(target.size.hard?.files > 0 || target.size.links > 0 ? { links: target.checks.find((check) => check.n === 9)?.note } : {}),
        ...(target.keep.length > 0 ? { stays: target.keep } : {}),
        ...(target.result === undefined ? {} : { result: target.result }),
      })),
    };
  }

  async function move(from, to) {
    for (let attempt = 0; ; attempt += 1) {
      try { await fs.rename(long(from), long(to)); return undefined; } catch (error) {
        if (error.code === 'ENOENT') return 'ENOENT';
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        if (attempt >= 4) return error.code;
        await pause(200 * (attempt + 1));
      }
    }
  }
  /** Puts back what was moved aside: nothing was removed yet. The paths that could not go back, because something else is there now. */
  async function undo(journal) {
    const left = [];
    for (const part of journal.parts) {
      const there = await identity(part.to);
      if (there === undefined || (part.id !== undefined && there !== part.id)) continue;
      if (await kindOf(part.from) !== undefined || await move(part.to, part.from) !== undefined) left.push(part);
    }
    return left;
  }
  /** `mine`: filled with the copies named first in this try; only those are taken back whole when nothing went (an earlier try may have taken some). */
  const vouch = async (copies, plan_id, state, mine) => {
    for (const copy of copies) {
      const answer = await register.vouch({ for_key: copy.for, by_key: copy.by, plan_id, state, ...(state === 'dropped' && mine?.has(copy) ? { undo: true } : {}) });
      if (state === 'planned' && answer?.was_done !== true) mine?.add(copy);
    }
  };

  const authority = (who) => (who === 'operator' ? 2 : 1);
  /** Who a record names: with the operator's authority also a session, where the operator left such a thing to it. A name, and no authority. */
  const nameOf = (who, doc) => (who === 'operator' ? doc.asked ?? 'operator' : who.name);
  const RANK = { auto: 0, owner: 1, operator: 2, nobody: 3 };

  async function cleanOne(doc, index, who) {
    const target = doc.targets[index];
    if (target.result?.state === 'removed') return target.result;
    const settle = (result) => { target.result = result; store(doc); return result; };
    const begun = read(journalFile(doc.plan_id, index));
    if (begun?.phase === 'deleting') return settle(await finish(begun, true));
    if (begun !== undefined) { const back = await putBack(begun); if (back !== undefined) return settle(back); }
    // The copies first: from here on nobody can begin to remove one, and only then they are read once more.
    let result;
    const gone = { any: false };
    const mine = new Set();
    try {
      await vouch(target.copies, doc.plan_id, 'planned', mine);
      result = await cleanChecked(doc, index, who, gone);
    } catch (error) {
      if (!['COPY_RELIED_ON', 'COPY_GOES'].includes(error.code)) throw error;
      result = { state: 'stays', code: error.code, holds: [String(error.message).slice(0, 300)] };
    } finally {
      // Where some of it went already, the copies it went for stay reserved.
      if (!gone.any && (result === undefined || result.state === 'stays')) await vouch(target.copies, doc.plan_id, 'dropped', mine).catch(() => undefined);
    }
    return settle(result);
  }

  /** The removal of one folder, its copies reserved: {state, ...}. 'stays' means that it is there as it was; `gone.any` is set with the first file that goes. */
  async function cleanChecked(doc, index, who, gone) {
    const target = doc.targets[index];
    let place = target.place_id === undefined ? await register.find(target.key) : await register.get(target.place_id);
    if (place?.state === 'removed') return { state: 'removed', note: 'it was removed before' };
    const given = { root: target.root, key: target.key, place, keep: target.keep, copies: target.copies_given, rebuild: target.rebuild };
    const found = await examine(given, await facts(who));
    if (RANK[found.verdict] > authority(who)) {
      return { state: 'stays', code: found.verdict === 'operator' ? 'OPERATOR_DECIDES' : 'HELD', holds: found.checks.filter((check) => !check.ok && RANK[check.who] > authority(who)).map((check) => check.note) };
    }
    if (found.missing) {
      if (place !== undefined) await register.change(place.id, place.version, 'found gone', { state: 'removed' }, { by: nameOf(who, doc), plan: doc.plan_id });
      return { state: 'removed', note: 'nothing was there any more' };
    }
    const newly = worse(target.checks ?? [], found.checks);
    if (newly.length > 0) return { state: 'stays', code: 'CHANGED', holds: newly };
    if (found.fingerprint !== target.fingerprint) return { state: 'stays', code: 'CHANGED', holds: [`it changed since the plan (${target.size.files} files then, ${found.size.files} now): make a new plan`] };
    const unsaid = found.copies.find((copy) => !target.copies.some((each) => each.for === copy.for && each.by === copy.by));
    if (unsaid !== undefined) return { state: 'stays', code: 'CHANGED', holds: [`the copy at ${unsaid.by} was not in the plan: make a new plan`] };
    // Of two that clean the same place one gets past this line.
    const before = place?.state;
    if (place === undefined) place = await register.add({ root: target.root, key: target.key, state: 'asking', transition: true, purpose: 'removed by the operator' });
    place = await register.change(place.id, place.version, 'cleaning', { state: 'cleaning' }, { by: nameOf(who, doc), plan: doc.plan_id });
    const back = async (action, detail) => { place = await register.change(place.id, place.version, action, { state: before === undefined || before === 'cleaning' ? 'closed' : before }, detail); };
    // Said while the folder was being looked at. From here on nobody can say it any more (see close).
    const kept = keptOf(target.keep);
    const last = await facts(who);
    const heard = [...staysIn(target.key, last.places, place.data?.keep).filter((each) => each === '' || !kept.some((one) => within(each.toLowerCase(), one))), ...(last.marked?.(target.key) ?? [])];
    if (heard.length > 0) { await back('not removed', { plan: doc.plan_id }); return { state: 'stays', code: 'CHANGED', holds: [`${heard.slice(0, 3).join(', ') || 'all of it'} is to stay, as its owner said meanwhile: make a new plan`] }; }
    if (doc.still?.() === false) { await back('not removed', { plan: doc.plan_id }); return { state: 'stays', code: 'CHANGED', holds: [OTHER_WORD] }; }
    const journal = { plan_id: doc.plan_id, index, who: nameOf(who, doc), place_id: place.id, before, phase: 'moving', parts: [], size: found.size, copies: found.copies, keep: target.keep, root: target.root, key: target.key };
    const write = () => writeWhole(journalFile(doc.plan_id, index), JSON.stringify(journal));
    // Right before anything goes: the copies it goes for stay, and it is still wanted. Asked before the last look at the
    // files, for the copies are waited for, and once more after it, when nothing is waited for any more.
    let vouched = false;
    const settled = async () => {
      if (!vouched) { await vouch(found.copies, doc.plan_id, 'done'); vouched = true; }
      // One that was kept meanwhile is not being cleared any more, by the register.
      const said = (await register.get(place.id))?.state;
      const why = doc.still?.() === false || said !== 'cleaning' ? OTHER_WORD : guarded(target.key, place);
      if (why !== undefined) throw new PlaceError('CHANGED', why);
    };
    try {
      const known = new Map(found.files.map((file) => [file.path, stamp(file)]));
      // Nobody can write into what was moved aside any more by its name. What came in until then shows here.
      const strangeIn = async (part) => {
        let strange;
        const aside = await inventory(part.to, { list: (file) => {
          const path = [part.part, file.path].filter((each) => each !== '').join('/');
          if (strange === undefined && known.get(path) !== stamp(file)) strange = path;
        } });
        return aside.missing ? undefined : strange;
      };
      write();
      // A worktree is taken away by git, once it is sure that nobody works in it.
      for (const tree of found.trees.filter((each) => each.kind === 'worktree')) {
        const aside = `${tree.root}${ASIDE}${doc.plan_id.slice(4)}`;
        journal.parts = [{ from: tree.root, to: aside, part: tree.at, id: await identity(tree.root) }];
        write();
        const refused = await move(tree.root, aside);
        if (refused !== undefined) throw new PlaceError('IN_USE', `${shown(target.key)} is open in some program (${refused})`);
        const again = await inventory(aside);
        await move(aside, tree.root);
        journal.parts = [];
        write();
        if ((await inventory(tree.root)).fingerprint !== again.fingerprint) throw new PlaceError('CHANGED', 'it changed while it was looked at');
        // Git refuses a worktree with files of its own in it, as it should. These were looked at one
        // by one above, and whoever may decide about them has decided.
        for (const [nth, loose] of (tree.loose ?? []).entries()) {
          const row = found.files.filter((file) => { const own = tree.at === '' ? file.path : file.path.slice(tree.at.length + 1); return own === loose || own.startsWith(`${loose}/`); });
          if (row.length === 0) continue;
          // Moved aside, looked at, and only then removed, as everything else: it may have been written to since.
          const from = `${tree.root}/${loose.replace(/\/+$/, '')}`;
          const part = { from, to: `${from.slice(0, from.lastIndexOf('/'))}/${ASIDE}${doc.plan_id.slice(4)}-${index}-w${nth}`, part: [tree.at, loose.replace(/\/+$/, '')].filter((each) => each !== '').join('/'), id: await identity(from) };
          journal.parts = [part];
          write();
          const held = await move(part.from, part.to);
          if (held !== undefined && held !== 'ENOENT') throw new PlaceError('IN_USE', `${shown(target.key)}\\${part.part} is open in some program (${held})`);
          await settled();
          const strange = await strangeIn(part);
          if (strange !== undefined) throw new PlaceError('CHANGED', `it changed at the last moment (${strange}): make a new plan`);
          await settled();
          // From the first file that goes, what it goes for stays for good.
          gone.any = true;
          journal.begun = true;
          write();
          const { files, left } = await removeTree(part.to);
          gone.files = (gone.files ?? 0) + files;
          if (left.length > 0) throw new PlaceError('IN_USE', `${left.length} file(s) of ${shown(target.key)}\\${part.part} could not be removed (${left[0].error})`);
          // Whatever lies there from now on was not looked at.
          for (const file of row) known.delete(file.path);
          journal.parts = [];
          write();
        }
        // What git was told to take no notice of goes with the worktree, and git does not ask: one that was made since is seen here.
        await settled();
        fault('worktree', tree);
        const newer = await strangeIn({ to: tree.root, part: tree.at });
        if (newer !== undefined) throw new PlaceError('CHANGED', `it changed at the last moment (${newer}): make a new plan`);
        await settled();
        journal.begun = true;
        write();
        const taken = await removeWorktree(tree.main, tree.root);
        if (!taken.ok) {
          // It may have begun all the same.
          let there = 0;
          await inventory(tree.root, { list: () => { there += 1; } });
          const lost = [...known.keys()].filter((path) => tree.at === '' || path.startsWith(`${tree.at}/`)).length - there;
          if (lost > 0) { gone.any = true; gone.files = (gone.files ?? 0) + lost; }
        }
        if (!taken.ok) throw new PlaceError('GIT_REFUSED', `git keeps the worktree: ${taken.error}`);
        gone.any = true;
        await pruneWorktrees(tree.main);
      }
      if (await kindOf(target.root) !== undefined) {
        const parts = await partsWithout(target.root, target.keep);
        journal.parts = await Promise.all(parts.map(async (part, at) => {
          const from = part === '' ? target.root : `${target.root}/${part}`;
          return { from, to: `${from.slice(0, Math.max(from.lastIndexOf('/'), from.lastIndexOf('\\')))}/${ASIDE}${doc.plan_id.slice(4)}-${index}-${at}`, part, id: await identity(from) };
        }));
        write();
        fault('moving', journal);
        for (const part of journal.parts) {
          const refused = await move(part.from, part.to);
          if (refused !== undefined && refused !== 'ENOENT') throw new PlaceError('IN_USE', `${shown(target.key)}${part.part === '' ? '' : `\\${part.part}`} is open in some program (${refused}): nothing was removed`);
        }
        writeWhole(knownFile(doc.plan_id, index), JSON.stringify([...known]));
        await settled();
        for (const part of journal.parts) {
          const strange = await strangeIn(part);
          if (strange !== undefined) throw new PlaceError('CHANGED', `it changed at the last moment (${strange}): ${gone.any ? 'the rest stays' : 'nothing was removed'}; make a new plan`);
        }
        await settled();
        journal.phase = 'deleting';
        write();
      }
    } catch (error) {
      const held = await putBack(journal).catch((failed) => ({ state: 'cleaning', code: 'NOT_BACK', holds: [String(failed.message).slice(0, 300)] }));
      if (held !== undefined) return held;
      await back(gone.any ? 'removed in part' : 'not removed', { plan: doc.plan_id, why: String(error.message).slice(0, 300) }).catch(() => undefined);
      if (!(error instanceof PlaceError) && error.code === undefined) throw error;
      return { state: 'stays', code: error.code ?? 'FAILED', holds: [String(error.message).slice(0, 300), ...(gone.files > 0 ? ['a part of it was removed before that'] : [])] };
    }
    gone.any = true;
    return finish(journal);
  }

  /** What was moved aside goes back; undefined when all of it did, else the result that says where the rest lies. Its journal stays until then. */
  async function putBack(journal) {
    const left = await undo(journal);
    if (left.length === 0) { forget(journal.plan_id, journal.index); return undefined; }
    return { state: 'cleaning', code: 'NOT_BACK', holds: [`what is there was to stay, but ${shown(left[0].from)} is taken by something new, so that what was there lies at ${left[0].to}: move the new one away, and it goes back by itself`] };
  }

  /** The removal itself and its record; the way in after an interruption as well. */
  async function finish(journal, again = false) {
    const left = [];
    // Taken up again: only what was looked at then goes now. Who put something else there since gets it back untouched.
    if (again) {
      // Set to stay since: what is left of it goes back to where it was. Asked before and after all that is waited for.
      const stopped = async () => {
        const place = await register.get(journal.place_id);
        const why = place !== undefined && !['cleaning', 'removed'].includes(place.state) ? OTHER_WORD : guarded(journal.key, place);
        if (why === undefined) return undefined;
        const held = await putBack(journal);
        if (held !== undefined) return { ...held, holds: [why, ...held.holds] };
        if (place?.state === 'cleaning') await register.change(place.id, place.version, 'removed in part', { state: 'closed' }, { plan: journal.plan_id, why });
        return { state: 'stays', code: 'CHANGED', holds: [why, 'a part of it may be gone already'] };
      };
      const early = await stopped();
      if (early !== undefined) return early;
      await vouch(journal.copies, journal.plan_id, 'done');
      const known = new Map(read(knownFile(journal.plan_id, journal.index)) ?? []);
      for (const part of journal.parts) {
        const there = await identity(part.to);
        if (there === undefined) continue;
        let strange = part.id !== undefined && there !== part.id ? 'another folder' : undefined;
        if (strange === undefined) await inventory(part.to, { list: (file) => { const path = [part.part, file.path].filter((each) => each !== '').join('/'); if (known.get(path) !== stamp(file)) strange ??= path; } });
        if (strange !== undefined) return { state: 'cleaning', code: 'STRANGE', holds: [`${part.to} is what was to be removed of ${shown(journal.key)}, and holds something that was not there then (${strange}): nothing more is removed. Move that out, and the rest goes by itself`] };
      }
      const late = await stopped();
      if (late !== undefined) return late;
    }
    for (const part of journal.parts) {
      fault('deleting', part);
      const done = await removeTree(part.to);
      left.push(...done.left);
    }
    if (left.length > 0) {
      journal.tries = (journal.tries ?? 0) + 1;
      writeWhole(journalFile(journal.plan_id, journal.index), JSON.stringify(journal));
      return { state: 'cleaning', code: 'SOME_LEFT', holds: [`${left.length} file(s) could not be removed yet (${left[0].error}); it goes on by itself`] };
    }
    const place = await register.get(journal.place_id);
    const stays = journal.keep.length > 0 && await kindOf(journal.root) !== undefined;
    // Written once: an interruption after this line finds the record settled.
    if (place !== undefined && place.state === 'cleaning') {
      await register.change(place.id, place.version, stays ? 'removed in part' : 'removed', stays ? { state: 'kept' } : { state: 'removed' }, { plan: journal.plan_id, by: journal.who, files: journal.size.files, bytes: journal.size.bytes });
      await ledger({ place, size: journal.size, who: journal.who, plan: journal.plan_id }).catch(() => undefined);
    }
    forget(journal.plan_id, journal.index);
    say(`[OK] places: ${journal.who} removed ${shown(journal.key)} (${journal.size.files} files, ${size(journal.size.bytes)})`);
    return { state: stays ? 'kept' : 'removed', files: journal.size.files, size: size(journal.size.bytes), ...(stays ? { stays: journal.keep } : {}) };
  }

  /** Carries a plan out: {plan_id, targets: [...result]}. The same plan at the same time is one removal. */
  async function clean(id, who, asked, still = () => true) {
    if (running.has(id)) return running.get(id);
    // Who asked, and whether it is still wanted, is this call's own.
    const doc = { ...load(id), asked, still };
    if (now() - Date.parse(doc.made_at) > PLAN_MS) {
      if (doc.targets.every((target) => target.result !== undefined)) return brief(doc);
      throw new PlaceError('PLAN_OLD', `plan ${id} is older than a day: make a new one`);
    }
    const work = (async () => {
      for (let index = 0; index < doc.targets.length; index += 1) {
        try { await cleanOne(doc, index, who); } catch (error) {
          if (error.code !== 'VERSION_CONFLICT' && error.code !== 'PLACE_TAKEN' && error.code !== 'PLACE_REMOVED') throw error;
          doc.targets[index].result = { state: 'stays', code: 'SOMEBODY_ELSE', holds: ['another window is removing it or changed it just now'] };
          store(doc);
        }
      }
      return brief(doc);
    })().finally(() => running.delete(id));
    running.set(id, work);
    return work;
  }

  /** What was broken off: finished when it had begun to remove, put back when it had not. */
  async function resume() {
    const done = [];
    for (const name of readdirSync(journals)) {
      if (!name.endsWith('.json')) { if (name.endsWith('.known') && !existsSync(join(journals, name.replace(/known$/, 'json')))) rmSync(join(journals, name), { force: true }); continue; }
      const journal = read(join(journals, name));
      if (journal === undefined) { rmSync(join(journals, name), { force: true }); continue; }
      if (running.has(journal.plan_id)) continue;
      const doc = read(planFile(journal.plan_id));
      if (journal.phase === 'deleting') {
        const result = await finish(journal, true);
        if (doc !== undefined) { doc.targets[journal.index].result = result; store(doc); }
        done.push({ plan_id: journal.plan_id, path: shown(journal.key), ...result });
      } else {
        const held = await putBack(journal);
        if (held !== undefined) { done.push({ plan_id: journal.plan_id, path: shown(journal.key), ...held }); continue; }
        // Where some of it may have gone already, the copies it went for stay reserved, and the record says so.
        const begun = journal.begun === true;
        if (!begun) await vouch(journal.copies, journal.plan_id, 'dropped').catch(() => undefined);
        const place = await register.get(journal.place_id);
        if (place?.state === 'cleaning') await register.change(place.id, place.version, begun ? 'removed in part' : 'not removed', { state: 'closed' }, { plan: journal.plan_id, why: begun ? 'broken off while it was being removed: the rest is there' : 'broken off before anything was removed' });
        if (begun) say(`[WARN] places: ${shown(journal.key)}: the removal was broken off, and a part of it is gone`);
        done.push({ plan_id: journal.plan_id, path: shown(journal.key), state: 'stays', ...(begun ? { holds: ['a part of it may be gone already'] } : {}) });
      }
    }
    return done;
  }

  /** AGORA's own waste: plans and lists nobody needs any more. What was removed stays in the register. */
  function sweep() {
    for (const [folder, age] of [[plans, KEEP_LISTS_MS], [lists, KEEP_LISTS_MS]]) {
      for (const name of readdirSync(folder)) {
        try { if (now() - statSync(join(folder, name)).mtimeMs > age && !existsSync(join(journals, name))) rmSync(join(folder, name), { force: true }); } catch { /* next time */ }
      }
    }
  }

  return { plan, clean, resume, brief, load, sweep, busy: () => running.size, file: (id, kind) => join(lists, `${id}.${kind === 'page' ? 'md' : 'csv'}`) };
}
