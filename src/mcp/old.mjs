// Old conversations of Claude, Codex, Antigravity and Grok, and caches that are made again: what
// there is, and its removal on the operator's order. The operator presses it at the console for a
// group or for single ones, or says of a group that the sessions may decide it; then a session
// does it through place {op:"old"}. What a session wants gone of any other group is put before the
// operator and waits: no answer is no yes.
//
// Whoever decides, each one is looked at again right before (old-look.mjs): it is where such a
// thing lies, unchanged since it was listed, not used again, open in no program, not set to stay,
// and no finished work names it. Who ordered what, and what went, is written down in
// <data>/places/old: a table for each order.
//
// The same holds for working folders that are over, on this computer and in the cloud (runs on
// the supercomputer, Colab and Thunder, folders on B2 and Drive): those are in the register and go
// through its own ten checks. Files that lie nowhere else are not part of an order for a group:
// such a folder is put before the operator by itself.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { noPace } from './pace.mjs';
import { PlaceError, writeWhole } from './place-clean.mjs';
import { locationKey, within } from './place-paths.mjs';
import { GROUPS } from './place-policy.mjs';
import { lies } from './old-look.mjs';

const GB = 1024 ** 3;
const DAY = 86_400_000;
const MINUTE = 60_000;
const round2 = (bytes) => Math.round((bytes / GB) * 100) / 100;
const bad = (text) => new PlaceError('INVALID_ARGUMENT', text, 400);
const CELL = (value) => { const text = String(value ?? ''); return /^[=+\-@\t]/.test(text) ? `"'${text.replaceAll('"', '""')}"` : /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text; };

/** Who gives an order nobody gives each time. */
const ITSELF = Symbol('itself');

