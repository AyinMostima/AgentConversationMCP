// The rounds: once a minute, and never deep. They look at the first level of the drives, of the
// projects and of the work area, say whose a new thing is, and tell that window; what nobody
// answers for is listed for the operator. They also keep the copy of the rules the hooks read,
// take in the folders hooks gave to sub-agents, finish removals that were broken off, compare
// finished results with their list, and say once when a date has come or a program has ended.
//
// The rounds remove nothing.
import { execFile, execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { noPace } from './pace.mjs';
import { ASIDE, writeWhole } from './place-clean.mjs';
import { inventory, measure, sumOf } from './place-disk.mjs';
import { gitFileOf } from './place-git.mjs';
import { inDriveRoot, localKey, nameOf, within } from './place-paths.mjs';
import { protectionOf } from './place-rules.mjs';

const GB = 1024 ** 3;
const HOUR = 3_600_000;
// What Windows and the desktop keep in a drive's root, and what this service makes for a moment.
const SYSTEM = /^(\$.*|system volume information|recovery|pagefile\.sys|swapfile\.sys|hiberfil\.sys|dumpstack\.log.*|desktop\.ini|thumbs\.db|\.trash.*|found\.\d+|msdownld\.tmp|config\.msi|onedrivetemp|documents and settings|programdata|perflogs|windows.*|program files.*|users|boot.*|inetpub|intel|amd|drivers)$/i;
// Names agents gave their folders in a drive's root before there was a register.
// A product's bare name is where that product is installed.
const AGENT_MADE = /(^|[_-])(agora|tmp|temp|cleanup|scratch)([_-]|$)|^(codex|claude|agy|antigravity|grok|gemini|cursor)[_-]|worktree|^wt_/i;
const EXTRA_AGENT_MADE = (() => {
  try { return process.env.ACM_AGENT_FOLDER_PATTERN ? new RegExp(process.env.ACM_AGENT_FOLDER_PATTERN, 'i') : null; } catch { return null; }
})();
/** An installed program: nobody's work, whatever it is called. */
const installed = (path) => { try { return readdirSync(path).some((name) => /\.(exe|dll|msi)$/i.test(name)); } catch { return false; } };
/** Whether a folder in a drive's root is one an agent made for its work. */
export const agentMade = (name, path) => (AGENT_MADE.test(name) || EXTRA_AGENT_MADE?.test(name) === true) && !installed(path);
const size = (bytes) => (bytes === undefined ? '' : bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`);

export function startPatrol({ places, dataDir, coreUrl, adminToken, cloud = () => undefined, trace, old, survey, follow, pace = noPace, drives = fixedDrives, intervalMs = 60_000, fetchImpl = fetch, say = () => undefined, now = () => Date.now(), announce = true }) {
  const dir = join(dataDir, 'places');
  const seenFile = join(dir, 'seen.json');
  const read = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };
  let seen = read(seenFile, undefined);
  let turn = 0;
  let looked = 0;
  let lastSweep = 0;
  let roundAt;
  const stuckAt = new Set();
  // What goes on beside the rounds, in its turn.
  const aside = new Set();
  let seenText;
  const keepSeen = () => { const text = JSON.stringify(seen); if (text !== seenText) { writeWhole(seenFile, text); seenText = text; } };
  let before = new Map();

  /** One message to the window that answers for something, once per `about`. Undeliverable: false. */
  async function tell(owner, text, about) {
    if (!announce) return false;
    const mark = join(dir, 'told', about.replace(/[^\w.-]/g, '_').slice(0, 120));
    if (existsSync(mark)) return true;
    const lobby = await places.lobby();
    if (lobby === undefined) return false;
    const send = (extra) => fetchImpl(`${coreUrl}/api/v1/conversations/${encodeURIComponent(lobby)}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() },
      body: JSON.stringify({ body: `[places] ${text}`.slice(0, 1500), idempotency_key: `places-${about}`.slice(0, 128), ...extra }), signal: AbortSignal.timeout(10_000),
    }).then((answer) => answer.json()).catch(() => ({ ok: false }));
    let done = { ok: false };
    if (owner?.window !== undefined) done = await send({ to_windows: [owner.window], ...(owner.session_id === undefined ? {} : { recipient_session_ids: [owner.session_id] }) });
    if (!done.ok && owner?.session_id !== undefined) done = await send({ recipient_session_ids: [owner.session_id] });
    if (done.ok) writeFileSync(mark, '');
    return done.ok === true;
  }
  const ownerOf = (place) => ({ session_id: place.session_id, window: place.owner });

  /** The last lines of what the hooks saw, newest first. */
  function hookLines() {
    try { return readFileSync(join(dataDir, 'logs', 'places.jsonl'), 'utf8').trimEnd().split('\n').slice(-4000).reverse().map((line) => { try { return JSON.parse(line); } catch { return {}; } }); } catch { return []; }
  }
  /** Who made `key`, as far as it can be told: {session_id, window, how}. */
  async function makerOf(key) {
    const known = async (asked) => { const found = await places.core('window', asked).catch(() => ({})); return found.session_id === undefined ? undefined : found; };
    const entry = hookLines().find((each) => each.act !== 'deny' && typeof each.key === 'string' && within(each.key, key) && each.session !== undefined);
    const byHook = entry === undefined ? undefined : await known({ client_session: entry.session });
    if (byHook !== undefined) return { ...byHook, how: 'the hooks saw this window make it' };
    const running = await places.running().catch(() => []);
    const at = running.find((each) => typeof each.cwd === 'string' && typeof each.window?.window_id === 'string' && within(localKey(each.cwd).key ?? '', key));
    const byProcess = at === undefined ? undefined : await known({ window_id: at.window.window_id });
    return byProcess === undefined ? undefined : { ...byProcess, how: 'a program this window started works in it' };
  }

  /** The first levels that are watched: [{key of the folder, keys in it}]. */
  function levels() {
    const folders = new Map();
    const look = (root, kind) => {
      const key = localKey(root).key;
      if (key === undefined || folders.has(key)) return;
      let names;
      try { names = readdirSync(root); } catch { return; }
      folders.set(key, { kind, root, names: names.filter((name) => !name.startsWith(ASIDE)) });
    };
    for (const drive of drives()) look(`${drive.toUpperCase()}:\\`, 'drive');
    // As the operator wrote them, not as they are compared.
    const { projects, work_roots: roots } = places.policy();
    for (const project of projects) look(project.path, 'project');
    for (const root of roots) {
      if (!existsSync(root)) continue;
      for (const name of readdirSync(root)) { try { if (statSync(join(root, name)).isDirectory()) look(join(root, name), 'work'); } catch { /* gone meanwhile */ } }
    }
    return folders;
  }

  /** The first time: what is there is known. What agents made is registered as from before, and left alone. */
  async function first(folders) {
    const all = {};
    let taken = 0;
    const take = async (root, key, fields = {}) => {
      if (places.places().some((place) => place.key === key) || protectionOf(key, places.rules())?.level === 'all') return;
      try { await places.register.add({ root, key, transition: true, kind: 'work', purpose: 'there before the register', ...fields }); taken += 1; } catch (error) { if (error.code !== 'PLACE_TAKEN') throw error; }
    };
    for (const [key, { kind, root, names }] of folders) {
      all[key] = names.map((name) => name.toLowerCase());
      for (const name of names) {
        const path = join(root, name);
        let folder;
        try { folder = lstatSync(path); } catch { continue; }
        if (!folder.isDirectory() || SYSTEM.test(name)) continue;
        const at = localKey(path).key;
        if (kind === 'drive' ? agentMade(name, path) && !places.rules().projects.some((each) => within(each.key, at)) && !places.rules().work_roots.some((each) => within(each, at)) : kind === 'work' || name.toLowerCase() === '_coordination') await take(path, at);
      }
    }
    for (const project of places.policy().projects) {
      const list = worktreesOf(project.path);
      for (const path of list) { const key = localKey(path).key; if (key !== undefined && key !== localKey(project.path).key && existsSync(path)) await take(path, key, { kind: 'worktree', project: project.name }); }
    }
    seen = { at: new Date(now()).toISOString(), folders: all };
    keepSeen();
    say(`[OK] places: first round, ${taken} folders from before are registered as such`);
    return taken;
  }

  /** What is new on a watched level: whose it is, or nobody's. */
  async function news(folders) {
    const list = places.places();
    const fresh = [];
    for (const [key, { kind, root, names }] of folders) {
      const known = new Set(seen.folders[key] ?? names.map((name) => name.toLowerCase()));
      for (const name of names) if (!known.has(name.toLowerCase()) && !SYSTEM.test(name)) fresh.push({ key: localKey(join(root, name)).key, path: join(root, name), kind, folder: key, name });
      seen.folders[key] = [...known].filter((name) => names.some((each) => each.toLowerCase() === name));
    }
    const found = [];
    for (const one of fresh) {
      if (one.key === undefined) continue;
      const settled = () => seen.folders[one.folder].push(one.name.toLowerCase());
      if (list.some((place) => place.key === one.key && place.state !== 'removed')) { settled(); continue; }
      // The same place, moved: its mark tells.
      const moved = await places.relocate(one.path, one.key);
      if (moved !== undefined) { settled(); found.push({ ...one, moved: moved.id }); continue; }
      // In a project's root only what its rules forbid is asked about; a project grows folders of its own.
      if (one.kind === 'project' && !/^(tmp|temp|pytest|scratch|_prev|_bak|_old|_backup|\.tmp)|(^|[_.-])(tmp|temp|bak|backup|old|prev)([_.-]|\d|$)|副本|备份|copy of/i.test(one.name)) { settled(); continue; }
      const maker = await makerOf(one.key);
      if (maker === undefined && one.kind === 'drive' && !AGENT_MADE.test(one.name) && installed(one.path)) { settled(); continue; }
      // Registered without an owner, so that it can be claimed by its number and is listed for the operator.
      let folder = false;
      try { folder = statSync(one.path).isDirectory(); } catch { continue; }
      const amount = folder ? await measure(one.path, 1500) : undefined;
      let record;
      try { record = await places.register.add({ root: one.path, key: one.key, kind: 'work', purpose: 'found on the rounds, registered by nobody', ...(amount === undefined || amount.cut ? {} : { bytes: amount.bytes, files: amount.files }), data: { found: one.kind, ...(maker === undefined ? {} : { maker: maker.window }) } }); } catch (error) { if (error.code !== 'PLACE_TAKEN') throw error; settled(); continue; }
      settled();
      const where = one.kind === 'drive' ? 'in the root of a drive' : one.kind === 'project' ? 'in a project’s root' : 'in the work area';
      const told = maker !== undefined && await tell(maker, `${one.path} is new ${where} and was not registered (${maker.how}). If it is yours: place claim {"place":"${record.id}"}, and move work like it to a folder from place open; or clean it: place close, plan, clean. Nothing is removed by itself.`, `new-${record.id}`);
      if (!told) { const window = places.policy().tell; if (window !== undefined) await tell({ window }, `${one.path} is new ${where}, and nobody is known to have made it (${record.id}). Whoever it belongs to: place claim {"place":"${record.id}"}.`, `new-${record.id}`); }
      found.push({ ...one, place: record.id, maker: maker?.window });
      say(`[WARN] places: ${one.path} is new ${where}${maker === undefined ? ', made by nobody known' : `, made by ${maker.window}`}`);
    }
    return found;
  }

  /** Folders hooks gave to sub-agents: put into the register under the place they lie in. */
  async function inbox() {
    const box = join(dir, 'inbox');
    for (const name of readdirSync(box)) {
      if (!name.endsWith('.json')) continue;
      const asked = read(join(box, name), undefined);
      const parent = asked?.parent === undefined ? undefined : await places.register.get(asked.parent);
      if (parent !== undefined && parent.state === 'open' && within(asked.key, `${parent.key}/sub`)) {
        await places.register.add({ root: join(parent.root, 'sub', asked.name), key: asked.key, kind: 'work', parent_id: parent.id, project: parent.project, task: asked.name, purpose: asked.purpose, expires_at: parent.expires_at, owner: { session_id: parent.session_id, window_id: parent.window_id, name: parent.owner }, data: { created_here: true, sub_agent: true } }).catch((error) => { if (error.code !== 'PLACE_TAKEN' && error.code !== 'NOT_FOUND') throw error; });
      }
      rmSync(join(box, name), { force: true });
    }
  }

  const finals = () => places.places().filter((place) => place.kind === 'final' && (place.store ?? 'local') === 'local' && place.state !== 'removed');
  /** One finished result a round: what changed without being declared is said to its owner. */
  async function results() {
    const all = finals();
    const place = all[(looked += 1) % all.length];
    const list = read(join(dir, 'sums', `${place.id}.json`), undefined);
    if (!existsSync(place.root)) { if (existsSync(place.root.slice(0, 3))) await tell(ownerOf(place), `finished results are gone: ${place.root} (${place.id}) is not there any more. Nothing here removed it.`, `gone-${place.id}-${place.version}`); return; }
    if (list === undefined) { const files = []; await inventory(place.root, { list: (file) => files.push(file) }); await places.listSums(place.id, place.root, files); return; }
    if (place.revise !== undefined && place.revise > now()) return;
    const files = [];
    await inventory(place.root, { list: (file) => files.push(file) });
    const changed = [];
    for (const file of files) {
      const old = list.files[file.path];
      if (old === undefined) { changed.push(`new: ${file.path}`); continue; }
      if (old[0] === file.bytes && old[1] === file.modified) continue;
      // A new time alone is no change: the content decides.
      if (old[0] !== file.bytes || old[2] === null || await sumOf(file.path === '' ? place.root : join(place.root, file.path)).catch(() => undefined) !== old[2]) changed.push(`changed: ${file.path}`);
    }
    const there = new Set(files.map((file) => file.path));
    for (const path of Object.keys(list.files)) if (!there.has(path)) changed.push(`gone: ${path}`);
    const mark = changed.length === 0 ? undefined : changed.join('|').slice(0, 4000);
    if (mark === place.data.changed_mark) return;
    // Said first, and only then written down as said: what could not be sent is sent in a later round, and nothing twice.
    if (changed.length > 0 && !await tell(ownerOf(place), `finished results changed without being declared: ${place.root} (${place.id}): ${changed.slice(0, 6).join(', ')}${changed.length > 6 ? ` and ${changed.length - 6} more` : ''}. Right: place revise {place, reason}, then {place, done: true}. Not meant: put the files back.`, `changed-${place.id}-${place.version}`) && announce) return;
    await places.register.change(place.id, place.version, changed.length === 0 ? 'as listed again' : 'changed undeclared', { data: { changed: changed.length === 0 ? null : changed.slice(0, 50), changed_mark: mark ?? null } }, { files: changed.length });
    await places.readPlaces();
  }

  /** What has to be said once: a date that came, a folder that went, a program that ended in an open place. */
  async function dates() {
    const list = places.places();
    for (const place of list) {
      if ((place.store ?? 'local') !== 'local' || place.transition) continue;
      if (['open', 'closed', 'kept', 'asking'].includes(place.state) && !existsSync(place.root) && existsSync(`${place.root.slice(0, 2)}\\`) && place.kind !== 'task' && place.kind !== 'final' && now() - Date.parse(place.updated_at) > 10 * 60_000) {
        // Given to a sub-agent that never needed it, or moved by hand: its mark tells where, when it turns up.
        if (now() - Date.parse(place.updated_at) > (place.data.sub_agent ? 24 : 1) * HOUR) await places.register.change(place.id, place.version, 'found gone', { state: 'removed' }, { root: place.root }).catch(() => undefined);
        continue;
      }
      if (place.expires_at !== undefined && Date.parse(place.expires_at) <= now() && ['open', 'closed', 'kept'].includes(place.state) && place.session_id !== undefined && !list.some((each) => each.id === place.parent)) {
        await tell(ownerOf(place), `${place.id} has reached its date: ${place.root}${place.bytes === undefined ? '' : ` (${size(place.bytes)})`}. Over: place close {"place":"${place.id}"}. Still needed: place keep {"place":"${place.id}","days":14,"reason":"…"}.`, `due-${place.id}-${place.expires_at.slice(0, 10)}`);
      }
    }
    const running = await places.running().catch(() => undefined);
    if (running === undefined) return;
    const here = new Map();
    for (const each of running) {
      const key = typeof each.cwd === 'string' ? localKey(each.cwd).key : undefined;
      const place = key === undefined ? undefined : list.filter((one) => one.state === 'open' && !one.transition && one.kind !== 'final' && within(key, one.key)).sort((left, right) => right.key.length - left.key.length)[0];
      if (place !== undefined && each.role !== 'app') here.set(`${each.pid}`, { place: place.id, app: each.app });
    }
    for (const [pid, one] of before) {
      if (here.has(pid) || [...here.values()].some((each) => each.place === one.place)) continue;
      const place = list.find((each) => each.id === one.place && each.state === 'open');
      if (place === undefined) continue;
      const amount = await measure(place.root, 3000);
      await tell(ownerOf(place), `${one.app} ended in ${place.id}: ${place.root} holds ${size(amount.bytes)}${amount.cut ? ' or more' : ''}, ${amount.files} files. When its result is taken over: place close {"place":"${place.id}", "keep":[…]}.`, `ended-${place.id}`);
    }
    before = here;
  }

  /** The size of one place a round, so that the list shows what each holds. */
  const same = new Map();
  function toWeigh() {
    const list = places.places().filter((place) => (place.store ?? 'local') === 'local' && !['removed', 'cleaning'].includes(place.state) && place.kind !== 'task');
    if (list.length === 0) return undefined;
    list.sort((left, right) => String(left.measured_at ?? '').localeCompare(String(right.measured_at ?? '')));
    // One that does not change is measured less and less often: after one hour, two, four, and once a day at last.
    const waits = (each) => Math.min(24 * HOUR, HOUR * 2 ** (same.get(each.id) ?? 0));
    return list.find((each) => each.measured_at === undefined || now() - Date.parse(each.measured_at) >= waits(each)) ?? undefined;
  }
  async function weigh(place) {
    const amount = await measure(place.root, 5000);
    same.set(place.id, !amount.cut && amount.bytes === place.bytes && amount.files === place.files ? Math.min(5, (same.get(place.id) ?? 0) + 1) : 0);
    await places.register.change(place.id, place.version, 'measured', { measured_at: new Date(now()).toISOString(), ...(amount.cut ? { bytes: Math.max(amount.bytes, place.bytes ?? 0), files: Math.max(amount.files, place.files ?? 0) } : amount) }).catch(() => undefined);
  }

  /** Under the operator's line: whoever holds most on that drive is told, once a day. */
  async function room() {
    for (const [drive, least] of Object.entries(places.policy().space)) {
      if (!/^[A-Z]:$/i.test(drive) || !existsSync(`${drive}\\`)) continue;
      const free = places.free(`${drive}\\`);
      if (free === undefined || free >= least) continue;
      const most = places.places().filter((place) => place.key?.startsWith(drive.toLowerCase()) && ['open', 'closed', 'kept'].includes(place.state) && place.session_id !== undefined && place.bytes > GB).sort((left, right) => right.bytes - left.bytes).slice(0, 3);
      const day = new Date(now()).toISOString().slice(0, 10);
      for (const place of most) await tell(ownerOf(place), `${drive} has ${free.toFixed(0)} GB free, the line is ${least} GB. ${place.id} holds ${size(place.bytes)}: ${place.root}. Close and clean what is over. Nothing is removed by itself, and no large folder is opened there meanwhile.`, `room-${drive[0]}-${place.id}-${day}`);
      say(`[WARN] places: ${drive} has ${free.toFixed(0)} GB free, under ${least}`);
    }
  }

  let busy;
  async function round() {
    if (busy !== undefined) return busy;
    busy = (async () => {
      turn += 1;
      const problems = [];
      const beside = (name, kind, work) => {
        void pace.begin(name, kind, () => {
          const done = work().catch((error) => say(`[WARN] places: ${name}: ${error.message}`)).finally(() => aside.delete(done));
          aside.add(done);
          return done;
        });
      };
      // What the round does not wait for: that it failed is said, and is nobody else's trouble.
      const apart = (name, work) => { work?.catch((error) => say(`[WARN] places: ${name}: ${error.message}`)); };
      const step = async (name, work) => { try { return await work(); } catch (error) { problems.push(name); say(`[WARN] places: ${name}: ${error.message}`); return undefined; } };
      await places.readPolicy();
      await places.readPlaces();
      // First of all: the hooks know by it that the service runs.
      await places.writeRules();
      await step('sub-agents', inbox);
      const folders = levels();
      const started = seen === undefined;
      const found = started ? await step('first round', () => first(folders)) : await step('news', () => news(folders));
      if (!started) keepSeen();
      await step('broken off', async () => { for (const each of await places.cleaner.resume()) {
        // One that cannot go on by itself is said once, and looked at again every round.
        const stuck = each.code === 'STRANGE' || each.code === 'NOT_BACK';
        if (stuck && stuckAt.has(each.plan_id)) continue;
        say(`${stuck ? '[WARN]' : '[OK]'} places: a removal that was broken off: ${JSON.stringify(each)}`);
        if (!stuck) continue;
        stuckAt.add(each.plan_id);
        const window = places.policy().tell;
        if (window !== undefined) await tell({ window }, each.holds[0], `stuck-${each.plan_id}`);
      } });
      await step('results', async () => { if (finals().length > 0) beside('results', 'due', results); });
      await step('dates', dates);
      await step('record', async () => trace?.round());
      // What takes its time waits for its turn, and for room on this computer (pace.mjs); the round does not wait for it.
      await step('sizes', async () => {
        const place = toWeigh();
        if (place !== undefined || trace?.toWeigh() !== undefined) beside('sizes', 'upkeep', async () => { if (place !== undefined) await weigh(place); await trace?.weigh(measure); });
      });
      await step('old', async () => old?.round());
      await step('follow', async () => { apart('follow', follow?.round()); });
      await step('survey', async () => { apart('survey', survey?.round()); });
      await step('room', room);
      if (turn % 5 === 1) await step('cloud', async () => cloud()?.round?.({ tell }));
      if (now() - lastSweep > 24 * HOUR) { lastSweep = now(); await step('own waste', sweep); }
      // For a removal it is brought up to date anyway: now and then it is made so that this is short.
      if (places.refsAge() === undefined || places.refsAge() > 12 * HOUR) void places.refreshRefs('upkeep');
      await places.readPlaces();
      await places.writeRules();
      roundAt = new Date(now()).toISOString();
      return { found, problems };
    })().finally(() => { busy = undefined; });
    return busy;
  }
  /** Copies of the database made before a change: what is younger than a month stays, and the newest that is whole. An older one goes only when a whole one came after it. */
  async function oldCopies() {
    const copies = join(dataDir, 'backups');
    if (!existsSync(copies)) return;
    const made = readdirSync(copies).filter((name) => /^acm-before-[\w.-]+\.db$/.test(name)).map((name) => ({ path: join(copies, name), at: statSync(join(copies, name)).mtimeMs })).sort((left, right) => right.at - left.at);
    const old = made.filter(({ at }) => now() - at > 30 * 24 * HOUR);
    if (old.length === 0) return;
    let good;
    for (const each of made) if (good === undefined && await wholeCopy(each.path)) good = each;
    for (const { path, at } of good === undefined ? [] : old.filter((each) => each.at < good.at)) { for (const part of [path, `${path}-wal`, `${path}-shm`]) rmSync(part, { force: true }); say(`[OK] places: ${path}, a copy of AGORA's database older than a month, was removed; a newer one is there`); }
  }
  /** AGORA's own waste. */
  async function sweep() {
    places.cleaner.sweep();
    for (const name of readdirSync(join(dir, 'told'))) { const path = join(dir, 'told', name); if (now() - statSync(path).mtimeMs > 90 * 24 * HOUR) rmSync(path, { force: true }); }
    for (const id of same.keys()) if (!places.places().some((place) => place.id === id && place.state !== 'removed')) same.delete(id);
    const live = new Set(places.places().filter((place) => place.state !== 'removed').map((place) => `${place.id}.json`));
    for (const name of readdirSync(join(dir, 'sums'))) if (!live.has(name)) rmSync(join(dir, 'sums', name), { force: true });
    // Its own logs: what is long goes, with one older file kept beside it. The service writes into its own all the time: that one is begun anew at a start.
    for (const name of ['alerts.log', 'places.jsonl']) { const path = join(dataDir, 'logs', name); try { if (statSync(path).size > 2 * 1024 * 1024) renameSync(path, `${path}.1`); } catch { /* not there, or being written */ } }
    await oldCopies();
  }

  let timer;
  let stopped = false;
  const loop = async () => {
    try { await round(); } catch (error) { if (!stopped) say(`[WARN] places: the round did not finish: ${error.message}`); }
    if (!stopped) { timer = setTimeout(loop, intervalMs); timer.unref?.(); }
  };
  mkdirSync(join(dir, 'told'), { recursive: true });
  // A round may be long (a drive that is counted, a bucket that is listed): a stop does not wait for its end.
  return { round, settled: async () => { await Promise.all(aside); }, start: () => { timer = setTimeout(loop, 1000); timer.unref?.(); }, stop: async () => { stopped = true; clearTimeout(timer); survey?.stop?.(); await Promise.race([busy?.catch(() => undefined), new Promise((done) => { setTimeout(done, 3000).unref?.(); })]); }, tell, seen: () => ({ at: roundAt }) };
}

