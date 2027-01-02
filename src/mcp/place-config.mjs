// Changes of the settings of the folders layer by the sessions. Schedulers (policy.schedulers)
// change what is theirs to weigh at once: days, sizes, room, where work goes, how loud a rule
// is. The others ask, with a reason; what they ask for is checked, and a scheduler or the
// operator decides. What protects is the operator's alone, whoever asks: a path that may not
// be removed, the two rules that always refuse, the switch over all of them, who decides.
//
// Every change and every request is written down with who, when, why, before and after.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readClasses } from './place-classes.mjs';
import { PlaceError, writeWhole } from './place-clean.mjs';
import { isDriveRoot, locationKey, within } from './place-paths.mjs';
import { ALWAYS, DEFAULT_POLICY, GROUPS, MODES, policyOf, RULES } from './place-policy.mjs';
import { protectionOf } from './place-rules.mjs';

const DAY = 86_400_000;
const bad = (message, details) => new PlaceError('INVALID_ARGUMENT', message, 400, details);
const short = (text, most = 300) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, most);
// The applications by the number AGORA gives each (src/core/identity.cpp).
const APPS = { Claude: 'agt_claude', Codex: 'agt_codex', Antigravity: 'agt_antigravity', 'Grok Build': 'agt_grok_build', 'Grok Bot': 'agt_grok' };
const appOf = (name) => { const plain = (text) => text.toLowerCase().replace(/[\s_-]+/g, ''); return Object.entries(APPS).find(([each]) => plain(each) === plain(name))?.[1]; };
/** What can be set here, as a session names it. */
export const NAMES = ['days', 'big', 'space', 'areas', 'work_roots', 'projects', 'read_too', 'protected', 'rules', 'old', 'programs', 'quiet_hours', 'keep_records', 'tell', 'tell_whose', 'cloud_tops', 'cloud_classes', 'schedulers', 'record_only'];
const LISTS = { areas: 'path', projects: 'path', protected: 'path', work_roots: undefined, read_too: undefined, cloud_tops: undefined, schedulers: undefined };
const pathOf = (each) => (typeof each === 'string' ? each : each?.path ?? '');
const keyOf = (name, each) => (name === 'schedulers' ? String(each).toLowerCase() : locationKey(pathOf(each)).key ?? pathOf(each).toLowerCase());

/** The setting `name` with what is asked for worked in: numbers by name, lists entry by entry ({path, remove: true} takes one out). */
export function merged(name, now, asked) {
  if (name in LISTS) {
    const entries = Array.isArray(asked) ? asked : [asked];
    let list = [...now];
    for (const each of entries) {
      const key = keyOf(name, each);
      if (key === '') throw bad(`${name} takes paths`);
      const old = list.find((had) => keyOf(name, had) === key);
      if (each?.remove === true) { if (old === undefined) throw bad(`${pathOf(each)} is not in ${name}`); list = list.filter((had) => had !== old); continue; }
      const { remove, ...kept } = typeof each === 'string' ? {} : each;
      const entry = LISTS[name] === undefined ? pathOf(each) || String(each) : { ...(old ?? {}), ...kept, path: pathOf(each) };
      list = old === undefined ? [...list, entry] : list.map((had) => (had === old ? entry : had));
    }
    return list;
  }
  if (now !== null && typeof now === 'object') {
    if (asked === null || typeof asked !== 'object' || Array.isArray(asked)) throw bad(`${name} takes an object, e.g. ${JSON.stringify(Object.fromEntries(Object.entries(now).slice(0, 2)))}`);
    const next = { ...now };
    for (const [part, value] of Object.entries(asked)) {
      if (!(part in now) && !(name === 'space' && /^[A-Za-z]:$/.test(part))) throw bad(`${part} is not in ${name}: ${Object.keys(now).join(', ')}`);
      next[name === 'space' ? part.replace(/^[a-z]:$/, (drive) => drive.toUpperCase()) : part] = value !== null && typeof value === 'object' ? { ...now[part], ...value } : value;
    }
    return next;
  }
  return asked;
}

