// The register of working places, as sessions, the command line and the console use it (tool
// `place`). The records are the control service's (src/core/places.hpp); what is on the disk is
// looked at and changed here. The parts beside this one:
//
//   place-policy  what is allowed where            place-check  the ten checks before a removal
//   place-rules   what a tool call would do        place-clean  plans, lists, removals
//   place-guard   the hook that refuses            place-patrol the rounds
//   place-cloud   the same for B2, Drive, the supercomputer and runtimes
//
// Nothing here removes what nobody registered, and nothing that exists only once, unless the
// operator said so.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync, promises as fs } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { noPace } from './pace.mjs';
import { evened, FINISHED, names, protectedBy, staysIn } from './place-check.mjs';
import { classesFrom } from './place-classes.mjs';
import { PlaceError, startCleaner, writeWhole } from './place-clean.mjs';
import { cachesIn, inventory, keptOf, kindOf, long, measure, realPlace, removeTree, sumOf } from './place-disk.mjs';
import { committed, git } from './place-git.mjs';
import { diskOf, stillOpen } from './place-guard.mjs';
import { belowOf, inDriveRoot, isDriveRoot, localKey, locationKey, nameOf, parentOf, shown, within } from './place-paths.mjs';
import { compiled, DEFAULT_POLICY, policyOf, SEALED_NAME } from './place-policy.mjs';
import { TEMPORARY, cloudKey, keysIn } from './place-refs.mjs';
import { areaOf, openedAt, placesAt, protectedIn, protectionOf } from './place-rules.mjs';

const DAY = 86_400_000;
const GB = 1024 ** 3;
// How old the list of what scripts and reports read may be when something is to be removed.
const REFS_MS = 15 * 60_000;
// One that is younger is not brought up to date again for the next removal.
const REFS_FRESH_MS = 8 * 60_000;
const MARK = 'PLACE.json';
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const KINDS = ['final', 'support', 'work', 'worktree', 'backup', 'trial', 'cache', 'task', 'env'];
/** What a folder in the cloud can be said to be that was found there. */
const SAID = ['support', 'work', 'trial', 'cache'];
const iso = (at = Date.now()) => new Date(at).toISOString();
const short = (text, most = 200) => String(text ?? '').slice(0, most);
const native = (path) => path.replaceAll('/', '\\');
const bad = (message) => new PlaceError('INVALID_ARGUMENT', message, 400);
const texts = (value) => (value === undefined || value === null ? [] : (Array.isArray(value) ? value : [value]).map(String).filter((each) => each.trim() !== ''));

/** `below` as the folders list it, as {at}; 'link' when there is a link on the way; undefined when nothing of that name is listed: a short or another name of a file is not the one it is compared by. */
async function listedAs(root, below) {
  let at = '';
  for (const part of below.split('/')) {
    // Through a link it would be a file of somewhere else, or one that goes under its own name.
    if (await kindOf(join(root, at)) === 'link') return 'link';
    const names = await fs.readdir(long(at === '' ? root : join(root, at))).catch(() => []);
    const name = names.find((each) => each === part) ?? names.find((each) => each.toLowerCase() === part.toLowerCase());
    if (name === undefined) return undefined;
    at = at === '' ? name : `${at}/${name}`;
  }
  // A link itself can stay; what it leads to in the same folder has to be named there.
  if (await kindOf(join(root, at)) !== 'link') return { at };
  const real = (path) => fs.realpath(path).then((each) => localKey(each).key, () => undefined);
  const [to, from] = [await real(join(root, at)), await real(root)];
  return to === undefined || from === undefined || within(to, from) ? 'link' : { at };
}
const same = (one, other) => one.toLowerCase() === other.toLowerCase();
/** What stays by both lists, each once. */
const both = (one, other) => [...one, ...other.filter((each) => !one.some((had) => same(had, each)))];

