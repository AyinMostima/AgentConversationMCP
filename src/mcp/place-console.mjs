// What the operator sees and decides of the register of working places: GET and POST below
// /connectors/places. A decision names places, and each is looked at again before anything goes:
// what the operator approved is what they saw, not what the folder became meanwhile.
import { startLanes } from './lanes.mjs';
import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readClasses } from './place-classes.mjs';
import { OTHER_WORD, PlaceError } from './place-clean.mjs';
import { measure } from './place-disk.mjs';
import { worse } from './place-check.mjs';
import { localKey, locationKey, shown, within } from './place-paths.mjs';
import { DEFAULT_POLICY, MODES, RULES, builtInProtected, policyOf } from './place-policy.mjs';
import { protectionOf } from './place-rules.mjs';

const GB = 1024 ** 3;
const round2 = (value) => Math.round(value * 100) / 100;

const total = (root) => { try { const at = statfsSync(root); return Math.round((at.blocks * at.bsize) / GB); } catch { return null; } };

export function placeConsole({ places, patrol, trace, old, config, survey, follow, programs, releases, cloud = () => undefined, jobs = () => [], dataDir }) {
  const row = (place) => ({
    place: place.id, path: place.root ?? place.location, store: place.store ?? 'local', kind: place.kind, state: place.state, version: place.version,
    project: place.project ?? null, purpose: place.purpose ?? null, owner: place.owner ?? null, owner_seen_at: place.owner_seen_at ?? null,
    created_at: place.created_at, expires_at: place.expires_at ?? null, gb: place.bytes === undefined ? null : round2(place.bytes / GB), files: place.files ?? null,
    from_before: place.transition === true, ...(place.data.ask === undefined ? {} : { ask: place.data.ask }), ...(place.data.maker === undefined ? {} : { maker: place.data.maker }), ...(place.data.changed === undefined ? {} : { changed: place.data.changed }), ...(place.data.kept === undefined ? {} : { kept: place.data.kept }),
  });
  const live = () => places.places().filter((place) => place.state !== 'removed');
  const due = (place) => place.expires_at !== undefined && Date.parse(place.expires_at) <= Date.now() && ['open', 'closed', 'kept'].includes(place.state) && !place.transition;
  const unclaimed = (place) => place.session_id === undefined && !place.transition && place.state === 'open';

  /** What the rules refused or noted lately: counts a rule, and the last ones with their path. */
  function refusals() {
    const file = join(dataDir, 'logs', 'places.jsonl');
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const lines = [file, `${file}.1`].filter(existsSync).flatMap((each) => readFileSync(each, 'utf8').trimEnd().split('\n')).map((line) => { try { return JSON.parse(line); } catch { return {}; } }).filter((each) => each.rule !== undefined && each.rule !== 'made' && each.at > since);
    const counts = {};
    for (const each of lines) { const count = (counts[each.rule] ??= { deny: 0, warn: 0, record: 0, unsure: 0 }); if (!each.sure) count.unsure += 1; else if (count[each.act] !== undefined) count[each.act] += 1; }
    return { counts, last: lines.sort((left, right) => (left.at < right.at ? 1 : -1)).slice(0, 30).map(({ at, client, rule, act, sure, key, cwd }) => ({ at, client, rule, act, sure, path: key ?? null, cwd: cwd ?? null })) };
  }

  function view() {
    const all = live();
    // Whether a place lies in another one: looked up from folder to folder, not place by place.
    const there = new Set(all.map((place) => `${place.store ?? 'local'}|${place.key}`));
    const inner = (place) => { for (let at = place.key.lastIndexOf('/'); at > 0; at = place.key.lastIndexOf('/', at - 1)) if (there.has(`${place.store ?? 'local'}|${place.key.slice(0, at)}`)) return true; return false; };
    const groups = new Map();
    for (const place of all) {
      const name = place.project ?? '';
      const group = groups.get(name) ?? { project: name, places: 0, open: 0, over: 0, due: 0, asking: 0, unclaimed: 0, bytes: 0 };
      group.places += 1;
      if (place.state === 'open') group.open += 1;
      if (place.state === 'closed') group.over += 1;
      if (due(place)) group.due += 1;
      if (place.state === 'asking') group.asking += 1;
      if (unclaimed(place)) group.unclaimed += 1;
      // A folder inside another one is counted with it.
      if (!inner(place)) group.bytes += place.bytes ?? 0;
      groups.set(name, group);
    }
    const policy = places.policy();
    // What takes the room: by where it is, whose work it is and what kind; a folder inside another one counts with it.
    const usage = new Map();
    const outer = all.filter((place) => !inner(place));
    for (const place of outer) {
      const at = [place.store ?? 'local', place.project ?? '', place.kind].join('|');
      const one = usage.get(at) ?? { store: place.store ?? 'local', project: place.project ?? '', kind: place.kind, before: 0, places: 0, bytes: 0 };
      one.places += 1; one.bytes += place.bytes ?? 0; if (place.transition) one.before += 1;
      usage.set(at, one);
    }
    const todo = trace?.todo() ?? [];
    return {
      usage: [...usage.values()].map(({ bytes, ...one }) => ({ ...one, gb: round2(bytes / GB) })).sort((left, right) => right.gb - left.gb),
      todo: { items: todo.length, gb: round2(todo.reduce((sum, each) => sum + (each.gb ?? 0), 0)), why: Object.fromEntries(Object.entries(Object.groupBy(todo, (each) => each.why)).map(([why, list]) => [why, list.length])), ignored: trace?.todo({ ignored: true }).length ?? 0 },
      days: trace?.days(30) ?? [],
      projects: [...groups.values()].map(({ bytes, ...group }) => ({ ...group, gb: round2(bytes / GB) })).sort((left, right) => right.gb - left.gb),
      asking: all.filter((place) => place.state === 'asking').map(row), unclaimed: all.filter(unclaimed).map(row), due: all.filter(due).map(row).slice(0, 200),
      changed: all.filter((place) => place.data.changed !== undefined).map(row),
      before: { places: all.filter((place) => place.transition).length, gb: round2(all.filter((place) => place.transition).reduce((sum, place) => sum + (place.bytes ?? 0), 0) / GB) },
      // What the operator let go is taken away one after the other, whoever looks on or not.
      clearing: clearingNow(), requests: config?.waiting() ?? 0, releases: releases?.view() ?? [],
      // What the user let go by name inside protected folders, as long as it is there and holds.
      opened: policy.opened.filter((each) => Date.parse(each.until) > Date.now() && places.rules().opened.some((one) => one.key === locationKey(each.path).key) && (!/^[A-Za-z]:/.test(each.path) || existsSync(each.path)))
        .map(({ path, until, by, said }) => ({ path, until, by, said })),
      refused: refusals(), rules: { record_only: policy.record_only, modes: policy.rules, all: Object.keys(RULES), choices: MODES },
      // Long, and nothing to edit by hand: how many there are.
      policy: { ...policy, imported: policy.imported.length, built_in: builtInProtected(homedir()).map((each) => ({ ...each, path: /^[A-Za-z]:/.test(each.path) ? each.path.replaceAll('/', '\\') : each.path })) }, defaults: { days: DEFAULT_POLICY.days, big: DEFAULT_POLICY.big, quiet_hours: DEFAULT_POLICY.quiet_hours, keep_records: DEFAULT_POLICY.keep_records, space: DEFAULT_POLICY.space, rules: DEFAULT_POLICY.rules }, rounds_at: patrol?.seen?.()?.at ?? null,
      space: Object.entries(policy.space).filter(([drive]) => /^[A-Z]:$/i.test(drive)).map(([drive, least]) => ({ drive, free_gb: Math.round(places.free(`${drive}\\`) ?? 0), total_gb: total(`${drive}\\`), line_gb: least })),
    };
  }

  /**
   * What the operator approved goes, when it is still what they saw: `seen` is the number of the
   * plan that was on their screen. Without one, or when another was made since, or when it can no
   * longer be read, the folder is looked at again and put before them, and nothing goes. `still()`:
   * whether that is still their word; asked again right before it goes, for the looking takes a while.
   */
  async function approve(id, seen, still = () => true) {
    const place = await places.register.get(id);
    if (place === undefined || place.state === 'removed') return { place: id, state: 'removed' };
    const shownPlan = place.data.ask?.plan_id;
    let shown;
    const store = place.store ?? 'local';
    const read = (plan) => (store === 'local' ? places.cleaner.load(plan) : places.cloud().doc(plan));
    // What was shown has to be the folder where it lies now: one that was moved since is looked at again.
    try { shown = shownPlan === undefined || shownPlan !== seen ? undefined : read(shownPlan).targets.find((target) => target.key === place.key); } catch { shown = undefined; }
    const args = shown === undefined ? { place: id, ...(place.data.ask === undefined ? {} : last(read, place)) } : { place: id, ...((shown.keep ?? []).length > 0 ? { keep: shown.keep } : {}), copies: shown.copies_given, ...(store === 'local' ? { rebuild: shown.rebuild } : {}) };
    const fresh = await places.operator.plan(args);
    {
      const doc = read(fresh.plan_id);
      const now = doc.targets[0];
      if (now.verdict === 'nobody') return { place: id, state: 'stays', holds: fresh.targets[0].holds };
      if (shown === undefined && !now.missing) {
        await places.askOperator({ ...now, place_id: id }, doc, { window: place.data.ask?.by ?? 'operator' });
        return { place: id, state: 'changed', holds: [shownPlan === undefined ? 'this is what it holds: look, and decide again' : 'another list was made since this page was read: look again'], gb: round2(now.size.bytes / GB) };
      }
      // What the page said of it then holds no more: another copy of it is gone, for one.
      const newly = shown === undefined || now.missing ? [] : worse(shown.checks ?? [], now.checks);
      if (newly.length > 0 && shown.fingerprint === now.fingerprint) {
        await places.askOperator({ ...now, place_id: id }, doc, { window: place.data.ask.by });
        return { place: id, state: 'changed', holds: newly.slice(0, 4), gb: round2(now.size.bytes / GB) };
      }
      if (shown !== undefined && !now.missing && shown.fingerprint !== now.fingerprint) {
        await places.askOperator({ ...now, place_id: id }, doc, { window: place.data.ask.by });
        return { place: id, state: 'changed', holds: [`it changed since it was shown (${shown.size.files} files then, ${now.size.files} now): look again`], gb: round2(now.size.bytes / GB) };
      }
    }
    const done = (await places.operator.clean({ plan: fresh.plan_id }, undefined, still)).targets[0];
    return { place: id, state: done.result?.state ?? 'stays', ...(done.result?.holds === undefined ? {} : { holds: done.result.holds }), size: done.size };
  }

  /** What was said of a folder when it was last asked about: which copies there are, what stays. */
  function last(read, place) {
    try {
      const target = read(place.data.ask.plan_id).targets.find((each) => each.place_id === place.id || each.key === place.key);
      return { ...((target.keep ?? []).length > 0 ? { keep: target.keep } : {}), copies: target.copies_given, ...(target.rebuild === undefined ? {} : { rebuild: target.rebuild }) };
    } catch { return {}; }
  }

  let clearing;
  const clearingNow = () => (clearing === undefined ? null : { act: clearing.act, total: clearing.total, done: clearing.results.length, current: clearing.lanes.going().map((id) => clearing.paths.get(id))[0] ?? null, now: clearing.lanes.going(), waiting: clearing.waiting, results: clearing.results, over: clearing.over, at: clearing.at });
  const pathOf = (id) => { const place = places.places().find((each) => each.id === id); return place?.root ?? place?.location ?? id; };
  async function decideOne(id, body, still) {
    try { return body.act === 'keep' ? { place: id, state: (await places.operator.keep({ place: id, days: body.days ?? 365, reason: body.reason || 'kept by the operator' })).state } : await approve(id, body.plans?.[id], still); } catch (error) { return { place: id, state: 'failed', holds: [String(error.message).slice(0, 300)] }; }
  }
  // What the operator said last of each, wherever it is carried out: an earlier order that has removed nothing yet stops at it.
  const said = new Map();
  const spoken = (id, body) => { said.set(id, body); return () => said.get(id) === body; };
  async function carryOut(id, body, still) {
    try { return still() ? await decideOne(id, body, still) : { place: id, state: 'stays', holds: [OTHER_WORD] }; } finally { if (still()) said.delete(id); }
  }
  /** Each of them in turn. What waits to be done for one of them in the background is over with it, and what was begun there stops where nothing is gone yet: the last word counts. */
  async function decide(ids, body) {
    const orders = ids.map((id) => [id, spoken(id, body)]);
    if (clearing !== undefined) { for (const id of ids.filter((each) => clearing.waiting.includes(each))) { clearing.waiting = clearing.waiting.filter((each) => each !== id); clearing.total -= 1; } }
    const done = [];
    for (const [id, still] of orders) done.push(await carryOut(id, body, still));
    await places.readPlaces();
    return done;
  }
  /**
   * The same, and nobody waits for it: `clearing` in the view tells how far it is. More can be
   * added while it runs. What is said of one that still waits takes the place of what was said of
   * it before: a folder that is to stay after all is not removed for an order given earlier, nor
   * where it is being looked at for it just now.
   */
  function decideAlong(ids, body) {
    if (clearing === undefined || clearing.over) {
      const next = { act: body.act, total: 0, results: [], waiting: [], over: false, at: new Date().toISOString(), paths: new Map() };
      const laneOf = (id) => { const place = places.places().find((each) => each.id === id); return { id, key: place?.key ?? id, store: place?.store ?? 'local' }; };
      next.lanes = startLanes({
        take: () => next.waiting.map(laneOf),
        begin: async (id) => {
          next.waiting = next.waiting.filter((each) => each !== id);
          const order = said.get(id);
          next.results.push({ ...await carryOut(id, order, () => said.get(id) === order), path: next.paths.get(id) });
        },
      });
      clearing = next;
    }
    const mine = clearing;
    for (const id of ids) {
      if (!mine.waiting.includes(id)) { mine.waiting = [...mine.waiting, id]; mine.total += 1; mine.paths.set(id, pathOf(id)); }
      spoken(id, body);
    }
    mine.work ??= (async () => {
      // What is added while the register is read at the end is done as well, and may have begun by then.
      do { await mine.lanes.over(); await places.readPlaces().catch(() => undefined); } while (mine.waiting.length > 0 || mine.lanes.going().length > 0);
      mine.over = true;
    })().finally(() => { mine.over = true; });
    mine.lanes.start();
  }

  /** Who wrote where: each window, worker and program with its folders; the jobs in the cloud; what is scheduled. */
  async function activity(hours) {
    if (trace === undefined) return { hours, who: [], running: [], jobs: [], tasks: [] };
    await places.readPolicy(); await places.readPlaces();
    await trace.take();
    const now = await trace.running();
    const who = trace.gathered(hours);
    const folderOf = ({ key, ...each }) => ({ ...each, running: now.filter((one) => within(one.key, key)).length });
    return {
      hours, at: new Date().toISOString(),
      who: who.slice(0, 60).map(({ folders, id, ...one }) => ({ id, ...one, places: new Set(folders.map((each) => each.place).filter(Boolean)).size, outside: folders.filter((each) => each.is === 'outside').length, others: folders.filter((each) => each.is === 'other').length, folders: folders.slice(0, 40).map(folderOf), more: Math.max(0, folders.length - 40) })), more: Math.max(0, who.length - 60),
      running: now.map(({ key, ...each }) => ({ ...each, ...trace.standing(key, { window: each.window ?? undefined }) })),
      jobs: jobs().slice(0, 100),
      tasks: scheduled(),
    };
  }
  /** What is scheduled on this computer and starts or names something in a project, a work folder or a registered place. */
  function scheduled() {
    let found;
    try { found = JSON.parse(readFileSync(join(dataDir, 'places', 'tasks.json'), 'utf8')); } catch { return []; }
    const rules = places.rules();
    const roots = [...rules.projects.map((each) => each.key), ...rules.work_roots, ...live().map((place) => place.key)];
    return (found.tasks ?? []).map(([name, keys]) => ({ name: name.replace(/^\\+/, ''), paths: keys.filter((key) => roots.some((root) => within(key, root))).slice(0, 6).map(shown) })).filter((each) => each.paths.length > 0).slice(0, 200);
  }

  /** What one folder holds, a part at a time and not for long; who wrote in it; what is registered in it. */
  async function detail(place) {
    const all = live();
    const local = (place.store ?? 'local') === 'local';
    const parts = [];
    if (local && existsSync(place.root)) {
      const names = readdirSync(place.root, { withFileTypes: true }).slice(0, 60);
      const each = Math.max(60, Math.floor(2500 / Math.max(1, names.filter((name) => name.isDirectory()).length)));
      let loose = { bytes: 0, files: 0 };
      for (const name of names) {
        if (name.isDirectory()) { const amount = await measure(join(place.root, name.name), each); parts.push({ name: name.name, gb: round2(amount.bytes / GB), bytes: amount.bytes, files: amount.files, more: amount.cut === true }); } else if (name.isFile()) { try { loose = { bytes: loose.bytes + statSync(join(place.root, name.name)).size, files: loose.files + 1 }; } catch { /* gone */ } }
      }
      if (loose.files > 0) parts.push({ name: '', gb: round2(loose.bytes / GB), bytes: loose.bytes, files: loose.files, more: false });
    }
    const guard = protectionOf(place.key, places.rules());
    return {
      parts: parts.sort((left, right) => right.bytes - left.bytes).slice(0, 24),
      writers: trace === undefined ? [] : (await trace.take(), trace.writers(place.key)).slice(0, 12),
      children: all.filter((each) => each.parent === place.id).map(row).slice(0, 50), inside: all.filter((each) => each.key !== place.key && within(each.key, place.key)).length,
      protected: guard === undefined ? null : { level: guard.level, note: guard.note ?? null }, keep: place.data?.keep ?? [], backup_of: place.backup_of ?? null,
    };
  }

  /** Old conversations, caches and folders that are over, a group: what there is and the operator's orders. */
  async function oldOnes(what, query, body) {
    if (old === undefined) throw new PlaceError('UNAVAILABLE', 'this is not running here', 503);
    await places.readPolicy(); await places.readPlaces();
    const texts = (value, most = 2000) => { const found = Array.isArray(value) ? value.map(String) : []; if (found.length > most || found.some((each) => each.length > 1000)) throw new PlaceError('INVALID_ARGUMENT', `at most ${most} at once`, 400); return found; };
    if (what === 'GET /old') return query.progress === '1' ? old.progress() : old.view();
    if (what === 'GET /old/items') return old.items(String(query.group ?? ''), { all: query.all === '1', limit: 300 });
    if (what === 'GET /old/table') return { csv: old.table(String(query.run ?? '')) };
    if (what === 'POST /old/look') { void old.look().catch(() => undefined); return old.view(); }
    if (what === 'POST /old/clear') { const begun = await old.clear({ groups: texts(body.groups, 20), ids: texts(body.ids), ...(body.seen === undefined ? {} : { seen: String(body.seen) }) }, 'operator'); return { ...old.view(), begun }; }
    if (what === 'POST /old/keep') { old.keep(texts(body.paths), body.keep !== false); return old.view(); }
    if (what === 'POST /old/refuse') { old.refuse(texts(body.groups, 20)); return old.view(); }
    throw new PlaceError('NOT_FOUND', 'no such endpoint', 404);
  }

  async function handle({ method, path, query = {}, body = {} }) {
    const what = `${method} ${path.replace(/^\/connectors\/places/, '') || '/'}`;
    if (what === 'GET /') { await places.readPolicy(); await places.readPlaces(); return view(); }
    if (what === 'GET /list') {
      await places.readPlaces();
      const wanted = live().filter((place) => (query.project === undefined || (place.project ?? '') === query.project) && (query.state === undefined || place.state === query.state) && (query.before === '1' ? true : place.transition !== true || query.project === ''));
      return { places: wanted.sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0)).slice(0, 500).map(row), more: wanted.length > 500 };
    }
    if (what === 'GET /one') { const found = await places.core('get', { place_id: String(query.place ?? ''), log: true }); return { ...row({ ...found, id: found.place_id, key: found.location_key, root: found.location, data: found.data ?? {} }), log: found.log, superseded_by: found.superseded_by ?? null, parent: found.parent_id ?? null }; }
    if (what === 'GET /detail') {
      await places.readPolicy(); await places.readPlaces();
      const place = live().find((each) => each.id === query.place);
      if (place === undefined) throw new PlaceError('NOT_FOUND', 'no such place', 404);
      return detail(place);
    }
    if (what === 'GET /activity') return activity(Math.min(24 * 30, Math.max(1, Number(query.hours) || 24)));
    if (what === 'GET /todo') {
      await places.readPolicy(); await places.readPlaces(); await trace?.take();
      const items = trace?.todo({ ignored: query.ignored === '1' }) ?? [];
      return { items: items.slice(0, 500), more: Math.max(0, items.length - 500), ignored: trace?.todo({ ignored: true }).length ?? 0 };
    }
    if (what === 'POST /todo') {
      const keys = Array.isArray(body.keys) ? body.keys.map(String) : [];
      if (keys.length === 0 || keys.length > 500 || keys.some((key) => key.length > 400)) throw new PlaceError('INVALID_ARGUMENT', 'keys names 1 to 500 folders of the list', 400);
      if (!['ignore', 'restore'].includes(body.act)) throw new PlaceError('INVALID_ARGUMENT', 'act is ignore or restore', 400);
      const known = new Set([...(trace?.todo() ?? []), ...(trace?.todo({ ignored: true }) ?? [])].map((each) => each.key));
      trace?.ignore(keys.filter((key) => known.has(key)), body.act === 'ignore');
      return { items: (trace?.todo() ?? []).slice(0, 500), ignored: trace?.todo({ ignored: true }).length ?? 0 };
    }
    if (what === 'GET /record') {
      await places.readPolicy(); await places.readPlaces(); await trace?.take();
      const count = Math.min(365, Math.max(1, Number(query.days) || 30));
      return { days: count, csv: trace?.csv(count) ?? '' };
    }
    if (what.endsWith(' /old') || what.includes(' /old/')) return oldOnes(what, query, body);
    if (what === 'GET /page') {
      if (!/^pln_[0-9a-f]{10}$/.test(query.plan ?? '')) throw new PlaceError('INVALID_ARGUMENT', 'plan is the number of a plan', 400);
      const file = places.cleaner.file(query.plan, 'page');
      if (!existsSync(file) || statSync(file).size > 2 * 1024 * 1024) throw new PlaceError('NOT_FOUND', 'this plan has no page: it was small, or is long over', 404);
      return { page: readFileSync(file, 'utf8'), list: places.cleaner.file(query.plan, 'list') };
    }
    if (what === 'POST /decide') {
      const ids = Array.isArray(body.places) ? [...new Set(body.places.map(String))] : [];
      if (ids.length === 0 || ids.length > 200 || !ids.every((id) => /^plc_\w+$/.test(id))) throw new PlaceError('INVALID_ARGUMENT', 'places names 1 to 200 places', 400);
      if (!['clean', 'keep'].includes(body.act)) throw new PlaceError('INVALID_ARGUMENT', 'act is clean or keep', 400);
      if (body.background === true) { decideAlong(ids, body); return { clearing: clearingNow() }; }
      return { results: await decide(ids, body) };
    }
    if (what === 'GET /clearing') return { clearing: clearingNow() };
    if (what === 'POST /policy') {
      // Only what is named changes, and only to what the policy knows.
      const stored = (await places.core('policy', {})).policy ?? {};
      const next = { ...stored };
      for (const name of ['record_only', 'rules', 'work_roots', 'projects', 'protected', 'big', 'days', 'quiet_hours', 'space', 'cloud_tops', 'cloud_classes', 'read_too', 'tell', 'tell_whose', 'keep_records', 'old', 'areas', 'schedulers', 'programs']) if (body[name] !== undefined) next[name] = name === 'old' ? { ...(stored.old ?? {}), ...Object.fromEntries(Object.entries(body.old ?? {}).map(([group, part]) => [group, { ...(stored.old?.[group] ?? {}), ...part }])) } : ['rules', 'days', 'space', 'programs'].includes(name) ? { ...(stored[name] ?? {}), ...body[name] } : body[name];
      const kept = policyOf(next);
      for (const name of Object.keys(body.rules ?? {})) if (!(name in RULES) || !MODES.includes(body.rules[name])) throw new PlaceError('INVALID_ARGUMENT', `${name} is no rule, or ${body.rules[name]} no way for it`, 400);
      if (kept.cloud_classes !== undefined && body.cloud_classes !== undefined) { try { readClasses(kept.cloud_classes, (path) => protectionOf(localKey(path).key ?? '', places.rules())?.level !== 'all'); } catch (error) { throw new PlaceError('INVALID_ARGUMENT', `${kept.cloud_classes}: ${error.message}`, 400); } }
      if (body.work_roots !== undefined && kept.work_roots.length === 0) throw new PlaceError('INVALID_ARGUMENT', 'work_roots needs at least one folder', 400);
      // Written down with what it was before, so that it can be taken back.
      if (config !== undefined) await config.replace(Object.fromEntries(Object.keys(body).filter((name) => name in next).map((name) => [name, next[name]])));
      else await places.core('policy', { policy: next });
      await places.readPolicy(); await places.readPlaces(); await places.writeRules();
      return view();
    }
    const text = (name, most = 400) => { const value = String(body[name] ?? query[name] ?? ''); if (value === '' || value.length > most) throw new PlaceError('INVALID_ARGUMENT', `${name} is missing or too long`, 400); return value; };
    const there = (layer) => { if (layer === undefined) throw new PlaceError('UNAVAILABLE', 'this is not running here', 503); return layer; };
    // The drives and folders the operator took in, how full they are, and a look into one of them.
    if (what === 'GET /survey') { await places.readPolicy(); return there(survey).view(); }
    if (what === 'GET /browse') { await places.readPolicy(); await places.readPlaces(); return there(survey).browse(text('path')); }
    if (what === 'POST /survey') { await places.readPolicy(); void there(survey).count(localKey(text('path')).key); return survey.view(); }
    if (what === 'POST /survey/stop') { there(survey).stop(); await survey.settled(); return survey.view(); }
    // One folder more closely, and the folders that are followed.
    if (what === 'GET /folder') { await places.readPolicy(); await places.readPlaces(); await trace?.take(); return there(follow).look(text('path'), { hours: Math.min(24 * 30, Math.max(1, Number(query.hours) || 168)) }); }
    if (what === 'GET /follow') return { folders: there(follow).view() };
    if (what === 'POST /follow') return { folders: there(follow).follow(text('path'), body.on !== false) };
    // What sessions changed of the settings, and what they ask for.
    if (what === 'GET /config') { await places.readPolicy(); return there(config).view(); }
    if (what === 'POST /config') {
      const act = text('act', 20);
      if (!['grant', 'refuse', 'undo'].includes(act)) throw new PlaceError('INVALID_ARGUMENT', 'act is grant, refuse or undo', 400);
      if (act === 'undo') await there(config).undo(text('id', 40)); else await there(config).settle(text('id', 40), act, 'operator', body.reason);
      await places.readPolicy();
      return config.view();
    }
    // Lists of what may go although the keep list names it: looked through, decided as a whole or without some groups, begun and stopped.
    if (what === 'GET /release') { await places.readPolicy(); return there(releases).one(text('id', 40)); }
    if (what === 'GET /release/items') return there(releases).items(text('id', 40), { ...(query.run === undefined ? {} : { run: text('run', 20) }), ...(query.state === undefined ? {} : { state: text('state', 20) }), from: Math.max(0, Number(query.from) || 0) });
    if (what === 'POST /release') return there(releases).decide(text('id', 40), text('act', 20), { except: body.except, reason: body.reason });
    // The keep list that was imported: looked through, and one entry of it let go.
    if (what === 'GET /kept') { await places.readPolicy(); return there(config).kept(query.find); }
    if (what === 'POST /protect') { await there(config).protect({ protect: [text('path', 1000)], reason: 'protected again at the console' }, 'operator'); return view(); }
    if (what === 'POST /kept') { await there(config).release(text('path', 1000)); return view(); }
    // What the sessions' programs take of this computer.
    if (what === 'GET /programs') { await places.readPolicy(); return query.last === '1' ? there(programs).view() : there(programs).fresh(); }
    if (what === 'POST /programs') return there(programs).act(body);
    // One folder that was named is asked about by somebody who knows that nothing is being sent there: an hour is enough.
    if (what === 'POST /uploads/tidy') { const gone = await there(cloud()).unfinished(body.path === undefined ? undefined : text('path'), body.path === undefined ? undefined : 3_600_000); if (gone === undefined) throw new PlaceError('NOT_DONE', 'it is no folder of the backups on B2, or B2 did not answer', 409); return { done: true, parts: gone }; }
    if (what === 'POST /round') { await patrol?.round(); return view(); }
    throw new PlaceError('NOT_FOUND', 'no such endpoint', 404);
  }
  return { handle, view, approve };
}
