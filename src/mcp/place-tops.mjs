// The first level of the cloud: the bucket, Drive, the folder both keep everything in, and the
// home folders on the supercomputer. As in the root of a drive here, only the operator makes
// something new there. Looked at before a cloud tool is carried out, by what the call itself names
// and by the commands and programs in it; what cannot be told is let through.
import { within } from './place-paths.mjs';
import { effectsOf } from './place-rules.mjs';

// The far side as two drives, so that its commands are read by the same rules: Drive's folder and the home folder.
const DRIVE = 'y:';
const HOME = 'x:';
// The folder of Drive a job asked for, by one plain word: its name may hold spaces.
const MOUNT = '@mount';
const NOTHING = { exists: () => false, isDir: () => false };
const text = (value) => (typeof value === 'string' ? value : '');
const clean = (path) => text(path).replaceAll('\\', '/').replace(/^\/?(content\/drive\/)?My ?Drive(\/|$)/i, '').replace(/^\/+/, '');

/**
 * Where the results of a job or a command go: {b2, drive}. On Colab and Thunder to the bucket (to
 * Drive while there is none); on the supercomputer they stay there. What is important goes to both,
 * and so does what is to be kept, unless the call says otherwise.
 */
export function resultsGo(given, { hpc = false, bucket = true, job = true } = {}) {
  if (typeof given.results !== 'string') return { b2: false, drive: false };
  // What is kept goes to both only for a job: a command that is waited for is asked for it in so many words.
  const twice = given.important === true || (job && given.important === undefined && given.keep !== undefined && given.keep !== 'trial');
  return { b2: bucket && (!hpc || twice), drive: twice || (!hpc && !bucket) };
}

/** What a call to a cloud tool would make. The jobs of a list are looked at one by one, each as a call of its own.
 * [{store: 'b2' | 'drive' | 'hpc', path, target?, loose?}], paths from the first level on; loose: how it is written, large or small, is not known. */