/** The lines that put a program to work in a place: to be pasted in front of its start. */
export function envOf(dir, id) {
  const tmp = join(dir, 'tmp');
  const slashed = (path) => path.replaceAll('\\', '/');
  const quoted = (path) => `'${path.replaceAll("'", "''")}'`;
  const single = (path) => `'${slashed(path).replaceAll("'", `'\\''`)}'`;
  const base = `--basetemp=${/\s/.test(tmp) ? `"${slashed(tmp)}/pytest"` : `${slashed(tmp)}/pytest`}`;
  return {
    powershell: `$env:AGORA_PLACE='${id}'; $env:TEMP=$env:TMP=$env:TMPDIR=${quoted(tmp)}; $env:PYTEST_ADDOPTS=${quoted(base)}; $env:PYTHONPYCACHEPREFIX=${quoted(join(tmp, 'pycache'))}; Set-Location -LiteralPath ${quoted(dir)}`,
    bash: `export AGORA_PLACE='${id}' TEMP=${single(tmp)} TMP=${single(tmp)} TMPDIR=${single(tmp)} PYTEST_ADDOPTS=${`'${base}'`} PYTHONPYCACHEPREFIX=${single(join(tmp, 'pycache'))}; cd ${single(dir)}`,
  };
}

/** A record of the control service as the rules and the checks take it. */
export function placeOf(record) {
  const { place_id: id, location_key: key, parent_id: parent, owner_conversation: session, data = {}, ...rest } = record;
  return { ...rest, id, key, parent, session, data, root: record.location, created_here: data.created_here === true, adopted: data.adopted, revise: data.revise_until === undefined ? undefined : Date.parse(data.revise_until) };
}

export function startPlaces({
  dataDir, callCore, coreUrl, adminToken,
  // What the other layers know: jobs(key) -> [names], b2, drive, hpc: see place-cloud.mjs.
  jobs = async () => [], cloud = () => undefined, ledger = async () => undefined,
  env = process.env, home = homedir(), temp = tmpdir(), fetchImpl = fetch, say = () => undefined, now = () => Date.now(),
  processes = listProcesses, schtasks = askTasks, tasks = true, fault, waitMs = 45_000, answerMs = () => 90_000,
  // Who wrote where (place-ledger.mjs), once it runs.
  trace = () => undefined,
  // Old conversations and caches (old.mjs), once it runs.
  old = () => undefined,
  // Changes of the settings by sessions (place-config.mjs) and the programs they started (programs.mjs).
  config = () => undefined, programs = () => undefined,
  // Lists of what may go although the keep list names it (place-release.mjs).
  releases = () => undefined,
  // When AGORA's own heavy work is done (pace.mjs).
  pace = noPace,
  // Writes to a window once about one thing: (owner, text, about).
  tell = async () => false,
}) {
  const dir = join(dataDir, 'places');
  for (const each of ['inbox', 'sums', 'told']) mkdirSync(join(dir, each), { recursive: true });
  let policy = policyOf(null);
  let rules = compiled(policy, { home, temp });
  let known = [];
  // Where there are more places than one answer of the control service holds: nothing is removed there, since somebody's could be missing.
  let cut = new Set();
  let lobby;

  async function admin(path, body, method = 'POST') {
    const ask = () => fetchImpl(`${coreUrl}${path}`, { method, headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken() }, ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }), signal: AbortSignal.timeout(20_000) });
    // A connection that was kept open may be closed just as it is used again: what only reads is asked once more.
    const reads = method === 'GET' || /\/places\/(list|get|relied_on|window)$/.test(path) || (path.endsWith('/places/policy') && body?.policy === undefined);
    const answer = await ask().catch((error) => { if (!reads || error?.cause?.code !== 'ECONNRESET') throw error; return ask(); });
    const envelope = await answer.json();
    if (!envelope.ok) throw new PlaceError(envelope.error?.code ?? 'FAILED', envelope.error?.message ?? 'the control service refused', answer.status, envelope.error?.details ?? {});
    return envelope.result;
  }
  // Counted with each change to the register: what was read before says nothing after.
  let edition = 0;
  const core = async (what, args) => {
    const reads = ['list', 'get', 'relied_on', 'window'].includes(what) || (what === 'policy' && args?.policy === undefined);
    const said = await admin(`/api/v1/places/${what}`, args).finally(() => { if (!reads) edition += 1; });
    // Written first and looked at then, as the removal does it the other way round: one of the two sees the other. Whoever asked takes the word back.
    if (what === 'vouch' && args.state === 'planned' && cloud?.()?.leaves?.(args.by_key)) throw new PlaceError('COPY_GOES', `the copy at ${args.by_key} is being removed itself just now`, 409);
    return said;
  };
  // What the applications have running: several parts ask for it, each round. One answer does for all of them.
  let runs;
  function running(maxAgeMs = 20_000) {
    if (runs === undefined || now() - runs.at > maxAgeMs) {
      const mine = { at: now(), list: admin('/api/v1/running', undefined, 'GET').then((found) => found.processes ?? []) };
      runs = mine;
      mine.list.catch(() => { if (runs === mine) runs = undefined; });
    }
    return runs.list;
  }
  const gone = (error) => { if (error.code === 'NOT_FOUND') return undefined; throw error; };

  const readClasses = classesFrom(say);
  let policyRead = false;
  async function readPolicy() {
    policy = policyOf((await core('policy', {})).policy);
    policyRead = true;
    const classes = readClasses(policy.cloud_classes);
    rules = { ...compiled(policy, { home, temp }), quiet_hours: policy.quiet_hours, ...(classes === undefined ? {} : { classes }) };
    rules.opened = stillOpen(rules.opened);
    return policy;
  }
  async function readPlaces() {
    const all = [];
    const more = new Set();
    for (const store of ['local', 'b2', 'drive', 'hpc', 'colab', 'thunder']) { const found = await core('list', { store, limit: 20_000 }); all.push(...found.places); if (found.more === true) more.add(store); }
    known = all.map(placeOf);
    cut = more;
    return known;
  }

  /** A name as long as a record takes it: 96 bytes. */
  const fitting = (name) => { let cut = String(name); while (Buffer.byteLength(cut) > 96) cut = [...cut].slice(0, -1).join(''); return cut; };
  const register = {
    get: async (id) => { const found = await core('get', { place_id: id }).catch(gone); return found ? placeOf(found) : undefined; },
    find: async (key) => { const found = await core('get', { location_key: key }); return found && found.state !== 'removed' ? placeOf(found) : undefined; },
    add: async ({ root, key, ...fields }) => placeOf(await core('add', { location: root, location_key: key, ...fields })),
    // What nobody asked for it did itself: without a name the record would say that the operator had.
    change: async (id, version, action, set, detail = {}) => placeOf(await core('change', { place_id: id, expected_version: version, action, set, detail, by: fitting(detail.by ?? 'agora') })),
    vouch: (entry) => core('vouch', entry),
  };

  /** What the operator set to stay at the console, in a folder or around it. */
  const marked = (key) => old()?.marked?.(key) ?? [];
  /** Whether what protects there is a line of the keep list that was taken over, and nothing the operator or AGORA set. */
  const listed = (key) => (policy.imported ?? []).some((each) => locationKey(each.path, { home }).key === key);

  // -- who asks ---------------------------------------------------------------
  /** Whether the caller answers for a record: it made it, or one above it. */
  function answersIn(who, list) {
    const byId = new Map(list.map((each) => [each.id, each]));
    return (place) => {
      for (let current = place, level = 0; current !== undefined && level < 32; current = byId.get(current.parent), level += 1) {
        if (current.session_id === who.session_id && (current.window_id === undefined || current.window_id === who.window_id)) return true;
      }
      return false;
    };
  }

  // -- what the checks ask ----------------------------------------------------
  const refsFile = join(dir, 'refs.json');
  let reading;
  let again;
  // When the list there is began to be made, and of which projects: what was written since may be missing in it.
  let refsAt;
  let refsOf;
  const refsProgram = fileURLToPath(new URL('./place-refs.mjs', import.meta.url));
  const dated = () => {
    refsAt = refsOf = undefined;
    try {
      const head = Buffer.alloc(200);
      const file = openSync(refsFile, 'r');
      try { readSync(file, head, 0, 200, 0); } finally { closeSync(file); }
      const [, at, scope] = /^\{"at":"([^"]+)","scope":"([^"]+)"/.exec(head.toString('utf8')) ?? [];
      if (Number.isFinite(Date.parse(at))) { refsAt = Date.parse(at); refsOf = scope; }
    } catch { /* none yet */ }
  };
  dated();
  const PROGRAM = /\.(py|pyw|ps1|psm1|sh|bash|r|m|jl|ipynb|js|mjs)$/;
  const TABLE_OR_TEXT = /\.(csv|tsv|json|md|txt)$/;
  // Names of folders whose scripts are no finished work: notes, logs, what was set aside.
  const ASIDE_IN_PROJECT = /\/(_[^/]*|[^/]*(log|archive|superseded|backup|scratch|old|coordination|redteam)[^/]*)\//;
  // What is temporary is so in finished work too, unless that very thing is what was named.
  const properly = (file, key) => !TEMPORARY.test(file.slice(key.replace(/\/[^/]*[*?].*$/, '').length));
  const LEVELS = ['all', 'final', 'keep'];
  const finished = (file) => {
    const guard = protectionOf(file, rules);
    if (guard !== undefined && LEVELS.includes(guard.level) && properly(file, guard.key)) return true;
    if (placesAt(file, known).some((place) => ['final', 'support'].includes(place.kind) && properly(file, place.key))) return true;
    const at = PROGRAM.test(file) ? rules.projects.find((each) => within(file, each.key)) : undefined;
    return at !== undefined && !ASIDE_IN_PROJECT.test(file.slice(at.key.length)) && properly(file, at.key);
  };
  const NOTES_IN_PROJECT = /\/(_[^/]*|[^/]*coordination[^/]*)\//;
  /**
   * Which files are notes beside a list about other folders: the tables and texts of the very folder of notes the
   * list lies in, written there to sort them. They say what those folders are, and are no use of them. Not a program
   * or the settings of one, and nothing in a folder registered by itself. Undefined for a list that lies in no such folder.
   */
  const notesAround = (file) => {
    const innermost = (path) => placesAt(path, known).find((each) => each.state !== 'removed');
    const place = innermost(file);
    const at = rules.projects.find((each) => within(file, each.key));
    if (place === undefined || place.kind === 'final' || at === undefined || !NOTES_IN_PROJECT.test(`${place.key.slice(at.key.length)}/`)) return undefined;
    return (path) => within(path, place.key) && TABLE_OR_TEXT.test(path) && innermost(path)?.id === place.id;
  };
  /** What the list is to be made of, with a number of its own: one that was made of something else does not count. */
  const refsWanted = () => {
    const keys = [...rules.protected.filter((each) => LEVELS.includes(each.level)), ...known.filter((each) => ['final', 'support'].includes(each.kind) && each.state !== 'removed')].map((each) => each.key.replace(/\/[^/]*[*?].*$/, ''));
    const wanted = {
      roots: [...new Set([...policy.projects.map((each) => each.path), ...policy.read_too])], skip: ['c:/windows', 'c:/program files', 'c:/program files (x86)', 'e:/condaenv'],
      own: rules.projects.map((each) => each.key), within: [...new Set(keys.filter((key) => TEMPORARY.test(key)))].sort(), tasks,
    };
    return { scope: createHash('sha1').update(JSON.stringify(wanted)).digest('hex'), ...wanted };
  };
  const refsGood = (at, scope) => at !== undefined && now() - at <= REFS_MS && scope === refsWanted().scope;
  /** `kind`: somebody waits for it, or nobody does and it is done while there is room. */
  function refreshRefs(kind = 'asked') {
    // One that began a while ago may have missed what was written since: then once more after it.
    if (reading !== undefined) { pace.raise('names', kind); return reading.then(() => (again ??= refreshRefs(kind).finally(() => { again = undefined; }))); }
    const made = () => new Promise((done) => {
      writeWhole(join(dir, 'refs-config.json'), JSON.stringify({ at: iso(now()), ...refsWanted() }));
      const child = spawn(process.execPath, ['--max-old-space-size=2048', refsProgram, '--config', join(dir, 'refs-config.json'), '--out', refsFile], { stdio: 'ignore', windowsHide: true });
      // At the priority of everything else: below it, it would get no time at all on a busy day. One that is stopped goes on from there the next time.
      const limit = setTimeout(() => child.kill(), 30 * 60_000);
      child.on('error', () => undefined);
      child.on('close', () => { clearTimeout(limit); dated(); done(); });
    });
    reading = pace.run('names', kind, made).catch(() => undefined).finally(() => { reading = undefined; });
    return reading;
  }
  /**
   * What the list says of a key, asked of a program of its own: it is too long to be held here.
   * The program stays for a minute after the last question, and goes when there is a newer list.
   */
  let asker;
  function startAsker() {
    const child = spawn(process.execPath, ['--max-old-space-size=1536', refsProgram, '--ask', '--out', refsFile], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const mine = { child, at: refsAt, waiting: new Map(), next: 1, idle: undefined };
    const over = () => { if (asker === mine) asker = undefined; clearTimeout(mine.idle); for (const done of mine.waiting.values()) done(undefined); mine.waiting.clear(); };
    child.on('error', over);
    child.on('close', over);
    child.stdin.on('error', () => undefined);
    createInterface({ input: child.stdout }).on('line', (line) => { try { const { id, ...found } = JSON.parse(line); mine.waiting.get(id)?.(found); } catch { /* its question runs out of time */ } });
    return mine;
  }
  const askRefs = (key, under) => new Promise((done) => {
    if (asker !== undefined && asker.at !== refsAt) { asker.child.stdin.end(); asker = undefined; }
    const mine = asker ??= startAsker();
    clearTimeout(mine.idle);
    const id = mine.next++;
    const limit = setTimeout(() => mine.child.kill(), 90_000);
    for (const each of [mine.child, mine.child.stdout]) each.ref();
    mine.waiting.set(id, (found) => {
      clearTimeout(limit);
      mine.waiting.delete(id);
      done(found);
      if (mine.waiting.size > 0) return;
      // Nothing of it keeps this program from ending.
      for (const each of [mine.child, mine.child.stdout]) each.unref();
      mine.idle = setTimeout(() => mine.child.stdin.end(), 60_000);
      mine.idle.unref();
    });
    mine.child.stdin.write(`${JSON.stringify(under === undefined ? { id, key } : { id, under })}\n`);
  });
  /** One of the files that could not be read, when it may be finished work: it may name anything. */
  const missed = (unread) => (unread ?? []).find((path) => (path.endsWith('/') ? finished(`${path}x.py`) || known.some((each) => ['final', 'support'].includes(each.kind) && each.state !== 'removed' && within(each.key, path.slice(0, -1))) || rules.protected.some((each) => LEVELS.includes(each.level) && within(each.key, path.slice(0, -1))) : finished(path)));
  /** What finished work names below some folders: {names: [[key, file]]}, or {pending} while that is not known. A key that ends in "/*" may mean anything below. `since`: what was written up to then has been read. `beside`: says of a file that it does not count. */
  async function namesUnder(roots, kind = 'asked', since = 0, beside) {
    if (!refsGood(refsAt, refsOf) || refsAt < since) { if (reading === undefined) void refreshRefs(kind); else pace.raise('names', kind); return { pending: 'the list of names is being made, some minutes the first time' }; }
    const found = await askRefs(undefined, roots);
    if (found === undefined || !refsGood(Date.parse(found.at), found.scope) || Date.parse(found.at) < since) return { pending: 'the list of names is being renewed' };
    const missing = missed(found.unread);
    if (missing !== undefined) return { pending: `${shown(missing)} could not be read` };
    // Each file is judged once, however many names it has. A name in more files than were listed counts as named.
    const judged = new Map();
    const counts = (at) => { if (!judged.has(at)) judged.set(at, finished(found.files[at]) && beside?.(found.files[at]) !== true); return judged.get(at); };
    return { names: found.names.map(([key, files, more]) => [key, found.files[files.find(counts) ?? (more === true ? files[0] : -1)]]).filter(([, file]) => file !== undefined) };
  }
  let waited;
  async function references(key) {
    // The list is brought up to date first: what did not change is not read again.
    if (!refsGood(refsAt, refsOf) || now() - refsAt > REFS_FRESH_MS) {
      if (reading === undefined) void refreshRefs(); else pace.raise('names', 'asked');
      const mine = reading;
      // Once for each renewal: the next of many folders does not wait for it again.
      if (waited !== mine) { await Promise.race([mine, new Promise((done) => { setTimeout(done, refsGood(refsAt, refsOf) ? 20_000 : 50_000).unref?.(); })]); waited = mine; }
    }
    // In the cloud: by its path below the top, as scripts and reports write it.
    const here = /^[a-z]:\//.test(key);
    const asked = here ? key : cloudKey(key);
    if (asked === undefined) return { hard: [], soft: ['(a name outside the standard is not looked up)'] };
    const unknown = (pending) => ({ hard: [], soft: [], pending });
    for (let tries = 0; tries < 2; tries += 1) {
      if (!refsGood(refsAt, refsOf)) return unknown('some minutes, the first time');
      const found = await askRefs(asked);
      if (found === undefined || (here && found.tasks === null)) return unknown('it could not be read just now');
      // An answer counts by the list it was read from, not by the one there was when it was asked.
      if (!refsGood(Date.parse(found.at), found.scope)) continue;
      const missing = missed(found.unread);
      if (missing !== undefined) return unknown(`${shown(missing)} could not be read`);
      // The rule that names a file by a place of its own, and the register's, are no reading.
      const hard = new Set(); const soft = new Set();
      // Of a folder the user let go by name, notes and tables that name it are told and do not hold it; nor does what was let go as well.
      const free = openedAt(key, rules) !== undefined;
      const holds = (file) => finished(file) && !(free && (TABLE_OR_TEXT.test(file) || openedAt(file, rules) !== undefined));
      for (const file of found.files) (holds(file) ? hard : soft).add(file);
      if (here) for (const name of found.tasks) hard.add(`scheduled task ${name}`);
      return { hard: [...hard], soft: [...soft] };
    }
    return unknown('it is being renewed');
  }
  let processesAt = 0;
  let processList;
  const freshProcesses = async () => {
    if (processList === undefined || Date.now() - processesAt > 3000) { processesAt = Date.now(); processList = processes(); }
    return processList;
  };
  const facts = async (who) => {
    const list = await readPlaces();
    return {
      policy: rules, places: list, cut: cut.has('local'), caller: who === 'operator' ? 'operator' : who.name, letGo: (key) => who !== 'operator' && openedAt(key, rules)?.by === (who.window ?? who.label), answers: who === 'operator' ? () => true : answersIn(who, list), marked,
      processes: freshProcesses, jobs, references, now: now(),
      relied: async (key) => (await core('relied_on', { key })).for,
      cloud: async (root, from, to, files) => (cloud()?.same === undefined ? { same: new Map(), key: to, fault: 'copies in the cloud cannot be read just now' } : cloud().same(root, from, to, files)),
    };
  };
  const cleaner = startCleaner({ dir, register, facts, guarded: (key, place) => protectedBy(key, place, rules, marked), big: () => policy.big, ledger, say, now, fault });

  // -- the disk ---------------------------------------------------------------
  const free = (path) => { try { const seen = statfsSync(path); return (seen.bavail * seen.bsize) / GB; } catch { return undefined; } };
  const line = (path) => policy.space[`${path.slice(0, 1).toUpperCase()}:`] ?? 0;
  const mark = (place) => { try { writeFileSync(join(place.root, MARK), `${JSON.stringify({ place: place.id, owner: place.owner, purpose: place.purpose, expires: place.expires_at, made_by: 'AGORA (acm), tool place' }, null, 1)}\n`, { flag: 'wx' }); } catch { /* a folder that takes no file is registered all the same */ } };
  const expiry = (kind, days) => {
    const count = days === undefined ? policy.days[kind] : Number(days);
    if (days !== undefined && (!Number.isFinite(count) || count <= 0 || count > 365)) throw bad('days is a number up to 365');
    return count === undefined ? undefined : iso(now() + count * DAY);
  };
  const projectOf = (given, paper) => {
    const name = String(given ?? '').trim();
    if (!SLUG.test(name)) throw bad('project is the short name of the project (letters, digits, . _ -), for example proj_a');
    return policy.projects.find((each) => each.name.toLowerCase() === name.toLowerCase())?.name ?? (paper === undefined ? name : name);
  };
  const lean = (place, extra = {}) => ({ place: place.id, kind: place.kind, state: place.state, path: place.store === undefined || place.store === 'local' ? place.root : place.location, ...(place.project === undefined ? {} : { project: place.project }), ...(place.purpose === undefined ? {} : { purpose: place.purpose }), ...(place.expires_at === undefined ? {} : { until: place.expires_at.slice(0, 10) }), ...extra });

  async function getPlace(id, { mine, who } = {}) {
    if (!/^plc_\w+$/.test(String(id ?? ''))) {
      const at = locationKey(String(id ?? ''), { home });
      const found = at.key === undefined ? undefined : await register.find(at.key);
      if (found === undefined) throw new PlaceError('NOT_FOUND', `${short(id, 120) || 'place'} is no registered place: give its number (plc_…) or its path`, 404);
      id = found.id;
    }
    const place = await register.get(id);
    if (place === undefined) throw new PlaceError('NOT_FOUND', `no place ${id} is registered`, 404);
    if (mine && who !== 'operator' && !answersIn(who, await readPlaces())(place)) throw new PlaceError('NOT_YOURS', `${id} is ${place.owner ?? 'nobody'}’s: ask that window, or the operator`, 403, { owner: place.owner });
    return place;
  }
  /** Session calls go through the control service as the session, so that it decides whose record it is. */
  const asSession = (who) => ({
    add: async ({ root, key, ...fields }) => placeOf(await who.call('add', { location: root, location_key: key, ...fields })),
    change: async (place, action, set, detail = {}) => placeOf(await who.call('change', { place_id: place.id, expected_version: place.version, action, set, detail })),
  });

  // -- operations -------------------------------------------------------------
  async function open(args, who) {
    await readPolicy();
    const kind = args.kind ?? 'work';
    if (!KINDS.includes(kind)) throw bad(`kind is one of ${KINDS.join(', ')}`);
    const project = projectOf(args.project, args.paper);
    const common = { kind, project, paper: args.paper, purpose: args.purpose === undefined ? undefined : short(args.purpose, 300), expires_at: expiry(kind, args.days), supersedes: args.supersedes };
    if (args.location !== undefined) return adopt(args, who, common);
    if (!['work', 'trial', 'cache', 'worktree'].includes(kind)) throw bad(`a place of kind ${kind} is something that exists: give its location`);
    const task = String(args.task ?? '').trim();
    if (!SLUG.test(task)) throw bad('task is a short English name for the folder (letters, digits, . _ -, at most 40)');
    const wanted = args.drive === undefined ? policy.work_roots : policy.work_roots.filter((root) => root[0].toLowerCase() === String(args.drive)[0].toLowerCase());
    if (wanted.length === 0) throw bad(`work goes to ${policy.work_roots.join(' or ')}`);
    const need = Number(args.gb ?? 0);
    const roomy = wanted.filter((root) => existsSync(`${root.slice(0, 2)}\\`) && (free(`${root.slice(0, 2)}\\`) ?? 0) - need > line(root));
    // Under the line a small folder is still given, a large one is not.
    if (roomy.length === 0 && need >= 1) throw new PlaceError('NO_SPACE', `less than ${wanted.map((root) => `${line(root)} GB would stay free on ${root.slice(0, 2)}`).join(', ')}: close and clean what is over first (place list {mine: true})`, 507);
    const root = (roomy[0] ?? wanted.find((each) => existsSync(`${each.slice(0, 2)}\\`)));
    if (root === undefined) throw new PlaceError('NO_SPACE', `none of ${wanted.join(', ')} is there`, 507);
    const at = join(native(root), project, task);
    const { key } = localKey(at);
    const held = await register.find(key);
    if (held !== undefined) {
      if (held.state === 'open' && answersIn(who, await readPlaces())(held)) return opened(held, 'it was open already');
      throw new PlaceError('PLACE_TAKEN', `${at} is ${held.owner ?? 'nobody'}’s (${held.id}, ${held.state}): take another task name`, 409, { place: held.id });
    }
    if (existsSync(at) && readdirSync(at).length > 0) throw new PlaceError('EXISTS', `${at} is there and nobody registered it: take another task name, or place open {location} if it is yours`, 409);
    // The record first: of two that want the same folder one gets it, and it makes the folder.
    const place = await asSession(who).add({ root: at, key, ...common, parent_id: args.parent, task: args.card ?? task, data: { created_here: true, ...(args.repo === undefined ? {} : { repo: String(args.repo) }) } });
    try {
      for (const each of ['code', 'tmp', 'out']) if (!(each === 'code' && args.repo !== undefined)) mkdirSync(join(at, each), { recursive: true });
      if (args.repo !== undefined) await checkoutInto(args, join(at, 'code'));
    } catch (error) {
      await removeTree(at).catch(() => undefined);
      await asSession(who).change(place, 'not made', { state: 'removed' }, { why: short(error.message, 200) });
      throw error;
    }
    mark(place);
    void writeRules().catch(() => undefined);
    return opened(place);
  }
  const opened = (place, note) => ({ ...lean(place), ...envOf(place.root, place.id), folders: 'code, tmp (goes when you close), out', ...(note === undefined ? {} : { note }) });

  async function checkoutInto(args, at) {
    const repo = native(String(args.repo));
    if (!existsSync(repo)) throw bad(`repo ${repo} is not there`);
    const more = args.branch === undefined ? ['--detach', at, ...(args.ref === undefined ? [] : [String(args.ref)])] : ['-b', String(args.branch), at, ...(args.ref === undefined ? [] : [String(args.ref)])];
    const known1 = args.branch !== undefined && (await git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${args.branch}`])).code === 0;
    const done = await git(repo, ['worktree', 'add', ...(known1 ? [at, String(args.branch)] : more)], { timeout: 10 * 60_000 });
    if (done.code !== 0) throw new PlaceError('GIT_REFUSED', `git made no worktree: ${short(done.err, 240)}`);
  }

  /** Registers what is there already: finished results, an environment, a worktree, a folder in the cloud. */
  async function adopt(args, who, common, { lenient = false } = {}) {
    const location = String(args.location);
    if (common.kind === 'task' && !/[/:]|^\\\\/.test(location)) return registerTask(location, who, common);
    const at = locationKey(location, { home });
    if (at.key === undefined) throw bad(`${short(location, 120)} is no full path`);
    const mine = answersIn(who, await readPlaces());
    const above = placesAt(at.key, known)[0];
    if (above !== undefined && above.key === at.key) {
      if (mine(above)) return { ...lean(above), note: 'registered already' };
      throw new PlaceError('PLACE_TAKEN', `it is ${above.owner ?? 'nobody'}’s (${above.id})${above.owner === undefined ? ': place claim takes it over' : ''}`, 409, { place: above.id });
    }
    if (above !== undefined && !mine(above) && !above.transition) throw new PlaceError('NOT_YOURS', `it lies in ${above.id}, which is ${above.owner ?? 'nobody'}’s`, 403);
    const within_ = known.filter((each) => each.key !== at.key && within(each.key, at.key) && !mine(each));
    if (within_.length > 0 && !['final', 'support'].includes(common.kind)) throw new PlaceError('NOT_YOURS', `it holds places of others: ${within_.slice(0, 3).map((each) => each.id).join(', ')}`, 403);
    let extra = {};
    if (at.store === 'local') {
      if (isDriveRoot(at.key) || rules.work_roots.includes(at.key) || rules.projects.some((each) => each.key === at.key)) throw bad('a drive, a work area or a whole project is no place');
      const there = await kindOf(location);
      if (there === undefined) throw new PlaceError('NOT_FOUND', `${location} is not there: leave location out to have a folder made`, 404);
      if (there === 'link') throw bad('that is a link: register the folder it points at');
      // Registering it would open it for writing: that is asked for, like any other change of the settings.
      if (who !== 'operator' && !['final', 'support'].includes(common.kind) && areaOf(at.key, rules)?.mode === 'read') throw new PlaceError('READ_ONLY', `${location} lies in a folder the operator opened for reading only: work goes elsewhere (place open without location), or ask for it with place {op:"config", args:{set:{areas:…}, reason}}`, 403);
      if (common.kind === 'final') extra = await finalFacts(native(location), lenient);
      else if (['work', 'trial', 'cache', 'worktree'].includes(common.kind) && protectionOf(at.key, rules) !== undefined && protectionOf(at.key, rules).level !== 'tree') throw new PlaceError('PROTECTED', 'it is protected: nobody works there', 403);
      const size = await measure(location, 3000);
      if (size.cut !== true) { extra.bytes = size.bytes; extra.files = size.files; extra.measured_at = iso(now()); }
    }
    const made = at.store === 'local' && madeBy(at.key, who);
    const place = await asSession(who).add({ root: at.store === 'local' ? native(location) : location, key: at.key, store: at.store, ...common, parent_id: args.parent ?? (above !== undefined && mine(above) && ['open', 'kept'].includes(above.state) ? above.id : undefined), task: args.card ?? args.task, backup_of: args.backup_of, bytes: extra.bytes, files: extra.files, measured_at: extra.measured_at, data: { adopted: made ? 'made' : true, ...(extra.sums === undefined ? {} : { sums: extra.sums }) } });
    if (extra.keep !== undefined) { extra.keep(place.id); await asSession(who).change(place, 'listed', { data: { sums: true } }).catch(() => undefined); }
    if (at.store === 'local' && !['final', 'support', 'env', 'task'].includes(common.kind) && statSync(place.root).isDirectory() && !existsSync(join(place.root, MARK))) mark(place);
    void writeRules().catch(() => undefined);
    return lean(place, { ...(made || ['final', 'support', 'env'].includes(common.kind) ? {} : { note: 'it was there before it was registered, so the operator confirms its removal' }), ...(common.kind === 'final' ? { note: 'read-only from now on: place revise before you write a new version into it' } : {}) });
  }
  /** A scheduled task. Registered before it is made, it is this window's, and goes when the window closes it; one that is there already is somebody's, and is only written down. */
  async function registerTask(name, who, common) {
    const plain = name.replace(/^\\+/, '');
    if (plain.length > 200 || !/^(?:[\p{L}\p{N} ._()-]*[\p{L}\p{N}][\p{L}\p{N} ._()-]*)(?:\\[\p{L}\p{N} ._()-]*[\p{L}\p{N}][\p{L}\p{N} ._()-]*){0,6}$/u.test(plain)) throw bad('the name of a scheduled task has letters, digits, spaces and . _ ( ) - in it, and no pattern');
    const location = `C:\\Windows\\System32\\Tasks\\${plain}`;
    const there = (await schtasks(['/query', '/tn', `\\${plain}`])).ok;
    return lean(await asSession(who).add({ root: location, key: localKey(location).key, ...common, data: { ...(there ? { adopted: true } : { created_here: true }), scheduled: plain } }), { note: there ? 'it was there before it was registered: AGORA does not take it out; whoever made it does, or the operator' : 'make it now under this name; close it when the work is over: the scheduled task is taken out then' });
  }
  /** Whether the hooks saw this window make a folder: then it is its own, registered late. */
  function madeBy(key, who) {
    try {
      const lines = readFileSync(join(dataDir, 'logs', 'places.jsonl'), 'utf8').trimEnd().split('\n').slice(-5000);
      return lines.some((text) => { if (!text.includes('"made"') && !text.includes('"area"') && !text.includes('"root"')) return false; const entry = JSON.parse(text); return entry.key === key && entry.act !== 'deny' && entry.session !== undefined && entry.session === who.conversation; });
    } catch { return false; }
  }

  /** What is asked of finished results: no script in them may still read a working folder (C7); and a list of their check values. */
  async function finalFacts(root, lenient) {
    const strays = [];
    const files = [];
    const seen = await inventory(root, { list: (file) => files.push(file) });
    const scratch = (key) => [...rules.work_roots, ...rules.temp].some((each) => within(key, each)) || /^[a-z]:\/[^/]*(tmp|temp|scratch)[^/]*(\/|$)/.test(key) || /\/appdata\/local\/temp(\/|$)/.test(key);
    for (const file of files) {
      if (!/\.(py|pyw|ps1|psm1|sh|bash|bat|cmd|r|m|jl|ipynb|js|mjs|ya?ml|toml)$/i.test(file.path) || file.bytes > 4 * 1024 ** 2) continue;
      const keys = keysIn(readFileSync(long(file.path === '' ? root : join(root, file.path)), 'utf8'), scratch);
      if (keys.length > 0) strays.push(`${file.path || root}: ${shown(keys[0])}${keys.length > 1 ? ` and ${keys.length - 1} more` : ''}`);
    }
    if (strays.length > 0 && !lenient) throw new PlaceError('READS_SCRATCH', `${strays.length} script(s) in it still read working or temporary folders: move those files in and point the scripts at them first`, 409, { scripts: strays.slice(0, 20) });
    return { bytes: seen.bytes + seen.hard.bytes, files: seen.files, measured_at: iso(now()), keep: (id) => { listSums(id, root, files).catch((error) => say(`[WARN] places: the check values of ${id} were not written: ${error.message}`)); } };
  }
  const summing = new Map();
  /** The check value of every file of finished results, read in the background. */
  async function listSums(id, root, files) {
    if (summing.has(id)) return summing.get(id);
    const work = (async () => {
      const sums = {};
      for (const file of files) { try { sums[file.path] = [file.bytes, file.modified, await sumOf(file.path === '' ? root : join(root, file.path))]; } catch { sums[file.path] = [file.bytes, file.modified, null]; } }
      writeWhole(join(dir, 'sums', `${id}.json`), JSON.stringify({ at: iso(now()), root, files: sums }));
    })().finally(() => summing.delete(id));
    summing.set(id, work);
    return work;
  }

  async function child(args, who) {
    await readPolicy();
    const parent = await getPlace(args.place);
    if (parent.state !== 'open' || parent.store !== 'local') throw new PlaceError('NOT_OPEN', `${parent.id} is ${parent.state}: open a place first`);
    // A worker asks as a session of its own, with the number it was given. In what is finished nobody works.
    if (!['work', 'trial', 'worktree'].includes(parent.kind)) throw new PlaceError('NOT_FOR_WORK', `${parent.id} is of kind ${parent.kind}: open a place for the work first`);
    const name = args.name === undefined ? `s${Math.random().toString(16).slice(2, 8)}` : String(args.name).trim();
    if (!SLUG.test(name)) throw bad('name is a short English name for the folder');
    const at = join(parent.root, 'sub', name);
    const { key } = localKey(at);
    const held = await register.find(key);
    if (held !== undefined && held.state === 'open' && held.parent === parent.id && answersIn(who, await readPlaces())(held)) return opened(held, 'it was open already');
    if (held !== undefined) throw new PlaceError('PLACE_TAKEN', `${at} is ${held.owner ?? 'nobody'}’s (${held.id}, ${held.state}): take another name`, 409, { place: held.id });
    await onlyNew(at, parent.root);
    const place = await asSession(who).add({ root: at, key, kind: parent.kind === 'trial' ? 'trial' : 'work', project: parent.project, paper: parent.paper, task: args.card ?? name, purpose: short(args.purpose ?? '', 300) || undefined, parent_id: parent.id, expires_at: args.days === undefined ? parent.expires_at : expiry('work', args.days), data: { created_here: true } });
    for (const each of ['code', 'tmp', 'out']) mkdirSync(join(at, each), { recursive: true });
    mark(place);
    void writeRules().catch(() => undefined);
    return opened(place);
  }
  /** A folder AGORA is about to make: nothing may be there yet, and no link may lead somewhere else. */
  async function onlyNew(at, below) {
    for (let up = at; up.length > below.length; up = join(up, '..')) if (await kindOf(up) === 'link') throw new PlaceError('BEHIND_LINK', `${up} is a link: nothing is made behind it`);
    const there = await kindOf(at);
    if (there === 'file' || (there === 'dir' && readdirSync(at).length > 0)) throw new PlaceError('EXISTS', `${at} is there already and is not registered: take another name`, 409);
  }

  const rebuilds = (value) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]).map((each) => (typeof each === 'string' ? { path: '', by: each } : { path: String(each.path ?? ''), by: String(each.by ?? '') }));
  /**
   * What an owner says of files in a folder that is to go: what stays, where the same lies, what
   * makes it again. A file is named below its folder ("out/x") or in full; the answer has it below.
   * One that is in none of the folders is refused before anything is touched: a name that was
   * passed over would mean that what was to stay goes.
   */
  async function saidOf(args, targets) {
    const given = { keep: texts(args.keep), copies: pairs(args.copies), rebuild: rebuilds(args.rebuild) };
    const own = targets.map(() => ({ keep: [], copies: [], rebuild: [] }));
    for (const [list, name, back] of [['keep', (each) => each, (_, path) => path], ['copies', (each) => each.from, (each, from) => ({ ...each, from })], ['rebuild', (each) => each.path, (each, path) => ({ ...each, path })]]) {
      for (const each of given[list]) {
        const path = name(each);
        let met = false;
        for (const [at, target] of targets.entries()) {
          let below = belowOf(path, target);
          if (below === undefined) continue;
          if (below === '' && list === 'keep') throw bad(`keep names the whole folder ${target.root}: to let all of it stay, use keep {place, days, reason}`);
          // In the cloud it is looked up with the plan.
          if (below !== '' && (target.store ?? 'local') === 'local') {
            const found = await listedAs(target.root, below);
            if (found === undefined) continue;
            if (found === 'link') throw bad(`${list}: ${short(path, 160)} is a link or goes through one: name the file where it lies. Nothing was changed`);
            below = found.at;
          }
          met = true;
          own[at][list].push(back(each, below));
        }
        if (!met) throw bad(`${list}: ${short(path, 160)} is not in ${targets.length === 1 ? targets[0].root : 'any of these folders'}: nothing was changed`);
      }
    }
    return own;
  }
  /** The folders of `args`, for a plan: registered ones, or a path nobody registered. */
  async function targetsOf(args, who) {
    const ids = [...texts(args.place), ...texts(args.places)];
    const targets = [];
    for (const id of ids) {
      const place = await getPlace(id);
      targets.push({ root: place.root, key: place.key, store: place.store, place });
    }
    for (const path of [...texts(args.path), ...texts(args.paths)]) {
      if (/[*?%$]/.test(path)) throw bad('a path with a pattern or a variable in it is no folder: name each one');
      const at = locationKey(path, { home });
      if (at.key === undefined) throw bad(`${short(path, 120)} is no full path`);
      targets.push({ root: at.store === 'local' ? native(path) : path, key: at.key, store: at.store, place: await register.find(at.key) });
    }
    if (targets.length === 0) throw bad('say which: place (plc_…), places, or path');
    if (targets.length > 200) throw bad('at most 200 at once');
    const said = await saidOf(args, targets);
    const list = await readPlaces();
    return targets.map((target, at) => {
      // Named by its path, a registered folder keeps what its owner said of it.
      const data = target.place?.data ?? {};
      // What was said to stay before stays, here and in the places of its sub-agents: only a close that says otherwise undoes it.
      return { ...target, keep: both(said[at].keep, staysIn(target.key, list, data.keep).filter((each) => each !== '')), copies: [...said[at].copies, ...(data.copies ?? [])], rebuild: [...said[at].rebuild, ...(data.rebuild ?? [])] };
    });
  }
  const pairs = (value) => (Array.isArray(value) ? value : value === undefined ? [] : [value]).map((each) => (typeof each === 'string' ? { from: '', to: each } : { from: String(each.from ?? ''), to: String(each.to ?? '') })).filter((each) => each.to !== '');

  async function plan(args, who) {
    await readPolicy();
    const targets = await targetsOf(args, who);
    const far = targets.filter((each) => each.store !== undefined && each.store !== 'local');
    if (far.length > 0) {
      if (far.length < targets.length) throw bad('plan folders here and in the cloud apart');
      if (cloud() === undefined) throw new PlaceError('CLOUD_OFF', 'the cloud is not served here just now', 503);
      return cloud().plan(targets, who);
    }
    const doc = await cleaner.plan(targets, who === 'operator' ? 'operator' : { ...who, name: who.window ?? who.label });
    return cleaner.brief(doc);
  }

  /** `asked`: who is named for it, when a session does what the operator left to it. */
  async function clean(args, who, asked, still, once = false) {
    await readPolicy();
    const id = args.plan;
    const over = once ? endOf(id) : undefined;
    if (over !== undefined) return over;
    if (cloud()?.holds?.(id)) {
      const gone = await cloud().clean(id, who, asked, still);
      const held = cloud().doc(id);
      for (const target of held.targets) if (who !== 'operator' && target.result?.code === 'OPERATOR_DECIDES') await askOperator({ ...target, root: target.key }, held, who);
      return gone;
    }
    const done = await cleaner.clean(id, who === 'operator' ? 'operator' : { ...who, name: who.window ?? who.label }, asked, still);
    const doc = cleaner.load(id);
    // What only the operator may let go is put before them, once.
    for (const target of doc.targets) if (who !== 'operator' && target.result?.code === 'OPERATOR_DECIDES') await askOperator(target, doc, who);
    void writeRules().catch(() => undefined);
    return done;
  }
  async function askOperator(target, doc, who) {
    const ask = { plan_id: doc.plan_id, by: who.window ?? who.label, at: iso(now()), why: target.checks.filter((check) => !check.ok).map((check) => check.note).slice(0, 6), ...(doc.page === undefined ? {} : { page: doc.page }) };
    const place = target.place_id === undefined ? await register.find(target.key) : await register.get(target.place_id);
    if (place === undefined) await register.add({ root: target.root, key: target.key, ...(/^[a-z]:\//.test(target.key) ? {} : { store: target.key.split(':')[0] }), state: 'asking', transition: true, purpose: 'nobody registered it', bytes: target.size.bytes, files: target.size.files, data: { ask } });
    // One somebody works in is closed by them first; one from before, or nobody's, has nobody to close it.
    else if (!['removed', 'cleaning'].includes(place.state) && !(place.state === 'open' && place.session_id !== undefined)) await register.change(place.id, place.version, 'asked the operator', { state: 'asking', bytes: target.size.bytes, files: target.size.files, data: { ask } }, { by: ask.by });
  }

  async function close(args, who) {
    await readPolicy();
    let place = await getPlace(args.place, { mine: true, who });
    if (place.state === 'removed') return lean(place);
    const change = asSession(who).change;
    const going = (await readPlaces()).find((each) => each.state === 'cleaning' && (within(each.key, place.key) || within(place.key, each.key)));
    if (going !== undefined) throw new PlaceError('BEING_REMOVED', `${going.id} (${going.location ?? going.root}) is being removed just now: nothing was changed, ask again in a minute`, 409);
    // What it leaves out is as it was said before; an empty list takes it back.
    const [said] = await saidOf(args, [place]);
    const set = {};
    for (const each of ['keep', 'copies', 'rebuild']) {
      if (args[each] === undefined) continue;
      const taken = Array.isArray(args[each]) && args[each].length === 0;
      if (!taken && said[each].length === 0) throw bad(`${each} names nothing; an empty list takes back what was said before`);
      // What stays adds up: to name one more takes nothing back.
      const list = each === 'keep' && !taken ? both(said.keep, place.data.keep ?? []) : said[each];
      set[each] = list.length > 0 ? list : null;
    }
    // Folders its own sub-agents got end with it.
    // What is finished in it does not: it has to be moved out, or stays.
    const below = (await readPlaces()).filter((each) => each.key !== place.key && within(each.key, place.key) && each.state === 'open' && !FINISHED.includes(each.kind) && !['env', 'task'].includes(each.kind) && answersIn(who, known)(each));
    for (const each of below) await change(each, 'closed with the one above', { state: 'closed', closed_at: iso(now()) });
    place = await change(place, 'closed', { state: 'closed', closed_at: iso(now()), data: { ...set, ask: null } }, { ...(args.evidence === undefined ? {} : { evidence: texts(args.evidence).slice(0, 10) }), ...(args.note === undefined ? {} : { note: short(args.note, 300) }) });
    if (place.kind === 'task') return dropTask(place);
    if (place.kind === 'final' || place.kind === 'support') { await change(place, 'stays', { state: 'kept' }); return lean(place, { state: 'kept', note: 'finished work stays' }); }
    if (place.store !== 'local') return { ...lean(place), ...(cloud() === undefined ? {} : await plan({ place: place.id }, who)) };
    const staying = staysIn(place.key, await readPlaces(), place.data.keep);
    if (!staying.includes('')) await dropCaches(place, staying);
    const looked = await plan({ place: place.id }, who);
    // What can be made again goes now; the rest is its owner's word, with the plan in hand.
    if (looked.targets[0].decides.startsWith('nobody: it goes')) return clean({ plan: looked.plan_id }, who);
    return looked;
  }
  /** Caches and the test folder go as soon as the work is over, whatever becomes of the rest. */
  async function dropCaches(place, keep) {
    if (!place.created_here || localKey((await realPlace(place.root)) ?? '').key !== place.key || await kindOf(place.root) !== 'dir') return;
    if ((await freshProcesses()).some((each) => each.unknown === true || names(each.text, place.key)) || (await jobs(place.key)).length > 0) return;
    const stays = keptOf(keep);
    for (const part of [...(await cachesIn(place.root)), 'tmp/pytest', 'tmp/pycache']) {
      const low = part.toLowerCase();
      const key = `${place.key}/${low}`;
      const meets = (other) => within(key, other) || within(other, key);
      if (stays.some((each) => within(low, each) || within(each, low))) continue;
      // The same questions as before any removal: protected, somebody's, relied on, behind a link.
      if (protectedIn(key, rules).length > 0 || !['tree', undefined].includes(protectionOf(key, rules)?.level)) continue;
      if (known.some((each) => each.key !== place.key && within(each.key, place.key) && meets(each.key) && (each.state !== 'closed' || FINISHED.includes(each.kind)))) continue;
      if ((await core('relied_on', { key })).for.length > 0) continue;
      const root = join(place.root, part);
      if (localKey((await realPlace(root)) ?? '').key !== key || await kindOf(root) !== 'dir') continue;
      await removeTree(root).catch(() => undefined);
    }
  }
  async function dropTask(place) {
    const now_ = await register.get(place.id);
    if (!place.created_here || typeof place.data.scheduled !== 'string') {
      await register.change(place.id, now_.version, 'stays', { state: 'kept' }, { by: place.owner });
      return lean(place, { state: 'kept', note: 'it was there before it was registered: the scheduled task stays' });
    }
    const name = `\\${place.data.scheduled}`;
    const done = await schtasks(['/delete', '/tn', name, '/f']);
    if (!done.ok && (await schtasks(['/query', '/tn', name])).ok) throw new PlaceError('TASK_STAYS', `the scheduled task could not be taken out: ${short(done.text, 200)}`);
    await register.change(place.id, now_.version, 'removed', { state: 'removed' }, { by: place.owner });
    return lean(now_, { state: 'removed' });
  }

  async function supersede(args, who) {
    await readPolicy();
    const evidence = texts(args.evidence);
    // A new version that only exists is no reason: it has to have been accepted, and something says so.
    if (evidence.length === 0) throw bad('evidence says that the new version was accepted: the path of a test report, a list of check values or a receipt');
    for (const each of evidence) {
      const at = locationKey(each, { home });
      if (at.store === 'local' && (!existsSync(each) || statSync(each).size === 0)) throw new PlaceError('NO_EVIDENCE', `${short(each, 160)} is not there, or is empty`, 409);
      if (at.key === undefined) throw bad(`${short(each, 120)} is no path`);
    }
    const next = await getPlace(args.new, { mine: true, who });
    await holdsSomething(next);
    // A report from before the new version was begun says nothing about it.
    if (next.created_here && !evidence.some((each) => locationKey(each, { home }).store !== 'local' || statSync(each).mtimeMs >= Date.parse(next.created_at) - 1000)) throw new PlaceError('NO_EVIDENCE', `what is given as evidence is older than ${next.id}: it cannot say that the new version was accepted`, 409);
    const olds = texts(args.old);
    if (olds.length === 0) throw bad('old says what the new one takes the place of (plc_…)');
    const done = [];
    const said = await saidOf(args, await Promise.all(olds.map((id) => getPlace(id, { mine: true, who }))));
    for (const [at, id] of olds.entries()) {
      const old = await getPlace(id, { mine: true, who });
      if (old.id === next.id) throw bad('a place cannot take its own place');
      if (within(next.key, old.key)) throw new PlaceError('INSIDE', `${next.id} lies in ${old.id}: move it out first`);
      for (const each of evidence) if (within(locationKey(each, { home }).key, old.key)) throw new PlaceError('INSIDE', `the evidence ${short(each, 120)} lies in what is to go: move it out first`);
      const fresh = await asSession(who).change(old, 'superseded', { state: FINISHED.includes(old.kind) ? 'kept' : 'closed', closed_at: iso(now()), superseded_by: next.id, data: { keep: both(said[at].keep, old.data.keep ?? []).length > 0 ? both(said[at].keep, old.data.keep ?? []) : null, copies: said[at].copies.length > 0 ? said[at].copies : null, evidence: evidence.slice(0, 10) } }, { evidence: evidence.slice(0, 10) });
      if (FINISHED.includes(fresh.kind)) { done.push({ place: fresh.id, state: 'kept', note: 'finished results: the operator decides about the old ones (place plan, then clean)' }); continue; }
      // Its owner has just said that it may go: the checks are made, and it goes if they pass.
      const looked = await plan({ place: fresh.id }, who);
      const decides = looked.targets[0].decides;
      done.push(decides.startsWith('nobody: it goes') || decides.startsWith('you:') ? (await clean({ plan: looked.plan_id }, who)).targets[0] : { ...looked.targets[0], plan_id: looked.plan_id });
    }
    await asSession(who).change(await register.get(next.id), 'took the place of', { supersedes: olds[0] }, { old: olds, evidence: evidence.slice(0, 10) }).catch(() => undefined);
    return { new: next.id, old: done };
  }

  /** What takes another's place has to be there, with something in it that is not scratch. */
  async function holdsSomething(place) {
    if (['removed', 'cleaning', 'asking'].includes(place.state)) throw new PlaceError('NOT_THERE', `${place.id} is ${place.state}: it takes nothing's place`, 409);
    if (place.store !== undefined && place.store !== 'local') {
      const there = await cloud()?.read?.({ key: place.key });
      if (there?.files?.some((each) => each.bytes > 0 && !/(^|\/)(\.agora|run(-\d+)?\.log$)/.test(each.path)) !== true) throw new PlaceError('NOT_THERE', `${place.location} holds nothing, or could not be read: the old one stays`, 409);
      return;
    }
    let real = false;
    try { await inventory(place.root, { list: (file) => { if (file.bytes > 0 && !/^(tmp|temp|cache)\/|(^|\/)(place\.json|__pycache__\/.*)$/i.test(file.path)) real = true; } }); } catch { /* not read, not there */ }
    if (!real) throw new PlaceError('NOT_THERE', `${place.root} holds no result yet (tmp does not count): the old one stays`, 409);
  }

  async function keep(args, who) {
    await readPolicy();
    const reason = short(args.reason ?? '', 300).trim();
    if (reason === '') throw bad('reason says why it stays');
    const place = await getPlace(args.place, { mine: true, who });
    // The date is when it is asked about again, not when it goes: what is the only copy of something may have ten years.
    const until = iso(now() + Math.min(3650, Math.max(1, Number(args.days ?? 30))) * DAY);
    const set = { state: place.state === 'open' ? 'open' : 'kept', expires_at: until, data: { kept: reason, ask: null } };
    const kept = who === 'operator' ? await register.change(place.id, place.version, 'kept', set, { reason, by: 'operator' }) : await asSession(who).change(place, 'kept', set, { reason });
    rmSync(join(dir, 'told', place.id), { force: true });
    return lean(kept);
  }

  async function claim(args, who) {
    await readPolicy();
    if (args.place !== undefined) {
      if (args.kind !== undefined && !SAID.includes(args.kind)) throw bad(`kind is one of ${SAID.join(', ')}`);
      // Read before anything is written: a claim that is refused changes nothing.
      const given = args.kind === undefined ? {} : { kind: args.kind, expires_at: expiry(args.kind, args.days) ?? null, ...(args.project === undefined ? {} : { project: projectOf(args.project) }), ...(args.purpose === undefined ? {} : { purpose: short(args.purpose, 300) }) };
      let place = placeOf(await who.call('claim', { place_id: String(args.place) }));
      let note = place.transition ? 'it is from before the register: the operator confirms its removal' : undefined;
      if (args.kind !== undefined && place.data.found === 'upload' && place.data.said === undefined) {
        // It was found by its growth, and what it is was a guess: whoever claims it says so, once. "Finished work stays" was said of the guess.
        const again = place.state === 'kept' && place.data.kept === undefined ? { state: 'open', closed_at: null } : {};
        place = await asSession(who).change(place, 'said what it is', {
          ...given, ...again, data: { said: args.kind, adopted: true },
        }, { was: place.kind });
        note = 'it was there before it was registered, so the operator confirms the removal of the whole';
      } else if (args.kind !== undefined && args.kind !== place.kind) note = `it stays ${place.kind}, as it was registered`;
      void writeRules().catch(() => undefined);
      return lean(place, note === undefined ? {} : { note });
    }
    const path = String(args.path ?? '');
    const at = localKey(path);
    if (at.key === undefined) throw bad('claim takes place (plc_…) or the path of a folder');
    // A folder that was moved carries its mark: it is the same place, in another spot.
    const moved = await relocate(native(path), at.key);
    if (moved !== undefined) return lean(moved, { note: 'the same place, moved: its date stays as it was' });
    return adopt({ ...args, location: path, project: args.project }, who, { kind: args.kind ?? 'work', project: projectOf(args.project), purpose: args.purpose, expires_at: expiry(args.kind ?? 'work', args.days) });
  }
  /** A registered folder found somewhere else: the record moves with it, and its date does not. */
  async function relocate(root, key) {
    let id;
    try { id = JSON.parse(readFileSync(join(root, MARK), 'utf8')).place; } catch { return undefined; }
    if (!/^plc_\w+$/.test(id ?? '')) return undefined;
    const place = await register.get(id);
    if (place === undefined || place.key === key || place.state === 'removed' || place.store !== 'local') return undefined;
    // Both there: this one is a copy, and no record of its own.
    if (existsSync(place.root)) return undefined;
    return register.change(place.id, place.version, 'moved', { location: root, location_key: key, data: { moved_from: [...(place.data.moved_from ?? []), place.root].slice(-10) } }, { from: place.root, to: root });
  }

  /** The finished place a path lies in; what was finished before the register is registered now, by the window that says it makes the next version. */
  async function finishedAt(path, args, who) {
    const at = localKey(native(path));
    if (at.key === undefined) throw bad('place is the number of a finished place, or path its folder');
    const held = placesAt(at.key, await readPlaces()).find((each) => each.kind === 'final');
    if (held !== undefined) return held.id;
    const made = await adopt({ ...args, location: native(path) }, who, { kind: 'final', project: args.project === undefined ? rules.projects.find((each) => within(at.key, each.key))?.name : projectOf(args.project), purpose: short(args.reason ?? '', 300) }, { lenient: true });
    return made.place;
  }

  async function revise(args, who) {
    const given = String(args.place ?? args.path ?? '');
    if (!/^plc_/.test(given) && short(args.reason ?? '', 300).trim() === '' && args.done !== true) throw bad('reason says what the new version is');
    const place = await getPlace(/^plc_/.test(given) ? given : await finishedAt(given, args, who), { mine: true, who });
    if (place.kind !== 'final') throw bad(`${place.id} is no finished result: it can be written without this`);
    if (args.done === true) {
      const files = [];
      const seen = await inventory(place.root, { list: (file) => files.push(file) });
      await listSums(place.id, place.root, files);
      return lean(await asSession(who).change(place, 'new version in place', { bytes: seen.bytes + seen.hard.bytes, files: seen.files, measured_at: iso(now()), data: { revise_until: null, changed: null } }, { ...(args.reason === undefined ? {} : { note: short(args.reason, 200) }) }), { note: 'read-only again' });
    }
    const reason = short(args.reason ?? '', 300).trim();
    if (reason === '') throw bad('reason says what the new version is');
    const until = iso(now() + Math.min(72, Math.max(0.5, Number(args.hours ?? 4))) * 3_600_000);
    const revised = await asSession(who).change(place, 'a new version is being made', { data: { revise_until: until } }, { reason });
    await writeRules();
    return lean(revised, { writable_until: until, next: 'place revise {place, done: true} when it is in place' });
  }

  /** Whose a folder is and who writes in it; without a path, where the caller itself wrote, and what it left behind. */
  async function where(args, who) {
    const record = trace();
    if (record === undefined) throw new PlaceError('UNAVAILABLE', 'the record of who wrote where is not running', 503);
    await readPolicy();
    const all = (await readPlaces()).filter((place) => place.state !== 'removed');
    await record.take();
    const hours = Math.min(24 * 90, Math.max(1, Number(args.hours) || (args.path === undefined && args.project === undefined ? 48 : 24 * 7)));
    const short_ = (at) => `${at.slice(0, 16)}Z`;
    const did = (each) => Object.fromEntries(['writes', 'makes', 'removes', 'moves', 'runs'].filter((name) => each[name] > 0).map((name) => [name, each[name]]));
    if (args.path === undefined && args.project === undefined) {
      const mine = who === 'operator' ? () => false : answersIn(who, all);
      const own = record.gathered(hours, (row) => who !== 'operator' && (row.session === who.conversation && who.conversation !== undefined || (row.window_id !== undefined && who.window_id !== undefined ? row.window_id === who.window_id : row.window !== undefined && row.window === who.window))).flatMap((one) => one.folders);
      const left = record.todo().filter((each) => each.place !== null ? mine(all.find((place) => place.id === each.place) ?? {}) : each.window_id !== undefined && who.window_id !== undefined ? each.window_id === who.window_id : each.who !== null && each.who === who.window);
      return {
        yours: all.filter((place) => mine(place) && !place.transition).slice(0, 20).map((place) => lean(place)),
        wrote: own.slice(0, 20).map((each) => ({ path: each.path, is: each.is, ...(each.place === null ? {} : { place: each.place }), ...(each.owner === undefined ? {} : { owner: each.owner }), ...did(each), last: short_(each.last) })), ...(own.length > 20 ? { more: own.length - 20 } : {}), hours,
        ...(left.length === 0 ? {} : { to_tidy: left.slice(0, 10).map((each) => ({ path: each.path, ...(each.place === null ? {} : { place: each.place }), why: each.why, since: each.last.slice(0, 10) })) }),
      };
    }
    const project = args.project === undefined ? undefined : policy.projects.find((each) => each.name.toLowerCase() === String(args.project).toLowerCase());
    if (args.path === undefined && project === undefined) throw bad(`project is one of ${policy.projects.map((each) => each.name).join(', ')}`);
    const at = locationKey(native(String(args.path ?? project.path)), { home });
    if (at.key === undefined) throw bad('path is a folder written in full');
    const [place] = placesAt(at.key, all);
    const guard = protectionOf(at.key, rules);
    const now_ = (await record.running()).filter((each) => within(each.key, at.key) || within(at.key, each.key) && each.key.split('/').length > 2);
    const writers = record.writers(at.key, hours);
    return {
      path: record.named(at.key), ...(place === undefined ? { registered: false } : { ...lean(place), owner: place.owner ?? null }), ...(guard === undefined ? {} : { protected: guard.note ?? guard.level }), ...(areaOf(at.key, rules)?.mode === 'read' ? { only_read: true } : {}),
      writers: writers.slice(0, 10).map((each) => ({ who: each.window ?? each.id, client: each.client, ...did(each), ...(each.subs > 0 ? { sub_agents: each.subs } : {}), ...(each.above ? { in_the_folder_above: true } : {}), last: short_(each.last) })), ...(writers.length > 10 ? { more: writers.length - 10 } : {}), hours,
      ...(now_.length === 0 ? {} : { running: now_.slice(0, 10).map((each) => ({ app: each.app, pid: each.pid, window: each.window, path: each.path })) }),
    };
  }

  async function list(args, who) {
    if (args.todo === true) {
      const all = trace()?.todo() ?? [];
      const asked = all.filter((each) => (args.project === undefined || each.project?.toLowerCase() === String(args.project).toLowerCase()) && (args.why === undefined || each.why === args.why));
      const most = Math.min(200, Number(args.limit) || 40);
      const counts = {};
      for (const each of asked) counts[each.why] = (counts[each.why] ?? 0) + 1;
      return { to_tidy: asked.slice(0, most).map(({ path, place, why, who: owner, last, gb, files }) => ({ path, ...(place === null ? {} : { place }), why, owner, last: last.slice(0, 10), ...(gb === null ? {} : { gb, files }) })), counts, ...(asked.length > most ? { more: asked.length - most } : {}) };
    }
    const wanted = { limit: Math.min(200, Number(args.limit) || 40) };
    for (const name of ['project', 'kind', 'state', 'store']) if (args[name] !== undefined) wanted[name] = String(args[name]);
    for (const name of ['due', 'ownerless']) if (args[name] === true) wanted[name] = true;
    if (args.under !== undefined) wanted.under = locationKey(String(args.under), { home }).key;
    if (args.place !== undefined) { const place = placeOf(await core('get', { place_id: String(args.place), log: true })); return { ...lean(place), owner: place.owner, made: place.created_at, files: place.files, gb: place.bytes === undefined ? undefined : Math.round((place.bytes / GB) * 100) / 100, ...(place.superseded_by === undefined ? {} : { superseded_by: place.superseded_by }), log: place.log?.slice(0, 20) }; }
    // One's own unless something else is asked for.
    const own = args.mine === true || (args.mine === undefined && Object.keys(wanted).length === 1);
    const found = who === 'operator' ? await core('list', wanted) : await who.call('list', { ...wanted, mine: own });
    return { places: found.places.map(placeOf).map((place) => lean(place, { ...(own ? {} : { owner: place.owner ?? null }), ...(place.bytes === undefined ? {} : { gb: Math.round((place.bytes / GB) * 100) / 100, files: place.files }), ...(place.transition ? { from_before: true } : {}) })), ...(found.more ? { more: true } : {}) };
  }

  // -- backups ----------------------------------------------------------------
  async function backup(args, who) {
    await readPolicy();
    const path = native(String(args.path ?? ''));
    const at = localKey(path);
    if (at.key === undefined || isDriveRoot(at.key)) throw bad('path is the file or folder to keep a copy of');
    if (!existsSync(path)) throw new PlaceError('NOT_FOUND', `${path} is not there`, 404);
    const guard = protectionOf(at.key, rules);
    if (guard?.level === 'all' && !at.key.includes(SEALED_NAME)) throw new PlaceError('PROTECTED', 'keys and sign-ins are not copied anywhere', 403);
    const holder = args.local === true ? await editedIn(args, who) : undefined;
    // Committed as it is: the commit is the backup.
    const held = await committed(path);
    if (held !== undefined) return { in_git: held.commit, repo: held.repo, path: held.path, note: 'committed as it is: no copy is made, use the commit' };
    const files = [];
    const seen = await inventory(path, { list: (file) => files.push(file) });
    const bytes = seen.bytes + seen.hard.bytes;
    if (seen.files === 0 || bytes === 0) throw new PlaceError('EMPTY', 'there is nothing in it to keep: the last backup stays', 409);
    const earlier = (await core('list', { kind: 'backup', limit: 2000 })).places.map(placeOf).filter((each) => each.backup_of === at.key && ['open', 'kept', 'closed'].includes(each.state));
    const last = earlier.sort((left, right) => right.created_at.localeCompare(left.created_at))[0];
    if (last?.data.source_bytes > 0 && bytes < last.data.source_bytes / 2 && args.accept_smaller === undefined) throw new PlaceError('SMALLER', `it holds ${(bytes / 1024 ** 2).toFixed(1)} MB, the last backup ${(last.data.source_bytes / 1024 ** 2).toFixed(1)} MB: the last one stays. If that is right, say why in accept_smaller`, 409, { last: last.id });
    const project = args.project === undefined ? rules.projects.find((each) => within(at.key, each.key))?.name ?? placesAt(at.key, await readPlaces()).find((each) => each.project !== undefined)?.project ?? 'other' : projectOf(args.project);
    // A large one is looked at first: what goes there stays for long, and takes its time.
    if (args.local !== true && args.yes !== true && (bytes >= policy.big.bytes || seen.files >= policy.big.files)) {
      const packed = files.filter((file) => /\.(zip|7z|rar|tar|tgz|gz|bz2|xz|zst)$/i.test(file.path || path));
      const largest = [...files].sort((left, right) => right.bytes - left.bytes).slice(0, 5).map((file) => ({ file: file.path || nameOf(at.key), mb: Math.round(file.bytes / 1024 ** 2) }));
      return {
        state: 'not sent yet', path, files: files.length, mb: Math.round(bytes / 1024 ** 2), to: `B2 90_ARCHIVE/backup/${project}`, largest,
        ...(last === undefined ? {} : { replaces: { place: last.id, from: last.created_at.slice(0, 10), mb: last.data.source_bytes === undefined ? undefined : Math.round(last.data.source_bytes / 1024 ** 2) } }),
        ...(packed.length === 0 ? {} : { packed: packed.length, packed_note: 'archives are not looked into: make sure that no key or sign-in is in them' }),
        note: 'look at it, then the same call with yes: true',
      };
    }
    const facts_ = { source: path, files, bytes, seen, project, name: nameOf(at.key), sourceKey: at.key };
    const work = (async () => {
    const made = args.local === true ? await backupHere(facts_, holder, args, who) : await backupAway(facts_, args, who);
    // Written and read back: only now the earlier ones go.
    const cleaned = [];
    for (const old of earlier) {
      if (old.id === made.place.id) continue;
      if (who !== 'operator' && !answersIn(who, await readPlaces())(old)) { cleaned.push({ place: old.id, state: 'stays', holds: [`it is ${old.owner}’s`] }); continue; }
      // Said to stay: a newer one is no reason for it to go.
      if (old.state === 'kept' || old.data.kept !== undefined) { cleaned.push({ place: old.id, state: 'stays', holds: [`it was kept on purpose: ${short(old.data.kept ?? '', 120)}`] }); continue; }
      // Said to stay: a newer one is no reason for it to go.
      if (old.state === 'kept' || old.data.kept !== undefined) { cleaned.push({ place: old.id, state: 'stays', holds: [`it was kept on purpose: ${short(old.data.kept ?? '', 120)}`] }); continue; }
      const over = await register.change(old.id, old.version, 'superseded', { state: 'closed', closed_at: iso(now()), superseded_by: made.place.id }, { by: who.window ?? who.label });
      cleaned.push(await dropBackup(over, who));
    }
    return { ...lean(made.place), files: seen.files, mb: Math.round((bytes / 1024 ** 2) * 10) / 10, checked: made.checked, ...(cleaned.length > 0 ? { earlier: cleaned } : {}) };
    })();
    // A large one is not waited for: whoever asked is told when it has been read back, or why not.
    const answered = await Promise.race([work, new Promise((done) => { setTimeout(() => done(undefined), waitMs).unref?.(); })]);
    if (answered !== undefined) return answered;
    const owner = who === 'operator' ? undefined : { session_id: who.session_id, window: who.window };
    const about = `backup-${Date.now()}`;
    void work.then((done) => tell(owner, `backup of ${path}: ${done.path} (${done.place}), ${done.checked}.${done.earlier === undefined ? '' : ` Earlier: ${done.earlier.map((each) => `${each.place} ${each.state}`).join(', ')}.`}`, about), (error) => tell(owner, `backup of ${path} FAILED: ${short(error.message, 300)}`, about)).catch(() => undefined);
    return { state: 'under way', path, files: seen.files, mb: Math.round(bytes / 1024 ** 2), note: 'AGORA writes to you when it was read back. The earlier one stays until then.' };
  }
  async function dropBackup(old, who) {
    try {
      const looked = await plan({ place: old.id }, who);
      const done = looked.targets[0].decides.startsWith('the operator') || looked.targets[0].decides.startsWith('nothing') ? looked : await clean({ plan: looked.plan_id }, who);
      const one = done.targets[0];
      return { place: old.id, state: one.result?.state ?? 'stays', ...(one.holds === undefined || one.result?.state === 'removed' ? {} : { holds: one.holds }) };
    } catch (error) { return { place: old.id, state: 'stays', holds: [short(error.message, 200)] }; }
  }
  async function editedIn(args, who) {
    const holder = args.place === undefined ? undefined : await getPlace(args.place, { mine: true, who });
    if (holder === undefined || holder.state !== 'open' || holder.store !== 'local') throw bad('local keeps a copy in an open place of yours for the time of an edit: give place. Otherwise backups go to the cloud');
    return holder;
  }
  /** Beside the work, for the time of an edit: goes when the place is closed. */
  async function backupHere(what, holder, args, who) {
    const to = join(holder.root, 'tmp', 'backup', `${iso(now()).replace(/[-:]|\..*$/g, '')}_${Math.random().toString(16).slice(2, 6)}_${what.name}`);
    mkdirSync(join(to, '..'), { recursive: true });
    if (existsSync(to)) throw new PlaceError('EXISTS', `${to} is there already`);
    try { cpSync(what.source, to, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false, verbatimSymlinks: true }); } catch (error) { await removeTree(to).catch(() => undefined); throw new PlaceError('NOT_COPIED', `${short(error.message, 200)}: the earlier copy stays`); }
    let wrong = 0;
    for (const file of what.files) if (await sumOf(file.path === '' ? what.source : join(what.source, file.path)) !== await sumOf(file.path === '' ? to : join(to, file.path)).catch(() => '')) wrong += 1;
    if (wrong > 0) { await removeTree(to); throw new PlaceError('NOT_THE_SAME', `${wrong} file(s) came out different: the copy was taken away, the earlier one stays`); }
    const place = await asSession(who).add({ root: to, key: localKey(to).key, kind: 'backup', project: what.project, purpose: short(args.purpose ?? `before an edit: ${what.source}`, 300), parent_id: holder.id, backup_of: what.sourceKey, expires_at: holder.expires_at, bytes: what.bytes, files: what.files.length, measured_at: iso(now()), data: { created_here: true, source: what.source, source_bytes: what.bytes, rebuild: [{ path: '', by: what.source }] } });
    return { place, checked: `${what.files.length} file(s) read back, sha256` };
  }
  async function backupAway(what, args, who) {
    if (cloud()?.keep === undefined) throw new PlaceError('CLOUD_OFF', 'B2 is not set up or not reachable: nothing was written, the earlier backup stays', 503);
    const kept = await cloud().keep(what, args);
    const place = await asSession(who).add({ root: kept.location, key: kept.location, store: 'b2', kind: 'backup', project: what.project, purpose: short(args.purpose ?? `backup of ${what.source}`, 300), backup_of: what.sourceKey, expires_at: expiry('backup', args.days), bytes: what.bytes, files: what.files.length, measured_at: iso(now()), data: { created_here: true, source: what.source, source_bytes: what.bytes, checked: kept.checked } });
    return { place, checked: kept.checked };
  }

  // -- the local copy for the hooks -------------------------------------------
  /** What the hooks read: the rules and the register, short. */
  async function writeRules(off) {
    const list = known.length > 0 ? known : await readPlaces();
    writeWhole(join(dir, 'rules.json'), JSON.stringify({
      at: Date.now(), policy: rules, ...(off === undefined ? {} : { off }),
      places: list.filter((each) => each.store === 'local' || each.store === undefined || (['final', 'support'].includes(each.kind) && each.state !== 'removed')).map((each) => ({
        id: each.id, key: each.key, path: each.root, kind: each.kind, state: each.state, parent: each.parent, session: each.session, owner: each.owner, touched: each.updated_at,
        ...(each.transition ? { transition: true } : {}), ...(each.revise === undefined ? {} : { revise: each.revise }), ...(each.bytes === undefined ? {} : { bytes: each.bytes, files: each.files }),
        // Asked about once at the end of a turn: one's own, made here, still open, with something in it.
        ...(each.state === 'open' && !each.transition && each.parent === undefined && ['work', 'trial', 'worktree'].includes(each.kind) && now() - Date.parse(each.created_at) > 6 * 3_600_000 ? { ask: true } : {}),
      })),
    }));
  }

  /** Old conversations, caches and folders that are over: what there is, and their removal where the operator lets sessions decide. */
  async function oldOnes(args, who) {
    const layer = old();
    if (layer === undefined) throw new PlaceError('UNAVAILABLE', 'this is not running here', 503);
    await readPolicy(); await readPlaces();
    const ids = args.ids === undefined ? [] : Array.isArray(args.ids) ? args.ids.slice(0, 500) : [args.ids];
    if (args.clean === true) return layer.clear({ groups: args.group === undefined ? [] : [String(args.group)], ids, why: args.why }, who === 'operator' ? 'operator' : who);
    if (args.group === undefined) return layer.brief();
    const found = layer.items(String(args.group), { limit: Math.min(100, Number(args.limit) || 30) });
    return { ...found, items: found.items.map(({ id, title, cwd, last, gb, files }) => ({ id, ...(title === undefined ? {} : { title }), ...(cwd === undefined ? {} : { in: cwd }), last: last.slice(0, 10), gb, files })) };
  }

  const layer = (what, name) => { const found = what(); if (found === undefined) throw new PlaceError('UNAVAILABLE', `${name} is not running here`, 503); return found; };
  const configure = (args, who) => {
    // A list of what may go although the keep list names it, and its own way back.
    if (args.release !== undefined) return layer(releases, 'this').submit(args, who);
    if (/^rel_/.test(args.withdraw ?? '')) return layer(releases, 'this').withdraw(args.withdraw, who);
    return layer(config, 'this').use(args, who);
  };
  const programsOf = (args, who) => layer(programs, 'the watch over programs').use(args, who, who === 'operator' || config()?.isScheduler(who) === true);

  // A large folder takes its time, and whoever hears nothing for minutes takes it for a failure and orders it again.
  const cleans = new Map();
  /** How a plan went, when it was carried out. */
  function endOf(id) {
    const { doc, brief } = cloud()?.holds?.(id) ? { doc: cloud().doc(id), brief: cloud().brief } : { doc: cleaner.load(id), brief: cleaner.brief };
    return doc.targets.every((target) => target.result !== undefined) ? { ...brief(doc), note: 'this is how it ended, and nothing was begun for this call: to try again make a new plan' } : undefined;
  }
  async function cleanTold(args, who) {
    if (args.release !== undefined) return layer(releases, 'this').order(args.release, who);
    const id = String(args.plan ?? '');
    const key = `${who.session_id} ${id}`;
    let one = cleans.get(key);
    if (one === undefined) {
      // A plan is carried out once. Whoever asks how it went does it with the same call as they ordered it: that begins nothing, however often and however late.
      const end = endOf(id);
      if (end !== undefined) return end;
      one = { work: clean(args, who, undefined, undefined, true) };
      cleans.set(key, one);
      const over = () => { one.over = true; cleans.delete(key); };
      one.work.then(over, (error) => { over(); if (one.told) say(`[WARN] places: plan ${id}: ${short(error.message, 200)}`); });
    }
    let limit;
    const long = Symbol('long');
    try {
      const first = await Promise.race([one.work, new Promise((done) => { limit = setTimeout(done, answerMs(), long); })]);
      if (first !== long || one.over === true) return await one.work;
    } finally { clearTimeout(limit); }
    one.told = true;
    return { plan_id: id, state: 'going', note: 'it goes on by itself: the same call says how it went. It is no failure, and needs no second order' };
  }
  const OPS = { open, child, backup, supersede, close, list, where, plan, clean: cleanTold, keep, claim, revise, old: oldOnes, config: configure, programs: programsOf };
  // What each takes. A word it does not know is said, not passed over: whoever wrote it meant something by it.
  const COMMON = ['place', 'path'];
  const TAKES = {
    open: ['kind', 'project', 'paper', 'purpose', 'days', 'supersedes', 'location', 'task', 'drive', 'gb', 'parent', 'card', 'repo', 'branch', 'ref', 'backup_of'],
    child: ['place', 'parent', 'name', 'card', 'task', 'purpose', 'days'], backup: ['path', 'place', 'local', 'accept_smaller', 'project', 'purpose', 'days', 'yes'],
    supersede: ['new', 'old', 'evidence'], close: ['place', 'keep', 'copies', 'rebuild', 'evidence', 'note'],
    list: ['project', 'kind', 'state', 'store', 'due', 'ownerless', 'todo', 'why', 'limit', 'under', 'place', 'mine'], where: ['path', 'project', 'hours'],
    plan: [...COMMON, 'places', 'paths', 'keep', 'copies', 'rebuild'], clean: ['plan', 'release'], keep: ['place', 'days', 'reason'], claim: [...COMMON, 'project', 'kind', 'purpose', 'days'],
    revise: [...COMMON, 'reason', 'hours', 'done'], old: ['group', 'ids', 'clean', 'why', 'limit'], config: ['set', 'reason', 'show', 'grant', 'refuse', 'withdraw', 'release', 'unprotect', 'protect', 'level', 'user_said'], programs: ['end', 'ease', 'keep'],
  };
  async function handle(token, tool, args = {}, origin = {}) {
    const op = String(args.op ?? '');
    const given = args.args !== null && typeof args.args === 'object' && !Array.isArray(args.args) ? args.args : {};
    if (OPS[op] === undefined) return refusal(bad(`op is one of ${Object.keys(OPS).join(', ')}`));
    const strange = Object.keys(given).filter((name) => !TAKES[op].includes(name));
    if (strange.length > 0) return refusal(bad(`${op} does not know ${strange.join(', ')}: it takes ${TAKES[op].join(', ')}. Nothing was done`));
    const asked = await callCore(token, 'place_use', { do: 'who' }, origin);
    if (!asked.ok) return asked;
    const who = {
      ...asked.result, window_id: asked.result.window_id ?? undefined, window: asked.result.window ?? undefined, conversation: origin?.clientSession,
      call: async (what, more) => { const answer = await callCore(token, 'place_use', { do: what, args: more }, origin).finally(() => { if (what !== 'list') edition += 1; }); if (!answer.ok) throw new PlaceError(answer.error.code, answer.error.message, answer.status, answer.error.details ?? {}); return answer.result; },
    };
    try { return { status: 200, ok: true, result: await OPS[op](given, who) }; } catch (error) { return refusal(error); }
  }
  function refusal(error) {
    if (error.status === undefined && error.code === undefined) say(`[WARN] place: ${error.stack}`);
    return { status: error.status ?? 500, ok: false, error: { code: error.code ?? 'INTERNAL', message: short(error.message, 400), details: error.details ?? {} } };
  }

  return {
    handle, register, cleaner, cloud, admin, core, running, readPolicy, readPlaces, writeRules, cut: (store) => cut.has(store), relocate, refreshRefs, references, namesUnder, notesAround, edition: () => edition, listSums, askOperator, answersIn, marked, listed, dir, freshProcesses, facts,
    operator: { plan: (args) => plan(args, 'operator'), clean: (args, asked, still) => clean(args, 'operator', asked, still), keep: (args) => keep(args, 'operator') },
    policy: () => policy, known_policy: () => policyRead, rules: () => rules, places: () => known, disk: diskOf, free, line, refsAge: () => (refsAt === undefined ? undefined : now() - refsAt),
    lobby: async () => { lobby ??= ((await admin('/api/v1/bootstrap', undefined, 'GET')).conversations ?? []).find((entry) => entry.kind === 'lobby')?.conversation_id; return lobby; },
    settled: async () => { await Promise.all(summing.values()); },
    defaults: DEFAULT_POLICY,
  };
}

/** Windows' own tool for scheduled tasks: {ok, text}. */
const askTasks = (args) => new Promise((over) => execFile('schtasks.exe', args, { windowsHide: true, encoding: 'utf8', timeout: 60_000 }, (error, out, err) => over({ ok: error === null, text: `${out}${err}`.trim() })));

/** Every process of this computer with its command line, as an evened text: [{pid, name, text}]. */
export function listProcesses() {
  return new Promise((done) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine,ExecutablePath | ConvertTo-Json -Compress"], { windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', timeout: 60_000 }, (error, out) => {
      let all;
      try { all = JSON.parse(out); } catch { done([{ pid: 0, name: 'the list of processes could not be read', text: '', unknown: true }]); return; }
      done(all.filter((each) => each.ProcessId !== process.pid && !/cli\.mjs["']?\s.*\bplace\b/.test(each.CommandLine ?? '') && !/Get-CimInstance Win32_Process/.test(each.CommandLine ?? '')).map((each) => ({ pid: each.ProcessId, name: each.Name, text: evened(`${each.CommandLine ?? ''} ${each.ExecutablePath ?? ''}`) })));
    });
  });
}
export { inDriveRoot, parentOf };
