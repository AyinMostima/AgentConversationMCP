// The register of working places where the work is not on this computer: runs on Colab, Thunder
// and the supercomputer, results and backups on Backblaze B2, copies on Drive. The same rules:
// who, what for, until when; looked at before anything goes; the last copy only on the operator's word.
//
// What a path is called: b2:<bucket>/<path>, drive:<path below MyDrive>, hpc:pi@account:/abs/path,
// colab:<runtime>:/abs/path, thunder:<id>:/abs/path.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { storePath } from './b2.mjs';
import { classFault } from './place-classes.mjs';
import { OTHER_WORD, PlaceError, writeWhole } from './place-clean.mjs';
import { long } from './place-disk.mjs';
import { belowOf, locationKey, samePlace, shown, within } from './place-paths.mjs';
import { FINISHED, replacedBy, standing, staysIn, worse } from './place-check.mjs';
import { log } from './place-guard.mjs';
import { cloudPathFault, protectedIn, protectionOf } from './place-rules.mjs';
import { madeBy, resultsGo, startTops } from './place-tops.mjs';
import { SEALED_NAME } from './place-policy.mjs';

const GB = 1024 ** 3;
const DAY = 86_400_000;
export const KEEPS = ['final', 'support', 'trial'];
const short = (text, most = 200) => String(text ?? '').slice(0, most);
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });
const iso = (at = Date.now()) => new Date(at).toISOString();
const sized = (bytes) => (bytes >= GB ? `${(bytes / GB).toFixed(2)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`);
// Said with every removal: what can be had back, and for how long.
const AFTER = { b2: 'B2 keeps no way back: old versions go with it', drive: 'it lies in Drive’s trash for 30 days', hpc: 'the supercomputer has no trash', colab: 'the runtime has no trash', thunder: 'the instance has no trash' };