export function madeBy(tool, args, { bucket, homeOf = () => undefined } = {}) {
  const given = args.args !== null && typeof args.args === 'object' ? args.args : {};
  const found = [];
  const add = (store, path, more = {}) => { if (path !== '') found.push({ store, path, ...more }); };
  const target = text(args.target);
  // The account is part of the target, or said beside it: each has a home folder of its own.
  const hpc = target.startsWith('hpc:') ? `${target.slice(4)}${typeof given.account === 'string' && !target.includes('@') ? `@${given.account}` : ''}` : undefined;
  const home = hpc === undefined ? undefined : homeOf(hpc);
  const there = (path) => {
    let at = text(path).replace(/\/content\/drive\/My\\? ?Drive(?=$|[\s/'"`;|&)])/g, DRIVE);
    if (home !== undefined && home.length > 3) at = at.replaceAll(home, HOME);
    // Drive, or the folder of it a job on the supercomputer asked for, is at $DRIVE_DIR there.
    if (hpc !== undefined && given.drive !== undefined && given.drive !== null) at = at.replace(/\$(DRIVE_DIR\b|\{DRIVE_DIR\})/g, `${DRIVE}/${MOUNT}`);
    return at;
  };
  const env = hpc === undefined ? {} : { HOME };
  const read = (call) => {
    for (const effect of effectsOf({ client: 'cloud', ...call }, { home: hpc === undefined ? undefined : HOME, env, disk: NOTHING })) {
      if (!['make', 'write', 'upload'].includes(effect.kind) || effect.key === undefined || effect.unsure || effect.guess || effect.existing) continue;
      if (within(effect.key, `${DRIVE}/${MOUNT}`)) add('drive', `${clean(given.drive.folder).replace(/\/+$/, '')}${effect.key.slice(MOUNT.length + 3)}`.replace(/^\//, ''), { loose: true });
      else if (effect.key.startsWith(`${DRIVE}/`)) add('drive', effect.key.slice(3), { loose: true });
      else if (hpc !== undefined && effect.key.startsWith(`${HOME}/`)) add('hpc', effect.key.slice(3), { target: hpc, loose: true });
      else if (effect.key.startsWith('drive:')) add('drive', effect.key.slice(6));
      else if (bucket !== undefined && effect.key.startsWith(`b2:${bucket}/`)) add('b2', effect.key.slice(bucket.length + 4));
    }
  };
  const program = (code) => {
    // A notebook's own lines: !mkdir x.
    const lines = code.split('\n');
    const shell = lines.filter((line) => /^\s*!/.test(line)).map((line) => line.replace(/^\s*!/, '')).join('\n');
    read({ tool: 'interact_with_process', input: { input: lines.filter((line) => !/^\s*[!%]/.test(line)).join('\n') } });
    if (shell !== '') read({ tool: 'bash', input: { command: shell } });
  };
  if (tool === 'b2_call' && args.op === 'to_drive') add('drive', clean(given.path));
  if (tool === 'hpc_call' && args.op === 'drive' && given.action === 'copy') {
    if (given.direction === 'to_drive') add('drive', clean(given.drive));
    if (given.direction === 'to_b2') add('b2', clean(given.b2 ?? given.drive));
  }
  if (tool === 'hpc_call' && args.op === 'files' && ['mkdir', 'move', 'copy'].includes(given.action)) {
    const cluster = `${text(given.cluster) || 'pi'}${typeof given.account === 'string' && !text(given.cluster).includes('@') ? `@${given.account}` : ''}`;
    const base = homeOf(cluster);
    const path = text(given.action === 'mkdir' ? given.path : given.to);
    const below = path.startsWith('~/') ? path.slice(2) : !path.startsWith('/') ? path : base !== undefined && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : '';
    add('hpc', below, { target: cluster });
  }
  if (tool === 'compute_exec') {
    if (given.jobs !== undefined) return found;
    if (['job', 'exec'].includes(args.op)) {
      const goes = resultsGo(given, { hpc: hpc !== undefined, bucket: bucket !== undefined, job: args.op === 'job' });
      if (goes.b2) add('b2', clean(given.results));
      if (goes.drive) add('drive', clean(given.results));
    }
    if (args.op === 'upload') {
      const to = there(given.to).replace(/^~\//, `${HOME}/`);
      if (to.startsWith(`${DRIVE}/`)) add('drive', to.slice(3)); else if (hpc !== undefined && to.startsWith(`${HOME}/`)) add('hpc', to.slice(3), { target: hpc });
    }
    if (typeof given.command === 'string') {
      if (given.python === true) program(there(given.command)); else read({ tool: 'bash', input: { command: there(given.command) }, ...(typeof given.cwd === 'string' ? { cwd: there(given.cwd) } : {}) });
    }
  }
  if (tool === 'colab_call' && args.tool === 'run_code') { if (/^(bash|sh|shell)$/i.test(text(given.language))) read({ tool: 'bash', input: { command: there(given.code) } }); else program(there(given.code)); }
  return found;
}

/**
 * names(store, path, target) -> the names directly there, or {names, whole: false} when there are
 * more, or undefined when it cannot be told. mode() -> what the rule for roots says now; note(line)
 * writes down what was refused or seen. A cloud that takes longer than limitMs to say holds nobody up.
 */
export function startTops({ names, tops, bucketOf = () => undefined, homeOf, mode, note = () => undefined, say = () => undefined, now = () => Date.now(), limitMs = 15_000 }) {
  const held = new Map();
  const asking = new Map();
  const ask = (key, ...what) => {
    if (!asking.has(key)) asking.set(key, (async () => names(...what))().catch(() => undefined).finally(() => asking.delete(key)));
    return asking.get(key);
  };
  /** Whether a name is there. Asked anew when it is missing from a list more than some seconds old. */
  async function there(store, path, target, name, loose) {
    const key = `${store}|${target ?? ''}|${path}`;
    // All three tell large letters from small ones.
    const has = (one) => one.names.has(name) || (loose === true && one.low.has(name.toLowerCase()));
    let one = held.get(key);
    if (one !== undefined && has(one) && now() - one.at < 30 * 60_000) return true;
    if (one === undefined || now() - one.at > 5_000) {
      const list = await ask(key, store, path, target);
      if (list === undefined) return undefined;
      const all = (Array.isArray(list) ? list : list.names).map(String);
      one = { at: now(), names: new Set(all), low: new Set(all.map((each) => each.toLowerCase())), whole: list.whole !== false };
      held.delete(key);
      held.set(key, one);
      // The one asked about longest ago goes first.
      if (held.size > 200) held.delete(held.keys().next().value);
    }
    return has(one) ? true : one.whole ? false : undefined;
  }
  /** What of a call would be new in a first level: {where, name, below?}, or undefined. */
  async function newIn(made) {
    for (const { store, path, target, loose } of made) {
      const parts = path.split('/').filter((part) => part !== '' && part !== '.');
      if (parts.length === 0 || parts.includes('..') || /[*?$]/.test(parts[0])) continue;
      // What programs keep for themselves in a home folder, and AGORA's own marks.
      if (store === 'hpc' ? /^\.|^agora$/i.test(parts[0]) : /^\.agora/.test(parts[0])) continue;
      const top = store === 'hpc' ? undefined : tops().find((each) => each.startsWith(`${store}:`))?.split(/[:/]/).at(-1);
      const inTop = top !== undefined && (parts[0] === top || (loose === true && parts[0].toLowerCase() === top.toLowerCase()));
      if (inTop && parts.length === 1) continue;
      const name = inTop ? parts[1] : parts[0];
      if (await there(store, inTop ? top : '', target, name, loose) !== false) continue;
      return { store, name, target, top, in: inTop ? top : undefined };
    }
    return undefined;
  }
  /** Writes down what would be new; gives the words for where. */
  function written(fresh, tool, who, does) {
    const where = fresh.store === 'hpc' ? `the home folder on hpc:${fresh.target}` : `${fresh.in ?? 'the first level'} ${fresh.in === undefined ? 'of' : 'on'} ${fresh.store === 'b2' ? 'the bucket' : 'Drive'}`;
    note({ at: new Date(now()).toISOString(), client: who.client ?? null, ...(who.session === undefined ? {} : { session: who.session }), tool, rule: 'root', act: does, sure: true, key: `${fresh.store === 'hpc' ? `hpc:${fresh.target}:~/` : `${fresh.store}:${fresh.store === 'b2' ? `${bucketOf()}/` : ''}${fresh.in === undefined ? '' : `${fresh.in}/`}`}${fresh.name}` });
    return where;
  }
  /** Before a cloud tool is carried out: {code, message} when it is refused. */
  async function before(tool, args, who = {}) {
    const does = mode();
    if (does === 'off') return undefined;
    const made = madeBy(tool, args, { bucket: bucketOf(), homeOf });
    if (made.length === 0) return undefined;
    // What is only written down is looked up beside the call, which goes on at once.
    if (does !== 'deny') { void newIn(made).then((fresh) => { if (fresh !== undefined) written(fresh, tool, who, does); }).catch(() => undefined); return undefined; }
    let over;
    const fresh = await Promise.race([newIn(made), new Promise((done) => { over = setTimeout(() => { say(`[WARN] places: the cloud did not say in time what is in its first level: ${tool} went on, ${made.slice(0, 3).map((each) => `${each.store}:${each.path}`).join(', ')}`); done(); }, limitMs); })]).finally(() => clearTimeout(over));
    if (fresh === undefined) return undefined;
    const where = written(fresh, tool, who, does);
    return { code: 'CLOUD_ROOT', message: `${fresh.name} would be new in ${where}: only the operator makes something there. ${fresh.store === 'hpc' ? 'Use ~/agora/work, or the run’s own folder ($RESULTS_DIR)' : `Put it below a folder that exists, such as ${fresh.top === undefined ? '' : `${fresh.top}/`}40_RUNS/{project}/{run}`}. Nothing was done` };
  }
  return { before, newIn };
}