/**
 * Whose a change is to make: why only the operator, each with its reason; [] when a scheduler may.
 * `now` and `next` are whole policies, `names` what changed; `rules` the rules in force, which
 * know what is protected whatever the settings say.
 */
export function operatorOnly(now, next, names, rules = { protected: [...now.protected, ...(now.imported ?? [])].map((each) => ({ ...each, key: keyOf('protected', each) })) }) {
  const why = [];
  const opened = (name) => (['areas', 'work_roots', 'projects'].includes(name) ? next[name].filter((each) => (each.mode ?? 'write') === 'write') : []);
  const gone = (name) => now[name].filter((each) => !next[name].some((other) => keyOf(name, other) === keyOf(name, each)));
  for (const name of names) {
    if (name === 'record_only') why.push('the switch over all rules is the operator’s');
    if (name === 'schedulers') why.push('who schedules is the operator’s to say');
    if (name === 'cloud_classes' && next.cloud_classes === undefined) why.push('the list of cloud folders is taken out by the operator only');
    else if (name === 'cloud_classes' && now.rules['cloud-class'] === 'deny') why.push('what the cloud refuses by is the operator’s to say');
    if (name === 'cloud_tops') why.push('which folders hold everything in the cloud is the operator’s to say');
    if (name === 'rules') {
      for (const rule of Object.keys(RULES)) {
        if (now.rules[rule] === next.rules[rule]) continue;
        if (ALWAYS.includes(rule) || rule === 'read-only') why.push(`the rule ${rule} protects`);
        else if (next.rules[rule] === 'off') why.push(`the rule ${rule} off leaves no record`);
      }
    }
    if (name === 'protected') {
      if (gone(name).length > 0) why.push('what is protected stays so until the operator says otherwise');
      const order = ['tree', 'keep', 'final', 'all'];
      if (next.protected.some((each) => { const had = now.protected.find((other) => keyOf(name, other) === keyOf(name, each)); return had !== undefined && order.indexOf(each.level) < order.indexOf(had.level); })) why.push('protection is lowered by the operator only');
      // The nearest entry decides: a weaker one inside a stronger one would open that part of it.
      const rank = ['itself', ...order];
      if (next.protected.some((each) => { if (now.protected.some((other) => keyOf(name, other) === keyOf(name, each))) return false; const above = protectionOf(keyOf(name, each), rules); return above !== undefined && rank.indexOf(each.level) < rank.indexOf(above.level); })) why.push('it lies in something that is protected more');
    }
    if (['areas', 'work_roots', 'projects', 'read_too'].includes(name) && gone(name).length > 0) why.push(`${name}: what is there is taken out by the operator only`);
    if (name === 'areas' && next.areas.some((each) => each.mode === 'write' && now.areas.some((had) => keyOf(name, had) === keyOf(name, each) && had.mode === 'read'))) why.push('what was opened for reading only is opened for writing by the operator');
    // A folder to write in, inside one that is only read, would undo that the same way.
    if (opened(name).some((each) => !now[name].some((had) => keyOf(name, had) === keyOf(name, each) && (had.mode ?? 'write') === 'write') && now.areas.some((had) => had.mode === 'read' && keyOf('areas', had) !== keyOf(name, each) && within(keyOf(name, each), keyOf('areas', had))))) why.push('it lies in a folder the operator opened for reading only');
    if (opened(name).some((each) => isDriveRoot(keyOf(name, each)) && !now[name].some((had) => keyOf(name, had) === keyOf(name, each)))) why.push('a whole drive is opened for writing by the operator');
    if (name === 'quiet_hours' && next.quiet_hours < DEFAULT_POLICY.quiet_hours) why.push(`under ${DEFAULT_POLICY.quiet_hours} quiet hours a folder in use could be taken for one that is over`);
    if (name === 'keep_records' && next.keep_records < now.keep_records) why.push('a shorter record is the operator’s to say');
    if (name === 'old') {
      for (const group of Object.keys(GROUPS)) {
        if (now.old[group].by !== next.old[group].by) why.push(`who decides about ${group} is the operator’s to say`);
        else if (next.old[group].days < Math.min(now.old[group].days, GROUPS[group].days)) why.push(`${group}: sooner than after ${Math.min(now.old[group].days, GROUPS[group].days)} days`);
      }
    }
    if (name === 'programs' && next.programs.idle === 'close' && now.programs.idle !== 'close') why.push('that programs are ended by themselves is the operator’s to say');
    if (name === 'space' && Object.entries(now.space).some(([drive, least]) => (next.space[drive] ?? 0) < least / 2)) why.push('a line for free room is halved at most');
  }
  return [...new Set(why)];
}

