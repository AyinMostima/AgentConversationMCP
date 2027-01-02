// A closer look at the folders a conversation writes in: what changed there last, how large it is
// and how fast it grows, which programs work in it, who else writes there. Asked for one folder at
// a time. Those that are followed are measured every few minutes, so that the growth can be drawn.
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { noPace } from './pace.mjs';
import { PlaceError, writeWhole } from './place-clean.mjs';
import { isDriveRoot, localKey, shown, within } from './place-paths.mjs';
import { CACHE_NAMES } from './place-policy.mjs';
import { placesAt, protectionOf } from './place-rules.mjs';

const MINUTE = 60_000;
const MOST = 20;

/**
 * The files of a folder that changed last, looked for folder by folder and for `ms` at most; with
 * them the sum of what was seen. Nothing protected with its content is entered, no link, no cache.
 */
export async function recent(root, { ms = 1500, most = 24, shut = () => false, now = () => Date.now() } = {}) {
  const until = now() + ms;
  const files = [];
  const seen = { bytes: 0, files: 0, folders: 0, cut: false };
  const queue = [[root, '']];
  let steps = 0;
  while (queue.length > 0) {
    if (now() > until) { seen.cut = true; break; }
    const [dir, rel] = queue.shift();
    let names;
    try { names = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const each of names) {
      const path = join(dir, each.name);
      const below = rel === '' ? each.name : `${rel}/${each.name}`;
      if (each.isSymbolicLink()) continue;
      if (each.isDirectory()) { seen.folders += 1; if (each.name !== '.git' && !CACHE_NAMES.includes(each.name.toLowerCase()) && !shut(path)) queue.push([path, below]); continue; }
      if (!each.isFile()) continue;
      let at;
      try { at = statSync(path); } catch { continue; }
      seen.bytes += at.size; seen.files += 1;
      if (files.length < most || at.mtimeMs > files[files.length - 1].ms) {
        files.push({ name: below, bytes: at.size, ms: at.mtimeMs });
        files.sort((left, right) => right.ms - left.ms);
        if (files.length > most) files.pop();
      }
      if (++steps % 400 === 0) { await new Promise((go) => { setImmediate(go); }); if (now() > until) { seen.cut = true; break; } }
    }
    await new Promise((go) => { setImmediate(go); });
  }
  return { ...seen, recent: files.map(({ ms: at, ...file }) => ({ ...file, at: new Date(at).toISOString() })) };
}