/** Whether a copy of a database came out whole: it has as many pages as it says of itself, every one of them can be read, and the messages are in it. Read by a program of its own. */
export async function wholeCopy(path) {
  let open;
  try {
    open = openSync(path, 'r');
    const head = Buffer.alloc(100);
    if (readSync(open, head, 0, 100, 0) < 100 || head.toString('latin1', 0, 16) !== 'SQLite format 3\0') return false;
    const page = head.readUInt16BE(16) === 1 ? 65536 : head.readUInt16BE(16);
    const pages = head.readUInt32BE(28);
    if (page < 512 || pages <= 1 || statSync(path).size !== page * pages) return false;
    // A part of it that lies beside it is no part of what is read here.
    if (existsSync(`${path}-wal`) && statSync(`${path}-wal`).size > 0) return false;
  } catch { return false; } finally { if (open !== undefined) closeSync(open); }
  const program = "const { DatabaseSync } = require('node:sqlite'); const url = require('node:url').pathToFileURL(process.argv[1]); url.search = '?immutable=1'; const all = new DatabaseSync(url, { readOnly: true }); process.stdout.write(all.prepare('PRAGMA integrity_check(1)').get().integrity_check + ' ' + (all.prepare('SELECT count(*) AS n FROM messages').get().n >= 0));";
  return new Promise((done) => { execFile(process.execPath, ['--no-warnings', '-e', program, path], { windowsHide: true, timeout: 10 * 60_000 }, (error, out) => done(error === null && out === 'ok true')); });
}
/** The fixed drives of this computer. */
export function fixedDrives() {
  const found = [];
  for (const letter of 'cdefghijklmnopqrstuvwxyz') { try { if (statSync(`${letter}:\\`).isDirectory()) found.push(letter); } catch { /* no such drive */ } }
  return found;
}
/** The worktrees git has on record for a repository, the gone ones included. */
function worktreesOf(repo) {
  if (!existsSync(join(repo, '.git')) || gitFileOf(repo) !== undefined) return [];
  try { return execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => line.slice(9).replaceAll('/', '\\')); } catch { return []; }
}
export { inDriveRoot, nameOf };
