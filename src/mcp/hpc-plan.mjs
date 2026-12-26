// What the supercomputer offers, what a job asks of it, and what that comes to: pure functions.
//
// Queues, hosts and proxies as https://docs.hpc.sjtu.edu.cn states them (read 2026-12-20), and as
// Slurm there has them where it is more exact: `per_core_mb` is what a core brings and the most it
// may have (DefMemPerCPU = MaxMemPerCPU), a little under the documented GB. `hours` is the running
// time of the documents; what Slurm says goes before it. The platform extends it by mail only.
//
// Both platforms are partitions of one Slurm: either login node shows all queues and jobs. Each
// queue belongs to one platform here (homeOfQueue), so that nothing is listed or counted twice.

// grade: how strong the machines of a queue are among those of its kind (with or without cards).
export const CLUSTERS = {
  pi: {
    title: 'π 2.0',
    login: 'pilogin.hpc.sjtu.edu.cn',
    data: 'data.hpc.sjtu.edu.cn',
    proxy: 'http://proxy.pi.sjtu.edu.cn:3004',
    // The store its home folders are on, as the platform's quota service names it.
    store: 'lustre',
    cpuQueue: 'cpu',
    gpuQueue: 'dgx2',
    queues: {
      cpu: { cores: 40, mem_gb: 160, per_core_gb: 4, per_core_mb: 4096, hours: 168, grade: 1 },
      huge: { cores: 80, mem_gb: 2800, per_core_gb: 35, per_core_mb: 35840, hours: 48, max_nodes: 1, grade: 2 },
      // Slurm there refuses fewer than 20 cores: "Please submit to huge or cpu partition".
      '192c6t': { cores: 192, mem_gb: 5952, per_core_gb: 31, per_core_mb: 31483, hours: 48, max_nodes: 1, grade: 3, min_cpus: 20, min_mem_gb: 1536 },
      dgx2: { cores: 96, mem_gb: 1440, per_core_gb: 15, per_core_mb: 15360, hours: 72, gpus: 16, gpu: 'V100 32G', cores_per_gpu: 6, grade: 1 },
      arm128c256g: { cores: 128, mem_gb: 244, per_core_gb: 1.9, per_core_mb: 1950, hours: 168, arm: true },
      debug: { cores: 40, mem_gb: 160, per_core_gb: 4, per_core_mb: 4096, hours: 1 / 3, max_nodes: 2, test_only: true },
      debugarm: { cores: 128, mem_gb: 244, per_core_gb: 1.9, per_core_mb: 1950, hours: 1 / 3, max_nodes: 1, test_only: true, arm: true },
    },
    others: ['scnet_arm'],
  },
  siyuan: {
    title: '思源一号',
    login: 'sylogin.hpc.sjtu.edu.cn',
    data: 'sydata.hpc.sjtu.edu.cn',
    proxy: 'http://proxy2.pi.sjtu.edu.cn:3128',
    store: 'gpfs',
    cpuQueue: '64c512g',
    gpuQueue: 'a100',
    queues: {
      '64c512g': { cores: 64, mem_gb: 512, per_core_gb: 8, per_core_mb: 8000, hours: 168, grade: 2 },
      a100: { cores: 64, mem_gb: 512, per_core_gb: 8, per_core_mb: 8000, hours: 72, gpus: 4, gpu: 'A100 40G', cores_per_gpu: 16, grade: 2 },
      // One node, open to every account though the documents leave it out; its price is its own.
      a800: { cores: 64, mem_gb: 500, per_core_gb: 7.8, per_core_mb: 8000, hours: 72, max_nodes: 1, gpus: 4, gpu: 'A800 80G', cores_per_gpu: 16, grade: 3, own_price: true },
      debug64c512g: { cores: 64, mem_gb: 512, per_core_gb: 8, per_core_mb: 8000, hours: 1, max_nodes: 2, test_only: true },
      // Its cards are cut into 28 small ones of 5 GB; Slurm takes jobs there with that QOS only.
      debuga100: { cores: 64, mem_gb: 512, per_core_gb: 8, per_core_mb: 8000, hours: 1 / 3, max_nodes: 1, gpus: 28, gpu: 'A100 1/7 5G', cores_per_gpu: 1, qos: 'debug', test_only: true },
    },
    others: ['small', 'win32'],
  },
};

/** The platform a queue belongs to; one nobody described belongs to pi, the main one. */
export function homeOfQueue(queue) {
  const name = String(queue ?? '').split(',')[0].replace(/\*$/, '');
  return Object.keys(CLUSTERS).find((cluster) => CLUSTERS[cluster].queues[name] !== undefined || CLUSTERS[cluster].others.includes(name)) ?? 'pi';
}

/**
 * Ready-made sizes that fit the platform's nodes: a job names one (preset) and changes what it
 * needs changed. cpus, gpus and mem_gb are per node; left out, they follow from the queue. The
 * strongest stand first.
 */
export const PRESETS = {
  pi: {
    'gpu-8': { queue: 'dgx2', gpus: 8 },
    'gpu-4': { queue: 'dgx2', gpus: 4 },
    gpu: { queue: 'dgx2', gpus: 1 },
    'many-cores': { queue: '192c6t', cpus: 96 },
    'cpu-node': { queue: 'cpu', cpus: 40 },
    bigmem: { queue: 'huge', cpus: 8 },
    cpu: { queue: 'cpu', cpus: 8 },
    arm: { queue: 'arm128c256g', cpus: 32 },
    test: { queue: 'debug', cpus: 4, hours: 0.3 },
  },
  siyuan: {
    'gpu-80g': { queue: 'a800', gpus: 1 },
    'gpu-node': { queue: 'a100', gpus: 4 },
    gpu: { queue: 'a100', gpus: 1 },
    'cpu-node': { queue: '64c512g', cpus: 64 },
    cpu: { queue: '64c512g', cpus: 8 },
    test: { queue: 'debug64c512g', cpus: 4, hours: 0.5 },
    'test-gpu': { queue: 'debuga100', gpus: 1, hours: 0.3 },
  },
};