export function startFollow({ dataDir, places, trace = () => undefined, survey, pace = noPace, programs = () => undefined, run, say = () => undefined, now = () => Date.now() }) {
  const file = join(dataDir, 'places', 'follow.json');
  mkdirSync(join(dataDir, 'places'), { recursive: true });
  let list = (() => { try { return JSON.parse(readFileSync(file, 'utf8')).folders ?? []; } catch { return []; } })();
  const save = () => writeWhole(file, JSON.stringify({ folders: list }));
  const shut = (path) => protectionOf(localKey(path).key ?? '', places.rules())?.level === 'all';
  let measuring;

  function folderOf(path) {
    const { key } = localKey(String(path ?? ''));
    if (key === undefined || !/^[a-z]:\//.test(key)) throw new PlaceError('INVALID_ARGUMENT', 'path is a folder of this computer, written in full', 400);
    if (shut(shown(key))) throw new PlaceError('PROTECTED', `${shown(key)} holds keys or sign-ins: it is not looked into`, 403);
    return key;
  }

  /** All there is to know of one folder just now. */
  async function look(path, { hours = 168 } = {}) {
    const key = folderOf(path);
    const all = places.places().filter((place) => place.state !== 'removed');
    const at = placesAt(key, all);
    const followed = list.find((each) => each.key === key);
    const counted = survey?.sizeOf(key);
    let now_;
    try { now_ = statSync(shown(key)).isDirectory() ? await recent(shown(key), { shut }) : undefined; } catch { now_ = undefined; }
    const writers = trace()?.writers(key, hours) ?? [];
    return {
      path: trace()?.named?.(key) ?? shown(key), there: now_ !== undefined,
      // What the short look did not get through is told as it was counted last.
      ...(now_ === undefined ? { bytes: null, files: null, recent: [] } : now_.cut && counted !== undefined ? { bytes: counted.node.b, files: counted.node.f, recent: now_.recent, counted_at: new Date(counted.at).toISOString() } : { bytes: now_.bytes, files: now_.files, recent: now_.recent, more: now_.cut }),
      place: at[0]?.id ?? null, owner: at[0]?.owner ?? null, purpose: at[0]?.purpose ?? null, kind: at[0]?.kind ?? null, project: at[0]?.project ?? null, protected: protectionOf(key, places.rules())?.level ?? null,
      writers: writers.slice(0, 12).map((each) => ({ who: each.window ?? each.id, client: each.client, writes: each.writes, makes: each.makes, removes: each.removes, moves: each.moves, runs: each.runs, last: each.last, above: each.above === true })),
      programs: programs()?.in(key) ?? [],
      follow: followed === undefined ? null : { since: followed.since, points: followed.points },
    };
  }

  function follow(path, on, by = 'operator') {
    // One that came to be protected since is let go all the same.
    const key = on ? folderOf(path) : localKey(String(path ?? '')).key;
    if (isDriveRoot(key)) throw new PlaceError('INVALID_ARGUMENT', 'a whole drive is not followed: name a folder', 400);
    if (!on) list = list.filter((each) => each.key !== key);
    else if (!list.some((each) => each.key === key)) {
      if (list.length >= MOST) throw new PlaceError('TOO_MANY', `${MOST} folders are followed already: let one go first`, 409);
      list = [...list, { key, path: trace()?.named?.(key) ?? shown(key), by, since: new Date(now()).toISOString(), points: [] }];
    }
    save();
    void round('asked').catch(() => undefined);
    return view();
  }

  /** Measures the one that waits longest, at most every ten minutes each; one nobody has written in for two weeks is let go. */
  function round(kind = 'upkeep') {
    const last = (each) => each.points.at(-1)?.[0] ?? 0;
    const due = () => [...list].sort((left, right) => last(left) - last(right)).find((each) => now() - last(each) > 10 * MINUTE && !shut(shown(each.key)));
    if (measuring !== undefined || due() === undefined) return measuring ?? Promise.resolve();
    const measured = async () => {
      // Which one is said when it begins: it may have waited, and one may have been let go or protected since.
      const next = due();
      if (next === undefined) return;
      const closed = places.rules().protected.filter((each) => each.level === 'all' && each.key !== next.key && within(each.key, next.key)).flatMap((each) => ['--closed', shown(each.key)]);
      const { tree } = await run(['survey', '--root', shown(next.key), '--levels', '0', '--readers', '2', ...closed]).catch(() => ({}));
      const entry = list.find((each) => each.key === next.key);
      if (entry === undefined) return;
      // Where it could not be measured the time is kept, so that the others have their turn.
      entry.points = [...entry.points, [now(), tree?.b ?? entry.points.at(-1)?.[1] ?? 0, tree?.f ?? entry.points.at(-1)?.[2] ?? 0]].slice(-288);
      const quiet = now() - Math.max(Date.parse(entry.since), (tree?.t ?? 0) * 1000);
      if (quiet > 14 * 86_400_000) list = list.filter((each) => each !== entry);
      save();
    };
    // It may begin later, by itself: that one is under way shows from then on.
    const measure = () => { measuring ??= measured().catch((error) => say(`[WARN] follow: ${error.message}`)).finally(() => { measuring = undefined; }); return measuring; };
    return (kind === 'asked' ? pace.run('follow', kind, measure) : pace.begin('follow', kind, measure)) ?? Promise.resolve();
  }
  const view = () => list.map(({ key, points, ...each }) => ({ ...each, bytes: points.at(-1)?.[1] ?? null, files: points.at(-1)?.[2] ?? null, points }));
  return { look, follow, round, view, settled: async () => { await measuring; } };
}
