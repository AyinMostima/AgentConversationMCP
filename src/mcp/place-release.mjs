// Lists of what may go although the keep list protects it. A keep list names whole folders; most
// of what lies in them is not what they are kept for. A session that looked through them hands in
// a list (CSV: store, path, bytes, and why; a folder ends in a slash and says its number of files);
// every line is checked and put in groups, and the operator lets the whole go, or a part of it, with
// one word. Nothing else is protected less: the rules stay as they are, and only this layer takes
// away what is on an approved list, each item looked at again right before. What is not as it was
// listed stays, and is said.
//
// <data>/places/releases/<id>.json: the list as it was checked. <id>.log: how each item ended, a line each.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { storePath } from './b2.mjs';
import { staysIn, FINISHED } from './place-check.mjs';
import { table } from './place-classes.mjs';
import { PlaceError, writeWhole } from './place-clean.mjs';
import { localKey, nameOf, parentOf, samePlace, touches, within } from './place-paths.mjs';
import { compiled, SEALED_NAME } from './place-policy.mjs';
import { cloudKey, means, spoken } from './place-refs.mjs';
import { protectionOf } from './place-rules.mjs';

const DAY = 86_400_000;
const GB = 1024 ** 3;
const MOST_BYTES = 16 * 1024 * 1024;
const MOST_ROWS = 10_000;
/** So long an approval holds: what was true of a folder is not true for ever. */
const HOLDS_DAYS = 14;
/** So many items are looked at and taken away in one go; between two goes it can be stopped. */
const AT_ONCE = 100;
/** So long what finished work names is taken as it was read, and so long the register. */
const NAMES_MS = 5 * 60_000;
const LIVE_MS = 5000;
/** So long the folders above an item of Drive are taken as they were read. */
const ABOVE_MS = 60_000;
/** So many folders are worked on at the same time. */
const WIDE = { b2: 2, drive: 3 };
/** After so many that went wrong a list comes to a halt. */
const MOST_FAULTS = 3;
const OVER = ['done', 'refused', 'withdrawn'];
/** What became of an item once the operator had decided: the only thing the log says. */
const ENDS = ['removed', 'gone', 'stays'];
const WILD = /[*?[]/;
const bad = (message) => new PlaceError('INVALID_ARGUMENT', message, 400);
const short = (text, most = 300) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, most);
const gb = (bytes) => Math.round((bytes / GB) * 100) / 100;
const sized = (bytes) => (bytes >= 1024 * GB ? `${(bytes / GB / 1024).toFixed(2)} TB` : bytes >= GB ? `${gb(bytes)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`);

/** What is said most often among some texts, and how many others there are. */
function usual(texts) {
  const counts = new Map();
  for (const text of texts) if (text !== undefined && text !== '') counts.set(text, (counts.get(text) ?? 0) + 1);
  const [first] = [...counts].sort((left, right) => right[1] - left[1]);
  return first === undefined ? {} : { text: first[0], ...(counts.size > 1 ? { more: counts.size - 1 } : {}) };
}

/**
 * The items of a list as a person reads them: by paper and by what they are, in each of these the
 * runs they lie in, B2 and Drive together. Largest first. `tops`: the folders that hold everything.
 * Each item is told its run (`g`): the numbers stay as they were shown, whatever is set later.
 */
export function numbered(items, tops = []) {
  const runOf = (item) => {
    const top = tops.find((each) => within(item.key, each));
    const parts = (top === undefined ? item.key.replace(/^(b2:[^/]+\/|drive:)/, '') : item.key.slice(top.length + 1)).split('/');
    return parts.slice(0, Math.max(1, Math.min(3, parts.length))).join('/');
  };
  const weight = (list) => list.reduce((sum, each) => sum + each.bytes, 0);
  const largest = (groups) => [...groups].sort((left, right) => weight(right[1]) - weight(left[1]));
  largest(Map.groupBy(items, (item) => `${item.paper ?? ''}\n${item.kind ?? ''}`)).forEach(([, list], at) => {
    largest(Map.groupBy(list, runOf)).forEach(([path, mine], place) => { for (const item of mine) { item.g = `g${at + 1}.${place + 1}`; item.in = path; } });
  });
  return items;
}
/** The groups of items that were numbered. */
export function grouped(items) {
  const below = (key) => key.replace(/^(b2:[^/]+\/|drive:)/, '');
  const inB2 = new Set(items.filter((each) => each.key.startsWith('b2:')).map((each) => below(each.key)));
  const sum = (list) => {
    const [b2, drive] = [{ items: 0, bytes: 0 }, { items: 0, bytes: 0 }];
    let both = 0;
    for (const { key, bytes } of list) { const one = key.startsWith('b2:') ? b2 : drive; one.items += 1; one.bytes += bytes; if (one === drive && inB2.has(below(key))) both += 1; }
    return { items: list.length, bytes: b2.bytes + drive.bytes, b2, drive, both, unsaid: list.filter((each) => !each.stays && !each.rebuild).length };
  };
  const ordered = (groups) => [...groups].sort(([left], [right]) => Number(left.split('.').at(-1).replace('g', '')) - Number(right.split('.').at(-1).replace('g', '')));
  return ordered(Map.groupBy(items, (item) => item.g.split('.')[0])).map(([id, list]) => ({
    id, paper: list[0].paper ?? null, kind: list[0].kind ?? null, ...sum(list),
    runs: ordered(Map.groupBy(list, (item) => item.g)).map(([run, mine]) => ({
      id: run, path: mine[0].in, ...sum(mine), mine, ...Object.fromEntries(['what', 'stays', 'evidence', 'rebuild'].map((each) => [each, usual(mine.map((item) => item[each]))]).filter(([, one]) => one.text !== undefined)),
    })),
  }));
}

/**
 * `cloud`: how a folder in the cloud is read, and what counts as being removed. `b2.removeFiles`,
 * `b2.removeWaste` and `exec().drive` take away. `tell(owner, text, about)` writes to a window.
 */