export class PlanError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const round = (n, digits = 2) => Number(Number(n || 0).toFixed(digits));

/** "2-03:00:00", "03:00:00", "20:00", "UNLIMITED" in hours; null when it is no length of time. */
export function slurmHours(text) {
  const match = /^(?:(\d+)-)?(\d+)(?::(\d+))?(?::(\d+))?$/.exec(String(text ?? '').trim());
  if (!match) return null;
  const [, days, a, b, c] = match;
  if (days !== undefined) return Number(days) * 24 + Number(a) + Number(b ?? 0) / 60 + Number(c ?? 0) / 3600;
  if (c !== undefined) return Number(a) + Number(b) / 60 + Number(c) / 3600;
  return Number(a) / 60 + Number(b ?? 0) / 3600;
}

/** Hours as Slurm takes them: D-HH:MM:00. */
export function slurmTime(hours) {
  const minutes = Math.max(1, Math.round(Number(hours) * 60));
  const two = (n) => String(n).padStart(2, '0');
  return `${Math.floor(minutes / 1440)}-${two(Math.floor((minutes % 1440) / 60))}:${two(minutes % 60)}:00`;
}

/** "23.3G", "4000M", "1234K", "160Gn" in GB; null when empty. */
export function slurmGb(text) {
  const match = /^([\d.]+)([KMGTP]?)/i.exec(String(text ?? '').trim());
  if (!match || match[1] === '') return null;
  const power = { '': 1 / 1024 ** 3, K: 1 / 1024 ** 2, M: 1 / 1024, G: 1, T: 1024, P: 1024 ** 2 }[match[2].toUpperCase()];
  return round(Number(match[1]) * power, 3);
}

/** A moment as Slurm prints it: seconds since 1970, or the cluster's own clock (UTC+8). Null when unknown. */
export function slurmAt(text) {
  const value = String(text ?? '').trim();
  if (/^\d{9,11}$/.test(value)) return Number(value) * 1000;
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?$/.test(value)) return Date.parse(`${value}+08:00`);
  return null;
}

/** How many GPUs a TRES or gres text names: "gres/gpu=4", "gpu:tesla:2(IDX:0-1)". */
export function gpusIn(text) {
  const tres = /gres\/gpu=(\d+)/.exec(text ?? '');
  if (tres) return Number(tres[1]);
  const gres = /gpu(?::[A-Za-z][\w.-]*)?[:=](\d+)/.exec(text ?? '');
  return gres ? Number(gres[1]) : 0;
}

const lines = (text) => String(text ?? '').split('\n').filter((line) => line.trim() !== '');

/** A node as Slurm puts it ("mixed-", "drained*", "alloc") in one of: idle, mixed, full, out. */
const nodeState = (text) => {
  const word = String(text ?? '').toLowerCase();
  if (/drain|drng|down|fail|inval|maint|boot|unk|no_respond|power/.test(word)) return 'out';
  return /^(idle|plan)/.test(word) ? 'idle' : /^mix/.test(word) ? 'mixed' : /^(alloc|comp)/.test(word) ? 'full' : 'out';
};

/** sinfo '%P|%a|%l|%D|%T|%c|%m|%G|%C' (one line per queue and node state) as one entry per queue. */
export function parseSinfo(text, gpuText = '') {
  const queues = {};
  for (const line of lines(text)) {
    const [name, up, limit, nodes, state, cores, memory, gres, cpus] = line.split('|');
    if (cpus === undefined) continue;
    const key = name.replace(/\*$/, '');
    const [used, idle, , total] = cpus.split('/').map(Number);
    const entry = (queues[key] ??= { up: up === 'up', hours: slurmHours(limit), nodes: 0, cores: parseInt(cores, 10) || 0, mem_gb: round(parseInt(memory, 10) / 1024, 0), gpus: 0, used_cpus: 0, idle_cpus: 0, total_cpus: 0, states: {} });
    entry.nodes += Number(nodes) || 0;
    // Nodes of one queue differ (a card taken out): the fullest one is the most a job may ask for.
    entry.gpus = Math.max(entry.gpus, gpusIn(gres));
    const kind = nodeState(state);
    entry.states[kind] = (entry.states[kind] ?? 0) + (Number(nodes) || 0);
    entry.used_cpus += used || 0;
    entry.idle_cpus += idle || 0;
    entry.total_cpus += total || 0;
  }
  // Per node: '<queue> <idle cores> <free MB> <gres> <gres used> <state>' (or, older, '<queue> <gres>
  // <gres used> <state>'): what one job could have on one node at this moment.
  for (const line of lines(gpuText)) {
    const words = line.trim().split(/\s+/);
    const [name, idle, freeMb, all, taken, state] = words.length >= 6 ? words : [words[0], undefined, undefined, ...words.slice(1)];
    const entry = queues[String(name).replace(/\*$/, '')];
    if (entry === undefined || taken === undefined) continue;
    const gpus = gpusIn(all);
    if (gpus > 0) {
      entry.total_gpus = (entry.total_gpus ?? 0) + gpus;
      entry.idle_gpus ??= 0;
    }
    if (state !== undefined && nodeState(state) === 'out') continue;
    const freeGpus = Math.max(0, gpus - gpusIn(taken));
    if (gpus > 0) entry.idle_gpus += freeGpus;
    if (idle === undefined) continue;
    entry.free ??= [];
    if (Number(idle) > 0) entry.free.push([Number(idle), Math.max(0, Number(freeMb) || 0), freeGpus, nodeState(state) === 'idle' ? 1 : 0]);
  }
  for (const entry of Object.values(queues)) {
    if (entry.free === undefined) continue;
    entry.idle_nodes = entry.free.filter((one) => one[3] === 1).length;
    // The roomiest first; a few hundred are plenty to judge by.
    entry.free = entry.free.sort((a, b) => b[0] - a[0] || b[1] - a[1]).slice(0, 300);
  }
  return queues;
}