// Files and folders that are sign-ins or keys by their name alone.
const SECRET_NAME = /(^|\/)(\.ssh|\.gnupg|\.aws|\.cockpit_tools)(\/|$)|(^|\/)(id_(rsa|ed25519|ecdsa|dsa)|\.netrc|\.pgpass|rclone\.conf|auth\.json|oauth_creds\.json|\.credentials\.json|credentials\.json|client_secret[^/]*\.json|application_default_credentials\.json|login data|login data for account|cookies|web data|local state|key4\.db|logins\.json|admin-token\.txt|hosts\.yml)$|\.(pem|p12|pfx|ppk|kdbx|key)$|(^|\/)(user data|default|profile \d+)\/(network|login data|sessions|local storage)(\/|$)/i;
// Inside small text files: what only a key looks like.
const SECRET_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|"refresh_token"\s*:\s*"[^"]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}|\bsk-(ant-|proj-)?[A-Za-z0-9_-]{32,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bxox[baprs]-[0-9A-Za-z-]{20,}/;

// Where settings are kept, a key may have any shape: there the name in front of it tells.
const SETTINGS_NAME = /(^|\/)(\.env(\.[^/]*)?|config\.(toml|ya?ml)|settings(\.local)?\.json|\.?mcp(_config)?\.json|secrets?\.(toml|ya?ml|json))$/i;
const SETTINGS_TEXT = /(api[_-]?key|access[_-]?key|token|secret|passw(or)?d)["']?\s*[:=]\s*["']?(?=[^\s"',]*\d)(?=[^\s"',]*[A-Za-z])[A-Za-z0-9_+=.-]{20,}/i;

/** Whether one file ({path, bytes}) is a key or a sign-in, by its name or, below `root`, by what it holds. */
function secret(file, root) {
  // A file that is sent by itself has no name of its own here: it has the one of what is sent.
  if (SECRET_NAME.test(file.path || (root === undefined ? '' : basename(root)))) return true;
  if (root === undefined || file.bytes > 256 * 1024 || file.bytes < 20) return false;
  let open;
  try {
    open = openSync(long(file.path === '' ? root : join(root, file.path)), 'r');
    const head = Buffer.alloc(Math.min(file.bytes, 256 * 1024));
    readSync(open, head, 0, head.length, 0);
    if (head.includes(0)) return false;
    const text = head.toString('utf8');
    return SECRET_TEXT.test(text) || (SETTINGS_NAME.test(file.path || basename(root)) && SETTINGS_TEXT.test(text));
  } catch { return false; /* unreadable: it cannot be sent either */ } finally { if (open !== undefined) closeSync(open); }
}
/** The names among `files` that are keys or sign-ins by their name. */
export const secretsIn = (files) => files.filter((file) => secret(file)).map((file) => file.path);
/** The same with what they hold, for many files: the service goes on answering meanwhile. */
export async function secretsInside(files, root) {
  const found = [];
  let since = Date.now();
  for (const file of files) {
    if (secret(file, root)) found.push(file.path || basename(root));
    if (Date.now() - since > 15) { await new Promise((go) => { setImmediate(go); }); since = Date.now(); }
  }
  return found;
}

export function startCloud({ dataDir, places, b2, exec = () => undefined, hpc = () => undefined, sha1Of, say = () => undefined, now = () => Date.now(), tell = async () => false, waitMs = 45_000 }) {
  const dir = join(dataDir, 'places', 'cloud');
  mkdirSync(dir, { recursive: true });
  const bucketOf = () => (b2?.set() ? b2.bucket() : undefined);
  const b2Path = (key) => key.slice(`b2:${bucketOf()}/`.length);

  // -- reading ----------------------------------------------------------------
  /** Every file at a cloud place: {files: [{path, bytes, sha1}], missing?} or {fault}. */
  async function read(place) {
    try {
      if (place.key.startsWith('b2:')) {
        if (bucketOf() === undefined) return { fault: 'B2 is not set up here' };
        if (!place.key.startsWith(`b2:${bucketOf()}/`)) return { fault: `only the bucket ${bucketOf()} can be read from here` };
        const listed = await b2.list(b2Path(place.key), { recursive: true, only_files: true, max: 2_000_000 }).catch((error) => { if (/not found/i.test(error.message)) return { items: [] }; throw error; });
        if (listed.more > 0) return { fault: 'it holds more files than can be listed here' };
        const files = listed.items.filter((each) => !each.dir).map((each) => ({ path: each.path, bytes: each.size, sha1: each.sha1, at: Number.isFinite(Date.parse(each.at)) ? iso(Date.parse(each.at)) : each.at, ...(each.sent === undefined ? {} : { sent: each.sent }) }));
        return { files, ...(files.length === 0 ? { missing: true } : {}) };
      }
      if (place.key.startsWith('drive:')) {
        const listed = await exec()?.drive?.list(place.key.slice(6), 'sha1');
        if (listed === undefined) return { fault: 'Drive could not be read' };
        const files = listed.entries.map((each) => ({ path: each.Path, bytes: each.Size, sha1: each.Hashes?.sha1 ?? null, at: each.ModTime }));
        // Drive keeps a folder without a file in it: it is there until it is taken away.
        return { files, ...(listed.gone === true ? { missing: true } : {}) };
      }
      const found = /^(hpc|colab|thunder):([^:]+):(\/.*)$/.exec(place.key);
      if (found === null) return { fault: 'this store cannot be read from here' };
      const made = await exec()?.sums?.(`${found[1]}:${found[2]}`, found[3]);
      if (made === undefined) return { fault: 'the machine could not be read' };
      if (made === 'gone') return { files: [], missing: true };
      return { files: [...made].map(([path, { size, sha1 }]) => ({ path, bytes: size, sha1 })) };
    } catch (error) { return { fault: short(error.message, 200) }; }
  }
  // Without a check value the time it was written tells one content from the next.
  const printOf = (files) => createHash('sha256').update(files.map((each) => `${each.path}\0${each.bytes}\0${each.sha1 || (each.at ?? '')}`).sort().join('\n')).digest('hex').slice(0, 24);
  /** The same content, wherever it lies: the check values alone. */
  const contentOf = (files) => (files.length === 0 || files.some((each) => each.sha1 === null) ? undefined : createHash('sha256').update(files.map((each) => `${each.sha1}`).sort().join('\n')).digest('hex').slice(0, 24));

  /** Files of this computer against a folder in the cloud: which are there with the same size and SHA-1. */
  async function same(root, from, to, files) {
    const key = asRead(to);
    if (leaves(key)) return { same: new Map(), key, fault: 'it is being removed itself just now' };
    const there = await read({ key });
    if (there.fault !== undefined) return { same: new Map(), key, fault: there.fault };
    const at = new Map(there.files.map((each) => [each.path, each]));
    const proven = new Map();
    for (const file of files) {
      const rest = from === '' ? file.path : file.path.slice(from.length).replace(/^\//, '');
      const other = at.get(rest === '' ? basename(root) : rest);
      if (other === undefined || other.bytes !== file.bytes || !other.sha1) continue;
      if (await sha1Of(file.path === '' ? root : join(root, file.path)) === other.sha1) proven.set(file, `${key}, sha1`);
    }
    return { same: proven, key, ...(proven.size < files.length ? { fault: `${files.length - proven.size} of ${files.length} file(s) are not there with the same check value` } : {}) };
  }

  // -- runs -------------------------------------------------------------------
  /** What a run is registered with; throws when what it says makes no sense. */
  function lifeOf(args, results) {
    const bad = (message) => new PlaceError('INVALID_ARGUMENT', message, 400);
    if (args.keep !== undefined && !KEEPS.includes(args.keep)) throw bad(`keep is ${KEEPS.join(', ')}: what its results are`);
    if (args.clean_when_done !== undefined && typeof args.clean_when_done !== 'boolean') throw bad('clean_when_done is true or false');
    if (args.keep !== undefined && args.keep !== 'trial' && results === undefined) throw bad(`keep ${args.keep} needs results: where they go`);
    const old = args.supersedes === undefined ? [] : (Array.isArray(args.supersedes) ? args.supersedes : [args.supersedes]).map(String);
    if (old.length > 50) throw bad('supersedes names at most 50');
    let note;
    if (results !== undefined && bucketOf() !== undefined) {
      const fault = cloudPathFault(`b2:${bucketOf()}/${String(results).replaceAll('\\', '/').replace(/^\/+/, '')}`, places().rules().cloud_tops);
      const mode = places().policy().record_only ? 'record' : places().policy().rules['cloud-path'];
      if (fault !== undefined && mode === 'deny') throw new PlaceError('CLOUD_PATH', `results: ${fault}. Name them ${topName()}40_RUNS/{project}/{run}, as on Drive`, 400);
      if (fault !== undefined && mode === 'warn') note = `results: ${fault}`;
    }
    // Each store they really go to, and no other.
    const goes = results === undefined ? {} : resultsGo({ ...args, results: String(results) }, { hpc: String(args.target).startsWith('hpc:'), bucket: bucketOf() !== undefined });
    for (const class_ of Object.keys(goes).filter((each) => goes[each]).map((each) => against_({ store: each, path: String(results) }, 'compute_exec')).filter(Boolean)) {
      if (class_.act === 'deny') throw new PlaceError('CLOUD_CLASS', `results: ${class_.fault}`, 400);
      if (class_.act === 'warn' && !note?.includes(class_.fault)) note = [note, `results: ${class_.fault}`].filter(Boolean).join(' · ');
    }
    return { keep: args.keep ?? 'trial', said: args.keep !== undefined, ...(args.purpose === undefined ? {} : { purpose: short(args.purpose, 300) }), ...(args.clean_when_done === true ? { clean: true } : {}), ...(old.length > 0 ? { supersedes: old } : {}), ...(args.days === undefined ? {} : { days: Math.min(365, Math.max(1, Number(args.days) || 7)) }), ...(note === undefined ? {} : { note }) };
  }
  /** "WORK_DRIVE/" where the bucket keeps everything below one folder, else ''. */
  /** Where AGORA keeps the code it sends to runtimes, on Drive: `name` below the standard's coordination folder. */
  const codeFolder = () => { const top = places().rules().cloud_tops?.find((each) => each.startsWith('drive:')); return top === undefined ? undefined : `${top.slice('drive:'.length)}/70_COORDINATION/agora_code`; };
  const topName = () => { const start = `b2:${bucketOf()}/`; const top = places().rules().cloud_tops?.find((each) => each.startsWith(start)); return top === undefined ? '' : `${top.slice(start.length)}/`; };
  /**
   * What a folder is taken for that grew and that nobody is registered for. By the standard's names: what was fetched from
   * elsewhere and its prepared form is no finished work. Anything else may be, and stays until somebody says what it is.
   */
  const guessed = (path) => {
    const start = `b2:${bucketOf()}/`;
    const tops = (places().rules().cloud_tops ?? []).filter((each) => each.startsWith(start)).map((each) => `${each.slice(start.length)}/`);
    const top = tops.length === 0 ? '' : tops.filter((each) => path.startsWith(each)).sort((left, right) => right.length - left.length)[0];
    return top !== undefined && /^\d+_(raw|staged)(\/|$)/i.test(path.slice(top.length)) ? 'work' : 'support';
  };
  /** Whether what it is was only guessed, by AGORA: nobody said so. */
  const onlyGuessed = (place) => place.data?.found === 'upload' && place.data.said === undefined;
  /** Whether a folder lies low enough to be one piece of work: two levels below the top. What lies beside the top in the bucket is a stray of its own. */
  const low = (store, parts, key, tops) => {
    const own = tops.filter((each) => each.startsWith(store === 'b2' ? `b2:${parts[0]}/` : 'drive:'));
    const top = own.find((each) => within(key, each));
    if (top !== undefined) return key.slice(top.length + 1).split('/').filter(Boolean).length >= 2;
    const inBucket = store === 'b2' ? parts.length - 1 : 0;
    return own.length > 0 ? inBucket >= 1 : store === 'b2' && inBucket >= 2;
  };
  /** Whether something lies low enough to go by itself: by the lowest top around it, and never a top or a folder around one. */
  const goes = (key) => {
    const tops = places().policy().cloud_tops.map((each) => locationKey(each).key).filter(Boolean).sort((left, right) => right.length - left.length);
    const [store, ...rest] = key.split(':');
    return !tops.some((each) => within(each, key)) && low(store, rest.join(':').split('/').filter(Boolean), key, tops);
  };
  /** What the list of cloud folders says to one destination: {fault, act}, written down; undefined when nothing. */
  function against_({ store, path }, tool, who = {}) {
    const clean = String(path).replaceAll('\\', '/').replace(/^\/+/, '');
    const { rules, record_only } = places().policy();
    if (rules['cloud-class'] === 'off') return undefined;
    const { cloud_tops, classes } = places().rules();
    const key = store === 'b2' ? `b2:${bucketOf()}/${clean}` : `drive:${clean}`;
    const fault = classFault(key, cloud_tops, classes);
    if (fault === undefined) return undefined;
    const act = record_only ? 'record' : rules['cloud-class'];
    log(dataDir, [{ at: iso(now()), client: who.client ?? null, ...(who.session === undefined ? {} : { session: who.session }), tool, rule: 'cloud-class', act, sure: true, key }]);
    return { fault, act };
  }
  const runKey = (entry) => `${entry.target}:${entry.run_dir}`;
  async function ownerOf(entry) {
    const { session_id, window, label } = entry.owner ?? {};
    if (session_id === undefined) return {};
    const found = window ? await places().core('window', { session_id, name: window }).catch(() => ({})) : {};
    return { owner: { session_id, ...(found.window_id === undefined ? {} : { window_id: found.window_id }), name: window ?? label } };
  }
  const until = (kind, life) => iso(now() + (life.days ?? places().policy().days[kind === 'support' ? 'backup' : kind] ?? 7) * DAY);
  const project = (entry) => (entry.scope === undefined ? undefined : places().policy().projects.find((each) => each.name.toLowerCase() === entry.scope.toLowerCase())?.name ?? entry.scope);

  /** A run begins: its work folder is a place of whoever handed it in. */
  async function started(entry) {
    const life = entry.life;
    const key = runKey(entry);
    try {
      const made = await places().register.add({ root: key, key, store: entry.target.split(':')[0], kind: 'trial', project: project(entry), paper: entry.scope, task: entry.run_id, purpose: life.purpose ?? entry.name, expires_at: until('trial', life), ...(await ownerOf(entry)), data: { created_here: true, run: entry.run_id } });
      entry.place = made.id;
    } catch (error) { if (error.code !== 'PLACE_TAKEN') say(`[WARN] places: run ${entry.run_id} is not in the register: ${short(error.message, 160)}`); }
  }

  /**
   * A run is over and its results were looked at. Its work folder waits to be cleared, or goes now
   * when that was said as it was handed in; its results are registered; what it takes the place of
   * is cleared when the new ones are kept. Gives a sentence for the message to its owner.
   */
  async function ended(entry, { drop }) {
    const life = entry.life;
    const said = [];
    const kept = entry.check?.verified === true;
    const owner = await ownerOf(entry);
    const at = entry.results === undefined ? undefined : kept || entry.b2?.verified === true ? (entry.check?.where === 'b2' || entry.b2?.verified === true ? `b2:${bucketOf()}/${String(entry.results).replace(/^\/+|\/+$/g, '')}` : `drive:${String(entry.results).replace(/^\/+|\/+$/g, '')}`) : entry.check?.kept ? `${entry.target}:${String(entry.check.kept_at).replace(/^[^/]*:(?=\/)/, '')}` : undefined;
    let results;
    if (at !== undefined) {
      const there = await read({ key: at });
      const files = there.files ?? [];
      const content = contentOf(files.filter((each) => !/(^|\/)(RECEIPT\.json|run\.log|\.agora-manifest[^/]*)$/.test(each.path)));
      const twin = content === undefined ? undefined : places().places().find((each) => each.data?.content === content && each.key !== at && each.state !== 'removed');
      try {
        results = await places().register.add({ root: at, key: at, store: at.split(':')[0], kind: life.keep, project: project(entry), paper: entry.scope, task: entry.run_id, purpose: life.purpose ?? entry.name, ...(life.keep === 'final' ? {} : { expires_at: until(life.keep, life) }), ...owner, bytes: files.reduce((sum, each) => sum + each.bytes, 0), files: files.length, measured_at: iso(now()), data: { created_here: true, run: entry.run_id, verified: kept, both: entry.important === true && kept, ...(content === undefined ? {} : { content }) } });
        entry.results_place = results.id;
      } catch (error) { if (error.code === 'PLACE_TAKEN') results = await places().register.find(at); else say(`[WARN] places: the results of ${entry.run_id} are not in the register: ${short(error.message, 160)}`); }
      if (twin !== undefined) said.push(`The same files are already at ${twin.location} (${twin.id}): one of the two can go`);
      const keys = secretsIn(files);
      if (keys.length > 0) {
        said.push(`AMONG ITS RESULTS ARE KEYS OR SIGN-INS (${keys.slice(0, 3).join(', ')}): remove them from ${at} now`);
        if (results !== undefined) results = await places().register.change(results.id, results.version, 'holds keys', { data: { secrets: keys.slice(0, 20) } });
      }
    }
    // What was said at the start about the end.
    const folder = entry.place === undefined ? undefined : await places().register.get(entry.place);
    if (folder !== undefined && !['removed', 'cleaning'].includes(folder.state)) {
      let gone;
      const own = entry.results === undefined || kept || (life.keep === 'trial' && life.said);
      const against = life.clean && entry.state === 'done' && entry.exit === 0 && own ? await againstDropping(folder, entry, results) : undefined;
      if (against !== undefined) gone = { removed: false, why: against };
      else if (life.clean && entry.state === 'done' && entry.exit === 0 && own) gone = await drop({ by: entry.owner?.window ?? entry.owner?.label ?? 'operator', strict: true }).catch((error) => ({ removed: false, why: short(error.message, 200) })).finally(() => underWay.delete(folder.id));
      const at2 = await places().register.get(folder.id);
      if (gone?.removed) {
        await places().register.change(folder.id, at2.version, 'removed', { state: 'removed', bytes: gone.bytes, files: gone.files }, { by: folder.owner, why: 'said when it was handed in' });
        // Results that lay in it were a trial's, and went with it.
        if (results !== undefined && at.startsWith(`${runKey(entry)}/`)) await places().register.change(results.id, results.version, 'removed', { state: 'removed' }, { by: folder.owner });
        said.push(`Its work folder was removed (${sized(gone.bytes)}), as said when it was handed in`);
      } else {
        await places().register.change(folder.id, at2.version, 'closed', { state: folder.data.kept === undefined ? 'closed' : 'kept', closed_at: iso(now()) }, {});
        if (life.clean) said.push(`Its work folder stays: ${gone?.why ?? (entry.exit !== 0 ? 'the run did not end well' : 'its results were not confirmed elsewhere')}`);
      }
    }
    if (life.supersedes !== undefined) said.push(...await replace(entry, life.supersedes, results, kept));
    return said.length > 0 ? said.map((each) => `${each}.`).join(' ') : '';
  }

  /**
   * What speaks against removing a run's folder by itself, as said when it was handed in; the same
   * questions as with a plan. When nothing does, its record says that it is going: nobody can name
   * it as the copy of something from then on.
   */
  async function againstDropping(folder, entry, results) {
    const policy = places().rules();
    const key = folder.key;
    const list = await places().readPlaces();
    if (folder.data.kept !== undefined || staysIn(key, list, folder.data.keep).length > 0 || (places().marked?.(key) ?? []).length > 0) return 'something of it was to be kept';
    if (protectionOf(key, policy) !== undefined || protectedIn(key, policy).length > 0) return 'it holds what is protected';
    const inside = list.filter((each) => each.key !== key && within(each.key, key) && !(each.id === results?.id && each.kind === 'trial'));
    if (inside.length > 0) return `it holds ${inside.length} registered place(s): ${inside.slice(0, 3).map((each) => each.id).join(', ')}`;
    if (entry.results !== undefined && !(entry.life?.said && entry.life.keep === 'trial') && (entry.check?.by_size_only ?? 0) > 0) return `${entry.check.by_size_only} file(s) were confirmed by their size alone: whether the copy is the same is not known`;
    underWay.add(folder.id);
    try { await places().register.change(folder.id, folder.version, 'cleaning', { state: 'cleaning' }, { why: 'said when it was handed in' }); } catch (error) { underWay.delete(folder.id); return short(error.message, 200); }
    return undefined;
  }

  /** What a new run takes the place of: cleared when it was kept where it has to be, and only what its owner answers for. */
  async function replace(entry, olds, fresh, kept) {
    if (entry.state !== 'done' || entry.exit !== 0) return [`${olds.join(', ')} stay${olds.length === 1 ? 's' : ''}: the new run did not end well`];
    if (fresh === undefined || !kept) return [`${olds.join(', ')} stay${olds.length === 1 ? 's' : ''}: the new results are not confirmed`];
    const all = await places().readPlaces();
    const said = [];
    for (const name of olds) {
      const old = all.filter((each) => (each.id === name || each.data?.run === name) && each.state !== 'removed' && each.id !== fresh.id && each.data?.run !== entry.run_id);
      if (old.length === 0) { said.push(`${name} is not in the register: nothing was cleared for it`); continue; }
      for (const place of old) {
        if (place.session_id !== entry.owner?.session_id) { said.push(`${place.id} is ${place.owner ?? 'nobody'}’s and stays`); continue; }
        if (place.kind === 'final' && fresh.data.both !== true) { said.push(`${place.id} stays: a final result is replaced by one that is on B2 and on Drive`); continue; }
        if (FINISHED.includes(place.kind)) {
          await places().register.change(place.id, place.version, 'superseded', { state: 'kept', superseded_by: fresh.id }, { run: entry.run_id });
          said.push(`${place.id} (${place.location}) has a newer version now (${fresh.id}) and stays until the operator lets it go: place plan {"place":"${place.id}"}, then clean, asks them`);
          continue;
        }
        await places().register.change(place.id, place.version, 'superseded', { state: 'closed', closed_at: iso(now()), superseded_by: fresh.id }, { run: entry.run_id });
        said.push(`${place.id} (${place.location}) is replaced and waits to be cleared: place plan {"place":"${place.id}"}`);
      }
    }
    return said;
  }

  // -- looking and removing ---------------------------------------------------
  const plans = new Map();
  const planFile = (id) => join(dir, `${id}.json`);
  const load = (id) => { const held = plans.get(id); if (held !== undefined) return held; if (!/^pln_c[0-9a-f]{9}$/.test(id ?? '') || !existsSync(planFile(id))) return undefined; return JSON.parse(readFileSync(planFile(id), 'utf8')); };
  const keep = (doc) => { plans.set(doc.plan_id, doc); writeWhole(planFile(doc.plan_id), JSON.stringify(doc)); };

  async function look(target, who) {
    const { place, key } = target;
    const policy = places().rules();
    const checks = [];
    const check = (n, ok, note, by = 'nobody') => checks.push({ n, ok, ...(ok ? {} : { who: by }), note });
    const store = key.split(':')[0];
    const list = await places().readPlaces();
    const answers = who === 'operator' ? () => true : places().answersIn(who, list);
    // 2. Protected, or no folder of anybody's.
    const parts = key.slice(store.length + 1).split('/').filter(Boolean);
    const run = place?.data?.run !== undefined && ['hpc', 'colab', 'thunder'].includes(store) ? place.data.run : undefined;
    // As it was said for the plan, and as it is said now.
    const staying = [...new Set([...(target.keep ?? []), ...staysIn(key, list, place?.data?.keep).map((each) => (each === '' ? 'all of it' : each))])];
    const set = places().marked?.(key) ?? [];
    if (set.length > 0) check(2, false, `the operator set it to stay at the console: ${set.slice(0, 3).join(', ')}`);
    else if (protectionOf(key, policy) !== undefined || key.toLowerCase().includes(SEALED_NAME)) check(2, false, `protected: ${protectionOf(key, policy)?.note ?? 'sealed data'}`);
    else if (protectedIn(key, policy).length > 0) check(2, false, `holds what is protected: ${protectedIn(key, policy).slice(0, 3).map((each) => shown(each.key)).join(', ')}`);
    else if (staying.length > 0) check(2, false, `in the cloud a folder goes whole, and ${staying.slice(0, 3).join(', ')} is to stay: plan the other folders in it one by one`);
    else if (run !== undefined && list.some((each) => each.data?.run === run && each.state !== 'removed' && each.key !== key && within(key, each.key))) check(2, false, `it lies in the folder of its run (${list.find((each) => each.data?.run === run && each.state !== 'removed' && each.key !== key && within(key, each.key)).id}), which goes whole: plan that one`);
    else if (store === 'b2' || store === 'drive' ? !low(store, parts, key, policy.cloud_tops ?? []) : run === undefined) check(2, false, store === 'b2' || store === 'drive' ? 'only a folder at least two levels below the top is removed' : 'on a machine only the folder of a run is removed from here');
    else check(2, true, 'nothing protected');
    // 1. Whose, and over.
    check(1, ...standing(place, place !== undefined && answers(place)));
    // 3 and 4. Others' places in it, jobs and lent keys.
    const inside = list.filter((each) => each.key !== key && within(each.key, key) && each.state !== 'removed' && (FINISHED.includes(each.kind) || !(answers(each) && each.state === 'closed')
      // What was there before anybody registered it goes as a whole on the operator's word: with the folder around it too.
      || (who !== 'operator' && each.data?.found === 'upload')));
    if (places().cut?.(store)) check(3, false, 'the register could not be read whole: what is registered in it is not known');
    else if (inside.length > 0) check(3, false, `holds ${inside.length} place(s) of others or in use: ${inside.slice(0, 3).map((each) => each.id).join(', ')}`);
    else check(3, true, 'no place of others');
    const jobs = (await exec()?.touching?.(key)) ?? [];
    const queued = store === 'b2' && bucketOf() !== undefined && key.startsWith(`b2:${bucketOf()}/`) ? ((await b2.waits?.(b2Path(key))) ?? []).length : 0;
    if (jobs.length > 0) check(4, false, `job(s) read or write it: ${jobs.slice(0, 3).join(', ')}`);
    else if (queued > 0) check(4, false, `${queued} item(s) in it still wait to be copied to Drive`);
    else check(4, true, 'no job');
    // 5. Named by finished work.
    const reads = await places().references(key);
    if (reads.pending) check(5, false, `the list of what scripts and reports read is being made (${reads.pending}): plan again in a few minutes`);
    else if (reads.hard.length > 0) check(5, false, `named by finished work: ${reads.hard.slice(0, 2).join(', ')}`);
    else check(5, true, reads.soft.length === 0 ? 'nothing names it' : `named in ${reads.soft.length} other file(s): ${reads.soft.slice(0, 2).join(', ')}`);
    // 6, 7. Read now, and where else it is.
    const there = await read({ key });
    if (there.fault !== undefined) { check(6, false, `it could not be read: ${there.fault}`); return { checks, files: [], size: { files: 0, bytes: 0 } }; }
    const files = there.files;
    const sealed = files.find((each) => each.path.toLowerCase().includes(SEALED_NAME));
    if (sealed !== undefined) check(2, false, `holds sealed data: ${sealed.path}`);
    const size = { files: files.length, bytes: files.reduce((sum, each) => sum + each.bytes, 0) };
    if (there.missing) return { checks: checks.filter((each) => [1, 2].includes(each.n)), files, size, missing: true, fingerprint: 'nothing is there' };
    const copies = [];
    let alone = files.filter((each) => !/(^|\/)\.agora(\/|-manifest)/.test(each.path));
    for (const said of target.copies ?? []) {
      // By the very path that is read: one place written in two ways is no copy of itself.
      const given = { ...said, to: asRead(said.to) };
      const [there_, here_] = [given.to, asRead(key)].map((each) => samePlace(each).replace(/^hpc:[^:]+:/, 'hpc:'));
      if (leaves(given.to)) { check(6, false, `${given.to} is being removed itself just now`); continue; }
      const other = /^(b2|drive|hpc|colab|thunder):/.test(given.to) ? await read({ key: given.to }) : undefined;
      if (other === undefined || other.fault !== undefined) { check(6, false, `${given.to}: ${other?.fault ?? 'give the other copy as b2:…, drive:… or hpc:…'}`); continue; }
      if (within(there_, here_) || within(here_, there_)) { check(6, false, `${given.to} lies in what is to go, or around it`); continue; }
      const at = new Map(other.files.map((each) => [each.path, each]));
      const before = alone.length;
      alone = alone.filter((each) => { const twin = at.get(each.path); return !(twin !== undefined && twin.bytes === each.bytes && each.sha1 && twin.sha1 === each.sha1); });
      if (alone.length < before) copies.push({ for: asRead(key), by: given.to });
    }
    const weight = sized(alone.reduce((sum, each) => sum + each.bytes, 0));
    const trial = place !== undefined && place.created_here && (place.kind === 'trial' || place.kind === 'cache' || place.kind === 'backup' && place.superseded_by !== undefined);
    // A run's own folder: what it left besides its results is its owner's to let go.
    const replaced = await replacedBy(place, list);
    if (files.length === 0) check(7, true, 'there is no file in it');
    else if (alone.length === 0) check(7, true, 'every file lies elsewhere with the same check value');
    else if (trial && (place.kind !== 'backup' || replaced) || replaced) check(7, false, `${alone.length} file(s), ${weight}, are only here: ${alone.slice(0, 3).map((each) => each.path).join(', ')}. ${replaced ? `${place.superseded_by} took their place` : 'They are a trial’s'}`, replaced && place.kind === 'backup' ? 'auto' : 'owner');
    else check(7, false, `${alone.length} file(s), ${weight}, are only here, as far as is known: ${alone.slice(0, 3).map((each) => each.path).join(', ')}. Say where the same files are (copies), or ask the operator`, 'operator');
    const leaning = (await places().core('relied_on', { key: asRead(key) })).for;
    if (leaning.length > 0) check(8, false, `this copy is why ${leaning.slice(0, 2).map((each) => each.removed).join(', ')} was or is to be removed: it is the one that stays`);
    else check(8, true, 'no other copy was given up for this one');
    check(9, true, AFTER[store]);
    return { checks, files, size, copies, fingerprint: printOf(files) };
  }
  const RANK = ['auto', 'owner', 'operator', 'nobody'];
  const verdictOf = (looked) => RANK[looked.checks.filter((each) => !each.ok).reduce((rank, each) => Math.max(rank, RANK.indexOf(each.who)), 0)];

  async function plan(targets, who) {
    const doc = { plan_id: `pln_c${randomBytes(5).toString('hex').slice(0, 9)}`, made_at: iso(now()), by: who === 'operator' ? 'operator' : who.window ?? who.label, session_id: who.session_id, targets: [] };
    for (const target of targets) {
      const looked = await look(target, who);
      doc.targets.push({ key: target.key, place_id: target.place?.id, copies_given: target.copies ?? [], ...((target.keep ?? []).length > 0 ? { keep: target.keep } : {}), ...looked, files: undefined, verdict: verdictOf(looked) });
      const big = places().policy().big;
      if (looked.size.bytes >= big.bytes || looked.size.files >= big.files) {
        doc.list = join(dir, `${doc.plan_id}.csv`);
        const row = (values) => values.map((value) => `"${String(value ?? '').replaceAll('"', '""')}"`).join(',');
        writeWhole(doc.list, `${doc.targets.length === 1 ? '\uFEFFplace,path,bytes,sha1\n' : readFileSync(doc.list, 'utf8')}${looked.files.map((each) => row([target.key, each.path, each.bytes, each.sha1])).join('\n')}\n`);
      }
    }
    keep(doc);
    return brief(doc);
  }
  const DECIDES = { auto: 'nobody: it goes by itself', owner: 'you: place clean with this plan', operator: 'the operator (place clean asks them)', nobody: 'nothing goes yet' };
  const brief = (doc) => ({
    plan_id: doc.plan_id, valid_until: iso(Date.parse(doc.made_at) + DAY), ...(doc.list === undefined ? {} : { list: doc.list }),
    targets: doc.targets.map((target) => {
      const holds = target.checks.filter((each) => !each.ok).map((each) => each.note);
      return { ...(target.place_id === undefined ? {} : { place: target.place_id }), path: target.key, size: target.missing ? 'nothing is there' : `${sized(target.size.bytes)}, ${target.size.files} files`, decides: target.result === undefined ? DECIDES[target.verdict] : undefined, ...(holds.length > 0 ? { holds } : {}), after: AFTER[target.key.split(':')[0]], ...(target.result === undefined ? {} : { result: target.result }) };
    }),
  });

  /** Removes what a plan names, each looked at again. A request that timed out is asked about before it is made again. */
  async function clean(id, who, asked, still = () => true) {
    const held = load(id);
    if (held === undefined) throw new PlaceError('NOT_FOUND', 'no such plan: make one with place plan', 404);
    if (who !== 'operator' && held.session_id !== who.session_id) throw new PlaceError('NOT_YOURS', `the plan is ${held.by}’s`, 403);
    if (now() - Date.parse(held.made_at) > DAY) throw new PlaceError('PLAN_OLD', 'the plan is more than a day old: plan again', 409);
    // Who asked, and whether it is still wanted, is this call's own: another one for the same plan has its own.
    const doc = { ...held, asked, still };
    for (const target of doc.targets) {
      if (['removed', 'gone'].includes(target.result?.state)) continue;
      try { target.result = await remove(target, doc, who); } catch (error) { target.result = { state: 'stays', code: error.code ?? 'FAILED', holds: [short(error.message, 300)] }; }
      keep(doc);
    }
    return brief(doc);
  }
  async function remove(target, doc, who) {
    const place = target.place_id === undefined ? undefined : await places().register.get(target.place_id);
    // The copies are reserved first, and only then read once more: nobody can begin to remove one from here on.
    const reserved = target.copies ?? [];
    // Taken back at the end is only what was said in this try: at an earlier one a part of it may have gone.
    const mine = new Set();
    const settle = async (state) => {
      for (const pair of reserved) {
        const answer = await places().core('vouch', { for_key: pair.for, by_key: pair.by, plan_id: doc.plan_id, state, ...(state === 'dropped' && mine.has(pair) ? { undo: true } : {}) });
        if (state === 'planned' && answer?.was_done !== true) mine.add(pair);
      }
    };
    let gone = false;
    try {
      await settle('planned');
      const result = await removeChecked(target, doc, who, place, reserved, settle, () => { gone = true; });
      if (!gone) await settle('dropped');
      return result;
    } catch (error) { if (!gone) await settle('dropped').catch(() => undefined); throw error; }
  }
  const underWay = new Set();
  /** Why it is not to go, where that was set since it was looked at: a path that is protected again, for one. */
  const protectedNow = (key) => {
    const policy = places().rules();
    const set = places().marked?.(key) ?? [];
    if (set.length > 0) return `the operator set it to stay at the console: ${set.slice(0, 3).join(', ')}`;
    const guard = protectionOf(key, policy);
    if (guard !== undefined) return `protected: ${guard.note ?? shown(guard.key)}`;
    const inside = protectedIn(key, policy);
    return inside.length > 0 ? `holds what is protected: ${inside.slice(0, 3).map((each) => shown(each.key)).join(', ')}` : undefined;
  };
  async function removeChecked(target, doc, who, place, reserved, settle, going) {
    const looked = await look({ key: target.key, place, copies: target.copies_given, keep: target.keep }, who);
    const verdict = verdictOf(looked);
    const holds = looked.checks.filter((each) => !each.ok).map((each) => each.note);
    const by = who === 'operator' ? doc.asked ?? 'operator' : who.window ?? who.label;
    const over = async (state, id = place?.id) => { const fresh = id === undefined ? undefined : await places().register.get(id); if (fresh !== undefined && fresh.state !== 'removed') await places().register.change(fresh.id, fresh.version, 'removed', { state: 'removed', bytes: looked.size.bytes, files: looked.size.files, data: { ask: null } }, { by, plan: doc.plan_id });
      // What was registered in it went with it: a run's results on the machine, for one.
      for (const each of (await places().readPlaces()).filter((one) => one.key !== target.key && within(one.key, target.key) && one.state !== 'removed')) await places().register.change(each.id, each.version, 'removed', { state: 'removed' }, { by, plan: doc.plan_id, with: fresh?.id });
      return { state };
    };
    if (looked.missing && !looked.checks.some((each) => each.n === 2 && !each.ok)) return over('gone');
    if (verdict === 'nobody') return { state: 'stays', holds };
    if (verdict === 'operator' && who !== 'operator') return { state: 'asked', code: 'OPERATOR_DECIDES', holds };
    const newly = worse(target.checks ?? [], looked.checks);
    if (newly.length > 0) return { state: 'stays', code: 'CHANGED', holds: newly };
    if (looked.fingerprint !== target.fingerprint) return { state: 'stays', code: 'CHANGED', holds: ['it changed since the plan was made: plan again'] };
    if (looked.copies.some((pair) => !reserved.some((each) => each.for === pair.for && each.by === pair.by))) return { state: 'stays', code: 'CHANGED', holds: ['another copy than in the plan is meant: plan again'] };
    const held = place ?? await places().register.add({ root: target.key, key: target.key, store: target.key.split(':')[0], state: 'asking', transition: true, purpose: 'removed by the operator' });
    const fresh = await places().register.get(held.id);
    // Claimed, or said to be something else, while it was being looked at: that look was at another one.
    if (fresh.kind !== held.kind || fresh.session_id !== held.session_id) return { state: 'stays', code: 'CHANGED', holds: ['what the register says of it changed meanwhile: plan again'] };
    const back = async () => { const now_ = await places().register.get(fresh.id); if (now_?.state === 'cleaning') await places().register.change(now_.id, now_.version, 'not removed', { state: fresh.state === 'cleaning' ? 'closed' : fresh.state }, { by, plan: doc.plan_id }); };
    await places().register.change(fresh.id, fresh.version, 'cleaning', { state: 'cleaning' }, { by, plan: doc.plan_id });
    underWay.add(fresh.id);
    let asked = false;
    try {
      // Said while the folder was being looked at. From here on nobody can say it any more (see close).
      const heard = [...staysIn(target.key, await places().readPlaces(), fresh.data?.keep), ...(places().marked?.(target.key) ?? [])];
      if (heard.length > 0) { await back(); return { state: 'stays', code: 'CHANGED', holds: [`${heard.slice(0, 3).join(', ') || 'all of it'} is to stay, as its owner said meanwhile`] }; }
      const other = doc.still() ? protectedNow(target.key) : OTHER_WORD;
      if (other !== undefined) { await back(); return { state: 'stays', code: 'CHANGED', holds: [other] }; }
      await settle('done');
      asked = true;
      const whole = looked.fingerprint;
      const result = await send(target, doc, by, place, looked, async (after) => { if (after === undefined || after !== whole) going(); }, fresh.id);
      if (result === undefined) { going(); return await over('removed', fresh.id); }
      await back();
      return result;
    } catch (error) { if (asked) going(); await back().catch(() => undefined); throw error; } finally { underWay.delete(fresh.id); }
  }
  /** The request itself; undefined when what was named is gone. `left` is told the print of what is still there when it is not. */
  async function send(target, doc, by, place, looked, left, id) {
    // The last thing before it goes: what was waited for on the way here took its time.
    const sure = () => { const why = doc.still() ? protectedNow(target.key) : OTHER_WORD; if (why !== undefined) throw Object.assign(new PlaceError('CHANGED', why, 409), { unsent: true, word: true }); };
    // And what the register says of it by then: one that was kept meanwhile is not being cleared any more.
    const wanted = async () => { if ((await places().register.get(id))?.state !== 'cleaning') throw Object.assign(new PlaceError('CHANGED', OTHER_WORD, 409), { unsent: true, word: true }); sure(); };
    try {
      const store = target.key.split(':')[0];
      if (store === 'b2') await b2.removeWaste(b2Path(target.key), { looked: async () => { const now_ = await read({ key: target.key }); await wanted(); return now_.files !== undefined && printOf(now_.files) === looked.fingerprint; }, sure, yes: true, files: looked.size.files, by, note: `place ${place?.id ?? 'not registered'}, plan ${doc.plan_id}` });
      else if (store === 'drive') {
        await wanted();
        await exec().drive.trash(target.key.slice(6), { sure, empty: looked.files.length === 0 });
        // Said to be gone only when it is: what is there is looked at, not the answer alone.
        let after = await read({ key: target.key });
        for (let turn = 1; after.fault !== undefined && turn < 3; turn += 1) { await pause(turn * 2000); after = await read({ key: target.key }); }
        if (after.fault !== undefined) { await left(undefined); return { state: 'stays', code: 'UNCONFIRMED', holds: ['Drive took the order, and could not be read afterwards: plan again to see whether it is gone'] }; }
        if (!after.missing) { await left(printOf(after.files)); return { state: 'stays', code: 'DRIVE_FAILED', holds: ['Drive took the order, and the folder is still there'] }; }
      }
      else { await wanted(); const gone = await exec().dropRun(place.data.run, { by, key: target.key, sure }); if (!gone.removed) { await left(gone.partly ? undefined : looked.fingerprint); return { state: 'stays', holds: [gone.why] }; } }
    } catch (error) {
      if (error.word === true) { await left(looked.fingerprint); return { state: 'stays', code: 'CHANGED', holds: [error.message] }; }
      // It may have been done all the same: what is there now says so, not the error.
      const after = await read({ key: target.key });
      if (!after.missing) { await left(error.unsent === true ? looked.fingerprint : after.files === undefined ? undefined : printOf(after.files)); return { state: 'stays', code: error.code ?? 'FAILED', holds: [`the removal failed: ${short(error.message, 200)}${after.files === undefined ? '; what is left could not be read' : `; ${after.files.length} file(s) are there`}`] }; }
    }
    return undefined;
  }
  /** A removal this service was stopped in the middle of: what is there now says how it ended. */
  async function mend() {
    for (const place of places().places().filter((each) => each.store !== undefined && each.store !== 'local' && each.state === 'cleaning' && !underWay.has(each.id))) {
      if ((await exec()?.touching?.(place.key) ?? []).length > 0) continue;
      const there = await read({ key: place.key });
      if (there.fault !== undefined) continue;
      await places().register.change(place.id, place.version, there.missing ? 'removed' : 'not removed', { state: there.missing ? 'removed' : 'closed' }, { why: 'broken off: this is what was found' });
      say(`[OK] places: a removal that was broken off: ${place.location} ${there.missing ? 'is gone' : 'is still there'}`);
    }
  }

  // -- keeping ----------------------------------------------------------------
  /** One folder or file of this computer, put on B2 and read back: {location, checked}. Throws, and takes its own beginning away, when anything is not the same. */
  async function store(what) {
    if (bucketOf() === undefined) throw new PlaceError('CLOUD_OFF', 'B2 is not set up: nothing was written, the earlier backup stays', 503);
    const keys = await secretsInside(what.files, what.source);
    if (keys.length > 0) throw new PlaceError('HOLDS_SECRETS', `${keys.length} file(s) in it are keys or sign-ins (${keys.slice(0, 3).join(', ')}): nothing was sent`, 409, { files: keys.slice(0, 20) });
    const sums = new Map();
    for (const file of what.files) sums.set(file.path === '' ? basename(what.source) : file.path, { bytes: file.bytes, sha1: await sha1Of(file.path === '' ? what.source : join(what.source, file.path)) });
    const name = `${what.name.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 80)}_${iso(now()).replace(/[-:]|\..*$/g, '')}_${randomBytes(2).toString('hex')}`;
    const path = `${topName()}90_ARCHIVE/backup/${what.project}/${name}`;
    // A place of its own, empty before: what is taken away again when it goes wrong is this copy and no other.
    const held = await read({ key: `b2:${bucketOf()}/${path}` });
    if (held.missing !== true) throw new PlaceError('NOT_EMPTY', `B2 could not be read, or holds something at ${path} already: nothing was written, the earlier backup stays`, 502);
    // What was looked at is sent, and nothing that came into the folder since: by name.
    const list = what.files.length === 1 && what.files[0].path === '' ? undefined : join(dir, `send-${randomBytes(4).toString('hex')}.txt`);
    if (list !== undefined) writeFileSync(list, [...what.files.map((each) => each.path), ...(what.seen?.links ?? []).map((each) => `${each}.rclonelink`)].join('\n'));
    // Few at once and in parts of a middling size: the line and the memory are everybody's.
    const sent = await b2.local(['copy', what.source, `AGORAB2:${bucketOf()}/${path}`, '--links', ...(list === undefined ? [] : ['--files-from-raw', list]), '--retries', '5', '--transfers', '2', '--b2-chunk-size', '32M', '--b2-upload-concurrency', '2'], 6 * 3_600_000).finally(() => { if (list !== undefined) rmSync(list, { force: true }); });
    const key = `b2:${bucketOf()}/${path}`;
    const there = await read({ key });
    const at = new Map((there.files ?? []).map((each) => [each.path, each]));
    const wrong = [...sums].filter(([file, sum]) => { const other = at.get(file); return other === undefined || other.bytes !== sum.bytes || other.sha1 !== sum.sha1; });
    if (sent.code !== 0 || there.fault !== undefined || wrong.length > 0) {
      // Only what was sent from here just now; with anything else in it all of it stays, and is said.
      const others = [...at.keys()].filter((file) => !sums.has(file) && !file.endsWith('.rclonelink'));
      if (others.length > 0) say(`[WARN] places: ${key} holds files that were not sent from here (${others.slice(0, 3).join(', ')}): the copy that did not come out whole stays there`);
      else if (at.size > 0) await b2.removeWaste(path, { looked: async () => { const now_ = await read({ key }); return now_.files !== undefined && printOf(now_.files) === printOf(there.files); }, yes: true, files: at.size, by: 'AGORA', note: 'a backup that did not come out whole' }).catch(() => undefined);
      // The parts of a file that did not get through lie there unseen, and cost like any other.
      await unfinished(path, 0).catch(() => undefined);
      throw new PlaceError('NOT_THE_SAME', `the copy on B2 is not the same (${wrong.length} of ${sums.size} file(s)${sent.code === 0 ? '' : `; ${short(sent.stderr, 160)}`}): the earlier backup stays`, 502);
    }
    return { location: key, checked: `${sums.size} file(s) read back from B2, size and sha1` };
  }

  /** Takes away the parts of uploads that were broken off, below the folder of the backups or one in it, when they are older than `age`; nothing that came out whole. Gives their number. */
  async function unfinished(path, age = DAY) {
    const all = `${topName()}90_ARCHIVE/backup`;
    const at = String(path ?? all).replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    if (bucketOf() === undefined || (at !== all && !at.startsWith(`${all}/`))) return undefined;
    try { return await b2.cancelUnfinished(at, age); } catch (error) { say(`[WARN] places: parts of broken uploads below ${at} stay: ${short(error.message, 160)}`); return undefined; }
  }

  // -- the rounds -------------------------------------------------------------
  const seenFile = join(dir, 'seen.json');
  const readSeen = () => { try { return JSON.parse(readFileSync(seenFile, 'utf8')); } catch { return undefined; } };
  /**
   * C8, C9: what is new on B2, and what goes on growing, without anybody registered for it. It reads
   * the count the B2 layer makes once an hour, and asks nothing of the bucket itself.
   */
  /** Runs on the supercomputer from before the register, whose folders are still there: written down, so that somebody can decide. */
  async function adopt() {
    for (const run of exec()?.folders?.(0) ?? []) {
      if (!run.target.startsWith('hpc:') || run.state === 'running' || run.removed || run.place !== null || run.ended_at === null) continue;
      const key = `${run.target}:${run.dir}`;
      if (places().places().some((each) => each.key === key)) continue;
      await places().register.add({ root: key, key, store: 'hpc', kind: 'trial', state: 'open', transition: true, purpose: run.name, ...(run.scope === null ? {} : { project: places().policy().projects.find((each) => each.name.toLowerCase() === run.scope.toLowerCase())?.name ?? run.scope }), data: { run: run.run, ended_at: run.ended_at, by: run.owner } }).catch((error) => { if (error.code !== 'PLACE_TAKEN') throw error; });
    }
  }
  // A while after the start, so that a service that is started often does not ask each time.
  let swept = now() - DAY + 3_600_000;
  async function round() {
    sweep();
    await mend();
    await adopt();
    if (bucketOf() === undefined) return [];
    if (now() - swept > DAY) { swept = now(); await unfinished(`${topName()}90_ARCHIVE/backup`); }
    // Once all that grew was taken for finished work: what nobody claimed or said anything of is put right.
    for (const place of places().places().filter((each) => each.key?.startsWith(`b2:${bucketOf()}/`) && onlyGuessed(each) && each.session_id === undefined && ['open', 'asking'].includes(each.state) && each.kind === 'support' && guessed(b2Path(each.key)) === 'work')) {
      await places().register.change(place.id, place.version, 'no finished work', { kind: 'work', data: { adopted: true } }, { was: place.kind }).catch((error) => say(`[WARN] places: ${place.id}: ${short(error.message, 120)}`));
    }
    const usage = b2.view({ full: true }).usage;
    if (!Array.isArray(usage?.tree)) return [];
    // Its first level is counted apart from the two below it.
    const tree = [...(usage.folders ?? []).map(({ name, ...one }) => ({ path: name, ...one })), ...usage.tree];
    const before = readSeen();
    // The first time, what lies there is written down as "from before": the bucket's root and the standard's folders.
    if (before === undefined) {
      const top = topName();
      for (const one of tree.filter((each) => each.path !== '' && (top !== '' && each.path.startsWith(top) ? each.path.slice(top.length).split('/').length === 1 : !each.path.includes('/') && `${each.path}/` !== top && !each.path.startsWith('.agora')))) {
        const key = `b2:${bucketOf()}/${one.path}`;
        await places().register.add({ root: key, key, store: 'b2', kind: 'support', state: 'open', transition: true, bytes: one.bytes, ...(one.files === undefined ? {} : { files: one.files }) }).catch((error) => { if (error.code !== 'PLACE_TAKEN') throw error; });
      }
    }
    if (before?.counted_at !== undefined && before.counted_at === (usage.at ?? usage.counted_at)) return [];
    const list = places().places().filter((each) => each.key?.startsWith('b2:') && each.state !== 'removed');
    const sizes = {};
    const found = [];
    for (const one of tree) {
      const key = `b2:${bucketOf()}/${one.path}`;
      sizes[key] = one.bytes;
      const old = before?.sizes?.[key];
      // The first time everything is as it is.
      if (before === undefined) continue;
      const grown = one.bytes - (old ?? 0);
      if (grown < 50 * GB && old !== undefined) continue;
      if (grown < GB) continue;
      // Its parts are looked at one by one where they are listed: the deepest folder that grew is the one.
      if (tree.some((each) => each !== one && each.path.startsWith(`${one.path}/`) && each.bytes - (before.sizes[`b2:${bucketOf()}/${each.path}`] ?? 0) >= grown / 2)) continue;
      const owner = list.find((each) => each.session_id !== undefined && (within(key, each.key) || within(each.key, key)));
      if (owner !== undefined || ((await exec()?.touching?.(key)) ?? []).length > 0) continue;
      let record = list.find((each) => each.key === key);
      if (record === undefined) record = await places().register.add({ root: key, key, store: 'b2', kind: guessed(one.path), purpose: `grew by ${sized(grown)} and nobody is registered for it`, bytes: one.bytes, ...(one.files === undefined ? {} : { files: one.files }), data: { found: 'upload', adopted: true, grown } }).catch((error) => { if (error.code === 'PLACE_TAKEN') return undefined; throw error; });
      found.push({ key, grown, place: record?.id });
      say(`[WARN] places: ${key} grew by ${sized(grown)}, nobody is registered for it`);
      const window = places().policy().tell;
      if (record !== undefined) await tell(window === undefined ? undefined : { window }, `${key} on B2 grew by ${sized(grown)} since ${before.at}, and nobody is registered for it. Whoever uploads it: place claim {"place":"${record.id}","kind":"work"} (support: finished, it stays), with the paper it is for and until when it is needed.`, `upload-${record.id}-${iso(now()).slice(0, 10)}`);
    }
    writeWhole(seenFile, JSON.stringify({ at: iso(now()), counted_at: usage.at ?? usage.counted_at, sizes }));
    await quota();
    return found;
  }
  /** The group's quota on the supercomputer, against the operator's line. */
  async function quota() {
    const least = places().policy().space.hpc_percent;
    for (const one of (await hpc()?.quotas?.()) ?? []) {
      if (!(one.percent >= least)) continue;
      const most = places().places().filter((each) => each.key?.startsWith('hpc:') && each.session_id !== undefined && ['open', 'closed', 'kept'].includes(each.state) && each.bytes > GB).sort((left, right) => right.bytes - left.bytes).slice(0, 3);
      for (const place of most) await tell({ session_id: place.session_id, window: place.owner }, `${one.name} on the supercomputer is ${one.percent}% full, the line is ${least}%. ${place.id} holds ${sized(place.bytes)}: ${place.location}. Close and clean what is over; nothing is removed by itself.`, `quota-${place.id}-${iso(now()).slice(0, 10)}`);
      say(`[WARN] places: ${one.name} on the supercomputer is ${one.percent}% full`);
    }
  }
  function sweep() {
    for (const name of readdirSync(dir)) if (name.startsWith('pln_')) { const path = join(dir, name); if (now() - statSync(path).mtimeMs > 60 * DAY) { rmSync(path, { force: true }); plans.delete(name.replace(/\.\w+$/, '')); } }
  }

  // -- before something is sent -----------------------------------------------
  /** What speaks against sending files of this computer out: a reason, or undefined. */
  function againstSending(files) {
    const keys = secretsIn(files.map((file) => ({ path: file.rel ?? file.path, bytes: file.bytes ?? statSync(file.path).size })));
    return keys.length === 0 ? undefined : `${keys.length} file(s) are keys or sign-ins (${keys.slice(0, 3).join(', ')}): they are not sent anywhere`;
  }
  const tops = startTops({
    bucketOf, tops: () => places().policy().cloud_tops ?? [], homeOf: (target) => hpc()?.homeOf?.(target),
    mode: () => (places().policy().record_only ? 'record' : places().policy().rules.root),
    names: async (store, path, target) => (store === 'drive' ? exec()?.drive?.names?.(path) : store === 'hpc' ? hpc()?.homeNames?.(target) : b2.list(path, { max: 5000, timeoutMs: 30_000 }).then((found) => ({ names: found.items.map((one) => one.path), whole: found.more === undefined }))),
    note: (line) => log(dataDir, [line]), now, say,
  });
  // One look at a folder for all who ask at the same time; and nobody is held up for longer than this.
  const looks = new Map();
  const OPEN_LIMIT = 15_000;
  const scopes = new Map();
  /** A Drive folder that anyone with the link can open, or one above it: its path, or undefined. When Drive cannot say, or not in time, what it said last counts; else that is told and nothing is held up. */
  async function openFolder(path, { limitMs = OPEN_LIMIT } = {}) {
    const parts = String(path).replaceAll('\\', '/').split('/').filter(Boolean);
    const levels = parts.map((each, index) => parts.slice(0, parts.length - index).join('/'));
    const asked = levels.map(async (at) => {
      let held = scopes.get(at);
      if (held === undefined || now() - held.at > 10 * 60_000) {
        if (!looks.has(at)) looks.set(at, (async () => exec()?.drive?.open?.(at))().finally(() => looks.delete(at)));
        try { held = { at: now(), open: await looks.get(at) }; if (held.open !== undefined) scopes.set(at, held); } catch (error) {
          if (held === undefined) { say(`[WARN] places: whether anyone can open ${at} on Drive could not be told (${short(error.message, 120)})`); held = {}; }
        }
      }
      return held.open === true ? at : undefined;
    });
    // One that is open is enough: the others need not have answered.
    let over;
    const late = new Promise((done) => { over = setTimeout(() => {
      const known = levels.find((at) => scopes.get(at)?.open === true);
      if (known === undefined) say(`[WARN] places: Drive did not say in time whether anyone can open ${path}: the call went on`);
      done(known);
    }, limitMs); });
    const first = new Promise((done) => { for (const each of asked) void each.then((at) => { if (at !== undefined) done(at); }); });
    return Promise.race([first, Promise.all(asked).then((all) => all.find((each) => each !== undefined)), late]).finally(() => clearTimeout(over));
  }

  /**
   * A removal asked for directly and not by a plan. What is registered goes by its plan, with the
   * checks that belong to it. What the operator set to stay, what is protected, finished or kept, and
   * the copy another one went for, does not go this way. Nobody answers: then nothing is removed.
   */
  async function againstRemoving(tool, args, given, going = () => undefined) {
    const moves = given.action === 'move';
    const run = tool === 'compute_exec';
    const live = (await places().readPlaces()).filter((each) => each.state !== 'removed');
    if ((run ? ['hpc', 'colab', 'thunder'] : [tool === 'b2_call' ? 'b2' : 'hpc']).some((store) => places().cut?.(store))) return { code: 'REGISTER_UNREAD', message: 'the register holds more folders than can be read at once, so whether it may go cannot be told and nothing was removed' };
    const bare = samePlace;
    let key;
    let home;
    if (run) key = live.find((each) => each.data?.run === given.run_id && each.data.run !== undefined && /^(hpc|colab|thunder):/.test(each.key) && !live.some((one) => one !== each && one.data?.run === given.run_id && within(each.key, one.key)))?.key;
    // The very path the removal takes.
    else if (tool === 'b2_call') { const path = storePath(given.path); if (path !== '' && bucketOf() !== undefined) key = `b2:${bucketOf()}/${path}`; } else {
      const cluster = String(given.cluster ?? 'pi');
      home = hpc()?.homeOf?.(`${cluster}${typeof given.account === 'string' && !cluster.includes('@') ? `@${given.account}` : ''}`);
      const path = String(given.path ?? '');
      const at = path.startsWith('/') ? path : home === undefined ? undefined : `${home}/${path.replace(/^~\/?/, '')}`;
      if (at !== undefined) key = `hpc:${cluster.split('@')[0]}:${posix.normalize(at).replace(/(.)\/+$/, '$1')}`;
    }
    if (key === undefined) return undefined;
    going(key);
    const target = bare(key);
    const at = live.map((place) => ({ place, key: bare(place.key) })).filter((each) => within(each.key, target) || within(target, each.key));
    const below = at.filter((each) => within(each.key, target));
    const around = at.filter((each) => !within(each.key, target));
    const names = [...new Set([key, ...at.map((each) => each.place.key)])];
    const stays = (why) => ({ code: 'STAYS', message: `${shown(key)} is not removed: ${why}` });
    const set = [...new Set(names.flatMap((each) => places().marked?.(each) ?? []))].filter((path) => { const mark = bare(locationKey(path).key ?? ''); return within(mark, target) || within(target, mark); });
    if (set.length > 0) return stays(`the operator set it to stay at the console: ${set.slice(0, 3).join(', ')}`);
    const policy = places().rules();
    for (const each of [key, ...(home !== undefined && within(target, `${target.split(':').slice(0, 2).join(':')}:${home}`) ? [`hpc:~${target.split(':').slice(2).join(':').slice(home.length)}`] : [])]) {
      const guard = protectionOf(each, policy);
      if (guard !== undefined && guard.place === undefined) return stays(`protected (${guard.note ?? shown(guard.key)})${places().listed?.(guard.key) ? '. What in there was looked through goes by a list the operator approves: place config {"release": "<a CSV with store, path, bytes>", "reason"}' : ''}`);
      const inside = protectedIn(each, policy);
      if (inside.length > 0) return stays(`it holds what is protected: ${inside.slice(0, 3).map((one) => shown(one.key)).join(', ')}`);
    }
    const own = run ? at.filter((each) => each.place.data?.run === given.run_id) : [];
    const keeps = (place) => place.state === 'kept' || place.data?.kept !== undefined;
    for (const each of around) {
      if (each.place.transition || (each.place.revise !== undefined && each.place.revise > now())) continue;
      if (keeps(each.place) || FINISHED.includes(each.place.kind)) return stays(`it lies in ${each.place.id}, ${keeps(each.place) ? 'which is kept' : 'finished results'}`);
    }
    for (const { place, key: path } of at) for (const one of Array.isArray(place.data?.keep) ? place.data.keep : []) { const rest = belowOf(one, { key: place.key }) ?? one; const held = rest === '' ? path : `${path}/${rest}`; if (within(held, target) || within(target, held)) return stays(`${one || 'all of it'} in ${place.id} is to stay, as its owner said`); }
    const held = below.find((each) => !own.includes(each) || keeps(each.place));
    if (held !== undefined && (!moves || keeps(held.place) || FINISHED.includes(held.place.kind))) {
      if (keeps(held.place)) return stays(`${held.place.id} is kept`);
      return { code: 'BY_PLACE', message: `${held.place.location} is registered (${held.place.id}, ${held.place.kind}, ${held.place.owner ?? 'nobody’s'}), and goes by place: place plan {place: "${held.place.id}"}, then clean {plan}. That looks at who uses it and where else its files are` };
    }
    for (const each of names.filter((one) => within(bare(one), target) || within(target, bare(one)))) {
      const leaning = (await places().core('relied_on', { key: each })).for.filter((pair) => within(bare(pair.copy), target) || within(target, bare(pair.copy)));
      if (leaning.length > 0) return stays(`this copy is why ${leaning.slice(0, 2).map((pair) => pair.removed).join(', ')} was removed: it is the one that stays`);
    }
    return undefined;
  }
  /**
   * Before something of the bucket goes for good, whoever orders it: whether it may go at all, every
   * file of it, and which of them Drive does not hold the same at the same path: {files, bytes,
   * only_copy | unread, note}. Those go only when whoever asks says their number: it may be waste, or
   * lie under another name. What cannot be told is a refusal; that it may go all the same while Drive
   * cannot be read, only the operator says.
   * With `yes` the place counts as going until `over()` is called: nothing else is removed meanwhile for
   * the sake of this copy. `same()`: right before it goes, whether it still may, and is as it was; `sure()`: the last
   * word, which waits for nothing and throws when it was protected meanwhile.
   */
  async function removing(path, { yes = false, only_copy: said, operator = false } = {}) {
    const key = `b2:${bucketOf()}/${storePath(path)}`;
    // What is protected from the start was let through by what is asked below, or refused there.
    const was = protectedNow(key);
    // `leans`: the copy for whose sake it may go.
    const mine = { key, leans: `drive:${storePath(path)}` };
    if (yes) leaving.add(mine);
    const over = () => leaving.delete(mine);
    try {
      const { files, ...is } = await compared(path, key, { yes, said, operator });
      const print = printOf(files);
      const still = async () => { const why = await mayGo('b2_call', {}, { path }); if (why !== undefined) throw new PlaceError(why.code, why.message, 409); };
      // Asked again after the reading, which takes its time: somebody may have said meanwhile that it stays.
      const same = async () => { await still(); const last = await read({ key }); await still(); return last.files !== undefined && printOf(last.files) === print; };
      const sure = () => { const why = leaves(mine.leans) ? COPY_LEAVES : protectedNow(key); if (why !== undefined && why !== was) throw new PlaceError('STAYS', `${shown(key)} is not removed: ${why}`, 409); };
      return { ...is, count: files.length, print, same, sure, over };
    } catch (error) { over(); throw error; }
  }
  const leaving = new Set();
  const COPY_LEAVES = 'the copy on Drive is being removed just now';
  const LEAVING_MS = 15 * 60_000;
  /** Counts some places as being removed until the answer is called: for what goes by a list (place-release.mjs). */
  const leave = (keys) => { const mine = keys.map((key) => ({ key })); for (const each of mine) leaving.add(each); return () => { for (const each of mine) leaving.delete(each); }; };
  /** Whether something is being removed just now because there is this copy, or one in or around it. */
  const leansOn = (key) => { const at = samePlace(key); return [...leaving].filter((each) => each.leans !== undefined).map((each) => samePlace(each.leans)).some((each) => within(each, at) || within(at, each)); };
  /** Whether this place, or something in or around it, is being removed directly just now. */
  const leaves = (key) => { const at = samePlace(key); return [...leaving].map((each) => samePlace(each.key)).some((each) => within(each, at) || within(at, each)); };
  /**
   * The same for files of the supercomputer, whoever orders it: `paths` is the one that was given and
   * the one the machine makes of it. `over(ended)`: whether the end is known; else it counts as going for a while.
   */
  async function removingThere({ target, paths, action, yes = false }) {
    const mine = yes ? paths.map((path) => ({ key: `hpc:${target}:${path}` })) : [];
    for (const each of mine) leaving.add(each);
    const free = () => { for (const each of mine) leaving.delete(each); };
    for (const path of paths) {
      const why = await mayGo('hpc_call', {}, { cluster: target, path, action });
      if (why !== undefined) { free(); throw new PlaceError(why.code, why.message, 409); }
    }
    return { over: (ended) => { if (ended) free(); else setTimeout(free, LEAVING_MS).unref?.(); } };
  }
  /** A cloud place by the path that is really read there. */
  const asRead = (key) => {
    const [, store, rest] = /^(b2:[^/]+\/|drive:)(.*)$/s.exec(key) ?? [];
    return store === undefined ? key.replace(/\/+$/, '') : `${store}${storePath(rest)}`;
  };
  async function compared(path, key, { yes, said, operator }) {
    const refuse = (code, message) => { throw new PlaceError(code, message, 409); };
    const why = await mayGo('b2_call', {}, { path });
    if (why !== undefined) refuse(why.code, why.message);
    const here = await read({ key });
    if (here.fault !== undefined) refuse('NOT_LISTED', `what it holds could not be listed whole (${here.fault}), so nothing was removed`);
    const sealed = here.files.find((each) => each.path.toLowerCase().includes(SEALED_NAME));
    if (sealed !== undefined) refuse('STAYS', `${shown(key)} is not removed: it holds sealed data (${sealed.path})`);
    const is = { files: here.files };
    const other = await read({ key: `drive:${storePath(path)}` });
    if (other.fault !== undefined) {
      const note = `Whether Drive has the same files could not be read (${other.fault}).${operator ? '' : ' While that is so only the operator can let it go, on the page of the bucket.'}`;
      if (yes && !(operator && said === 'unread')) refuse('ONLY_COPY', `${note} Nothing was removed: try again later`);
      return { ...is, unread: true, note };
    }
    if (yes && leaves(`drive:${storePath(path)}`)) refuse('COPY_GOES', `${COPY_LEAVES}, so nothing was removed here`);
    const there = Map.groupBy(other.files, (each) => each.path);
    const twins = (each) => (there.get(each.path) ?? []).filter((twin) => twin.bytes === each.bytes);
    const alone = here.files.filter((each) => !twins(each).some((twin) => each.sha1 && twin.sha1 === each.sha1));
    if (alone.length === 0) return { ...is, note: 'Drive has every file of it at the same path with the same content.' };
    // As large there, and nothing to compare the content by: no proof that it is the same.
    const unproven = alone.filter((each) => twins(each).some((twin) => !each.sha1 || !twin.sha1)).length;
    const note = `${alone.length} of ${here.files.length} files, ${sized(alone.reduce((sum, each) => sum + each.bytes, 0))}, are not on Drive at the same path with the same content: ${alone.slice(0, 3).map((each) => each.path).join(', ')}.${unproven === 0 ? '' : ` ${unproven} of them are as large there, without a check value to compare.`}`;
    if (yes && Number(said) !== alone.length) refuse('ONLY_COPY', `${note} Nothing was removed. Send them to Drive first (b2_call to_drive), or when they may go for good: the same call with only_copy ${alone.length}`);
    return { ...is, only_copy: alone.length, note };
  }
  /** What is registered, kept or protected there; a register that cannot be asked is a no. */
  async function mayGo(tool, args, given, going) {
    try { return await againstRemoving(tool, args, given, going); } catch (error) {
      if (error.code === 'INVALID_ARGUMENT') return { code: error.code, message: error.message };
      say(`[WARN] places: what is registered could not be asked before a removal: ${short(error.message, 160)}`);
      return { code: 'REGISTER_UNREAD', message: 'whether it may go could not be asked just now, so nothing was removed: the same call again in a minute' };
    }
  }

  /**
   * Looked at before a call that sends something to Drive or the bucket is carried out: a path
   * written wrong, a folder anyone can open. Gives {code, message} when it is refused.
   */
  async function before(tool, args = {}, who = {}) {
    const given = args.args !== null && typeof args.args === 'object' ? args.args : {};
    // A removal from the bucket (`removing`) or among the files of the supercomputer (`removingThere`) asks by itself.
    if (tool === 'hpc_call' && args.op === 'files' && ['delete', 'move'].includes(given.action)) return undefined;
    if (tool === 'compute_exec' && args.op === 'clean') {
      // When it is over is not said here: for a while nothing is removed elsewhere for the sake of it.
      let mine;
      const why = await mayGo(tool, args, given, (key) => { if (given.yes === true) { mine = { key }; leaving.add(mine); setTimeout(() => leaving.delete(mine), LEAVING_MS).unref?.(); } });
      if (why !== undefined) leaving.delete(mine);
      return why;
    }
    let drive;
    let bucket;
    if (tool === 'b2_call' && args.op === 'to_drive') drive = given.path;
    else if (tool === 'hpc_call' && args.op === 'drive' && given.action === 'copy') { if (given.direction === 'to_drive') drive = given.drive; if (given.direction === 'to_b2') bucket = given.b2 ?? given.drive; }
    else if (tool === 'compute_exec' && given.jobs !== undefined) return undefined; // one by one, as exec takes them up
    else if (tool === 'compute_exec' && ['job', 'exec'].includes(args.op) && resultsGo(given, { hpc: String(args.target).startsWith('hpc:'), bucket: bucketOf() !== undefined, job: args.op === 'job' }).drive) drive = given.results;
    if (typeof bucket === 'string' && bucketOf() !== undefined) {
      const fault = cloudPathFault(`b2:${bucketOf()}/${bucket.replaceAll('\\', '/').replace(/^\/+/, '')}`, places().rules().cloud_tops);
      if (fault !== undefined && !places().policy().record_only && places().policy().rules['cloud-path'] === 'deny') return { code: 'CLOUD_PATH', message: `${fault}. Name it ${topName()}40_RUNS/{project}/{run}, as on Drive` };
    }
    if (typeof drive === 'string' && given.public !== true && !places().policy().record_only) {
      const open = await openFolder(drive.replace(/^\/?(content\/drive\/)?MyDrive\//, ''));
      if (open !== undefined) return { code: 'PUBLIC_FOLDER', message: `anyone with the link can open ${open} on Drive: nothing was sent. If that is meant, the same call with public: true` };
    }
    const refused = await tops.before(tool, args, who);
    if (refused !== undefined) return refused;
    // Results of a job are looked at where the job is taken up (lifeOf), which also sees several at once.
    const results = tool === 'compute_exec' && args.op === 'job' && typeof given.results === 'string' ? given.results.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '') : undefined;
    const made = madeBy(tool, args, { bucket: bucketOf(), homeOf: (target) => hpc()?.homeOf?.(target) }).filter((each) => ['b2', 'drive'].includes(each.store) && each.path.replace(/\/+$/, '') !== results);
    const told = [...new Map(made.slice(0, 50).map((each) => [`${each.store}:${each.path}`, each])).values()].map((each) => against_(each, tool, who)).filter(Boolean);
    const deny = told.find((each) => each.act === 'deny');
    if (deny !== undefined) return { code: 'CLOUD_CLASS', message: `${deny.fault} Nothing was sent` };
    const notes = [...new Set(told.filter((each) => each.act === 'warn').map((each) => each.fault))];
    return notes.length === 0 ? undefined : { note: `${notes.slice(0, 3).join(' ')} Nothing was held up for it.` };
  }
  /** A run that never began left nothing behind but, maybe, an empty folder. */
  async function failed(entry) {
    const place = entry.place === undefined ? undefined : await places().register.get(entry.place);
    if (place !== undefined && place.state === 'open') await places().register.change(place.id, place.version, 'never began', { state: 'closed', closed_at: iso(now()) }, { why: short(entry.error, 200) });
  }

  return { lifeOf, started, ended, failed, before, removing, removingThere, leaves, leansOn, leave, printOf, goes, plan, clean, brief, holds: (id) => load(id) !== undefined, doc: load, same, keep: store, round, againstSending, openFolder, read, codeFolder, unfinished, waitMs };
}