export function startReleases({ dataDir, places, cloud, b2, exec = () => undefined, tell = async () => false, say = () => undefined, now = () => Date.now() }) {
  const dir = join(dataDir, 'places', 'releases');
  mkdirSync(dir, { recursive: true });
  const iso = (at = now()) => new Date(at).toISOString();
  const file = (id) => join(dir, `${id}.json`);
  const logOf = (id) => join(dir, `${id}.log`);
  const docs = new Map();
  // What was refused and what the operator left out stands in the list itself; how the others ended, in its log.
  const kept = ({ state, code, why, ...item }) => (['kept', 'refused'].includes(state) ? { ...item, state, code, why } : item);
  /** Written down first, and only then so: a word that could not be kept was not given. `left`: items the operator leaves out with it. */
  const change = (doc, next, left = new Set()) => {
    writeWhole(file(doc.id), JSON.stringify({ ...doc, ...next, items: doc.items.map((item) => kept(left.has(item) ? { ...item, state: 'kept' } : item)) }));
    Object.assign(doc, next);
    for (const item of left) item.state = 'kept';
  };
  // Lists whose log could not be written: nothing more of them goes until they are begun anew.
  const unwritten = new Map();
  const note = (doc, line) => { try { appendFileSync(logOf(doc.id), `${JSON.stringify({ ...line, at: iso() })}\n`); } catch (error) { unwritten.set(doc.id, error); throw error; } };
  /** One item's end, written down at once: a list of some thousand is not written again for each. */
  const ends = (doc, item, state, { code, why } = {}) => {
    // A store was asked for it, and how that ended was not written down: then it went by this list.
    const how = state === 'gone' && item.sent === true ? 'removed' : state;
    note(doc, { n: item.n, state: how, code, why });
    Object.assign(item, { state: how, code, why });
  };
  /** Written down before a store is asked for good: should the service end before the answer, it is known what was asked. */
  const sending = (doc, some) => {
    const fresh = some.filter((each) => each.sent !== true);
    if (fresh.length === 0) return;
    note(doc, { sent: fresh.map((each) => each.n) });
    for (const each of fresh) each.sent = true;
  };
  for (const name of readdirSync(dir).filter((each) => /^rel_[0-9a-f]{8}\.json$/.test(each))) {
    try {
      const doc = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      for (const item of doc.items) item.state ??= 'ready';
      if (existsSync(logOf(doc.id))) {
        const text = readFileSync(logOf(doc.id), 'utf8');
        // A line the service was stopped in is closed: the next one begins anew.
        if (text !== '' && !text.endsWith('\n')) appendFileSync(logOf(doc.id), '\n');
        const byNumber = new Map(doc.items.map((item) => [item.n, item]));
        for (const line of text.split('\n')) {
          try {
            const { n, state, code, why, sent } = JSON.parse(line);
            for (const each of sent ?? []) if (byNumber.has(each)) byNumber.get(each).sent = true;
            const item = byNumber.get(n);
            if (item?.state === 'ready' && ENDS.includes(state)) Object.assign(item, { state, code, why });
          } catch { /* the line that was broken off */ }
        }
      }
      docs.set(doc.id, doc);
    } catch (error) { say(`[WARN] places: the list ${name} could not be read: ${short(error.message, 160)}`); }
  }
  const ofId = (id) => { const doc = docs.get(String(id)); if (doc === undefined) throw new PlaceError('NOT_FOUND', `no list ${short(id, 40)}`, 404); return doc; };
  const late = (doc) => doc.until !== undefined && Date.parse(doc.until) <= now();
  const expired = (doc) => doc.state === 'approved' && late(doc);
  const isOver = (doc) => OVER.includes(doc.state) || expired(doc);
  // The table of what became of each item stays; the list as it was checked says nothing more a month after.
  for (const doc of [...docs.values()]) if (isOver(doc) && now() - Date.parse(doc.ended_at ?? doc.decided_at ?? doc.at) > 30 * DAY) { docs.delete(doc.id); for (const each of [file(doc.id), logOf(doc.id)]) rmSync(each, { force: true }); }

  // -- what speaks against an item ---------------------------------------------
  let lately;
  /** The register as it is now, with the rules read anew: {all, live: those in the cloud}. `most`: so old it may be. */
  async function registered(most = 0) {
    if (lately !== undefined && now() - lately.at < most && lately.edition === places.edition()) return lately;
    const edition = places.edition();
    await places.readPolicy();
    const all = (await places.readPlaces()).filter((each) => each.state !== 'removed');
    for (const store of ['b2', 'drive', 'local']) if (places.cut?.(store)) throw new PlaceError('REGISTER_UNREAD', 'the register holds more folders than can be read at once, so what is registered cannot be told', 409);
    lately = { at: now(), edition, all, live: all.filter((each) => ['b2', 'drive'].includes(each.store)).map((place) => ({ place, key: samePlace(place.key) })) };
    return lately;
  }
  // Worked out once for the rules in force, which are made anew when they are read: the rules without the keep list, and every folder that holds something protected.
  const worked = new WeakMap();
  function ruled() {
    const rules = places.rules();
    let held = worked.get(rules);
    if (held === undefined) {
      const holds = new Map();
      const patterns = [];
      for (const { key: as } of rules.protected) {
        const key = as.toLowerCase();
        if (!/^(b2|drive):/.test(key)) continue;
        const parts = key.split('/');
        const wild = parts.findIndex((each) => WILD.test(each));
        if (wild >= 0) patterns.push(parts);
        for (let up = wild < 0 ? parentOf(key) : parts.slice(0, wild).join('/'); up.includes('/') && !holds.has(up); up = parentOf(up)) holds.set(up, as);
      }
      held = { strict: compiled({ ...places.policy(), imported: [] }, { home: rules.home, temp: undefined }), holds, patterns };
      worked.set(rules, held);
    }
    return held;
  }
  /** What finished work names in the runs of some items: [[name, file]]. The tables beside the list itself, in a folder of notes, were written to sort them. */
  async function named(keys, list) {
    // A name with a space in it is cut there in running text.
    const asked = [...new Set(keys.map(cloudKey).filter(Boolean).map((key) => key.split('/').slice(0, 4).join('/')).flatMap((key) => [key, spoken(key)]))];
    if (asked.length === 0) return [];
    const found = await places.namesUnder(asked, 'asked', 0, places.notesAround(localKey(list).key));
    if (found.pending !== undefined) throw new PlaceError('NOT_YET', `${found.pending}. Nothing was done: the same call again in a few minutes`, 409);
    return found.names;
  }
  /** Why an item stays whatever the operator says of the list, by what is set just now: {code, why}, or undefined. */
  function fixed(key) {
    const { strict, holds, patterns } = ruled();
    if (!cloud.goes(key)) return { code: 'shallow', why: 'only what lies at least two levels below the top goes by a list' };
    if (key.toLowerCase().includes(SEALED_NAME)) return { code: 'sealed', why: 'sealed data' };
    const marks = places.marked?.(key) ?? [];
    if (marks.length > 0) return { code: 'marked', why: `the operator set it to stay: ${marks[0]}` };
    const guard = protectionOf(key, strict);
    if (guard !== undefined) return { code: 'protected', why: `protected by the operator or by AGORA itself: ${guard.note ?? guard.key}` };
    const low = key.toLowerCase();
    const deep = low.split('/').length;
    const inside = holds.get(low) ?? patterns.find((each) => each.length > deep && touches(each.slice(0, deep).join('/'), low))?.join('/');
    return inside === undefined ? undefined : { code: 'holds', why: `it holds what is protected: ${inside}` };
  }
  /** `who`: the conversation that handed the list in. Made once for many items. */
  function judge({ all, live }, names, who) {
    const mine = places.answersIn(who, all);
    const others = new Map();
    const notMine = (place) => { if (!others.has(place)) others.set(place, !place.transition && place.state === 'open' && !mine(place)); return others.get(place); };
    return (key) => against(key, live, names, notMine);
  }
  function against(key, live, names, notMine) {
    const set = fixed(key);
    if (set !== undefined) return set;
    const target = samePlace(key);
    for (const { place, key: at } of live) {
      if (within(at, target)) return { code: 'registered', why: `${place.id} is registered there, and goes by place plan and clean` };
      if (!within(target, at)) continue;
      if (place.state === 'kept' || place.data?.kept !== undefined) return { code: 'kept', why: `it lies in ${place.id}, which is kept` };
      if (!place.transition && FINISHED.includes(place.kind)) return { code: 'finished', why: `it lies in ${place.id}, registered as finished results` };
      if (notMine(place)) return { code: 'others', why: `it lies in ${place.id}, ${place.owner === undefined ? 'which is open and nobody’s: claim it first' : `where ${place.owner} still works: they hand it in, or close it first`}` };
    }
    if (staysIn(key, live.map((each) => each.place)).length > 0) return { code: 'kept', why: 'whoever registered it said that it stays' };
    const asked = cloudKey(key);
    const use = asked === undefined ? undefined : names.find(([name]) => means(name, asked));
    return use === undefined ? undefined : { code: 'named', why: `finished work names it: ${use[1]}` };
  }

  /** The lines of a list as items, each {n, key, bytes, files? (of a folder), paper, kind, ..., guard?} or with {state: 'refused', code, why}. */
  async function judged(rows, list, who) {
    const bucket = b2?.set() ? b2.bucket() : undefined;
    const items = rows.map((row, at) => {
      const store = String(row.store ?? '').trim().toLowerCase();
      const item = { n: at + 1, key: `${store}:${short(row.path, 600)}`, bytes: Number(row.bytes), state: 'ready' };
      for (const [name, from] of [['paper', 'paper'], ['kind', 'kind'], ['what', 'what'], ['stays', 'stays_elsewhere'], ['evidence', 'evidence'], ['rebuild', 'rebuild']]) if (short(row[from]) !== '') item[name] = short(row[from], name === 'paper' ? 40 : 300);
      const refuse = (code, why) => Object.assign(item, { state: 'refused', code, why });
      if (!['b2', 'drive'].includes(store)) return refuse('store', 'store is b2 or drive');
      // Also a path that cannot be taken says where it lies: the folder around it does not go then.
      const given = short(row.path, 600).replaceAll('\\', '/').split('/').filter(Boolean).join('/');
      item.key = store === 'b2' && bucket !== undefined ? `b2:${bucket}/${given}` : `${store}:${given}`;
      if (/[*?\\]/.test(row.path ?? '')) return refuse('path', 'a path names one file or folder: no pattern, and forward slashes');
      let path;
      try { path = storePath(row.path); } catch (error) { return refuse('path', error.message); }
      if (path === '') return refuse('path', 'the path is missing');
      if (store === 'b2' && bucket === undefined) return refuse('store', 'B2 is not set up here');
      item.key = store === 'b2' ? `b2:${bucket}/${path}` : `drive:${path}`;
      const number = (text) => (/^\d+$/.test(String(text ?? '').trim()) ? Number(text) : undefined);
      if (number(row.bytes) === undefined) { item.bytes = 0; return refuse('bytes', 'bytes is missing: what goes is compared with it'); }
      // Which of the two it is was seen when it was listed, and is never guessed from what lies there later.
      if (/[/]\s*$/.test(row.path) || number(row.files) > 1) {
        item.files = number(row.files);
        if (item.files === undefined) return refuse('bytes', 'files is missing: a folder is compared by its size and by the number of files in it');
      }
      if (short(row.wait_for) !== '') return refuse('waits', `the list itself says to wait: ${short(row.wait_for, 160)}`);
      return item;
    });
    const ready = items.filter((each) => each.state === 'ready');
    const refuse = (item, code, why) => Object.assign(item, { state: 'refused', code, why });
    // The register first: what counts as finished work is told by it.
    const at = await registered();
    const speaks = judge(at, await named(ready.map((each) => each.key), list), who);
    let since = Date.now();
    for (const item of ready) {
      // The service goes on answering meanwhile.
      if (Date.now() - since > 15) { await new Promise((go) => { setImmediate(go); }); since = Date.now(); }
      const why = speaks(item.key);
      if (why !== undefined) { refuse(item, why.code, why.why); continue; }
      const guard = protectionOf(item.key, places.rules());
      if (guard !== undefined) item.guard = guard.note ?? guard.level;
    }
    // A folder goes whole: with a line in it that stays, it stays as well, and so does the same path twice.
    const holds = new Map();
    for (const item of items) if (item.state === 'refused' && item.code !== 'store') for (let up = item.key; up.includes('/') && !holds.has(up); up = parentOf(up)) holds.set(up, item);
    for (const item of ready) { const in_ = item.state === 'ready' ? holds.get(item.key) : undefined; if (in_ !== undefined) refuse(item, 'holds', `another line of the list stays, and this one would take it along: ${in_.key} (${in_.why})`); }
    const seen = new Set();
    for (const item of ready) if (item.state === 'ready') { if (seen.has(item.key)) refuse(item, 'twice', 'it is in the list twice'); else seen.add(item.key); }
    // One in another would be counted twice; in one that was refused it stands for itself.
    for (const item of ready) for (let up = parentOf(item.key); item.state === 'ready' && up.includes('/'); up = parentOf(up)) if (seen.has(up)) refuse(item, 'twice', `it lies in another item of the list: ${up}`);
    return items;
  }

  // -- what is said of a list ---------------------------------------------------
  const shownAs = ({ key, files }) => (files === undefined ? key : `${key}/`);
  const counted = (list) => ({ items: list.length, bytes: list.reduce((sum, each) => sum + each.bytes, 0) });
  const whysOf = (list) => [...Map.groupBy(list, (each) => each.code ?? 'other')].map(([code, mine]) => ({ code, ...counted(mine), why: mine[0].why ?? null, first: mine.slice(0, 3).map(shownAs) })).sort((left, right) => right.items - left.items);
  /** One list in short, for the console's page and for whoever asks how it goes. */
  function brief(doc) {
    const names = ['asked', 'guarded', 'b2', 'drive', 'refused', 'left_out', 'removed', 'gone', 'stays', 'waiting'];
    const sums = Object.fromEntries(names.map((name) => [name, { items: 0, bytes: 0 }]));
    const due = { b2: { items: 0, bytes: 0 }, drive: { items: 0, bytes: 0 } };
    for (const { state, key, bytes, guard } of doc.items) {
      const add = (name) => { sums[name].items += 1; sums[name].bytes += bytes; };
      add({ kept: 'left_out', ready: 'waiting' }[state] ?? state);
      if (state === 'refused') continue;
      // What was asked for: what may go, and of it what the keep list protects.
      const store = key.startsWith('b2:') ? 'b2' : 'drive';
      add('asked'); add(store);
      if (state === 'ready') { due[store].items += 1; due[store].bytes += bytes; }
      if (guard !== undefined) add('guarded');
    }
    return {
      id: doc.id, at: doc.at, by: doc.by, reason: doc.reason, file: doc.file, state: expired(doc) ? 'expired' : doc.state, ...(doc.until === undefined ? {} : { until: doc.until }), ...(doc.decided_at === undefined ? {} : { decided_at: doc.decided_at }),
      ...(doc.answer === undefined ? {} : { answer: doc.answer }), ...(doc.halt === undefined ? {} : { halt: doc.halt, halt_code: doc.halt_code }), ...(doc.ended_at === undefined ? {} : { ended_at: doc.ended_at }), ...(doc.stopped === true ? { stopped: true } : {}), ...sums, due,
    };
  }
  /** The same with its groups, and why what stays does. */
  function whole(doc) {
    const going = doc.items.filter((each) => each.state !== 'refused');
    return {
      ...brief(doc),
      groups: grouped(going).map(({ runs, ...group }) => ({ ...group, left_out: runs.every((run) => run.mine.every((each) => each.state === 'kept')), runs: runs.map(({ mine, ...run }) => ({ ...run, left_out: mine.every((each) => each.state === 'kept'), done: mine.filter((each) => !['ready', 'kept'].includes(each.state)).length })) })),
      refusals: whysOf(doc.items.filter((each) => each.state === 'refused')), stayed: whysOf(doc.items.filter((each) => each.state === 'stays')),
    };
  }
  const view = () => [...docs.values()].filter((doc) => !isOver(doc) || now() - Date.parse(doc.ended_at ?? (expired(doc) ? doc.until : doc.decided_at) ?? doc.at) < 14 * DAY).sort((left, right) => (left.at < right.at ? 1 : -1)).slice(0, 12).map(brief);
  /** Items of one run, or of all that were refused or stayed (`state`), a page at a time. */
  function items(id, { run, state, from = 0, most = 200 } = {}) {
    const doc = ofId(id);
    let list;
    if (state !== undefined) list = doc.items.filter((each) => each.state === state);
    else {
      const group = grouped(doc.items.filter((each) => each.state !== 'refused')).find((each) => each.id === String(run).split('.')[0]);
      list = group?.runs.find((each) => each.id === run)?.mine;
      if (list === undefined) throw new PlaceError('NOT_FOUND', `no group ${short(run, 20)} in ${doc.id}`, 404);
    }
    return { items: list.slice(from, from + most).map(({ key, bytes, files, state: how, code, why, guard }) => ({ path: shownAs({ key, files }), bytes, ...(files === undefined ? {} : { files }), state: how, ...(code === undefined ? {} : { code }), ...(why === undefined ? {} : { why }), ...(guard === undefined ? {} : { guard }) })), all: list.length };
  }

  // -- handing in, deciding ------------------------------------------------------
  /** A list is handed in: checked line by line, and put before the operator. Nothing goes yet. */
  async function submit(args, who) {
    const path = String(args.release ?? '');
    const reason = short(args.reason);
    if (reason === '') throw bad('reason says what the list is of, and who looked through it');
    const at = localKey(path);
    if (!/^[a-z]:\/.*\.csv$/.test(at.key ?? '')) throw bad('release is the list, a CSV file of this computer by its full path, with the columns store (b2, drive), path (a folder ends in /), bytes, files (how many a folder holds); and for the operator paper, kind, what, stays_elsewhere, evidence, rebuild');
    await places.readPolicy();
    if (protectionOf(at.key, places.rules())?.level === 'all') throw new PlaceError('PROTECTED', 'that file is protected: nobody reads it here', 403);
    let about;
    try { about = statSync(path); } catch { throw new PlaceError('NOT_FOUND', `${path} is not there`, 404); }
    if (!about.isFile() || about.size > MOST_BYTES) throw bad(`the list is one file of at most ${MOST_BYTES / 1024 ** 2} MB`);
    const text = readFileSync(path, 'utf8');
    const sha256 = createHash('sha256').update(text).digest('hex');
    const same = [...docs.values()].find((doc) => doc.sha256 === sha256 && !isOver(doc));
    if (same !== undefined) return asked(same, 'this very list was handed in already');
    if ([...docs.values()].filter((doc) => doc.state === 'waiting' && doc.session_id === who.session_id).length >= 3) throw new PlaceError('TOO_MANY', 'three lists of yours wait already: withdraw one (place config {"withdraw":"rel_…"}), or wait', 429);
    const rows = table(text);
    if (rows.length === 0 || !['store', 'path', 'bytes', 'files'].every((name) => name in rows[0])) throw bad('the list needs the columns store, path, bytes and files: a folder is written with a slash at its end and the number of files in it, a file with neither');
    if (rows.length > MOST_ROWS) throw bad(`a list has at most ${MOST_ROWS} lines: name a folder that goes whole by itself, not by its files`);
    const items = await judged(rows, path, who);
    // What was written after the list was made is not what was looked through.
    const doc = { id: `rel_${randomBytes(4).toString('hex')}`, at: iso(), listed_at: iso(Math.min(now(), about.mtimeMs)), by: who.window ?? who.label, session_id: who.session_id, window_id: who.window_id, reason, file: path, sha256, state: 'waiting', items };
    if (!items.some((each) => each.state === 'ready')) throw new PlaceError('NOTHING_LEFT', `none of the ${items.length} lines may go: ${whysOf(items).map((each) => `${each.items} ${each.code} (${each.why})`).join('; ').slice(0, 300)}`, 409);
    numbered(items.filter((each) => each.state === 'ready'), places.rules().cloud_tops ?? []);
    change(doc, {});
    docs.set(doc.id, doc);
    say(`[INFO] places: ${doc.by} handed in the list ${doc.id}: ${items.length} lines`);
    return asked(doc);
  }
  const asked = (doc, more) => {
    const { asked: may, guarded, refused } = brief(doc);
    const why = whysOf(doc.items.filter((each) => each.state === 'refused'));
    return {
      release: doc.id, state: doc.state, items: may.items, gb: gb(may.bytes), protected: guarded.items,
      ...(refused.items === 0 ? {} : { refused: refused.items, refused_why: why.map((each) => ({ items: each.items, why: each.why, first: each.first[0] })) }),
      note: `${more === undefined ? '' : `${more}. `}Nothing goes yet: the operator decides at the console (Folders), and you are told. Then place clean {"release":"${doc.id}"} takes it away in the background, each item compared with the list right before.${refused.items === 0 ? '' : ' What is refused is no part of it.'}`,
    };
  };
  const owner = (doc) => ({ window: doc.by, session_id: doc.session_id });

  /** The operator's word on a list: `except` are the groups and runs (g2, g1.3) that stay out of it. */
  async function decide(id, act, { except = [], reason } = {}) {
    const doc = ofId(id);
    if (act === 'start') return order(id, 'operator');
    if (act === 'stop') {
      if (!['approved', 'clearing'].includes(doc.state)) throw new PlaceError('SETTLED', `${doc.id} is ${doc.state}`, 409);
      // What has gone is gone; the rest is protected again from here on.
      change(doc, { state: 'withdrawn', stopped: true, ended_at: iso(), answer: short(reason) || undefined });
      // What was asked of a store already is seen to its end first: then the number is the last one.
      void (atWork.get(doc.id) ?? Promise.resolve()).then(() => { writeResults(doc); return tell(owner(doc), `the operator stopped the list ${doc.id}: nothing more of it goes. Gone so far: ${brief(doc).removed.items} item(s).`, `release-${doc.id}-stopped`); }).catch((error) => say(`[WARN] places: the list ${doc.id}: ${short(error.message, 200)}`));
      return whole(doc);
    }
    if (doc.state !== 'waiting') throw new PlaceError('SETTLED', `${doc.id} is ${doc.state} already`, 409);
    if (act === 'refuse') change(doc, { state: 'refused', decided_at: iso(), answer: short(reason) || undefined });
    else if (act === 'grant') {
      // What cannot be read as "without these" is no approval of the whole.
      if (!Array.isArray(except)) throw bad('except is a list of groups and runs');
      const out = new Set(except.map(String));
      const groups = grouped(doc.items.filter((each) => each.state === 'ready'));
      const known = new Set(groups.flatMap((group) => [group.id, ...group.runs.map((run) => run.id)]));
      const strange = [...out].find((each) => !known.has(each));
      if (strange !== undefined) throw bad(`${short(strange, 20)} is no group of ${doc.id}`);
      const left = new Set(groups.flatMap((group) => group.runs.filter((run) => out.has(group.id) || out.has(run.id)).flatMap((run) => run.mine)));
      if (left.size === doc.items.filter((each) => each.state === 'ready').length) throw bad('nothing of the list is left: refuse it instead');
      change(doc, { state: 'approved', decided_at: iso(), until: iso(now() + HOLDS_DAYS * DAY) }, left);
    } else throw bad('act is grant, refuse, start or stop');
    say(`[INFO] places: the operator ${act === 'grant' ? 'approved' : 'refused'} the list ${doc.id}`);
    const { waiting, left_out } = brief(doc);
    void tell(owner(doc), act === 'grant'
      ? `the operator approved your list ${doc.id}: ${waiting.items} item(s), ${sized(waiting.bytes)}, until ${doc.until.slice(0, 10)}${left_out.items === 0 ? '' : `; ${left_out.items} item(s) were left out and stay`}. place clean {"release":"${doc.id}"} takes them away in the background.`
      : `the operator refused your list ${doc.id}${doc.answer === undefined ? '' : `: ${doc.answer}`}. Nothing of it goes.`, `release-${doc.id}-${doc.state}`).catch(() => false);
    return whole(doc);
  }
  function withdraw(id, who) {
    const doc = ofId(id);
    if (doc.session_id !== who.session_id) throw new PlaceError('NOT_YOURS', `${doc.id} is ${doc.by}’s`, 403);
    if (OVER.includes(doc.state)) throw new PlaceError('SETTLED', `${doc.id} is ${doc.state} already`, 409);
    const begun = ['approved', 'clearing'].includes(doc.state);
    change(doc, { state: 'withdrawn', ended_at: iso() });
    if (begun) void (atWork.get(doc.id) ?? Promise.resolve()).then(() => writeResults(doc)).catch((error) => say(`[WARN] places: the list ${doc.id}: ${short(error.message, 200)}`));
    return { release: doc.id, state: doc.state };
  }

  // -- taking away ----------------------------------------------------------------
  // One list after the other: two at once would only wait for each other at B2 and Drive.
  let line = Promise.resolve();
  const atWork = new Map();
  let closing = false;
  const told = (doc) => {
    const { state, removed, gone, stays, waiting, left_out, until } = brief(doc);
    return {
      release: doc.id, state, removed: { items: removed.items, gb: gb(removed.bytes) }, ...(gone.items === 0 ? {} : { were_gone: gone.items }),
      ...(stays.items === 0 ? {} : { stay: stays.items, stay_why: whysOf(doc.items.filter((each) => each.state === 'stays')).map((each) => ({ items: each.items, why: each.why, first: each.first[0] })) }),
      ...(left_out.items === 0 ? {} : { left_out: left_out.items }), ...(waiting.items === 0 ? {} : { left: waiting.items }), ...(doc.halt === undefined ? {} : { halt: doc.halt }), ...(state === 'done' ? { results: resultsOf(doc) } : {}),
      note: state === 'clearing' ? 'it goes on by itself: the same call says how far it is, and you are told at the end' : state === 'done' ? 'this is how it ended; what stays was not as it was listed, or may not go' : state === 'approved' ? `the same call goes on with what is left, until ${until.slice(0, 10)}` : `nothing of it goes: it is ${state}`,
    };
  };
  const resultsOf = (doc) => join(dir, `${doc.id}.csv`);
  function writeResults(doc) {
    const cell = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
    writeWhole(resultsOf(doc), `\uFEFFstore,path,bytes,result,why\n${doc.items.map((each) => [each.key.split(':')[0], shownAs(each).replace(/^(b2:[^/]+\/|drive:)/, ''), each.bytes, { ready: each.sent === true ? 'asked to go, its end is not known' : 'not tried', kept: 'left out by the operator' }[each.state] ?? each.state, each.why].map(cell).join(',')).join('\n')}\n`);
  }
  /** Whoever handed it in, or the operator, has an approved list carried out; the same call says how far it is. */
  async function order(id, who) {
    const doc = ofId(id);
    if (who !== 'operator' && doc.session_id !== who.session_id) throw new PlaceError('NOT_YOURS', `${doc.id} is ${doc.by}’s`, 403);
    if (expired(doc)) throw new PlaceError('EXPIRED', `the operator’s word on ${doc.id} held until ${doc.until.slice(0, 10)}: hand the list in again`, 409);
    if (doc.state === 'waiting') throw new PlaceError('OPERATOR_DECIDES', `${doc.id} waits for the operator at the console`, 409);
    if (doc.state === 'approved') change(doc, { state: 'clearing', halt: undefined, halt_code: undefined, started_at: doc.started_at ?? iso() });
    if (doc.state === 'clearing') begin(doc);
    return who === 'operator' ? whole(doc) : told(doc);
  }
  function begin(doc) {
    if (atWork.has(doc.id) || closing) return;
    unwritten.delete(doc.id);
    const wrong = (error) => say(`[WARN] places: the list ${doc.id}: ${short(error.message, 200)}`);
    line = line.then(() => run(doc)).catch((error) => { wrong(error); halt(doc, error); }).catch(wrong).finally(() => { atWork.delete(doc.id); read.delete(doc.id); });
    atWork.set(doc.id, line);
  }
  /** It rests until the next word; what is left stays as it is. */
  function halt(doc, { code, message }) {
    if (doc.state !== 'clearing' || closing) return;
    change(doc, { state: 'approved', halt: short(message, 200), halt_code: code });
    const left = brief(doc).waiting.items;
    void tell(owner(doc), `the list ${doc.id} came to a halt with ${left} item(s) left: ${doc.halt}. ${expired(doc) ? 'Hand in what is left as a new list.' : `place clean {"release":"${doc.id}"} goes on.`}`, `release-${doc.id}-halt-${now()}`).catch(() => false);
  }
  const read = new Map();
  /** What finished work names in the folders of a list: nothing goes while that is not known, which can take some minutes. */
  function namesFor(doc) {
    const held = read.get(doc.id);
    if (held !== undefined && now() - held.at < NAMES_MS) return held.names;
    const ask = async () => {
      for (let tries = 0; ; tries += 1) {
        try { return await named(doc.items.filter((each) => each.state === 'ready').map((each) => each.key), doc.file); } catch (error) { if (error.code !== 'NOT_YET' || tries >= 60 || doc.state !== 'clearing' || closing) throw error; }
        await new Promise((go) => { setTimeout(go, tries < 5 ? 2000 : 30_000).unref?.(); });
      }
    };
    // Those that work on other folders of the list meanwhile wait for the same answer.
    const one = { at: now(), names: ask() };
    read.set(doc.id, one);
    one.names.then(() => { one.at = now(); }, () => { if (read.get(doc.id) === one) read.delete(doc.id); });
    return one.names;
  }

  async function run(doc) {
    if (doc.state !== 'clearing' || closing) return;
    const faults = [];
    const over = () => closing || doc.state !== 'clearing' || late(doc) || unwritten.has(doc.id) || faults.length >= MOST_FAULTS;
    await registered();
    await namesFor(doc);
    const drive = ofDrive();
    await Promise.all(Object.entries(WIDE).map(async ([store, wide]) => {
      const queue = [];
      // What lies in one folder is looked at together.
      for (const together of Map.groupBy(doc.items.filter((each) => each.state === 'ready' && each.key.startsWith(`${store}:`)), (each) => parentOf(each.key)).values()) for (let from = 0; from < together.length; from += AT_ONCE) queue.push(together.slice(from, from + AT_ONCE));
      await Promise.all(Array.from({ length: wide }, async () => {
        for (let next = queue.shift(); next !== undefined && !over(); next = queue.shift()) {
          try { await batch(doc, next, drive); } catch (error) { if (doc.state === 'clearing' && !closing) { faults.push(error); say(`[WARN] places: the list ${doc.id}: ${short(error.message, 200)}`); } }
        }
      }));
    }));
    if (doc.state !== 'clearing' || closing) return;
    if (brief(doc).waiting.items > 0) { halt(doc, late(doc) ? { code: 'EXPIRED', message: `the approval held until ${doc.until.slice(0, 10)}` } : unwritten.has(doc.id) ? { code: 'NOT_WRITTEN', message: `what became of an item could not be written down: ${unwritten.get(doc.id).message}` } : faults[0] ?? { message: 'some could not be tried' }); return; }
    writeResults(doc);
    change(doc, { state: 'done', ended_at: iso() });
    const { removed, gone, stays } = brief(doc);
    say(`[INFO] places: the list ${doc.id} of ${doc.by} is done: ${removed.items} removed (${removed.bytes} bytes), ${gone.items} were gone, ${stays.items} stay`);
    void tell(owner(doc), `the list ${doc.id} is done: ${removed.items} item(s) removed (${sized(removed.bytes)})${gone.items === 0 ? '' : `, ${gone.items} were gone already`}${stays.items === 0 ? '' : `, ${stays.items} stay`}. Each item and why: ${resultsOf(doc)}`, `release-${doc.id}-done`).catch(() => false);
  }

  // Code of an item that is not tried just now, and may be later: it is no end.
  const LATER = 'later';
  /** The last word right before something goes: whether the approval still holds, and whether something was set or begun since. */
  function lastWord(doc, key) {
    if (closing || doc.state !== 'clearing') return { code: LATER, why: 'the list was stopped' };
    if (late(doc)) return { code: LATER, why: 'the approval ran out' };
    if (unwritten.has(doc.id)) return { code: LATER, why: 'what became of an item could not be written down' };
    if (key.startsWith('b2:') && !key.startsWith(`b2:${b2.bucket()}/`)) return { code: LATER, why: 'another bucket is set than the one of the list', fault: 'OTHER_BUCKET' };
    return fixed(key) ?? jobsAt(key) ?? (cloud.leansOn(key) ? { code: 'relied', why: 'the other copy of it is being removed just now, because there is this one' } : undefined);
  }
  /** Some items of one folder of one store: asked about, compared with the list, taken away, and looked after. */
  async function batch(doc, mine, drive) {
    const names = await namesFor(doc);
    // Said before anybody is asked: from here on no other removal leans on one of these.
    const over = cloud.leave(mine.map((each) => each.key));
    try {
      // The register is asked again right before each goes: whoever it belongs to may have said something since.
      let read_; let speaks;
      const anew = async (key) => { const at = await registered(LIVE_MS); if (at !== read_) { read_ = at; speaks = judge(at, names, doc); } return speaks(key); };
      const going = [];
      for (const item of mine) {
        const why = await anew(item.key) ?? lastWord(doc, item.key) ?? await busy(item.key, doc);
        if (why === undefined) going.push(item); else if (why.code !== LATER) ends(doc, item, 'stays', why); else throw new PlaceError(why.fault ?? 'LATER', why.why, 409);
      }
      if (going.length === 0) return;
      const no = (why) => { if (why !== undefined) throw Object.assign(new PlaceError('STAYS', why.why, 409), { unsent: true, stays: why }); };
      /** The very last word, which waits for nothing: then the store is asked. */
      const sure = (...some) => { for (const item of some) no(lastWord(doc, item.key)); sending(doc, some); };
      const still = async (item) => no(await anew(item.key));
      const fits = (item, { bytes, at, files }) => {
        if (bytes !== item.bytes) return { code: 'size', why: `it has ${bytes} bytes and not the ${item.bytes} of the list` };
        if (files !== item.files) return { code: 'size', why: `it has ${files} files and not the ${item.files} of the list` };
        if (at !== undefined && Date.parse(at) > Date.parse(doc.listed_at)) return NEWER;
        return undefined;
      };
      await (going[0].key.startsWith('b2:') ? fromBucket(doc, going, { still, sure, fits }) : fromDrive(doc, going, { still, sure, fits, drive }));
    } finally { over(); }
  }
  function jobsAt(key) {
    const jobs = exec()?.touching?.(key) ?? [];
    return jobs.length > 0 ? { code: 'busy', why: `a job reads or writes it: ${jobs[0]}` } : undefined;
  }
  const inBucket = (key) => key.slice(key.indexOf('/') + 1);
  /** Who waits for it, or has nothing but it. */
  async function busy(key, doc) {
    const went = key.startsWith('drive:') ? b2?.removedSince?.(key.slice('drive:'.length), doc.listed_at) : undefined;
    if (went !== undefined) return { code: 'relied', why: `${went.by} removed the copy on B2 after the list was made, so this may be the last one` };
    if (key.startsWith('b2:') && ((await b2.waits?.(inBucket(key))) ?? []).length > 0) return { code: 'busy', why: 'it still waits to be copied to Drive' };
    const target = samePlace(key);
    const leaning = (await places.core('relied_on', { key })).for.filter((pair) => within(samePlace(pair.copy), target) || within(target, samePlace(pair.copy)));
    return leaning.length > 0 ? { code: 'relied', why: `this copy is why ${leaning[0].removed} was removed: it is the one that stays` } : undefined;
  }
  /** A folder as a whole, as it is now: {files}, {gone}, or {why} it stays. */
  async function folder(item, fits) {
    const held = await cloud.read({ key: item.key });
    if (held.fault !== undefined) throw new PlaceError('NOT_LISTED', `${item.key}: ${held.fault}`, 502);
    if (held.missing) return { gone: true };
    // Asked for a folder that is a file by now, the bucket gives that one file.
    if (item.files === undefined || (item.key.startsWith('b2:') && held.files.length === 1 && held.files[0].path === nameOf(item.key))) return { why: OTHER_KIND };
    const sealed = held.files.find((each) => each.path.toLowerCase().includes(SEALED_NAME));
    if (sealed !== undefined) return { why: { code: 'sealed', why: `it holds sealed data: ${sealed.path}` } };
    // When it came into the bucket counts as well: a file brings the time it was written along. B2 itself says it, and not the other way of listing.
    if (item.key.startsWith('b2:') && held.files.some((each) => !Number.isFinite(Date.parse(each.sent)))) return { why: { code: 'unread', why: 'B2 did not say when its files came in, so whether something is newer than the list is not known' } };
    const last = held.files.flatMap((each) => [each.at, each.sent]).map((each) => Date.parse(each)).filter(Number.isFinite).reduce((most, each) => Math.max(most, each), 0);
    return { files: held.files, why: fits(item, { bytes: held.files.reduce((sum, each) => sum + each.bytes, 0), files: held.files.length, at: last > 0 ? iso(last) : undefined }) };
  }
  const NEWER = { code: 'newer', why: 'it was written after the list was made' };
  const OTHER_KIND = { code: 'form', why: 'it is a folder and the list has a file there, or the other way round' };

  /** What lies in a folder of the bucket, with the time each file came in. */
  const printed = (files) => createHash('sha256').update(`${cloud.printOf(files)}\n${files.map((each) => `${each.path}\0${each.sent}`).sort().join('\n')}`).digest('hex');
  async function fromBucket(doc, going, { still, sure, fits }) {
    const faults = [];
    const single = new Map(going.filter((each) => each.files === undefined).map((each) => [inBucket(each.key), each]));
    const unnamed = [];
    if (single.size > 0) {
      await b2.removeFiles([...single.keys()], {
        by: doc.by, note: `list ${doc.id}`, sure: async (at) => { await still(single.get(at)); sure(single.get(at)); }, fits: (at, is) => fits(single.get(at), is),
        // Each is written down as it goes, and not when all have gone.
        ended: ({ path, removed, code, why }) => {
          const item = single.get(path);
          if (removed) ends(doc, item, 'removed'); else if (code === 'no_file') unnamed.push(item); else if (code === 'failed') faults.push(why); else if (code !== LATER) ends(doc, item, 'stays', { code, why });
        },
      });
    }
    for (const item of [...unnamed, ...going.filter((each) => each.files !== undefined)]) {
      if (doc.state !== 'clearing' || closing) return;
      const seen = await folder(item, fits);
      if (seen.gone) { ends(doc, item, 'gone'); continue; }
      if (seen.why !== undefined) { ends(doc, item, 'stays', seen.why); continue; }
      const print = printed(seen.files);
      try {
        await b2.removeWaste(inBucket(item.key), { looked: async () => { const again = await cloud.read({ key: item.key }); await still(item); return again.files !== undefined && printed(again.files) === print; }, sure: () => sure(item), yes: true, files: seen.files.length, by: doc.by, note: `list ${doc.id}` });
        ends(doc, item, 'removed');
      } catch (error) {
        const why = error.stays ?? (['CHANGED', 'IN_USE', 'ONLY_COPY'].includes(error.code) ? { code: 'busy', why: short(error.message, 200) } : undefined);
        if (why === undefined) throw error;
        if (why.code !== LATER) ends(doc, item, 'stays', why);
      }
    }
    if (faults.length > 0) throw new PlaceError('B2_FAILED', `${faults.length} file(s) could not be removed: ${faults[0]}`, 502);
  }

  /** What is read of Drive while one list is worked on. The folders above are read anew after a while only. */
  function ofDrive() {
    const held = new Map();
    const inside = async (folder) => {
      const found = await exec()?.drive?.inside(folder);
      if (found === undefined) throw new PlaceError('NOT_LISTED', 'Drive could not be read', 502);
      return Map.groupBy(found, (each) => each.name);
    };
    const once = (folder) => {
      const known = held.get(folder);
      if (known !== undefined && now() - known.at < ABOVE_MS) return known.list;
      const one = { at: now(), list: inside(folder).catch((error) => { if (held.get(folder) === one) held.delete(folder); throw error; }) };
      held.set(folder, one);
      return one.list;
    };
    return {
      inside,
      /** The first folder on the way down that has a twin of the same name: what lies below may be in either. */
      twinOn: async (folder) => {
        const parts = folder.split('/');
        for (let at = 0; at < parts.length; at += 1) if (((await once(parts.slice(0, at).join('/'))).get(parts[at]) ?? []).length > 1) return parts.slice(0, at + 1).join('/');
        return undefined;
      },
    };
  }
  async function fromDrive(doc, going, { still, sure, fits, drive: { inside, twinOn } }) {
    const { drive } = exec();
    const around = parentOf(going[0].key).slice('drive:'.length);
    const twin = await twinOn(around);
    if (twin !== undefined) { for (const item of going) ends(doc, item, 'stays', { code: 'two', why: `two folders have this name on Drive: ${twin}` }); return; }
    const there = await inside(around);
    const files = new Map();
    const folders = new Map();
    /** Whether it is still to go, after all the reading; else it stays, and that is written down. */
    const goes = async (item) => {
      try { await still(item); return true; } catch (error) { if (error.stays === undefined) throw error; ends(doc, item, 'stays', error.stays); return false; }
    };
    for (const item of going) {
      const [one, other] = there.get(nameOf(item.key)) ?? [];
      if (one === undefined) { ends(doc, item, 'gone'); continue; }
      // Drive lets two things have one name: which was meant is not known.
      const why = other !== undefined ? { code: 'two', why: 'two things have this name on Drive' } : one.dir !== (item.files !== undefined) ? OTHER_KIND : (one.dir ? undefined : fits(item, { bytes: one.bytes, at: one.at })) ?? (Date.parse(one.made) > Date.parse(doc.listed_at) ? NEWER : undefined);
      if (why !== undefined) ends(doc, item, 'stays', why); else if (one.dir || await goes(item)) (one.dir ? folders : files).set(item, one);
    }
    /** What has gone of some: by what Drive calls each, for another may have its name by now. */
    const after = async (some) => {
      const now_ = await inside(around);
      const left = [...some].filter(([item, one]) => (now_.get(nameOf(item.key)) ?? []).some((each) => one.id === undefined || each.id === one.id));
      for (const [item] of some) if (!left.some(([each]) => each === item)) ends(doc, item, 'removed');
      return left.length;
    };
    if (files.size > 0) {
      let fault;
      try { await drive.trashFiles(around, [...files.keys()].map((each) => nameOf(each.key)), { sure: () => sure(...files.keys()) }); } catch (error) { if (error.unsent === true) throw error; fault = error; }
      // A part of them may have gone before something went wrong.
      const left = await after(files);
      if (left > 0) throw new PlaceError('DRIVE_FAILED', `${left} item(s) are still on Drive${fault === undefined ? '' : `: ${short(fault.message, 160)}`}`, 502);
    }
    for (const [item, one] of folders) {
      if (doc.state !== 'clearing' || closing) return;
      const seen = await folder(item, fits);
      if (seen.gone) { ends(doc, item, 'gone'); continue; }
      if (seen.why !== undefined) { ends(doc, item, 'stays', seen.why); continue; }
      if (!await goes(item)) continue;
      let fault;
      try { await drive.trash(item.key.slice('drive:'.length), { sure: () => sure(item), empty: seen.files.length === 0 }); } catch (error) { if (error.unsent === true) throw error; fault = error; }
      if (await after([[item, one]]) > 0) throw new PlaceError('DRIVE_FAILED', `${item.key} is still on Drive${fault === undefined ? '' : `: ${short(fault.message, 160)}`}`, 502);
    }
  }

  let timer;
  return {
    submit, order, decide, withdraw, view, items, one: (id) => whole(ofId(id)), has: (id) => docs.has(String(id)),
    waiting: () => [...docs.values()].filter((doc) => doc.state === 'waiting').length,
    /** What a restart of the service broke off goes on: it was approved and ordered, and each item is looked at again. */
    resume: (afterMs = 60_000) => {
      timer = setTimeout(() => {
        for (const doc of docs.values()) {
          if (doc.state === 'clearing') begin(doc);
          // Stopped, and the service ended before the table of it was written.
          else if (doc.state === 'withdrawn' && doc.started_at !== undefined && !existsSync(resultsOf(doc))) try { writeResults(doc); } catch (error) { say(`[WARN] places: the list ${doc.id}: ${short(error.message, 200)}`); }
        }
      }, afterMs);
      timer.unref?.();
    },
    settled: () => line,
    /** Nothing more is begun; what was asked of a store already is waited for. An ordered list goes on after the next start. */
    stop: () => { closing = true; clearTimeout(timer); return line; },
    dir: basename(dir),
  };
}
