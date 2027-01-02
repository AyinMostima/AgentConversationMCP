// How full the drives and folders are that the operator took in: the areas they named
// (policy.areas), the work roots and the projects, and nothing else of this computer. Counting
// is done by `acm-core survey`, a process of its own with low priority, one folder at a time; it
// reads names, sizes and dates, never what is in a file. What is counted is kept and counted
// again only when something was written there, or after a week. Of the other drives only the free
// room is told. A folder the operator opens on the page is looked at by itself.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { noPace } from './pace.mjs';
import { PlaceError, writeWhole } from './place-clean.mjs';
import { isDriveRoot, localKey, parentOf, shown, within } from './place-paths.mjs';
import { areaOf, placesAt, protectionOf } from './place-rules.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const bad = (message) => new PlaceError('INVALID_ARGUMENT', message, 400);

/** Runs the control service's program for one of its own jobs and reads the line it answers with. */
export const runCore = (exe, first = []) => (args, { timeout = 20 * 60_000, signal } = {}) => new Promise((done, fail) => {
  execFile(exe, [...first, ...args], { windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, signal }, (error, out, err) => {
    if (error !== null) { fail(new Error(String(err || error.message).trim().slice(0, 300))); return; }
    try { done(JSON.parse(out)); } catch { fail(new Error('its answer could not be read')); }
  });
});

