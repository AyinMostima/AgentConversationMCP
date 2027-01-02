// When AGORA does work of its own that weighs on this computer: counting folders, making lists,
// reading what finished work names, starting a conversation by its command line. The sessions and
// the operator come first. Every ten seconds it is looked how busy the processor is and how much
// memory is free; that costs nothing worth mentioning. From it:
//
//   free    all goes on, one heavy piece of AGORA's own at a time, the one that waits longest first
//   busy    the same
//   full    what nobody waits for is put off; what somebody asked for goes on
//   limit   that waits as well, for a few minutes
//
// Nothing is put off for ever: each kind has its longest wait, a longer one when it is memory that
// is short. What is put off is done later as it would have been done now: no check is left out for it.
import { cpus, freemem, totalmem } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const GB = 1024 ** 3;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
export const LEVELS = ['free', 'busy', 'full', 'limit'];

/** Up to which level it is begun at once, how long it waits above that at most, and which places it shares. */
export const KINDS = {
  // Somebody waits for it: the operator at the console, or a session that called a tool.
  asked: { upto: 2, cpu: MINUTE, memory: 5 * MINUTE, places: 'asked' },
  // A conversation started by its command line for an urgent message: some hundred MB each.
  turn: { upto: 2, cpu: 2 * MINUTE, memory: 15 * MINUTE },
  // It has its time: what was broken off, results that are looked after.
  due: { upto: 1, cpu: 30 * MINUTE, memory: 2 * HOUR, places: 'own' },
  // Nobody misses it for a while: sizes, lists, names.
  upkeep: { upto: 1, cpu: 6 * HOUR, memory: 24 * HOUR, places: 'own' },
};
const PLACES = { asked: 2, own: 1 };
const ORDER = ['asked', 'turn', 'due', 'upkeep'];

/** How full the computer is: {cpu, memory}, each a number of LEVELS. `cpu` in percent, `free` and `total` in bytes. */
export function levelsOf({ cpu, free, total, promised_free: left = Infinity, promised_total: all = 0 }, { full_cpu: full = 85, full_free_gb: least = 8 } = {}) {
  // A computer with less memory is not full all the time.
  const line = Math.min(least * GB, total * 0.15);
  return {
    cpu: cpu >= full + (100 - full) * (2 / 3) ? 3 : cpu >= full ? 2 : cpu >= full - 15 ? 1 : 0,
    // Free memory says nothing of what programs may still ask for: without that they fail, whatever is free.
    memory: free < line / 2 || left < all * 0.04 ? 3 : free < line || left < all * 0.08 ? 2 : free < line * 1.5 || left < all * 0.12 ? 1 : 0,
  };
}

const times = () => cpus().reduce((sum, { times: each }) => { const all = each.user + each.nice + each.sys + each.idle + each.irq; return { all: sum.all + all, idle: sum.idle + each.idle }; }, { all: 0, idle: 0 });
/** The computer since the look before: {cpu, free, total}. */
export function computerWatch() {
  let before = times();
  return () => {
    const at = times();
    const all = at.all - before.all;
    const cpu = all <= 0 ? 0 : 100 * (1 - (at.idle - before.idle) / all);
    before = at;
    return { cpu: Math.min(100, Math.max(0, cpu)), free: freemem(), total: totalmem() };
  };
}

/** The time, as it goes on whatever somebody sets the clock to: a wait is not longer for it. */
const steadily = () => performance.timeOrigin + performance.now();
/**
 * `limits()` -> {full_cpu, full_free_gb}, as the operator set them. `look()` -> {cpu, free, total}.
 * With `everyMs: 0` nothing is looked at by itself (tests call `sample`).
 */