/** What differs, for a person: [{name: 'days.work', from, to}]; of a list what came in and what went out. */
export function differences(before, after) {
  const found = [];
  for (const name of Object.keys(after)) {
    const [from, to] = [before[name] ?? null, after[name] ?? null];
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    if (Array.isArray(from) || Array.isArray(to)) {
      const [old, now] = [from ?? [], to ?? []];
      for (const each of now) { const had = old.find((other) => keyOf(name, other) === keyOf(name, each)); if (JSON.stringify(had) !== JSON.stringify(each)) found.push({ name, from: had ?? null, to: each }); }
      for (const each of old) if (!now.some((other) => keyOf(name, other) === keyOf(name, each))) found.push({ name, from: each, to: null });
    } else if (to !== null && typeof to === 'object') {
      for (const part of new Set([...Object.keys(from ?? {}), ...Object.keys(to)])) if (JSON.stringify(from?.[part]) !== JSON.stringify(to[part])) found.push({ name: `${name}.${part}`, from: from?.[part] ?? null, to: to[part] ?? null });
    } else found.push({ name, from, to });
  }
  return found;
}

/** Where the policy in force is not what was asked for: the way to it, or undefined. */
function astray(want, got) {
  if (want === null || typeof want !== 'object') return want === (got ?? null) ? undefined : [];
  if (got === null || typeof got !== 'object') return [];
  if (Array.isArray(want) && want.length !== got.length) return [];
  for (const [part, value] of Object.entries(want)) { const lost = astray(value, got[part]); if (lost !== undefined) return [part, ...lost]; }
  return undefined;
}

/** What is to be seen about a change before it is granted: [{ok, note}]. */
function checksOf(now, next, names, rules) {
  const notes = [];
  const say = (ok, note) => notes.push({ ok, note });
  if (names.includes('cloud_classes') && next.cloud_classes !== undefined) {
    try { const { first, second } = readClasses(next.cloud_classes, (path) => protectionOf(locationKey(path).key ?? '', rules)?.level !== 'all'); say(true, `the list names ${Object.keys(first).length} folders of the first level and ${Object.values(second).reduce((sum, each) => sum + Object.keys(each).length, 0)} of the second`); } catch (error) { say(false, `${next.cloud_classes}: ${short(error.message, 160)}`); }
  }
  for (const name of names.filter((each) => ['areas', 'work_roots', 'projects', 'read_too', 'protected'].includes(each))) {
    for (const each of next[name].filter((entry) => !now[name].some((had) => JSON.stringify(had) === JSON.stringify(entry)))) {
      const path = pathOf(each);
      const at = locationKey(path);
      if (at.key === undefined) { say(false, `${path} is no full path`); continue; }
      if (at.store !== 'local') continue;
      let folder;
      try { folder = statSync(path).isDirectory(); } catch { folder = undefined; }
      // A work root is made when it is first used: its drive has to be there. What is protected may come later.
      if (name === 'work_roots' && folder === undefined) say(existsSync(`${path.slice(0, 2)}\\`), `${path} is not there yet${existsSync(`${path.slice(0, 2)}\\`) ? ': it is made when it is first used' : ', nor is its drive'}`);
      else if (name !== 'protected') say(folder === true, folder === undefined ? `${path} is not there` : folder ? `${path} is there` : `${path} is a file, not a folder`);
      const inside = next.protected.concat(next.imported ?? []).find((guard) => name !== 'protected' && within(at.key, keyOf('protected', guard)));
      if (inside !== undefined) say(true, `it lies in ${inside.path}, which stays protected (${inside.level})`);
    }
  }
  return notes;
}