/** squeue '%i|%P|%T|%C|%m|%b|%M|%l|%V|%S|%D|%r|%j' of this account. */
export function parseSqueue(text) {
  return lines(text).map((line) => {
    const [id, queue, state, cpus, memory, gres, , limit, submitted, starts, nodes, reason, ...name] = line.split('|');
    return {
      id, queue, state,
      name: name.join('|'),
      cpus: Number(cpus) || 0,
      mem_gb: slurmGb(memory),
      gpus: gpusIn(gres) * (Number(nodes) || 1),
      nodes: Number(nodes) || 1,
      hours: slurmHours(limit),
      submitted_at: slurmAt(submitted),
      starts_at: slurmAt(starts),
      reason: state === 'PENDING' ? reason : undefined,
    };
  }).filter((job) => /^\d/.test(job.id));
}

/** sacct -X 'JobID|Partition|State|AllocCPUS|ElapsedRaw|AllocTRES|Start|End' of this account. */
export function parseSacct(text) {
  return lines(text).map((line) => {
    const [id, queue, state, cpus, elapsed, tres, start, end] = line.split('|');
    return { id, queue, state: String(state).split(' ')[0], cpus: Number(cpus) || 0, seconds: Number(elapsed) || 0, gpus: gpusIn(tres), start: slurmAt(start), end: slurmAt(end) };
  }).filter((row) => /^\d/.test(row.id) && row.start !== null);
}

/**
 * What the account used between two moments (ms). A GPU queue is counted by card-hours, the
 * others by core-hours; `prices` is yuan per such hour by "<cluster>/<queue>". Queues without a
 * price are named in `unpriced` and are not in `yuan`.
 */
export function usageBetween(rows, since, now, prices = {}) {
  const queues = {};
  for (const row of rows) {
    const from = Math.max(row.start, since);
    const to = Math.min(row.end ?? now, now, row.start + (row.end === null ? Infinity : row.seconds * 1000));
    const hours = Math.max(0, to - from) / 3600_000;
    if (hours === 0) continue;
    const key = `${row.cluster}/${row.queue}`;
    const entry = (queues[key] ??= { queue: key, jobs: 0, unit: row.gpus > 0 ? 'gpu' : 'core', hours: 0 });
    entry.jobs += 1;
    entry.hours += hours * (row.gpus > 0 ? row.gpus : row.cpus);
  }
  const by_queue = Object.values(queues).map((entry) => ({ ...entry, hours: round(entry.hours), yuan: Number.isFinite(prices[entry.queue]) ? round(entry.hours * prices[entry.queue]) : null }));
  const sum = (list, field) => round(list.reduce((total, entry) => total + (entry[field] ?? 0), 0));
  return {
    core_hours: sum(by_queue.filter((entry) => entry.unit === 'core'), 'hours'),
    gpu_hours: sum(by_queue.filter((entry) => entry.unit === 'gpu'), 'hours'),
    yuan: sum(by_queue, 'yuan'),
    unpriced: by_queue.filter((entry) => entry.yuan === null).map((entry) => entry.queue),
    by_queue,
  };
}

/**
 * What the site has still to bill: it takes a job off whole, on the day it ended, so everything that
 * ended from `settled` on and what runs now counts from its beginning.
 */
export function usageUnsettled(rows, settled, now, prices = {}) {
  return usageBetween(rows.filter((row) => row.start > 0 && (row.end === null || row.end >= settled)), 0, now, prices);
}

/** What one hour of these resources costs in yuan, or null without a price. */
export function yuanPerHour(prices, cluster, queue, { cpus, gpus }) {
  const price = prices?.[`${cluster}/${queue}`];
  return Number.isFinite(price) ? round(price * (gpus > 0 ? gpus : cpus), 4) : null;
}

const wholeNumber = (value, name, low, high) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < low || n > high) throw new PlanError('INVALID_ARGUMENT', `${name} is a whole number from ${low} to ${high}`);
  return n;
};

/** "1-20%4", "1,3,7", "0-100:10" as {text, count, at_once}. */
export function parseArray(value) {
  const text = String(value).replaceAll(' ', '');
  const [list, most, ...rest] = text.split('%');
  if (rest.length > 0) throw new PlanError('INVALID_ARGUMENT', 'array is such as "1-20%4": one % at most');
  let count = 0;
  for (const part of list.split(',')) {
    const match = /^(\d{1,7})(?:-(\d{1,7})(?::(\d{1,5}))?)?$/.exec(part);
    if (!match || (match[2] !== undefined && Number(match[2]) < Number(match[1])) || match[3] === '0') throw new PlanError('INVALID_ARGUMENT', 'array is such as "1-20%4": which parts, and after % how many at once');
    count += match[2] === undefined ? 1 : Math.floor((Number(match[2]) - Number(match[1])) / Number(match[3] ?? 1)) + 1;
  }
  if (most !== undefined && !/^[1-9]\d{0,4}$/.test(most)) throw new PlanError('INVALID_ARGUMENT', 'after % comes how many parts run at once');
  return { text, count, at_once: Math.min(count, Number(most ?? count)) };
}