export function startPace({ limits = () => ({}), look = computerWatch(), everyMs = 10 * SECOND, now = steadily, say = () => undefined } = {}) {
  const samples = [];
  const levels = [];
  const waiting = new Map();
  const running = new Map();
  const last = new Map();
  let own = { at: now(), used: process.cpuUsage(), cpu: 0 };
  const delay = monitorEventLoopDelay({ resolution: 40 });
  let held = 0;
  let worst = 0;
  let stopped = false;
  let promised;

  function sample() {
    const at = now();
    samples.push({ at, ...look(), ...(promised !== undefined && at - promised.at < 5 * MINUTE ? promised.of : {}) });
    while (samples.length > 1 && at - samples[0].at > 30 * SECOND) samples.shift();
    // The processor by the mean of half a minute, memory as it is now.
    const cpu = samples.reduce((sum, each) => sum + each.cpu, 0) / samples.length;
    levels.push({ at, ...levelsOf({ ...samples.at(-1), cpu }, limits()) });
    // Fuller counts at once, emptier once it has been so for half a minute.
    while (levels.length > 1 && at - levels[0].at > 30 * SECOND) levels.shift();
    if (at - own.at >= 9 * SECOND) {
      const used = process.cpuUsage(own.used);
      own = { at, used: process.cpuUsage(), cpu: ((used.user + used.system) / 1000 / (at - own.at)) * 100 };
      // The looks themselves lie this far apart.
      held = Math.max(0, delay.percentile(99) / 1e6 - 40);
      worst = Math.max(0, delay.max / 1e6 - 40);
      delay.reset();
    }
    next();
  }
  const level = () => levels.reduce((top, each) => ({ cpu: Math.max(top.cpu, each.cpu), memory: Math.max(top.memory, each.memory) }), { cpu: 0, memory: 0 });
  /** How long what came at `since` still has to wait for the computer; 0: no longer. */
  function left(kind, since) {
    const rule = KINDS[kind];
    const is = level();
    return Math.max(0, (is.cpu > rule.upto ? rule.cpu : 0) - (now() - since), (is.memory > rule.upto ? rule.memory : 0) - (now() - since));
  }

  const taken = (places) => [...running.values()].filter((each) => KINDS[each.kind].places === places).length;
  const before = (one, other) => ORDER.indexOf(one.kind) - ORDER.indexOf(other.kind) || one.since - other.since || one.number - other.number;
  /** What asks again each round and has stopped asking needs it no longer. */
  const forget = () => { for (const [name, each] of waiting) if (each.asked !== undefined && now() - each.asked > 3 * MINUTE) waiting.delete(name); };
  function may(entry) {
    const { places } = KINDS[entry.kind];
    if (running.has(entry.name) || taken(places) >= PLACES[places] || left(entry.kind, entry.since) > 0) return false;
    return ![...waiting.values()].some((each) => each !== entry && KINDS[each.kind].places === places && before(each, entry) < 0 && !running.has(each.name) && left(each.kind, each.since) === 0);
  }
  let number = 0;
  // It has its place from the moment it is called: whoever is looked at next sees that it is taken.
  async function start(entry, work) {
    waiting.delete(entry.name);
    const mine = { name: entry.name, kind: entry.kind, since: now() };
    running.set(entry.name, mine);
    try { return await work(); } finally {
      running.delete(entry.name);
      last.set(entry.name, { at: now(), ms: now() - mine.since });
      while (last.size > 60) last.delete(last.keys().next().value);
      next();
    }
  }
  function next() {
    forget();
    if (stopped) return;
    for (const entry of [...waiting.values()].sort(before)) if (waiting.get(entry.name) === entry && may(entry)) entry.go();
  }

  /**
   * For what asks again each round: begins it when it is its turn and the computer has room, and
   * answers with its promise. Otherwise undefined: it is kept as it was asked for last, and begins by
   * itself once it can, before the next round puts what goes first in its way again.
   */
  function begin(name, kind, work) {
    forget();
    // The one under way is this one: it does not wait for itself.
    if (stopped || running.has(name)) return undefined;
    // Somebody waits for it under this name already: that one begins, and is answered.
    if (waiting.get(name)?.fail !== undefined) return undefined;
    const entry = waiting.get(name) ?? { name, kind, since: now(), number: number += 1 };
    Object.assign(entry, { kind, asked: now(), go: () => { start(entry, work).catch((error) => say(`[WARN] ${name}: ${error.message}`)); } });
    waiting.set(name, entry);
    return may(entry) ? start(entry, work) : undefined;
  }
  /** For what is done once: waits until it may begin. Asked for under the same name again, both wait for their turn. */
  async function run(name, kind, work) {
    if (stopped) throw new Error('the service is stopping');
    let key = name;
    for (let again = 2; waiting.has(key) || running.has(key); again += 1) key = `${name} ${again}`;
    const entry = { name: key, kind, since: now(), number: number += 1 };
    return new Promise((done, fail) => {
      Object.assign(entry, { go: () => { start(entry, work).then(done, fail); }, fail });
      waiting.set(key, entry);
      if (may(entry)) entry.go();
    });
  }
  /** Somebody waits by now for what was put off: it is asked for from here on. */
  function raise(name, kind) {
    const entry = waiting.get(name);
    if (entry === undefined || ORDER.indexOf(kind) >= ORDER.indexOf(entry.kind)) return;
    Object.assign(entry, { kind, since: now() });
    next();
  }
  /** Seconds what is to be started as a conversation has to be old to be started now: 0 while there is room. */
  const patience = (kind = 'turn') => Math.ceil(left(kind, now()) / SECOND);

  const iso = (ms) => new Date(ms).toISOString();
  function view() {
    forget();
    const is = level();
    const top = Math.max(is.cpu, is.memory);
    const seen = samples.at(-1);
    return {
      level: LEVELS[top], why: top === 0 ? null : is.memory >= is.cpu ? 'memory' : 'cpu',
      cpu: seen === undefined ? null : Math.round(samples.reduce((sum, each) => sum + each.cpu, 0) / samples.length),
      free_gb: seen === undefined ? null : Math.round((seen.free / GB) * 10) / 10, total_gb: seen === undefined ? null : Math.round(seen.total / GB),
      running: [...running.values()].map((each) => ({ name: each.name, kind: each.kind, since: iso(each.since) })),
      waiting: [...waiting.values()].sort(before).map((each) => { const wait = left(each.kind, each.since); return { name: each.name, kind: each.kind, since: iso(each.since), for: wait > 0 ? 'computer' : 'turn', ...(wait > 0 ? { latest: iso(now() + wait) } : {}) }; }),
      last: Object.fromEntries([...last].map(([name, each]) => [name, { at: iso(each.at), seconds: Math.round(each.ms / 100) / 10 }])),
      // The service itself: percent of one core, its memory, and how long it let others wait (99 of 100 looks, and the worst).
      own: { cpu: Math.round(own.cpu * 10) / 10, memory: process.memoryUsage.rss(), delay_ms: Math.round(held), worst_ms: Math.round(worst) },
    };
  }

  sample();
  const timer = everyMs > 0 ? setInterval(() => { try { sample(); } catch (error) { say(`[WARN] pace: ${error.message}`); } }, everyMs) : undefined;
  timer?.unref?.();
  if (everyMs > 0) delay.enable();
  return {
    begin, run, raise, patience, view, sample, level,
    /** What all programs together may still ask for, from whoever looked. */
    note: ({ promised_free, promised_total } = {}) => { if (promised_free >= 0 && promised_total > 0) promised = { at: now(), of: { promised_free, promised_total } }; },
    stop() { stopped = true; clearInterval(timer); delay.disable(); for (const each of waiting.values()) each.fail?.(new Error('the service is stopping')); waiting.clear(); },
  };
}

/** For a part that is used without the others (tests, a script): everything begins at once. */
export const noPace = { begin: (_name, _kind, work) => work(), run: async (_name, _kind, work) => work(), raise: () => undefined, patience: () => 0, view: () => undefined, stop: () => undefined };