/**
 * `places`: the register layer. `tell(owner, text, about)` writes to a window. Requests are kept
 * in <data>/places/config.json, the log in config-log.jsonl beside it.
 */
export function startConfig({ dataDir, places, tell = async () => false, now = () => Date.now() }) {
  const dir = join(dataDir, 'places');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'config.json');
  const logFile = join(dir, 'config-log.jsonl');
  let asked = (() => { try { return JSON.parse(readFileSync(file, 'utf8')).requests ?? []; } catch { return []; } })();
  const save = () => writeWhole(file, JSON.stringify({ requests: asked }));
  const iso = () => new Date(now()).toISOString();
  // One change after the other: two at once would each work on what the other has not seen.
  let line = Promise.resolve();
  const inTurn = (work) => { const mine = line.then(work); line = mine.catch(() => undefined); return mine; };

  function log(most = 200) {
    try { return readFileSync(logFile, 'utf8').trimEnd().split('\n').slice(-most).reverse().map((text) => { try { return JSON.parse(text); } catch { return undefined; } }).filter(Boolean); } catch { return []; }
  }
  const write = (entry) => appendFileSync(logFile, `${JSON.stringify(entry)}\n`);

  // An application is known by the number AGORA gave it, a window by its own, written down when the
  // operator named it: whoever calls their window the same is not meant.
  const isScheduler = (who, policy = places.policy()) => who === 'operator' || policy.schedulers.some((each) => (appOf(each) !== undefined && appOf(each) === who.agent_id) || (who.window_id !== undefined && who.window_id !== null && policy.scheduler_windows[each] === who.window_id));
  /** The windows among those who schedule, each with its number: {name: window_id}. */
  async function windowsNamed(policy) {
    const found = {};
    for (const name of policy.schedulers) {
      const held = places.policy().scheduler_windows[name];
      const window = held === undefined ? await places.core('window', { name }).catch(() => undefined) : { window_id: held };
      if (window?.window_id !== undefined) found[name] = window.window_id;
      else if (appOf(name) === undefined) throw bad(`${name} is neither an application (${Object.keys(APPS).join(', ')}) nor a window AGORA knows`);
    }
    return found;
  }
  const nameOf = (who) => (who === 'operator' ? 'operator' : who.window ?? who.label);

  /** What is stored with `set` worked in; the policy as it is and as it would be. */
  async function reckon(set) {
    const names = Object.keys(set ?? {});
    if (names.length === 0) throw bad(`set names what to change: ${NAMES.join(', ')}`);
    const unknown = names.filter((name) => !NAMES.includes(name));
    if (unknown.length > 0) throw bad(`${unknown.join(', ')} is no setting: ${NAMES.join(', ')}`);
    const stored = (await places.core('policy', {})).policy ?? {};
    const policy = policyOf(stored);
    const next = { ...stored };
    for (const name of names) next[name] = merged(name, policy[name] ?? null, set[name]);
    const after = policyOf(next);
    // What the bounds or the form would change silently is said instead.
    for (const name of names) {
      const want = next[name]; const got = after[name];
      const lost = astray(want, got);
      if (lost !== undefined && !(name === 'tell' && typeof want === 'string')) throw bad(`${[name, ...lost].join('.')}: ${JSON.stringify(lost.reduce((value, part) => value?.[part], want) ?? null).slice(0, 120)} is out of bounds or no value for it${name === 'rules' ? ` (${MODES.join(', ')})` : ''}`);
    }
    if (after.work_roots.length === 0) throw bad('work_roots needs at least one folder');
    const changed = names.filter((name) => JSON.stringify(policy[name]) !== JSON.stringify(after[name]));
    return { stored: next, policy, after, names: changed };
  }
  const part = (policy, names) => Object.fromEntries(names.map((name) => [name, policy[name] ?? null]));
  async function put(plan, entry) {
    if (plan.names.includes('schedulers')) plan.stored.scheduler_windows = await windowsNamed(plan.after);
    await places.core('policy', { policy: plan.stored });
    const id = `chg_${randomBytes(4).toString('hex')}`;
    write({ id, at: iso(), ...entry, names: plan.names, before: part(plan.policy, plan.names), after: part(plan.after, plan.names) });
    await places.readPolicy(); await places.readPlaces(); await places.writeRules();
    return id;
  }

  /** The operator's own change at the console, part by part as it was sent; written down like every other. */
  const replace = (body) => inTurn(async () => {
    const stored = (await places.core('policy', {})).policy ?? {};
    const policy = policyOf(stored);
    const next = { ...stored, ...body };
    const after = policyOf(next);
    const names = Object.keys(body).filter((name) => JSON.stringify(policy[name]) !== JSON.stringify(after[name]));
    if (names.length === 0) { await places.core('policy', { policy: next }); await places.readPolicy(); return undefined; }
    return put({ stored: next, policy, after, names }, { by: 'operator', what: 'changed' });
  });

  async function change(args, who) {
    const reason = short(args.reason);
    if (reason === '') throw bad('reason says what it is needed for');
    return inTurn(async () => {
      const plan = await reckon(args.set);
      if (plan.names.length === 0) return { state: 'unchanged', now: part(plan.policy, Object.keys(args.set)) };
      const checks = checksOf(plan.policy, plan.after, plan.names, places.rules());
      const wrong = checks.filter((check) => !check.ok);
      if (wrong.length > 0) throw new PlaceError('CHECK_FAILED', wrong.map((check) => check.note).join('; '), 409, { checks });
      const only = who === 'operator' ? [] : operatorOnly(plan.policy, plan.after, plan.names, places.rules());
      const by = nameOf(who);
      if (only.length === 0 && isScheduler(who, plan.policy)) {
        const id = await put(plan, { by, ...(who === 'operator' ? {} : { session: who.session_id }), what: 'changed', reason });
        return { state: 'changed', change: id, now: part(plan.after, plan.names) };
      }
      const open = asked.filter((each) => each.state === 'waiting');
      const same = open.find((each) => each.by === by && JSON.stringify(each.set) === JSON.stringify(args.set));
      if (same !== undefined) return { state: 'asked', request: same.id, decides: same.decides };
      if (open.length >= 50 || open.filter((each) => each.by === by).length >= 5) throw new PlaceError('TOO_MANY', 'five requests of yours wait already: withdraw one, or wait', 429);
      const entry = {
        id: `req_${randomBytes(4).toString('hex')}`, at: iso(), state: 'waiting', by, ...(who.session_id === undefined ? {} : { session_id: who.session_id }), reason, set: args.set, names: plan.names,
        decides: only.length > 0 ? 'operator' : 'scheduler', ...(only.length > 0 ? { only } : {}), checks, before: part(plan.policy, plan.names), after: part(plan.after, plan.names),
      };
      asked = [...asked.filter((each) => each.state === 'waiting' || now() - Date.parse(each.settled_at) < 30 * DAY), entry].slice(-200);
      save();
      write({ id: entry.id, at: entry.at, by, what: 'asked', reason, names: plan.names, before: entry.before, after: entry.after });
      const window = plan.policy.tell;
      if (entry.decides === 'scheduler' && window !== undefined && window !== by) await tell({ window }, `${by} asks for a change of the settings (${entry.id}): ${plan.names.map((name) => `${name} ${JSON.stringify(args.set[name]).slice(0, 160)}`).join(', ')}. Reason: ${reason}. Look at it, then place config {"grant":"${entry.id}"} or {"refuse":"${entry.id}","reason":"…"}.`, `config-${entry.id}`).catch(() => false);
      return { state: 'asked', request: entry.id, decides: entry.decides, ...(only.length > 0 ? { why: only } : {}), note: `nothing is changed yet; ${entry.decides === 'operator' ? 'the operator decides at the console' : 'a scheduler or the operator decides'}, and you are told` };
    });
  }

  /** Grants or refuses a request. It is worked out again on the settings of now, and checked again. */
  const settle = (id, act, who, reason) => inTurn(async () => {
    const entry = asked.find((each) => each.id === id);
    if (entry === undefined) throw new PlaceError('NOT_FOUND', `no request ${short(id, 40)}`, 404);
    if (entry.state !== 'waiting') throw new PlaceError('SETTLED', `${id} was ${entry.state} already by ${entry.settled_by}`, 409);
    const by = nameOf(who);
    const own = who !== 'operator' && entry.by === by;
    if (act === 'withdraw') { if (!own && who !== 'operator') throw new PlaceError('NOT_YOURS', `${id} is ${entry.by}’s`, 403); } else if (who !== 'operator') {
      if (!isScheduler(who)) throw new PlaceError('NOT_A_SCHEDULER', `a scheduler (${places.policy().schedulers.join(', ')}) or the operator decides`, 403);
      if (entry.decides === 'operator') throw new PlaceError('OPERATOR_DECIDES', `the operator decides about this one: ${entry.only.join('; ')}`, 403);
      if (own) throw new PlaceError('OWN_REQUEST', 'who asks does not decide', 403);
    }
    let made;
    if (act === 'grant') {
      const plan = await reckon(entry.set);
      const checks = checksOf(plan.policy, plan.after, plan.names, places.rules());
      if (checks.some((check) => !check.ok)) throw new PlaceError('CHECK_FAILED', checks.filter((check) => !check.ok).map((check) => check.note).join('; '), 409, { checks });
      if (who !== 'operator') { const only = operatorOnly(plan.policy, plan.after, plan.names, places.rules()); if (only.length > 0) throw new PlaceError('OPERATOR_DECIDES', only.join('; '), 403); }
      made = plan.names.length === 0 ? undefined : await put(plan, { by, what: 'granted', request: id, asked_by: entry.by, reason: entry.reason });
    } else write({ id, at: iso(), by, what: act === 'refuse' ? 'refused' : 'withdrawn', names: entry.names, asked_by: entry.by, ...(short(reason) === '' ? {} : { reason: short(reason) }) });
    Object.assign(entry, { state: act === 'grant' ? 'granted' : act === 'refuse' ? 'refused' : 'withdrawn', settled_at: iso(), settled_by: by, ...(made === undefined ? {} : { change: made }), ...(short(reason) === '' ? {} : { answer: short(reason) }) });
    save();
    if (act !== 'withdraw') await tell({ window: entry.by, session_id: entry.session_id }, `your request ${id} (${entry.names.join(', ')}) was ${entry.state} by ${by}${entry.answer === undefined ? '' : `: ${entry.answer}`}.${act === 'grant' ? ' It is in force.' : ''}`, `config-${id}-${entry.state}`).catch(() => false);
    return { request: id, state: entry.state, ...(made === undefined ? {} : { change: made }) };
  });

  /** The imported keep list, the entries whose path holds every word of `find`; it is long, so never all of it. */
  const kept = (find, most = 50) => {
    const words = String(find ?? '').toLowerCase().replaceAll('\\', '/').split(/\s+/).filter(Boolean);
    const list = places.policy().imported ?? [];
    const found = words.length === 0 ? list : list.filter((each) => { const path = each.path.toLowerCase().replaceAll('\\', '/'); return words.every((word) => path.includes(word)); });
    return { all: list.length, found: found.length, items: found.slice(0, most) };
  };
  /** One entry of that list protects no longer: the operator's word only. Written down by itself, for the list is long. */
  const release = (path) => inTurn(async () => {
    const stored = (await places.core('policy', {})).policy ?? {};
    const gone = (stored.imported ?? []).filter((each) => each.path === path);
    if (gone.length === 0) throw new PlaceError('NOT_FOUND', `${short(path, 120)} is not in the keep list`, 404);
    return putKept({ ...stored, imported: stored.imported.filter((each) => each.path !== path) }, { what: 'changed', before: { imported: gone }, after: { imported: [] } });
  });
  async function putKept(policy, entry) {
    await places.core('policy', { policy });
    const id = `chg_${randomBytes(4).toString('hex')}`;
    write({ id, at: iso(), by: 'operator', names: ['imported'], ...entry });
    await places.readPolicy(); await places.readPlaces(); await places.writeRules();
    return id;
  }

  /** Puts back what a change found, as long as nothing has changed it again since. */
  const undo = (id, who = 'operator') => inTurn(async () => {
    const entry = log(5000).find((each) => each.id === id && each.before !== undefined && ['changed', 'granted', 'undone'].includes(each.what));
    if (entry === undefined) throw new PlaceError('NOT_FOUND', `no change ${short(id, 40)}`, 404);
    const stored = (await places.core('policy', {})).policy ?? {};
    if (entry.names.includes('imported')) {
      // Written down as what came in and what went out: turned round, either way.
      const { before: { imported: back }, after: { imported: away } } = entry;
      const had = new Set((stored.imported ?? []).map((each) => each.path));
      if (back.some((each) => had.has(each.path)) || away.some((each) => !had.has(each.path))) throw new PlaceError('CHANGED_SINCE', 'the keep list was changed there again since', 409);
      const out = new Set(away.map((each) => each.path));
      return { change: await putKept({ ...stored, imported: [...(stored.imported ?? []).filter((each) => !out.has(each.path)), ...back] }, { what: 'undone', undoes: id, before: { imported: away }, after: { imported: back } }) };
    }
    const policy = policyOf(stored);
    const later = entry.names.filter((name) => JSON.stringify(policy[name] ?? null) !== JSON.stringify(entry.after[name]));
    if (later.length > 0) throw new PlaceError('CHANGED_SINCE', `${later.join(', ')} was changed again since: set it by hand`, 409);
    const next = { ...stored, ...Object.fromEntries(entry.names.map((name) => [name, entry.before[name]])) };
    for (const name of entry.names) if (next[name] === null) delete next[name];
    return { change: await put({ stored: next, policy, after: policyOf(next), names: entry.names }, { by: nameOf(who), what: 'undone', undoes: id }) };
  });

  const lean = ({ before, after, checks, session_id, names, set, ...entry }) => ({ ...entry, changes: differences(before, after) });
  const shown_ = ({ before, after, session_id, set, ...entry }) => ({ ...entry, ...(before === undefined || after === undefined ? {} : { changes: differences(before, after) }) });
  /** Tool `place`, op `config`. */
  async function use(args, who) {
    await places.readPolicy();
    if (args.grant !== undefined) return settle(String(args.grant), 'grant', who, args.reason);
    if (args.refuse !== undefined) { if (short(args.reason) === '') throw bad('reason says why not'); return settle(String(args.refuse), 'refuse', who, args.reason); }
    if (args.withdraw !== undefined) return settle(String(args.withdraw), 'withdraw', who, args.reason);
    if (args.set !== undefined) return change(args, who);
    const policy = places.policy();
    const scheduler = isScheduler(who);
    const names = args.show === undefined ? undefined : (Array.isArray(args.show) ? args.show : [args.show]).map(String);
    if (names !== undefined) return part(policy, names.filter((name) => NAMES.includes(name)));
    return {
      you: scheduler ? 'scheduler: set applies at once; what protects waits for the operator' : 'set is a request: a scheduler or the operator decides',
      now: { days: policy.days, big: policy.big, space: policy.space, work_roots: policy.work_roots, areas: policy.areas, programs: policy.programs, rules: Object.fromEntries(Object.entries(policy.rules).filter(([name, mode]) => mode !== RULES[name])) },
      more: NAMES.filter((name) => !['days', 'big', 'space', 'work_roots', 'areas', 'programs', 'rules'].includes(name)),
      requests: asked.filter((each) => each.state === 'waiting' && (scheduler || each.by === nameOf(who))).slice(0, 10).map(lean),
    };
  }
  return {
    use, change, settle, undo, replace, kept, release, isScheduler, log,
    view: () => ({ requests: asked.filter((each) => each.state === 'waiting').reverse().map(shown_), log: log(100).map(shown_), schedulers: places.policy().schedulers }),
    waiting: () => asked.filter((each) => each.state === 'waiting').length,
  };
}