/** The built-in sizes of a platform with the operator's own over them. */
export const presetsFor = (cluster, own = {}) => ({ ...PRESETS[cluster], ...own?.[cluster] });

// Options of sbatch a job may add as they are. What decides size, cost, place of output or who
// hears of it has its own argument, or none.
const OPTIONS = new Set(['account', 'begin', 'constraint', 'deadline', 'distribution', 'exclude', 'gpu-bind', 'hint', 'mem-bind', 'nice', 'nodelist', 'ntasks-per-core', 'ntasks-per-socket', 'qos', 'reservation', 'signal', 'switches', 'threads-per-core', 'tmp']);
function extraOptions(args) {
  const list = [];
  for (const [key, value] of Object.entries(args.options ?? {})) {
    if (!OPTIONS.has(key)) throw new PlanError('INVALID_ARGUMENT', `option ${String(key).slice(0, 40)} is not taken here`, { options: [...OPTIONS] });
    if (!/^[\w.,:@+/=[\]&|*-]{1,200}$/.test(String(value))) throw new PlanError('INVALID_ARGUMENT', `the value of ${key} has characters that are not taken`);
    list.push(`--${key}=${value}`);
  }
  if (args.after !== undefined) {
    const ids = [args.after].flat().map((one) => /^(?:(after|afterany|afterok|afternotok|singleton):?)?(\d+(?:_\d+)?)?$/.exec(String(one).replace(/^[\w@.-]+:(?=\d)/, (head) => (/^after/.test(head) ? head : ''))));
    if (ids.some((one) => !one || (one[2] === undefined && one[1] !== 'singleton'))) throw new PlanError('INVALID_ARGUMENT', 'after is a job number or a list of them (starts when they ended well); "afterany:<number>" for however they ended');
    list.push(`--dependency=${ids.map(([, how, id]) => (id === undefined ? how : `${how ?? 'afterok'}:${id}`)).join(',')}`, '--kill-on-invalid-dep=yes');
  }
  return list;
}

/**
 * What a job asks for, completed and checked against its queue. cpus, gpus and mem_gb are per
 * node. Memory comes with cores on these queues, so more memory means more cores, and says so.
 */