export function startSurvey({ dataDir, run, places, pace = noPace, trace = () => undefined, now = () => Date.now(), say = () => undefined }) {
  const dir = join(dataDir, 'places', 'survey');
  mkdirSync(dir, { recursive: true });
  const held = new Map();
  const fileOf = (key) => join(dir, `${createHash('sha1').update(key).digest('hex').slice(0, 16)}.json`);
  const failed = new Map();
  let drivesSeen;
  let busy;
  let swept = 0;
  let round_;

  /** What was counted of a folder the last time: {key, at, ms, tree, denied}. */
  function stored(key) {
    if (!held.has(key)) { let found; try { found = JSON.parse(readFileSync(fileOf(key), 'utf8')); } catch { /* never counted */ } held.set(key, found?.key === key ? found : undefined); }
    return held.get(key);
  }
  /** As the folders have it written. */
  const written = (key) => trace()?.named?.(key) ?? shown(key);
  const guardAt = (key) => places.rules().protected.filter((each) => each.level === 'all' && within(each.key, key) && /^[a-z]:/.test(each.key) && !/[*?]/.test(each.key));
  const shut = (key) => protectionOf(key, places.rules())?.level === 'all';

  /** What is counted by itself: each folder once, one inside another one with it. */
  function roots() {
    const policy = places.policy();
    const all = [
      ...policy.areas.map((each) => ({ path: each.path, mode: each.mode, is: 'area' })),
      ...policy.work_roots.map((path) => ({ path, mode: 'write', is: 'work' })),
      ...policy.projects.map((each) => ({ path: each.path, mode: 'write', is: 'project', name: each.name })),
    ].map((each) => ({ ...each, key: localKey(each.path).key })).filter((each) => each.key !== undefined);
    const seen = new Set();
    return all.filter((each) => !seen.has(each.key) && seen.add(each.key)).map((each) => ({ ...each, inside: all.find((other) => other.key !== each.key && within(each.key, other.key))?.key }));
  }

  async function drives() {
    if (drivesSeen !== undefined && now() - drivesSeen.at < 60_000) return drivesSeen.list;
    try { drivesSeen = { at: now(), list: await run(['survey', '--drives'], { timeout: 20_000 }) }; } catch (error) { say(`[WARN] survey: the drives could not be read: ${error.message}`); return drivesSeen?.list ?? []; }
    return drivesSeen.list;
  }

  function takes(key) {
    if (busy !== undefined) throw new PlaceError('BUSY', `${shown(busy.key)} is being counted just now`, 409);
    if (key === undefined || !/^[a-z]:/.test(key)) throw bad('path is a folder of this computer, written in full');
    if (shut(key)) throw new PlaceError('PROTECTED', `${shown(key)} holds keys or sign-ins: it is not looked into`, 403);
    let there = false;
    try { there = statSync(shown(key)).isDirectory(); } catch { /* not there */ }
    if (!there) throw new PlaceError('NOT_FOUND', `${shown(key)} is no folder that is there`, 404);
  }
  /** Counts one folder. Answers once it is under way; how far that is shows in `view`. Somebody asked for it, unless it has had its turn already. */
  function count(key, turn = (work) => pace.run('survey', 'asked', work)) {
    takes(key);
    const stop = new AbortController();
    const mine = { key, since: now(), stop: () => stop.abort() };
    busy = mine;
    mine.done = turn(async () => {
      if (stop.signal.aborted) return undefined;
      try {
        const closed = guardAt(key).filter((each) => each.key !== key).flatMap((each) => ['--closed', shown(each.key)]);
        const { tree, at, ms, denied } = await run(['survey', '--root', shown(key), '--levels', '2', ...closed], { signal: stop.signal });
        const entry = { key, at: now(), took: at === undefined ? undefined : ms, tree, denied: (denied ?? []).slice(0, 50), before: stored(key) === undefined ? undefined : { at: stored(key).at, bytes: stored(key).tree.b } };
        writeWhole(fileOf(key), JSON.stringify(entry));
        held.set(key, entry);
        failed.delete(key);
        return entry;
      } catch (error) {
        if (!stop.signal.aborted) { failed.set(key, { at: now(), why: error.message }); say(`[WARN] survey: ${shown(key)}: ${error.message}`); }
        return undefined;
      }
    }).catch(() => undefined).finally(() => { if (busy === mine) busy = undefined; });
    return mine.done;
  }

  /** Whether somebody wrote in a folder since a time, as far as the hooks saw it. */
  const writtenSince = (key, at) => (trace()?.writers(key, Math.max(1, Math.ceil((now() - at) / HOUR))) ?? []).some((each) => !each.above && Date.parse(each.last) > at);
  function due() {
    const waiting = roots().filter((each) => each.inside === undefined && existsSync(shown(each.key)) && !shut(each.key)).map((each) => ({ ...each, last: stored(each.key)?.at ?? 0 })).sort((left, right) => left.last - right.last);
    return waiting.find((each) => {
      if (now() - (failed.get(each.key)?.at ?? 0) < 6 * HOUR) return false;
      const age = now() - each.last;
      return age > 7 * DAY || (age > DAY && writtenSince(each.key, each.last));
    });
  }
  /** Once a round: at most one folder, and none while another is counted. */
  function round() {
    if (busy !== undefined) return undefined;
    // Once a day: one looked at by itself is over after a month; what is counted by itself stays.
    if (now() - swept > DAY) for (const name of (swept = now(), readdirSync(dir))) {
      const file = join(dir, name);
      let found;
      try { found = JSON.parse(readFileSync(file, 'utf8')); } catch { found = undefined; }
      if (found === undefined || (now() - found.at > 30 * DAY && !roots().some((each) => each.key === found.key))) { rmSync(file, { force: true }); if (found !== undefined) held.delete(found.key); }
    }
    const next = due();
    if (next === undefined) return undefined;
    // It may begin later, by itself: then the one that is due by then, and none while another is counted.
    return pace.begin('survey', 'upkeep', async () => { const then = busy === undefined ? due() : undefined; return then === undefined ? undefined : count(then.key, (work) => work()); });
  }
  round_ = round;

  /** What was counted of `key` itself, or as a part of what was counted above it. */
  function sizeOf(key) {
    for (let at = key, below = []; ; below = [at.slice(at.lastIndexOf('/') + 1), ...below], at = parentOf(at)) {
      const found = stored(at);
      if (found !== undefined) {
        let node = found.tree;
        for (const name of below) node = node?.k?.find((each) => each.n.toLowerCase() === name);
        if (node !== undefined) return { at: found.at, node };
      }
      if (isDriveRoot(at) || parentOf(at) === at) return undefined;
    }
  }
  const amounts = (node) => ({ bytes: node.b, files: node.f, folders: node.d ?? 0, newest: node.t === undefined || node.t === 0 ? null : new Date(node.t * 1000).toISOString() });
  const described = (key, name) => {
    const size = sizeOf(key);
    const place = placesAt(key, places.places().filter((each) => each.state !== 'removed')).find((each) => each.key === key);
    const guard = protectionOf(key, places.rules());
    const area = areaOf(key, places.rules());
    return {
      name, path: written(key), ...(size === undefined ? { bytes: place?.bytes ?? null, files: place?.files ?? null, newest: null } : { ...amounts(size.node), at: new Date(size.at).toISOString() }),
      place: place?.id ?? null, owner: place?.owner ?? null, purpose: place?.purpose ?? null, project: place?.project ?? null, kind: place?.kind ?? null,
      protected: guard === undefined ? null : guard.level, mode: area?.mode ?? null, shut: guard?.level === 'all',
    };
  };

  return {
    count, drives, sizeOf, roots, due, round: () => round_(),
    stop: () => busy?.stop(),
    settled: async () => { await busy?.done; },
    async view() {
      const policy = places.policy();
      const list = await drives();
      const all = roots();
      return {
        busy: busy === undefined ? null : { path: written(busy.key), since: new Date(busy.since).toISOString() },
        drives: list.map((each) => ({ drive: each.drive, disk: each.disk, label: each.label ?? '', total: each.total, free: each.free, line_gb: policy.space[each.drive] ?? policy.space[each.drive.toUpperCase()] ?? null, areas: all.filter((one) => one.key[0] === each.drive[0].toLowerCase()).length })),
        areas: all.map(({ key, path, mode, is, name, inside }) => {
          const found = stored(key);
          const size = sizeOf(key);
          return {
            path, mode, is, name: name ?? null, inside: inside === undefined ? null : written(inside), there: existsSync(shown(key)), ...(size === undefined ? { bytes: null, files: null, folders: null, newest: null, at: null } : { ...amounts(size.node), at: new Date(size.at).toISOString() }),
            grown: found?.before === undefined ? null : { bytes: found.tree.b - found.before.bytes, since: new Date(found.before.at).toISOString() },
            failed: failed.get(key)?.why ?? null, unread: found?.denied?.length ?? 0,
            top: (size?.node.k ?? []).slice(0, 8).map((each) => ({ name: each.n, bytes: each.b, files: each.f })),
          };
        }),
      };
    },
    /** The folders in one folder: their names now, their sizes as they were counted last. */
    browse(path) {
      const { key } = localKey(String(path ?? ''));
      if (key === undefined || !/^[a-z]:/.test(key)) throw bad('path is a folder of this computer, written in full');
      if (shut(key)) throw new PlaceError('PROTECTED', `${shown(key)} holds keys or sign-ins: it is not looked into`, 403);
      let names;
      try { names = readdirSync(shown(key), { withFileTypes: true }); } catch (error) { throw new PlaceError(error.code === 'ENOENT' ? 'NOT_FOUND' : 'NOT_READ', `${shown(key)} could not be read`, error.code === 'ENOENT' ? 404 : 409); }
      // The largest of them, as they were counted with this one or registered; only those are looked up one by one.
      const counted = new Map((sizeOf(key)?.node.k ?? []).map((each) => [each.n.toLowerCase(), each.b]));
      for (const each of places.places()) if (each.state !== 'removed' && each.key?.startsWith(`${key}/`) && !each.key.slice(key.length + 1).includes('/') && !counted.has(each.key.slice(key.length + 1))) counted.set(each.key.slice(key.length + 1), each.bytes ?? -1);
      const folders = names.filter((each) => each.isDirectory()).map((each) => ({ name: each.name, low: each.name.toLowerCase() })).map((each) => ({ ...each, bytes: counted.get(each.low) ?? -1 }))
        .sort((left, right) => right.bytes - left.bytes || (left.name < right.name ? -1 : 1));
      return {
        ...described(key, written(key)), parent: isDriveRoot(key) ? null : written(parentOf(key)), loose: names.filter((each) => each.isFile()).length,
        folders: folders.slice(0, 400).map((each) => described(`${key}/${each.low}`, each.name)).sort((left, right) => (right.bytes ?? -1) - (left.bytes ?? -1) || (left.name < right.name ? -1 : 1)), more: Math.max(0, folders.length - 400),
      };
    },
  };
}
