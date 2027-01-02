// Who wrote where: kept for whoever comes back to tidy, and in nobody's way. The hooks leave a line
// for each call that writes (place-trace.mjs) in <data>/places/writes.jsonl. The service adds the lines up, a file a day in
// <data>/places/ledger, with what programs without a hook had as their folder. From these come the
// console's "who writes where", the answer to place {op:"where"}, and the list of what is left to
// tidy: folders that were made and never registered, and places nobody has written in for days.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeWhole } from './place-clean.mjs';
import { localKey, nameOf, parentOf, shown, within } from './place-paths.mjs';
import { COPY_NAME, TEMP_NAME, placesAt } from './place-rules.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ROWS_A_DAY = 4000;
const MADE_A_DAY = 4000;

// --------------------------------------------------------------- the service's side
const two = (value) => String(value).padStart(2, '0');
/** The day and hour of this computer's own clock. */
const dayOf = (ms) => { const at = new Date(ms); return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`; };
const COUNTS = ['writes', 'makes', 'removes', 'moves', 'runs'];
const more = (left, right) => (left === undefined || right > left ? right : left);
const less = (left, right) => (left === undefined || right < left ? right : left);

/**
 * places: the register (places.mjs). `window`(asked) -> {session_id, window} of a client's own session
 * or of a window. `settleMs`: how long a hook may still write into the file that was taken over.
 */
export function startLedger({ dataDir, places, now = Date.now, settleMs = 250, say = () => {} }) {
  const box = join(dataDir, 'places');
  const dir = join(box, 'ledger');
  mkdirSync(dir, { recursive: true });
  const days = new Map();
  const windows = new Map();
  const names = new Map();
  const read = (path, fallback) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } };
  const tidyFile = join(dir, 'tidy.json');
  const tidy = { ignored: {}, sizes: {}, ...read(tidyFile, {}) };

  const fileOf = (day) => join(dir, `${day}.json`);
  function load(day) {
    let kept = days.get(day);
    if (kept === undefined) {
      const object = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined);
      let found = existsSync(fileOf(day)) ? read(fileOf(day), undefined) : {};
      if (object(found) === undefined || !Array.isArray(found.rows ?? [])) {
        // A damaged day is put aside for whoever wants to look, and the day goes on anew.
        try { renameSync(fileOf(day), `${fileOf(day)}.damaged`); } catch { /* in use: written over */ }
        say(`[WARN] places: the record of ${day} is damaged and was begun anew`);
        found = {};
      }
      const rows = (found.rows ?? []).filter((row) => typeof row?.id === 'string' && typeof row.folder === 'string').map((row) => [row.id, { ...row, hours: object(row.hours) ?? {}, via: object(row.via) ?? {}, ...(row.by === undefined ? {} : { by: Object.fromEntries(Object.entries(object(row.by) ?? {}).filter(([, counts]) => Array.isArray(counts) && counts.length === COUNTS.length && counts.every(Number.isFinite))) }) }]);
      kept = { day, rows: new Map(rows), made: object(found.made) ?? {}, done: Array.isArray(found.done) ? found.done : [], free: object(found.free) ?? {}, dropped: Number(found.dropped) || 0, dirty: false };
      days.set(day, kept);
    }
    return kept;
  }
  /** The days that are kept, newest first. */
  const kept = () => readdirSync(dir).map((name) => /^(\d{4}-\d\d-\d\d)\.json$/.exec(name)?.[1]).filter(Boolean).sort().reverse();
  const since = (ms) => { const from = dayOf(ms); return [...new Set([...kept(), ...days.keys()])].filter((day) => day >= from).sort().reverse().map(load); };
  function save() {
    for (const each of days.values()) {
      if (!each.dirty) continue;
      writeWhole(fileOf(each.day), JSON.stringify({ day: each.day, done: each.done.slice(-200), dropped: each.dropped, free: each.free, made: each.made, rows: [...each.rows.values()] }));
      each.dirty = false;
    }
    // Older days are read again when they are asked for.
    for (const day of days.keys()) if (day < dayOf(now() - 2 * DAY) && days.size > 40) days.delete(day);
  }

  /** As the folders have it written, not as it is compared. */
  function named(key) {
    if (!/^[a-z]:/.test(key)) return key;
    if (names.has(key)) return names.get(key);
    let found = shown(key);
    try { const real = realpathSync.native(found); if (localKey(real).key === key) found = real; } catch {
      // Not there, or no more: written like what it lay in.
      const above = parentOf(key);
      return above === key || !above.includes('/') ? found : join(named(above), nameOf(key));
    }
    if (names.size > 20_000) names.clear();
    names.set(key, found);
    return found;
  }
  /** The folder a row stands for: a few levels below a place, a project or a drive, so that a day stays readable. */
  function reduced(key) {
    const rules = places.rules();
    const git = key.search(/\/\.git(\/|$)/);
    if (git !== -1) key = key.slice(0, git);
    const temp = rules.temp.find((each) => within(key, each));
    if (temp !== undefined) return key.split('/').slice(0, temp.split('/').length + 1).join('/');
    const place = placesAt(key, places.places())[0];
    const base = place?.key ?? rules.projects.find((each) => within(key, each.key))?.key ?? (within(key, rules.home ?? '?') ? rules.home : undefined);
    const levels = base === undefined ? 5 : base.split('/').length + 2;
    return key.split('/').slice(0, levels).join('/');
  }

  const asked = async (question) => {
    const at = JSON.stringify(question);
    const old = windows.get(at);
    // A window can be given another name.
    if (old !== undefined && now() - old.at < 10 * 60_000) return old;
    const found = await places.core('window', question).catch(() => undefined);
    const entry = { at: now(), ...(found?.window === undefined && found?.session_id === undefined ? {} : { window: found.window ?? found.label, session_id: found.session_id, ...(found.window_id === undefined ? {} : { window_id: found.window_id }) }) };
    if (windows.size > 5000) windows.clear();
    windows.set(at, entry);
    return entry;
  };

  function into(day, { client, session, place, window, window_id, session_id, pid }, key, at) {
    const folder = reduced(key);
    const id = [client, session ?? pid ?? '', place ?? '', folder].join('|');
    let row = day.rows.get(id);
    if (row === undefined) {
      // A day with very many folders is kept by what they lie in.
      if (day.rows.size >= ROWS_A_DAY) { day.dropped += 1; return undefined; }
      row = { id, client, ...(session === undefined ? {} : { session }), ...(place === undefined ? {} : { under: place }), folder, path: named(folder), hours: {}, via: {} };
      day.rows.set(id, row);
    }
    if (window !== undefined) row.window = window;
    if (session_id !== undefined) row.session_id = session_id;
    if (window_id !== undefined) row.window_id = window_id;
    row.first = less(row.first, at); row.last = more(row.last, at);
    const hour = new Date(at).getHours();
    row.hours[hour] = (row.hours[hour] ?? 0) + 1;
    day.dirty = true;
    return row;
  }

  async function fold(line) {
    if (typeof line?.at !== 'string' || !Array.isArray(line.f) || Number.isNaN(Date.parse(line.at))) return;
    const day = load(dayOf(Date.parse(line.at)));
    const who = line.s === undefined ? {} : await asked({ client_session: line.s });
    // A worker that is no window itself belongs to whoever gave it its place.
    const given = line.p === undefined ? undefined : places.places().find((each) => each.id === line.p);
    const by = { client: line.c, session: line.s, place: line.p, window: who.window ?? given?.owner, window_id: who.window_id, session_id: who.session_id ?? given?.session_id };
    const hour = new Date(line.at).getHours();
    for (const [key, counts] of line.f) {
      const row = into(day, by, key, line.at);
      if (row === undefined) continue;
      const then = ((row.by ??= {})[hour] ??= [0, 0, 0, 0, 0]);
      COUNTS.forEach((name, at) => { if (counts[at] > 0) { row[name] = (row[name] ?? 0) + counts[at]; then[at] += counts[at]; } });
      for (const name of line.v ?? []) if (Object.keys(row.via).length < 24 || name in row.via) row.via[name] = (row.via[name] ?? 0) + 1;
      if (line.a !== undefined && !(row.subs ?? []).includes(line.a) && (row.subs ?? []).length < 60) row.subs = [...(row.subs ?? []), line.a];
    }
    for (const key of line.n ?? []) {
      if (key in day.made || Object.keys(day.made).length >= MADE_A_DAY) continue;
      day.made[key] = { at: line.at, client: line.c, session: line.s, ...(by.window === undefined ? {} : { window: by.window }), ...(line.p === undefined ? {} : { under: line.p }), ...(line.a === undefined ? {} : { sub: true }), via: (line.v ?? [])[0] };
      day.dirty = true;
    }
  }

  let taking;
  /** Takes over what the hooks left since the last time. */
  function take() {
    taking ??= (async () => {
      const file = join(box, 'writes.jsonl');
      // What could not be counted waits; with many of them waiting the hooks' own limit holds for the rest.
      if (existsSync(file) && readdirSync(box).filter((name) => /^writes-\d+-\d+\.jsonl$/.test(name)).length < 8) {
        try { renameSync(file, join(box, `writes-${now()}-${process.pid}.jsonl`)); } catch { /* in use just now: the next time */ }
      }
      const left = readdirSync(box).filter((name) => /^writes-\d+-\d+\.jsonl$/.test(name)).sort();
      if (left.length === 0) return 0;
      await new Promise((over) => { setTimeout(over, settleMs); });
      let count = 0;
      const today = load(dayOf(now()));
      for (const name of left) {
        // Counted and then not taken away, by a service that was ended in between.
        if (![...days.values()].some((each) => each.done.includes(name))) {
          let texts;
          try { texts = readFileSync(join(box, name), 'utf8').split('\n'); } catch { continue; }
          let lost = 0;
          const aside = join(dir, 'uncounted.jsonl');
          for (const text of texts) { if (text === '') continue; let line; try { line = JSON.parse(text); } catch { continue; /* half a line */ } try { await fold(line); count += 1; } catch { lost += 1; try { if (!existsSync(aside) || statSync(aside).size < 1_000_000) appendFileSync(aside, `${text}\n`); } catch { /* it is said below */ } } }
          if (lost > 0) say(`[WARN] places: ${lost} line(s) of who wrote where could not be counted: ${aside}`);
          today.done.push(name); today.dirty = true;
          save();
        }
        rmSync(join(box, name), { force: true });
      }
      return count;
    })().finally(() => { taking = undefined; });
    return taking;
  }

  /** Programs that work in a folder now, as AGORA sees them running: with or without a hook of their own. */
  async function running() {
    const found = await places.running().catch(() => []);
    return found.filter((each) => each.role !== 'app' && typeof each.cwd === 'string').map((each) => ({
      app: each.app, pid: each.pid, path: each.cwd, key: localKey(each.cwd).key, started_at: each.started_at, state: each.activity?.state ?? null,
      window: each.window?.display_name !== undefined && each.window.name === undefined ? each.window.display_name : each.window?.name ?? null, opener: each.opener?.name ?? null,
      // The conversation it is, else the one that started it: by its number, which no other has.
      window_id: each.window?.window_id ?? each.opener?.window?.window_id ?? null,
    })).filter((each) => each.key !== undefined);
  }
  /** Once a round: who works where, the free room, and nothing more. */
  async function round() {
    await take();
    const at = new Date(now()).toISOString();
    const day = load(dayOf(now()));
    for (const each of await running()) {
      if (each.key.split('/').length < 2) continue;
      const row = into(day, { client: each.app, pid: `pid ${each.pid}`, ...(each.window === null ? {} : { window: each.window }) }, each.key, at);
      if (row !== undefined) { row.minutes = (row.minutes ?? 0) + 1; row.hours = {}; }
    }
    for (const drive of Object.keys(places.policy().space)) {
      if (!/^[A-Z]:$/i.test(drive)) continue;
      const free = places.free(`${drive}\\`);
      if (free !== undefined) { day.free[drive] = Math.round(free * 10) / 10; day.dirty = true; }
    }
    save();
    const oldest = dayOf(now() - places.policy().keep_records * DAY);
    for (const old of kept()) if (old < oldest) { days.delete(old); rmSync(fileOf(old), { force: true }); }
  }

  // ------------------------------------------------------------------------- answers
  const idOf = (row) => row.window ?? row.session ?? row.id.split('|').slice(0, 2).join(' ');
  // Two windows may have one name: they are told apart by what they are, not by what they are called.
  const whoOf = (row) => row.window_id ?? (row.session === undefined ? idOf(row) : `${row.client}|${row.session}`);
  // All the windows of one program may share a session of AGORA's: a window is told by its own.
  const mine = (place, row, list) => {
    for (let at = place, level = 0; at !== undefined && level < 32; at = list.find((each) => each.id === at.parent), level += 1) if ((row.session !== undefined && at.session === row.session) || (row.window_id !== undefined && at.window_id !== undefined ? at.window_id === row.window_id : row.window !== undefined && at.owner === row.window && (at.session_id === undefined || row.session_id === undefined || at.session_id === row.session_id)) || (row.under !== undefined && at.id === row.under)) return true;
    return false;
  };
  /** What a folder is to whoever wrote in it. */
  function standing(key, row) {
    const list = places.places().filter((place) => place.state !== 'removed');
    const place = placesAt(key, list)[0];
    const rules = places.rules();
    const project = place?.project ?? rules.projects.find((each) => within(key, each.key))?.name;
    const own = place !== undefined && mine(place, row, list);
    return {
      place: place?.id ?? null, project: project ?? null, ...(place !== undefined && !own ? { owner: place.owner ?? null } : {}),
      is: place !== undefined ? (place.transition ? 'before' : own ? 'own' : 'other') : rules.temp.some((each) => within(key, each)) ? 'temp' : project !== undefined ? 'project' : within(key, rules.home ?? '?') ? 'home' : /^[a-z]:/.test(key) ? 'outside' : 'cloud',
    };
  }
  /** Rows of the last `hours`, folder by folder for each who: what is the same is added up. */
  function gathered(hours, test = () => true) {
    const begins = now() - hours * HOUR;
    const from = new Date(begins).toISOString();
    const who = new Map();
    for (const day of since(begins)) {
      // Of the day the time begins in, only the hours since then.
      const cut = day.day === dayOf(begins) ? new Date(begins).getHours() : 0;
      const count = (row, name) => (cut === 0 || row.by === undefined ? row[name] ?? 0 : Object.entries(row.by).reduce((sum, [hour, counts]) => sum + (Number(hour) >= cut ? counts[COUNTS.indexOf(name)] ?? 0 : 0), 0));
      for (const row of day.rows.values()) {
        if (row.last < from || !test(row)) continue;
        const id = idOf(row);
        const one = who.get(whoOf(row)) ?? { id, client: row.client, window: row.window ?? null, session: row.session ?? null, subs: new Set(), folders: new Map(), series: {}, writes: 0, makes: 0, removes: 0, moves: 0, runs: 0 };
        one.first = less(one.first, row.first); one.last = more(one.last, row.last);
        for (const sub of row.subs ?? []) one.subs.add(sub);
        for (const [hour, count] of Object.entries(row.hours)) { if (Number(hour) < cut) continue; const at = `${day.day} ${two(hour)}`; one.series[at] = (one.series[at] ?? 0) + count; }
        const folder = one.folders.get(row.folder) ?? { path: names.get(row.folder) ?? row.path, key: row.folder, via: {}, writes: 0, makes: 0, removes: 0, moves: 0, runs: 0, minutes: 0, ...standing(row.folder, row) };
        folder.first = less(folder.first, row.first); folder.last = more(folder.last, row.last);
        for (const name of COUNTS) { const some = count(row, name); folder[name] += some; one[name] += some; }
        folder.minutes += row.minutes ?? 0;
        for (const [name, count] of Object.entries(row.via)) folder.via[name] = (folder.via[name] ?? 0) + count;
        one.folders.set(row.folder, folder);
        who.set(whoOf(row), one);
      }
    }
    const called = new Set();
    for (const one of who.values()) { if (called.has(one.id) && one.session !== null) { one.id = `${one.id} · ${one.session.slice(0, 4)}`; if (one.window !== null) one.window = one.id; } called.add(one.id); }
    return [...who.values()].map((one) => ({ ...one, subs: one.subs.size, folders: [...one.folders.values()].map((each) => ({ ...each, via: Object.entries(each.via).sort((left, right) => right[1] - left[1]).slice(0, 8).map(([name]) => name) })).sort((left, right) => (left.last < right.last ? 1 : -1)) })).sort((left, right) => (left.last < right.last ? 1 : -1));
  }

  /** What is left to tidy, each with why: nothing of it is removed for that. */
  function leftovers() {
    const list = places.places();
    const live = list.filter((place) => place.state !== 'removed');
    const rules = places.rules();
    const from = now() - 60 * DAY;
    const last = new Map();
    const made = new Map();
    for (const day of since(from)) {
      for (const row of day.rows.values()) for (const place of placesAt(row.folder, live)) last.set(place.id, more(last.get(place.id), row.last));
      for (const [key, each] of Object.entries(day.made)) if (!made.has(key) || made.get(key).at > each.at) made.set(key, each);
    }
    const items = [];
    const loose = [...made.keys()].sort((left, right) => left.length - right.length);
    const seen = new Set();
    for (const key of loose) {
      let inside = false;
      for (let at = parentOf(key), below = key; at !== below && !inside; below = at, at = parentOf(at)) inside = seen.has(at);
      if (inside || placesAt(key, live).length > 0) continue;
      const why = whyLoose(key, rules);
      if (why === undefined) continue;
      try { if (!lstatSync(shown(key)).isDirectory()) continue; } catch { continue; }
      seen.add(key);
      const by = made.get(key);
      items.push({ key, path: named(key), place: null, why, who: by.window ?? null, ...(by.window_id === undefined ? {} : { window_id: by.window_id }), client: by.client ?? null, via: by.via ?? null, first: by.at, last: by.at, project: rules.projects.find((each) => within(key, each.key))?.name ?? null, gb: tidy.sizes[key]?.gb ?? null, files: tidy.sizes[key]?.files ?? null });
    }
    for (const place of live) {
      if (place.transition || ['cleaning', 'asking'].includes(place.state) || place.kind === 'task') continue;
      if (live.some((each) => each.id === place.parent)) continue;
      const touched = more(last.get(place.id) ?? place.created_at, place.created_at);
      const why = place.state === 'closed' ? 'closed' : place.expires_at !== undefined && Date.parse(place.expires_at) <= now() ? 'due' : place.state === 'open' && place.session_id === undefined ? 'nobody' : place.state === 'open' && ['work', 'trial', 'worktree', 'cache'].includes(place.kind) && now() - Date.parse(touched) > 3 * DAY ? 'idle' : undefined;
      if (why === undefined) continue;
      items.push({ key: place.key, path: place.root ?? place.location, place: place.id, why, who: place.owner ?? null, client: null, via: null, first: place.created_at, last: touched, project: place.project ?? null, gb: place.bytes === undefined ? null : Math.round((place.bytes / 1024 ** 3) * 100) / 100, files: place.files ?? null });
    }
    return items.sort((left, right) => (right.gb ?? 0) - (left.gb ?? 0) || (left.last < right.last ? -1 : 1));
  }
  function whyLoose(key, rules) {
    if (rules.temp.some((each) => within(key, each))) return undefined;
    const name = nameOf(key);
    const project = rules.projects.find((each) => within(key, each.key));
    const like = COPY_NAME.test(name.replace(/^\./, '')) ? 'copy' : TEMP_NAME.test(name) ? 'temp' : undefined;
    if (project !== undefined) return like;
    if (rules.work_roots.some((root) => within(key, root))) return like === 'copy' ? 'copy' : 'unregistered';
    // A program's own folders in the user's profile are its own affair.
    if (within(key, rules.home ?? '?')) return /^(desktop|documents|downloads|onedrive)\b/.test(key.slice(rules.home.length + 1)) ? 'outside' : like;
    return 'outside';
  }

  let listed;
  const list = (fresh = false) => { if (fresh || listed === undefined || now() - listed.at > 60_000) listed = { at: now(), items: leftovers() }; return listed.items; };
  /** The size of one of them, the longest not measured first. `measure` gives {bytes, files, cut}. */
  function toWeigh() {
    const next = list().filter((each) => each.place === null && !(each.key in tidy.ignored)).sort((left, right) => (tidy.sizes[left.key]?.at ?? 0) - (tidy.sizes[right.key]?.at ?? 0))[0];
    return next === undefined || now() - (tidy.sizes[next.key]?.at ?? 0) < 6 * HOUR ? undefined : next;
  }
  async function weigh(measure) {
    const next = toWeigh();
    if (next === undefined) return;
    const amount = await measure(shown(next.key), 3000);
    tidy.sizes[next.key] = { at: now(), gb: Math.round((amount.bytes / 1024 ** 3) * 100) / 100, files: amount.files };
    for (const key of Object.keys(tidy.sizes)) if (now() - tidy.sizes[key].at > 30 * DAY) delete tidy.sizes[key];
    writeWhole(tidyFile, JSON.stringify(tidy));
    listed = undefined;
  }

  const CELL = (value) => { const text = String(value ?? ''); return /^[=+\-@\t]/.test(text) ? `"'${text.replaceAll('"', '""')}"` : /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text; };
  return {
    take, round, weigh, toWeigh, running, gathered, standing, named,
    /** What is to be tidied, without what the operator put aside. */
    todo: ({ ignored = false } = {}) => list().filter((each) => (each.key in tidy.ignored) === ignored),
    ignore(keys, on) { for (const key of keys) { if (on) tidy.ignored[key] = { at: now() }; else delete tidy.ignored[key]; } writeWhole(tidyFile, JSON.stringify(tidy)); listed = undefined; },
    /** Free room day by day, oldest first, with how much was written. */
    days: (count) => since(now() - count * DAY).map((day) => ({ day: day.day, free: day.free, writes: [...day.rows.values()].reduce((sum, row) => sum + (row.writes ?? 0) + (row.makes ?? 0), 0), made: Object.keys(day.made).length })).reverse(),
    /** Who wrote in a folder, or in something in it, in the last `hours`. */
    writers(key, hours = 30 * 24) {
      const lean = ({ folders, series, ...one }) => ({ ...one, folders: folders.length });
      // What was written in a folder around it may have been meant for this one: said apart.
      return [...gathered(hours, (row) => within(row.folder, key)).map(lean), ...gathered(hours, (row) => row.folder !== key && within(key, row.folder) && row.folder.split('/').length > 2).map((one) => ({ ...lean(one), above: true }))];
    },
    /** The whole record as a table for Excel. */
    csv(count) {
      const rows = [['day', 'who', 'client', 'session', 'sub_agents', 'project', 'place', 'is', 'folder', 'writes', 'made', 'removed', 'moved', 'builds', 'minutes_running', 'programs', 'first', 'last']];
      for (const day of since(now() - count * DAY)) {
        for (const row of [...day.rows.values()].sort((left, right) => (left.folder < right.folder ? -1 : 1))) {
          const at = standing(row.folder, row);
          rows.push([day.day, row.window ?? '', row.client, row.session ?? '', (row.subs ?? []).length, at.project ?? '', at.place ?? '', at.is, row.path, ...COUNTS.map((name) => row[name] ?? 0), row.minutes ?? 0, Object.keys(row.via).join(' '), row.first, row.last]);
        }
      }
      return `\uFEFF${rows.map((row) => row.map(CELL).join(',')).join('\r\n')}\r\n`;
    },
  };
}