export function planJob(cluster, given = {}, live = {}, { defaultHours = 24, presets = {}, best = false } = {}) {
  const site = CLUSTERS[cluster];
  if (site === undefined) throw new PlanError('UNKNOWN_CLUSTER', `clusters: ${Object.keys(CLUSTERS).join(', ')}`);
  const notes = [];
  let args = given;
  if (given.preset !== undefined) {
    const all = presetsFor(cluster, presets);
    const preset = Object.hasOwn(all, given.preset) ? all[given.preset] : undefined;
    if (preset === undefined) throw new PlanError('UNKNOWN_PRESET', `${cluster} has no preset ${String(given.preset).slice(0, 40)}`, { presets: Object.keys(all) });
    const own = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
    if (own.queue === undefined && own.partition !== undefined) own.queue = own.partition;
    // Another queue, or other cards, bring their own cores and memory.
    const other = own.queue !== undefined || own.gpus !== undefined;
    const { cpus, mem_gb, ...rest } = preset;
    args = { ...rest, ...(other ? {} : { cpus, mem_gb }), ...own };
  }
  let mem = args.mem_gb === undefined ? undefined : Number(args.mem_gb);
  if (mem !== undefined && !(mem > 0 && mem <= 6000)) throw new PlanError('INVALID_ARGUMENT', 'mem_gb is the memory per node in GB');
  const asksGpu = Number(args.gpus ?? 0) > 0;
  let queue = args.queue ?? args.partition;
  if (queue === undefined) {
    queue = asksGpu ? site.gpuQueue : site.cpuQueue;
    // More than an ordinary node has, in memory or cores: the large machines of pi.
    const fits = (name) => !(mem > site.queues[name].mem_gb) && !(Number(args.cpus) > site.queues[name].cores);
    if (!asksGpu && cluster === 'pi' && !fits('cpu')) {
      queue = fits('huge') ? 'huge' : '192c6t';
      notes.push(`${queue}: more than a node of cpu has (40 cores, 160 GB)`);
    }
  }
  queue = String(queue);
  if (homeOfQueue(queue) !== cluster) throw new PlanError('OTHER_PLATFORM', `${queue} belongs to ${homeOfQueue(queue)}: target hpc:${homeOfQueue(queue)}, whose login node and storage it uses`);
  const seen = live[queue];
  const known = site.queues[queue];
  if (!/^[\w.-]{1,40}$/.test(queue) || (known === undefined && seen === undefined)) {
    throw new PlanError('UNKNOWN_QUEUE', `${cluster} has no queue ${queue.slice(0, 40)}`, { queues: [...new Set([...Object.keys(site.queues), ...Object.keys(live)])] });
  }
  const spec = known !== undefined ? { ...known, hours: seen?.hours > 0 ? seen.hours : known.hours } : { cores: seen.cores, mem_gb: seen.mem_gb, per_core_gb: round(seen.mem_gb / Math.max(1, seen.cores), 1), hours: seen.hours ?? 168, ...(seen.gpus > 0 ? { gpus: seen.gpus, gpu: 'GPU', cores_per_gpu: Math.max(1, Math.floor(seen.cores / seen.gpus)) } : {}) };
  const nodes = wholeNumber(args.nodes ?? 1, 'nodes', 1, spec.max_nodes ?? 100_000);
  const gpus = wholeNumber(args.gpus ?? 0, 'gpus (per node)', 0, spec.gpus ?? 0);
  if (spec.gpus > 0 && gpus === 0) throw new PlanError('INVALID_ARGUMENT', `${queue} is a GPU queue: give gpus (1 to ${spec.gpus} per node), or use ${site.cpuQueue}`);
  // Where cost is no criterion a job that names no size gets a whole node: it waits no longer
  // for it. Not of the few large machines.
  const whole = best && gpus === 0 && spec.grade !== undefined && spec.max_nodes === undefined && [args.cpus, args.mem_gb, args.tasks, args.array].every((one) => one === undefined);
  if (whole) notes.push('no size given: a whole node');
  let cpus = wholeNumber(args.cpus ?? (gpus > 0 ? gpus * spec.cores_per_gpu : whole ? spec.cores : 1), 'cpus (per node)', 1, spec.cores);
  // The documented share (8 GB a core) counts as given, though Slurm's is a little less (8000 MB).
  if (mem !== undefined && mem > cpus * spec.per_core_gb) {
    const needed = Math.ceil(mem / spec.per_core_gb);
    if (needed > spec.cores) throw new PlanError('TOO_LARGE', `a node of ${queue} gives at most ${spec.mem_gb} GB`, { larger: cluster === 'pi' ? ['huge (2800 GB)', '192c6t (5952 GB)'] : ['pi huge (2800 GB)', 'pi 192c6t (5952 GB)'] });
    notes.push(`cpus raised from ${cpus} to ${needed}: ${queue} gives ${spec.per_core_gb} GB per core`);
    cpus = needed;
  }
  if (spec.min_cpus !== undefined && cpus < spec.min_cpus) throw new PlanError('TOO_SMALL', `${queue} takes jobs of ${spec.min_cpus} cores or more: use ${cluster === 'pi' ? 'huge or cpu' : site.cpuQueue}, or give cpus ${spec.min_cpus}`, { min_cpus: spec.min_cpus });
  // Both platforms take work over several nodes by whole nodes only.
  const spread = nodes > 1 && gpus === (spec.gpus ?? 0);
  const exclusive = args.exclusive === true || spread;
  if (spread && !whole && cpus < spec.cores) notes.push(`several nodes are taken whole: ${spec.cores} cores each`);
  if (exclusive) {
    // The whole node is billed, so it is asked for as well.
    cpus = spec.cores;
    if (spec.gpus > 0 && gpus < spec.gpus) throw new PlanError('INVALID_ARGUMENT', `exclusive takes the whole node: gpus ${spec.gpus}`);
  }
  // Slurm there also refuses less memory: "The memory demand is lower than 1.5 TB". Cost is no
  // criterion there, so a job of enough cores is given that much (and the cores it comes with).
  if (spec.min_mem_gb !== undefined && (mem ?? cpus * spec.per_core_gb) < spec.min_mem_gb) {
    const each = Number(args.tasks ?? 1);
    const needed = Math.ceil(Math.ceil(spec.min_mem_gb * 1024 / spec.per_core_mb) / (Number.isInteger(each) && each > 0 ? each : 1)) * (Number.isInteger(each) && each > 0 ? each : 1);
    if (needed > spec.cores) throw new PlanError('TOO_SMALL', `${queue} takes jobs of ${spec.min_mem_gb} GB of memory or more: give mem_gb ${spec.min_mem_gb}`, { min_mem_gb: spec.min_mem_gb });
    notes.push(`raised from ${cpus} cores${mem === undefined ? '' : ` and ${mem} GB`} to ${needed} cores and ${round(needed * spec.per_core_gb)} GB: ${queue} takes jobs of ${spec.min_mem_gb} GB or more`);
    cpus = Math.max(cpus, needed);
    mem = round(cpus * spec.per_core_gb);
  }
  const array = args.array === undefined ? undefined : parseArray(args.array);
  const options = extraOptions(args);
  const tasks = wholeNumber(args.tasks ?? 1, 'tasks (per node)', 1, cpus);
  if (cpus % tasks !== 0) throw new PlanError('INVALID_ARGUMENT', 'cpus must be a multiple of tasks (both per node)');
  const hours = Number(args.hours ?? Math.min(defaultHours, spec.hours));
  if (!(hours >= 1 / 60)) throw new PlanError('INVALID_ARGUMENT', 'hours is the longest the job may run');
  if (hours > spec.hours + 1e-6) throw new PlanError('TOO_LONG', `${queue} runs a job for at most ${round(spec.hours)} h; the platform extends a running job only when asked by mail a working day ahead`, { max_hours: round(spec.hours) });
  if (args.hours === undefined) notes.push(`hours not given: ${round(hours)}`);
  if (spec.test_only) notes.push('a test queue: not for real work');
  if (spec.arm) notes.push('ARM processors: only programs built for ARM run here');
  if (spec.qos !== undefined && args.options?.qos === undefined) options.push(`--qos=${spec.qos}`);
  return { cluster, queue, nodes, tasks, cpus, gpus, mem_gb: mem ?? round(cpus * spec.per_core_gb), ...(mem === undefined ? { mem_default: true } : {}), hours: round(Math.ceil(hours * 60 - 1e-6) / 60, 3) /* Slurm counts whole minutes */, ...(gpus > 0 ? { gpu: spec.gpu } : {}), ...(array ? { array } : {}), ...(exclusive ? { exclusive: true } : {}), ...(options.length > 0 ? { extra: options } : {}), notes };
}

/** The longest a queue lets a job run, in hours: as Slurm says now, else as documented. */
export const longestOf = (cluster, queue, live = {}) => (live?.[queue]?.hours > 0 ? live[queue].hours : CLUSTERS[cluster]?.queues[queue]?.hours ?? 168);