/** `places`: the register, for the policy and for who names what. `home`: the folder the programs keep theirs in. */
export function startOld({ dataDir, places, pace = noPace, home = homedir(), now = Date.now, say = () => undefined, program = fileURLToPath(new URL('./old-look.mjs', import.meta.url)) }) {
  const box = join(dataDir, 'places', 'old');
  mkdirSync(box, { recursive: true });
  const listFile = join(box, 'list.json');
  const keptFile = join(box, 'kept.json');
  const runsFile = join(box, 'runs.json');
  const didFile = join(box, 'did.json');
  const read = (path, fallback) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } };
  const stay = new Set(read(keptFile, []));
  let runs = read(runsFile, []);
  // When each group was cleared by itself last.
  const did = read(didFile, {});
  let asked = read(join(box, 'asked.json'), {});
  let list = read(listFile, undefined);
  let looking;
  let clearing;
  const saveRuns = () => writeWhole(runsFile, JSON.stringify(runs.slice(0, 300)));
  const saveAsked = () => writeWhole(join(box, 'asked.json'), JSON.stringify(asked));
  const policy = () => places.policy().old;

  const started = (args) => new Promise((done) => {
    const child = spawn(process.execPath, ['--no-warnings', program, ...args], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let told = '';
    child.stderr.on('data', (piece) => { if (told.length < 2000) told += piece; });
    child.on('error', (error) => done(error.message));
    child.on('close', (code) => done(code === 0 ? undefined : told.trim().split('\n').slice(0, 6).join(' ') || `ended with ${code}`));
  });
  /** Makes the list anew. Not while an order is carried out: it would show what is just going. */
  function look(kind = 'asked') {
    looking ??= pace.run('old list', kind, async () => {
      await clearing?.done;
      const config = join(box, 'look.json');
      writeWhole(config, JSON.stringify({ home }));
      const fault = await started(['--look', '--config', config, '--out', listFile]);
      if (fault !== undefined) { say(`[WARN] old conversations: the list was not made: ${fault}`); throw new PlaceError('NOT_LISTED', `the list could not be made: ${fault.slice(0, 200)}`, 500); }
      list = read(listFile, undefined);
      // What is not there any more needs no mark. That a list does not have it says nothing of that.
      const registered = new Set(places.places().filter((place) => place.state !== 'removed').map((place) => place.root ?? place.location));
      for (const path of stay) if (!registered.has(path) && !existsSync(path) && !list?.items.some((each) => each.path === path)) stay.delete(path);
      writeWhole(keptFile, JSON.stringify([...stay]));
    }).finally(() => { looking = undefined; });
    return looking;
  }

  /** What the register holds that is over: a closed folder, or the folder of a run that ended. */
  function fromRegister() {
    const found = [];
    // A run's folder goes whole: what is registered in it is no work of its own.
    const runs = new Map();
    for (const place of places.places()) if (place.data?.run !== undefined && ['hpc', 'colab', 'thunder'].includes(place.store) && place.state !== 'removed') { const held = runs.get(place.data.run); if (held === undefined || place.key.length < held.length) runs.set(place.data.run, place.key); }
    for (const place of places.places()) {
      const store = place.store ?? 'local';
      if (place.data?.run !== undefined && ['hpc', 'colab', 'thunder'].includes(store) && runs.get(place.data.run) !== place.key) continue;
      const run = place.data?.run !== undefined && ['hpc', 'colab', 'thunder'].includes(store);
      if (['final', 'support', 'task'].includes(place.kind) && !run) continue;
      const over = place.state === 'closed' && !place.transition ? place.closed_at ?? place.updated_at : place.transition && run && place.state === 'open' ? place.data.ended_at : undefined;
      if (over === undefined) continue;
      found.push({ g: store === 'local' ? 'folders' : run ? 'cloud-runs' : 'cloud-folders', id: place.id, path: place.root ?? place.location, place: place.id, key: place.key, paths: [], bytes: place.bytes ?? 0, files: place.files ?? 0, ...(place.bytes === undefined ? { unmeasured: true } : {}), last: Date.parse(over), seen: 0, ...(place.project === undefined ? {} : { cwd: place.project }), ...(place.purpose === undefined ? {} : { title: String(place.purpose).slice(0, 80) }) });
    }
    // The inner ones first: a folder goes when what is registered in it went.
    return found.sort((left, right) => right.key.length - left.key.length);
  }
  /** What the operator set to stay at the console and lies in `key`, or around it. It holds for whoever would remove it, by whichever way. */
  const keys = new Map();
  function marked(key) {
    if (stay.size === 0) return [];
    for (const path of stay) if (!keys.has(path)) keys.set(path, locationKey(path, { home }).key);
    return [...stay].filter((path) => { const at = keys.get(path); return at !== undefined && (within(at, key) || within(key, at)); });
  }
  const kept = (item) => stay.has(item.path) || (item.key !== undefined && marked(item.key).length > 0);
  const everything = () => [...(list?.items ?? []), ...fromRegister()];
  const limitOf = (group) => now() - policy()[group].days * DAY;
  // By itself only what has been let alone for some days at least, whatever was set: a mistake is noticed by then.
  const leastOf = (group) => ({ talks: 14, tasks: 3, logs: 3 })[GROUPS[group].kind] ?? 7;
  const overAt = (group) => now() - Math.max(policy()[group].days, leastOf(group)) * DAY;
  const isOver = (item) => isOld(item) && item.last <= overAt(item.g);
  const isOld = (item) => item.last <= limitOf(item.g) && item.pin !== true && item.open !== true && !kept(item);
  const lean = (item) => ({ path: item.path, id: item.id, ...(item.title === undefined ? {} : { title: item.title }), ...(item.cwd === undefined ? {} : { cwd: item.cwd }), last: new Date(item.last).toISOString(), gb: round2(item.bytes), bytes: item.bytes, files: item.files, old: isOld(item), keep: stay.has(item.path), ...(item.pin ? { pin: true } : {}), ...(item.open ? { open: true } : {}), ...(item.unmeasured ? { unmeasured: true } : {}) });
  /** How many, and how much: a folder that lies in another one of them is in that one's size already. */
  function sum(items) {
    const keys = new Set(items.filter((each) => each.key !== undefined).map((each) => each.key));
    const inside = (key) => { for (let at = key.lastIndexOf('/'); at > 0; at = key.lastIndexOf('/', at - 1)) if (keys.has(key.slice(0, at))) return true; return false; };
    return { items: items.length, gb: round2(items.reduce((total, each) => total + (each.key !== undefined && inside(each.key) ? 0 : each.bytes), 0)) };
  }

  /** How far what is under way is: asked often, so nothing is added up for it. */
  const progress = () => ({ at: list?.at ?? null, looking: looking !== undefined, clearing: clearing === undefined ? null : { run: clearing.run, groups: clearing.groups, done: clearing.count, of: clearing.of, gb: round2(clearing.bytes) } });
  function view() {
    const all = Map.groupBy(everything(), (item) => item.g);
    return {
      ...progress(),
      groups: Object.entries(GROUPS).map(([group, { client, kind, cloud = false }]) => {
        const items = all.get(group) ?? [];
        // What another number of days would give: {days: [items, GB]}.
        const ages = kind === 'caches' ? undefined : Object.fromEntries([7, 14, 30, 60, 90, 180].map((days) => { const some = sum(items.filter((item) => item.last <= now() - days * DAY && item.pin !== true && item.open !== true && !kept(item))); return [days, [some.items, some.gb]]; }));
        return { group, client, kind, cloud, ...(ages === undefined ? {} : { ages }), ...policy()[group], usual: GROUPS[group].days, least: leastOf(group), ...(did[group] === undefined ? {} : { cleared_at: new Date(did[group]).toISOString() }), all: sum(items), old: sum(items.filter(isOld)), kept: items.filter(kept).length, unclear: list?.unclear?.[group]?.items ?? 0, asked: asked[group] ?? null };
      }),
      runs: runs.slice(0, 12),
    };
  }
  function items(group, { limit = 200, all = false } = {}) {
    if (GROUPS[group] === undefined) throw bad(`group is one of ${Object.keys(GROUPS).join(', ')}`);
    const found = everything().filter((each) => each.g === group && (all || isOld(each)));
    return { group, at: list?.at ?? null, items: found.sort((left, right) => right.bytes - left.bytes).slice(0, limit).map(lean), more: Math.max(0, found.length - limit) };
  }

  /** Finished work that names one of them: its path, its number in a path below the folder it lies in, or all that lies there. */
  async function named(chosen, kind, since) {
    const answer = await places.namesUnder(['.claude/projects', '.codex', '.cockpit_tools/instances/codex', '.gemini', '.grok/sessions'].map((each) => `${home.replaceAll('\\', '/').toLowerCase()}/${each}`), kind, since);
    if (answer.pending !== undefined) return answer;
    const text = answer.names.map(([key]) => key).join('\n');
    const held = new Map();
    // A text with very many names is kept by the folders they are in: it may mean each of them.
    const wide = answer.names.filter(([key]) => key.endsWith('/*')).map(([key, file]) => [key.slice(0, -2), file]);
    for (const item of chosen) {
      const around = wide.find(([folder]) => item.paths.some((path) => within(path.replaceAll('\\', '/').toLowerCase(), folder)));
      if (around !== undefined) { held.set(item.path, around[1]); continue; }
      const at = text.indexOf(item.id.toLowerCase());
      if (at === -1) continue;
      held.set(item.path, answer.names[text.slice(0, at).split('\n').length - 1][1]);
    }
    return { held };
  }

  /**
   * Carries an order out, or puts it before the operator. `groups`: all that is old in them; `ids`:
   * single ones, by path or number, which need not be old when the operator chose them. `seen`: the
   * time of the list on the operator's screen. `by`: 'operator', {window}, or ITSELF: what the
   * operator said AGORA clears without being asked each time.
   */
  async function clear({ groups = [], ids = [], seen, why }, by) {
    const operator = by === 'operator';
    const itself = by === ITSELF;
    await places.readPolicy();
    for (const group of groups) if (GROUPS[group] === undefined) throw bad(`group is one of ${Object.keys(GROUPS).join(', ')}`);
    if (groups.length + ids.length === 0) throw bad('name a group, or single ones of the list');
    if (clearing !== undefined) throw new PlaceError('UNDER_WAY', `an order is being carried out: ${clearing.count} of ${clearing.of}`, 409);
    if (list === undefined) { void look().catch(() => undefined); throw new PlaceError('NOT_LISTED', 'the list is being made: a minute', 409); }
    if (operator && seen !== undefined && seen !== list.at) throw new PlaceError('CHANGED', 'the list was made anew since this page was read: look again', 409);
    const wanted = new Set(ids.map((each) => String(each).toLowerCase()));
    const chosen = everything().filter((item) => (wanted.size > 0 ? (wanted.has(item.path.toLowerCase()) || wanted.has(item.id.toLowerCase())) && (groups.length === 0 || groups.includes(item.g)) : groups.includes(item.g)) && !kept(item) && ((itself ? isOver(item) : isOld(item)) || (operator && wanted.size > 0 && item.open !== true)));
    if (chosen.length === 0) throw new PlaceError('NOTHING', 'nothing of that is old enough and free to go', 409);
    const own = [...new Set(chosen.map((item) => item.g))];
    if (!operator && !itself) {
      const name = by.window ?? by.label ?? 'a session';
      // One's own conversations go by name only, whoever decides: not a group of them at once.
      if (wanted.size === 0 && own.some((group) => GROUPS[group].kind === 'talks')) throw bad('conversations of the operator’s own are named one by one: ids');
      const closed = own.filter((group) => policy()[group].by === 'operator');
      if (closed.length > 0) {
        for (const group of closed) { const mine = chosen.filter((item) => item.g === group); asked[group] = { by: name, at: new Date(now()).toISOString(), ...(why === undefined ? {} : { why: String(why).slice(0, 200) }), ...sum(mine), ...(wanted.size > 0 ? { paths: mine.map((each) => each.path).slice(0, 500) } : {}) }; }
        saveAsked();
        return { state: 'asking', groups: closed, ...sum(chosen), note: 'put before the operator at the console; nothing goes before they decide' };
      }
    }
    // A place of the register is asked about by its own checks; what a program keeps to be faster is named by nobody.
    const talks = chosen.filter((item) => item.place === undefined && !['caches', 'logs'].includes(GROUPS[item.g].kind));
    const names = talks.length === 0 ? { held: new Map() } : await named(talks, itself ? 'upkeep' : 'asked');
    if (names.pending !== undefined) throw new PlaceError('NOT_YET', `which of them finished work names is not known yet: ${names.pending}`, 409);
    const free = chosen.filter((item) => !names.held.has(item.path));
    // Two orders of one second are two all the same: a table that is there is never written over.
    const second = `old_${new Date(now()).toISOString().replace(/[-:]|\..*$/g, '')}`;
    let run = second;
    for (let again = 2; ['order.json', 'csv', 'jsonl'].some((kind) => existsSync(join(box, `${run}.${kind}`))) || runs.some((each) => each.run === run); again += 1) run = `${second}_${again}`;
    const order = { run, at: new Date(now()).toISOString(), who: operator ? 'operator' : itself ? 'itself' : 'session', by: operator ? 'operator' : itself ? 'AGORA' : by.window ?? by.label ?? 'a session', home, kept: keptFile, groups: own, before: Object.fromEntries(own.map((group) => [group, operator && wanted.size > 0 ? now() : itself ? overAt(group) : limitOf(group)])), named: [...names.held].map(([path, file]) => ({ path, file })), ...(operator && wanted.size > 0 ? { chosen: true } : {}), items: free.map((each) => ({ ...each })) };
    writeWhole(join(box, `${run}.order.json`), JSON.stringify(order));
    return carry(order, itself ? 'upkeep' : 'asked');
  }
  /**
   * An order may have waited for its turn, or for the next start of AGORA. When it begins, each of its
   * items is asked about anew: whether it is still for the one who ordered to decide, old enough by what
   * is set and by the clock now, not marked to stay, and named by no finished work. What is not so any
   * more gets a word why it `stays`. False: that cannot be told yet, and nothing is begun.
   */
  async function still(order, resumed) {
    const given = Date.parse(order.at);
    // A day later the yes is old as well: what was put aside and looked at then is still finished, nothing else is begun.
    if (now() - given > DAY) order.over = true;
    await places.readPolicy();
    if (order.who !== 'operator' && places.known_policy?.() === false) return false;
    const open = { itself: ['auto'], session: ['ai', 'auto'] }[order.who];
    for (const group of Object.keys(order.before)) order.before[group] = Math.min(order.before[group], order.chosen === true ? now() : order.who === 'itself' ? overAt(group) : limitOf(group));
    for (const item of order.items) {
      const why = now() < given - MINUTE ? 'the clock was set back since the order was given'
        : open !== undefined && GROUPS[item.g] !== undefined && !open.includes(policy()[item.g].by) ? 'the operator decides about it by now'
          : order.over === true && item.place !== undefined ? 'the order is a day old'
          : kept(item) ? 'to be kept' : item.last > order.before[item.g] ? 'not old enough by what is set now' : undefined;
      if (why !== undefined) item.stays = why; else delete item.stays;
    }
    if (!resumed && now() - given < 10 * MINUTE) return true;
    const talks = order.items.filter((item) => item.stays === undefined && item.place === undefined && !['caches', 'logs'].includes(GROUPS[item.g].kind));
    // From the first time it might have begun: what was written up to then is read.
    if (order.since === undefined) { order.since = now(); writeWhole(join(box, `${order.run}.order.json`), JSON.stringify(order)); }
    const names = talks.length === 0 ? { held: new Map() } : await named(talks, 'due', order.since);
    if (names.pending !== undefined) { if (waitsFor !== order.run) say(`[OK] old conversations: ${order.run} waits: ${names.pending}`); waitsFor = order.run; return false; }
    for (const item of talks) if (names.held.has(item.path)) item.stays = `named by ${names.held.get(item.path)}`;
    return true;
  }
  let waitsFor;
  /** Starts the removal and answers at once: how far it is shows in `view`. */
  function carry(order, kind = 'due', resumed = false) {
    const out = join(box, `${order.run}.jsonl`);
    const mine = { run: order.run, groups: order.groups, of: order.items.length, count: 0, bytes: 0 };
    clearing = mine;
    // Only what came since the last look: of ten thousand there is a line each.
    const told = { at: 0, rest: '' };
    const counting = setInterval(() => {
      let file;
      try {
        file = openSync(out, 'r');
        const piece = Buffer.allocUnsafe(Math.max(0, Math.min(fstatSync(file).size - told.at, 4 * 1024 * 1024)));
        const got = readSync(file, piece, 0, piece.length, told.at);
        told.at += got;
        const lines = (told.rest + piece.toString('latin1', 0, got)).split('\n');
        told.rest = lines.pop();
        const ended = lines.filter((line) => line !== '' && !line.startsWith('{"proven"'));
        mine.count += ended.length;
        for (const line of ended) mine.bytes += Number(/"bytes":(\d+)/.exec(line)?.[1] ?? 0);
      } catch { /* not begun */ } finally { if (file !== undefined) closeSync(file); }
    }, 1000);
    counting.unref?.();
    mine.done = pace.run('old clearing', kind, async () => {
      const clearing_ = (...more) => started(['--clear', ...more, '--order', join(box, `${order.run}.order.json`), '--out', out]);
      // It lies there as it was given, and is looked at again in the next round. What was put aside when it was
      // broken off, and not looked at there, does not wait for that: it goes back.
      if (!await still(order, resumed)) { if (resumed) await clearing_('--back'); return; }
      writeWhole(join(box, `${order.run}.order.json`), JSON.stringify(order));
      const fault = !order.items.some((item) => item.place === undefined) ? undefined : await clearing_();
      if (fault !== undefined) say(`[WARN] old conversations: ${order.run} was broken off: ${fault}`);
      const over = existsSync(out) ? readFileSync(out, 'utf8') : '';
      for (const item of order.items.filter((each) => each.place !== undefined && !over.includes(JSON.stringify(each.path)))) {
        let result;
        // Marked to stay since the order was given.
        try { result = item.stays !== undefined || kept(item) ? { state: 'stays', why: item.stays ?? 'to be kept', bytes: 0 } : await clearPlace(item, order); } catch (error) { result = { state: 'stays', why: String(error.message).slice(0, 200), bytes: 0 }; }
        appendFileSync(out, `${JSON.stringify({ path: item.path, ...result })}\n`);
      }
      // Something may lie aside, and nobody has said what became of it: the order stays until that is told.
      if (fault !== undefined) { later(order); return; }
      await finish(order, out);
    }).catch((error) => say(`[WARN] old conversations: ${order.run}: ${error.message}`)).finally(() => { clearInterval(counting); clearing = undefined; });
    return { state: 'under way', run: order.run, ...sum(order.items), ...(order.named.length > 0 ? { named: order.named.length } : {}) };
  }
  /** One place of the register, here or in the cloud: looked at by its ten checks; what lies nowhere else is the operator's to decide by itself. */
  async function clearPlace(item, order) {
    const plan = await places.operator.plan({ place: item.place });
    const doc = item.g === 'folders' ? places.cleaner.load(plan.plan_id) : places.cloud().doc(plan.plan_id);
    const target = doc.targets[0];
    const against = target.checks.filter((check) => !check.ok);
    const fixed = against.filter((check) => check.who === 'nobody');
    if (fixed.length > 0) return { state: 'stays', why: fixed[0].note.slice(0, 200), bytes: 0 };
    // Whose it is was settled by the order, when it was the operator's own.
    // Files that lie nowhere else are never part of an order for many, whoever's word would do for them alone.
    const theirs = against.filter((check) => (check.n === 7 ? check.who !== 'auto' : check.who === 'operator' && !(check.n === 1 && order.who === 'operator')));
    if (theirs.length > 0) {
      await places.askOperator({ ...target, root: target.root ?? target.key, place_id: item.place }, doc, { window: order.by });
      return { state: 'stays', why: 'put before the operator by itself', bytes: 0 };
    }
    const done = (await places.operator.clean({ plan: plan.plan_id }, order.who === 'operator' ? undefined : order.by)).targets[0];
    const state = done.result?.state;
    return ['removed', 'gone'].includes(state) ? { state: 'removed', bytes: target.size?.bytes ?? 0 } : { state: 'stays', why: String(done.result?.holds?.[0] ?? 'it could not be removed').slice(0, 200), bytes: 0 };
  }
  /** Kept, to be taken up again: in an hour, and each time after twice as long, up to a day. */
  function later(order) {
    const tries = (order.tries ?? 0) + 1;
    writeWhole(join(box, `${order.run}.order.json`), JSON.stringify({ ...order, tries, later: now() + Math.min(24 * 60, 60 * 2 ** (tries - 1)) * MINUTE }));
  }
  async function finish(order, out) {
    const items = new Map((order.all ?? order.items).map((item) => [item.path, item]));
    const table = [['at', 'order', 'by', 'group', 'id', 'folder', 'last_used', 'bytes', 'files', 'result', 'why', 'path']];
    const row = (item, state, why, bytes) => table.push([order.at, order.run, order.by, item.g, item.id, item.cwd ?? '', new Date(item.last).toISOString(), bytes, item.files, state, why ?? '', item.path]);
    const stays = {};
    const gone = new Set();
    let bytes = 0;
    // What is said last of one counts; what went of it earlier is added.
    const results = new Map();
    if (existsSync(out)) {
      for await (const line of createInterface({ input: createReadStream(out, 'utf8') })) {
        let result;
        try { result = JSON.parse(line); } catch { continue; }
        if (items.has(result.path)) results.set(result.path, { ...result, bytes: result.bytes + (results.get(result.path)?.bytes ?? 0) });
      }
    }
    const aside = (path) => items.get(path).paths?.some((each) => lies(`${each}.acm-clean-${order.run}`)) === true;
    let left = false;
    for (const [path, result] of results) {
      // What was left then may be gone by now, without a word about it: what lies there says so.
      if (result.left === true) { if (aside(path)) left = true; else if (!items.get(path).paths.some(lies)) Object.assign(result, { state: 'removed', why: undefined }); }
      row(items.get(path), result.state, result.why, result.bytes);
      items.delete(path);
      bytes += result.bytes;
      if (result.state === 'removed') gone.add(path); else stays[result.why] = (stays[result.why] ?? 0) + 1;
    }
    for (const item of items.values()) { row(item, 'stays', 'not reached', 0); stays['not reached'] = (stays['not reached'] ?? 0) + 1; }
    if (order.named.length > 0) { stays['finished work names it'] = order.named.length; for (const { path, file } of order.named) { const item = list?.items.find((each) => each.path === path); if (item !== undefined) row(item, 'stays', `named by ${file}`, 0); } }
    writeFileSync(join(box, `${order.run}.csv`), `\uFEFF${table.map((cells) => cells.map(CELL).join(',')).join('\r\n')}\r\n`);
    runs = [{ run: order.run, at: order.at, by: order.by, groups: order.groups, removed: gone.size, gb: round2(bytes), bytes, stays }, ...runs.filter((each) => each.run !== order.run)];
    saveRuns();
    for (const group of order.groups) delete asked[group];
    saveAsked();
    if (list !== undefined) { list = { ...list, items: list.items.filter((item) => !gone.has(item.path)) }; writeWhole(listFile, JSON.stringify(list)); }
    // Something of it lies aside yet: the order is kept for it.
    if (left) later(order);
    else for (const file of [join(box, `${order.run}.order.json`), out]) rmSync(file, { force: true });
    say(`[OK] old conversations: ${order.by} removed ${gone.size} (${(bytes / GB).toFixed(1)} GB) of ${order.groups.join(', ')}; ${Object.values(stays).reduce((total, each) => total + each, 0)} stay`);
  }

  /** Each round: an order that was broken off is carried on, each of its items looked at again. */
  async function resume() {
    for (const name of readdirSync(box).filter((each) => each.endsWith('.order.json'))) {
      const order = read(join(box, name), undefined);
      if (order === undefined || order.home !== home) { rmSync(join(box, name), { force: true }); continue; }
      if (order.later > now()) continue;
      // A day later the yes is old as well: only what was put aside then is still finished.
      if (now() - Date.parse(order.at) > DAY) {
        order.over = true;
        order.all ??= order.items;
        const rest = [];
        for (const [at, item] of order.items.entries()) {
          if (item.place === undefined && item.paths.some((path) => lies(`${path}.acm-clean-${order.run}`))) rest.push(item);
          if (at % 100 === 99) await new Promise((done) => { setImmediate(done); });
        }
        order.items = rest;
      }
      writeWhole(join(box, name), JSON.stringify(order));
      if (!existsSync(join(box, `${order.run}.jsonl`))) writeFileSync(join(box, `${order.run}.jsonl`), '');
      order.who ??= order.by === 'operator' ? 'operator' : order.by === 'AGORA' ? 'itself' : 'session';
      carry(order, 'due', true);
      await clearing?.done;
    }
  }
  /** Once a day, from a list that is fresh: the groups the operator gave over. */
  async function byItself() {
    if (clearing !== undefined || looking !== undefined || places.known_policy?.() === false) return;
    const groups = Object.keys(GROUPS).filter((group) => policy()[group].by === 'auto' && now() - (did[group] ?? 0) > DAY);
    const due = groups.filter((group) => everything().some((item) => item.g === group && isOver(item)));
    for (const group of groups) if (!due.includes(group)) did[group] = now();
    if (due.length === 0) return;
    try {
      await clear({ groups: due }, ITSELF);
      for (const group of due) did[group] = now();
    } catch (error) {
      // Not known yet which of them finished work names: in the next round.
      if (error.code === 'NOT_YET') return;
      for (const group of due) did[group] = now();
      if (error.code !== 'NOTHING') say(`[WARN] old conversations: ${due.join(', ')} were not cleared: ${error.message}`);
    } finally { writeWhole(didFile, JSON.stringify(did)); }
  }
  /** Once in a while: the list, when it is half a day old; tables older than records are kept. */
  async function round() {
    if (clearing === undefined && looking === undefined) await resume();
    if (list === undefined || now() - Date.parse(list.at) > DAY / 2) void look('upkeep').catch(() => undefined);
    else await byItself();
    const oldest = now() - places.policy().keep_records * DAY;
    for (const name of readdirSync(box)) if (name.endsWith('.csv') && statSync(join(box, name)).mtimeMs < oldest) rmSync(join(box, name), { force: true });
  }

  return {
    look, view, progress, items, clear, round, resume, marked, settled: async () => { await looking?.catch(() => undefined); await clearing?.done; },
    keep(paths, on) { const known = new Set(everything().map((each) => each.path)); for (const path of paths) { if (!known.has(path) && !stay.has(path)) continue; if (on) stay.add(path); else stay.delete(path); } writeWhole(keptFile, JSON.stringify([...stay])); },
    /** The operator does not want what was asked for. */
    refuse(groups) { for (const group of groups) delete asked[group]; saveAsked(); },
    asked: () => Object.keys(asked).length,
    table(run) { if (!/^old_\d{8}T\d{6}(_\d+)?$/.test(run) || !existsSync(join(box, `${run}.csv`))) throw new PlaceError('NOT_FOUND', 'no such order', 404); return readFileSync(join(box, `${run}.csv`), 'utf8'); },
    /** What a session gets to see: short, and nothing of what was said in them. */
    brief() {
      const { at, clearing: going, groups } = view();
      return { listed: at, ...(going === null ? {} : { under_way: going }), groups: groups.filter((each) => each.old.items > 0 || each.asked !== null).map((each) => ({ group: each.group, unused_days: each.days, items: each.old.items, gb: each.old.gb, decides: { ai: 'you may', auto: 'AGORA clears it once a day; you may' }[each.by] ?? 'the operator', ...(each.asked === null ? {} : { asked_by: each.asked.by }) })) };
    },
  };
}