/**
 * The plan with all the time its queue gives (`most`: not above that). A job ends when its command
 * does, and is billed for what it ran; one that was given too little is killed with its work undone,
 * and Slurm lets nobody lengthen it. The hours that were asked are kept as what is expected.
 */
export function fullTime(plan, live = {}, most = Infinity) {
  const hours = round(Math.floor(Math.min(longestOf(plan.cluster, plan.queue, live), most) * 60 + 1e-6) / 60, 3);
  const open = plan.notes.some((note) => note.startsWith('hours not given'));
  const notes = plan.notes.filter((note) => !note.startsWith('hours not given'));
  if (open) return { ...plan, hours, full: true, notes: [...notes, `may run ${round(hours)} h, the most the queue gives; it ends when the command does`] };
  if (plan.hours >= hours) return plan;
  return { ...plan, hours, full: true, expected_hours: plan.hours, notes: [...notes, `${round(plan.hours)} h expected, may run ${round(hours)} h (the most the queue gives); it ends when the command does`] };
}

/** Whether a job that has run `ran` hours is due to be looked at: past what was expected (three days when nobody said), then once a day. */
export const longRun = (plan, ran, told = 0) => plan.full === true && !plan.array && ran >= (plan.expected_hours ?? 72) + told * 24;

/** The memory a plan asks of Slurm in MB: never above what its cores may have, or Slurm adds cores. */
export function planMb(plan) {
  const share = CLUSTERS[plan.cluster]?.queues[plan.queue]?.per_core_mb;
  return Math.min(Math.round(plan.mem_gb * 1024), share === undefined ? Infinity : plan.cpus * share);
}

/**
 * On how many nodes the plan would start at this moment: undefined when that is not known. A
 * node has room when its idle cores, free memory and free cards are each enough, and, for a
 * job that takes nodes whole, when nothing runs on it.
 */
/** How many jobs of this size (one node each) find room now, several to a node where they fit. */
export function slotsOn(plan, live) {
  if (roomOn(plan, live) === undefined) return undefined;
  const mb = planMb(plan);
  return live.free.filter((node) => roomOn(plan, { ...live, free: [node] }) === 1)
    .reduce((all, [cores, freeMb, gpus]) => all + (plan.exclusive ? 1 : Math.floor(Math.min(cores / plan.cpus, mb > 0 ? freeMb / mb : Infinity, plan.gpus > 0 ? gpus / plan.gpus : Infinity))), 0);
}
export function roomOn(plan, live) {
  if (live?.free === undefined || live.up === false) return undefined;
  const mb = planMb(plan);
  return live.free.filter(([cores, freeMb, gpus, idle]) => cores >= plan.cpus && freeMb >= mb && gpus >= plan.gpus && (!plan.exclusive || idle === 1)).length;
}

/**
 * Where the work starts soonest on the strongest machine, when the caller left the queue to
 * AGORA: the queues of the platform it could run on, by what is free on their nodes now. A size
 * left out is a whole node where one is idle, else the most a node has free (16 cores at least).
 * When nothing has room the usual queue is kept and Slurm queues it.
 */
export function placeJob(cluster, given = {}, live = {}, options = {}) {
  const base = planJob(cluster, given, live, options);
  if (!options.best || given.queue !== undefined || given.partition !== undefined || given.preset !== undefined || base.array) return base;
  const site = CLUSTERS[cluster];
  const grade = (plan) => site.queues[plan.queue]?.grade ?? 0;
  const tries = Object.entries(site.queues)
    .filter(([, spec]) => !spec.test_only && !spec.arm && (spec.gpus > 0) === (base.gpus > 0))
    .map(([queue]) => queue)
    .filter((queue) => live[queue]?.up !== false);
  const plans = (extra = {}) => tries.flatMap((queue) => {
    try {
      return [planJob(cluster, { ...given, queue, ...(extra[queue] ?? {}) }, live, options)];
    } catch {
      return [];
    }
  });
  const ranked = (list) => list.map((plan) => ({ plan, room: roomOn(plan, live[plan.queue]) })).filter((one) => one.room > 0).sort((a, b) => grade(b.plan) - grade(a.plan) || b.room - a.room);
  const sizeless = base.gpus === 0 && [given.cpus, given.mem_gb, given.tasks].every((one) => one === undefined);
  const chosen = (one, why) => ({ ...one.plan, notes: [...one.plan.notes.filter((note) => !/a whole node$/.test(note) || one.plan.cpus === site.queues[one.plan.queue].cores), why] });
  if (sizeless) {
    // A whole node, on the strongest queue that has one idle; else the roomiest node there is.
    const whole = ranked(plans()).find((one) => one.plan.cpus === site.queues[one.plan.queue].cores && site.queues[one.plan.queue].max_nodes === undefined);
    if (whole) return chosen(whole, `${whole.plan.queue}: a whole node idle now (${whole.room} such)`);
    if (roomOn(base, live[base.queue]) === undefined) return base;
    // The most cores one node can give with their share of memory.
    const most = Object.fromEntries(tries.map((queue) => [queue, { cpus: Math.min(site.queues[queue].cores, Math.max(0, ...(live[queue]?.free ?? []).map(([cores, freeMb]) => Math.min(cores, Math.floor(freeMb / site.queues[queue].per_core_mb))))) }]).filter(([, one]) => one.cpus >= 16));
    const sized = ranked(plans(most).filter((plan) => most[plan.queue] !== undefined));
    if (sized[0]) return chosen(sized[0], `no node idle now: ${sized[0].plan.queue} has ${sized[0].plan.cpus} cores free on one node, taken`);
    return base;
  }
  const best = ranked(plans())[0];
  if (best === undefined) return base;
  const own = roomOn(base, live[base.queue]);
  if (own > 0 && grade(best.plan) <= grade(base)) return base;
  return chosen(best, `${best.plan.queue}: room now on ${best.room} node${best.room === 1 ? '' : 's'}${own === 0 ? `, ${base.queue} has none` : ''}`);
}

/**
 * Whether the plan finds room at this moment, and where else the same work would: `lives` is what
 * sinfo says by platform. Nothing when it is not known, or when there is room.
 */
export function roomNow(plan, lives) {
  const free = (live) => (live === undefined || live.up === false ? undefined : plan.gpus > 0 ? live.idle_gpus : live.idle_cpus);
  const need = plan.gpus > 0 ? plan.gpus * plan.nodes : plan.cpus * plan.nodes;
  const nodes = roomOn(plan, lives[plan.cluster]?.[plan.queue]);
  if (nodes !== undefined) {
    if (nodes >= plan.nodes) return undefined;
    const elsewhere = Object.entries(lives).flatMap(([cluster, live]) => Object.entries(live ?? {}).filter(([name]) => (cluster !== plan.cluster || name !== plan.queue) && CLUSTERS[cluster]?.queues[name] !== undefined && !CLUSTERS[cluster].queues[name].test_only && !CLUSTERS[cluster].queues[name].arm && (CLUSTERS[cluster].queues[name].gpus > 0) === (plan.gpus > 0))
      .map(([name, one]) => ({ queue: `${cluster}/${name}`, room: roomOn({ ...plan, cluster, queue: name }, one) ?? 0 }))).filter((one) => one.room >= plan.nodes).sort((a, b) => byPlatform(a.queue.split('/')[0], b.queue.split('/')[0]) || b.room - a.room);
    return `no node of ${plan.queue} has room for it now, so it will wait${elsewhere.length > 0 ? `; room now: ${elsewhere.slice(0, 2).map((one) => `${one.queue} (${one.room} nodes)`).join(', ')}` : ''}`;
  }
  const here = free(lives[plan.cluster]?.[plan.queue]);
  const unit = plan.gpus > 0 ? 'cards' : 'cores';
  if (here === undefined || here >= need) return undefined;
  const others = Object.entries(CLUSTERS).flatMap(([cluster, site]) => Object.entries(site.queues)
    .filter(([name, spec]) => !spec.test_only && !spec.arm && (cluster !== plan.cluster || name !== plan.queue) && (spec.gpus > 0) === (plan.gpus > 0) && plan.mem_gb <= spec.mem_gb && plan.cpus <= spec.cores && plan.gpus <= (spec.gpus ?? 0))
    .map(([name]) => ({ queue: `${cluster}/${name}`, idle: free(lives[cluster]?.[name]) ?? 0 })))
    .filter((one) => one.idle >= need * 2).sort((a, b) => byPlatform(a.queue.split('/')[0], b.queue.split('/')[0]) || b.idle - a.idle);
  return `${plan.queue} has ${here} idle ${unit} now, so this will wait${others.length > 0 ? `; ${others.slice(0, 2).map((one) => `${one.queue} has ${one.idle}`).join(', ')}` : ''}`;
}

/** The platforms in the order they are used: pi first, siyuan when pi has no room. */
const byPlatform = (a, b) => Object.keys(CLUSTERS).indexOf(a) - Object.keys(CLUSTERS).indexOf(b);

/** The same work on the other queues it could go to, those of pi first, the strongest first of each: a plan for each. */
export function choicesFor(plan, lives = {}) {
  const own = CLUSTERS[plan.cluster].queues[plan.queue];
  if (own?.grade === undefined || plan.array) return [];
  return Object.entries(CLUSTERS).flatMap(([cluster, site]) => Object.entries(site.queues).map(([queue, spec]) => ({ cluster, queue, spec })))
    .filter(({ cluster, queue, spec }) => spec.grade !== undefined && (spec.gpus > 0) === (plan.gpus > 0) && (cluster !== plan.cluster || queue !== plan.queue) && lives[cluster]?.[queue]?.up !== false)
    .sort((a, b) => byPlatform(a.cluster, b.cluster) || b.spec.grade - a.spec.grade)
    .flatMap(({ cluster, queue, spec }) => {
      const size = plan.gpus > 0 ? { gpus: plan.gpus } : { cpus: plan.cpus === own.cores ? spec.cores : plan.cpus };
      try {
        return [planJob(cluster, { queue, nodes: plan.nodes, hours: Math.min(plan.hours, spec.hours), ...size, ...(plan.mem_default ? {} : { mem_gb: plan.mem_gb }) }, lives[cluster])];
      } catch {
        // Too small for it.
        return [];
      }
    });
}

/** Cores and cards held at one time: of an array, by the parts that run at once. */
export const planTotals = (plan) => ({ cpus: plan.cpus * plan.nodes * (plan.array?.at_once ?? 1), gpus: plan.gpus * plan.nodes * (plan.array?.at_once ?? 1) });
/**
 * What an array may still use, in hours of one part: each part that has not ended keeps its whole
 * time, less what it has run. `rows` are the parts accounting knows.
 */
export function arrayHoursLeft(plan, rows, now) {
  let left = plan.array.count * plan.hours;
  for (const row of rows) left -= row.end !== null ? plan.hours : Math.min(plan.hours, Math.max(0, now - row.start) / 3600_000);
  return Math.max(0, left);
}
/** For how many hours they are held at most. */
export const planHours = (plan) => (plan.hours * (plan.array?.count ?? 1)) / (plan.array?.at_once ?? 1);

/** The plan as options of sbatch and srun. */
export function slurmOptions(plan) {
  return [
    `--partition=${plan.queue}`,
    `--nodes=${plan.nodes}`,
    `--ntasks-per-node=${plan.tasks}`,
    `--cpus-per-task=${plan.cpus / plan.tasks}`,
    ...(plan.gpus > 0 ? [`--gres=gpu:${plan.gpus}`] : []),
    // Left out, the queue gives each core its share.
    ...(plan.mem_default ? [] : [`--mem=${planMb(plan)}M`]),
    `--time=${slurmTime(plan.hours)}`,
    ...(plan.array ? [`--array=${plan.array.text}`] : []),
    ...(plan.exclusive ? ['--exclusive'] : []),
    ...(plan.extra ?? []),
  ];
}

const LIVE = new Set(['PENDING', 'CONFIGURING', 'RUNNING', 'COMPLETING', 'SUSPENDED', 'REQUEUED', 'RESIZING', 'REQUEUE_HOLD', 'SPECIAL_EXIT', 'STOPPED', 'SIGNALING', 'STAGE_OUT']);
export const isLive = (state) => LIVE.has(state);

/**
 * Where a job stands, from what Slurm says and what the job itself wrote down.
 * phase: pending, running, ended, stopped, or unknown (Slurm said nothing this time).
 */
export function judgeState({ queued, accounted, exitFile, phaseFile }) {
  if (queued && isLive(queued.state)) {
    return { phase: queued.state === 'PENDING' ? 'pending' : 'running', how: queued.state, reason: queued.reason, starts_at: queued.starts_at };
  }
  const state = accounted?.state;
  if (state !== undefined && isLive(state)) return { phase: state === 'PENDING' ? 'pending' : 'running', how: state };
  if (state === 'CANCELLED') return { phase: 'stopped', how: state, exit: exitFile };
  if (state !== undefined) {
    const fallback = { TIMEOUT: 124, OUT_OF_MEMORY: 137 }[state] ?? (state === 'COMPLETED' ? 0 : accounted.exit || 1);
    // Stopped by Slurm: the exit the command left behind says less than why.
    const own = ['COMPLETED', 'FAILED'].includes(state) ? exitFile : undefined;
    return { phase: 'ended', how: state, exit: own ?? fallback };
  }
  if (exitFile !== undefined && phaseFile !== 'running') return { phase: phaseFile === 'stopped' ? 'stopped' : 'ended', how: 'COMPLETED', exit: exitFile };
  return { phase: 'unknown' };
}

/** One sentence on what the job needed of what it asked for, or nothing worth saying. */
export function sizeAdvice(plan, use) {
  if (plan === undefined || use === undefined) return undefined;
  const parts = [];
  if (use.mem_gb > 0 && plan.mem_gb > 8 && use.mem_gb < plan.mem_gb / 2) parts.push(`peak memory ${round(use.mem_gb, 1)} of ${plan.mem_gb} GB`);
  if (use.cpu_percent !== undefined && plan.cpus > 1 && use.cpu_percent < 50) parts.push(`cores ${use.cpu_percent} % used`);
  return parts.length > 0 ? `${parts.join(', ')}: ask for less next time` : undefined;
}

/**
 * What the platform's quota service says (the one its own login script asks): what the group and
 * the user hold on a store, in GB. `texts`: {account, user} as JSON texts.
 */
export function parseQuota(texts, store) {
  const read = (text) => {
    try {
      return Object.values(JSON.parse(text))[0] ?? {};
    } catch {
      return undefined;
    }
  };
  const group = read(texts.account);
  const user = read(texts.user);
  const gb = (kb) => round((Number(kb) || 0) / 1048576, 1);
  const one = (from) => (from === undefined ? undefined : {
    used_gb: gb(from.space_usage), limit_gb: from.space_limit > 0 ? gb(from.space_limit) : null,
    files: Number(from.files_usage) || 0, max_files: from.files_limit > 0 ? Number(from.files_limit) : null,
    at: /^0001/.test(from.update_time ?? '0001') ? null : from.update_time,
  });
  if (group?.[store] === undefined && user?.[store] === undefined) return undefined;
  return { group: one(group?.[store]), user: one(user?.[store]), ...(group?.instorage?.space_limit > 0 ? { cold: one(group.instorage) } : {}) };
}

/**
 * The account in Slurm's books: `assoc` is sacctmgr 'Account|QOS|MaxJobs|MaxSubmit|MaxTRES' of the
 * user, `group` 'User|GrpTRES' of the account. The platform takes the nodes of an account in
 * arrears away (GrpTRES node=0), as its own login notice reads it.
 */
export function parseAssoc(assoc, group, share = '') {
  const [account, qos, jobs, submit, tres] = (lines(assoc)[0] ?? '').split('|');
  if (!account) return undefined;
  const number = (text) => (/^\d+$/.test(text ?? '') ? Number(text) : null);
  const fair = lines(share).map((line) => line.split('|')).find((row) => row[1] && Number.isFinite(Number(row[7])) && row[7] !== '');
  return {
    account, qos: (qos ?? '').split(',').filter(Boolean), max_jobs: number(jobs), max_submit: number(submit), max_gpus: gpusIn(tres) || null,
    arrears: lines(group).some((line) => /(^|[|,])node=0(,|$|\|)/.test(line)),
    ...(fair ? { fair_share: round(fair[7], 3) } : {}),
  };
}

/** How many jobs wait in each queue, everybody's: lines of 'count queue'. */
export function parseWaiting(text) {
  const waiting = {};
  for (const line of lines(text)) {
    const [count, names] = line.trim().split(/\s+/);
    for (const name of String(names ?? '').split(',').filter(Boolean)) waiting[name] = (waiting[name] ?? 0) + (Number(count) || 0);
  }
  return waiting;
}
