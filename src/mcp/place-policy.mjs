// What the rules of the register of places start from. The operator changes it at the console;
// what was changed is kept by the service, and only that, so a default improved here reaches
// everybody. A session changes only what place-config.mjs allows it, and never what protects.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { locationKey } from './place-paths.mjs';

/** How a rule acts: off | record (log only) | warn (the session is told) | deny (the call is refused). */
export const MODES = ['off', 'record', 'warn', 'deny'];

/**
 * The rules, and how each starts. The first two refuse from the beginning and go on doing so
 * from the local copy of the rules while the service is not running.
 */
export const RULES = {
  root: 'deny', // something new in the root of a drive
  protected: 'deny', // removing, moving or overwriting what is protected
  'project-root': 'record', // a temporary folder or a renamed copy in a project's root
  'bash-path': 'record', // D:\x without quotes in bash, or D:name
  launch: 'record', // codex, agy, grok without a registered folder
  'bulk-delete': 'record', // a recursive removal outside the caller's own places
  final: 'record', // writing into finished results without declaring a new version
  subagent: 'record', // a sub-agent that is not told its folder
  area: 'record', // a new working folder outside the work roots
  // writing into a folder the operator named as one that is only read: there is none until they do
  'read-only': 'deny',
  schedule: 'record', // a scheduled task nobody registered
  'cloud-path': 'record', // a bucket named twice, or a file in a bucket's root
  'cloud-class': 'warn', // a folder in the cloud that is not in the operator's list of them (cloud_classes)
};
export const ALWAYS = ['root', 'protected'];

/** For how long something is let go by name: then it is protected again by itself. */
export const OPEN_MS = 3 * 86_400_000;
const plain = (value, most) => (typeof value === 'string' ? value.slice(0, most) : '');

/** Old conversations, caches and folders that are over, as orders name them (old.mjs). `days`: how long unused, to begin with. */
export const GROUPS = {
  'claude-tasks': { client: 'claude', kind: 'tasks', days: 30 }, 'codex-tasks': { client: 'codex', kind: 'tasks', days: 30 },
  'agy-tasks': { client: 'antigravity', kind: 'tasks', days: 30 }, 'grok-tasks': { client: 'grok-build', kind: 'tasks', days: 30 },
  'claude-talks': { client: 'claude', kind: 'talks', days: 90 }, 'codex-talks': { client: 'codex', kind: 'talks', days: 90 },
  'agy-talks': { client: 'antigravity', kind: 'talks', days: 90 }, 'grok-talks': { client: 'grok-build', kind: 'talks', days: 90 },
  caches: { client: null, kind: 'caches', days: 0 }, extensions: { client: null, kind: 'caches', days: 7 },
  // What the programs wrote down about themselves: nobody reads it after some days.
  logs: { client: null, kind: 'logs', days: 14 },
  // From the register of places, here and in the cloud: what was closed, and runs that ended (old.mjs).
  folders: { client: null, kind: 'places', days: 14 }, 'cloud-runs': { client: null, kind: 'places', days: 7, cloud: true }, 'cloud-folders': { client: null, kind: 'places', days: 14, cloud: true },
};
export const DEFAULT_POLICY = {
  // The switch that makes every rule only record.
  record_only: false,
  rules: RULES,
  work_roots: process.env.ACM_WORK_ROOTS
    ? process.env.ACM_WORK_ROOTS.split(';').map((each) => each.trim()).filter(Boolean)
    : [join(homedir(), '.acm', 'work')],
  // The rules other than root and protected apply to these only.
  projects: [],
  // What the operator protects beyond the list below: {path, level, note}.
  protected: [],
  // The same, taken over from a keep list (scripts/place-import.mjs): finished deliverables.
  imported: [],
  // What lies in protected folders and the user let go by name, for some days: {path, until, by, said,
  // over: the entries it lifts, `level key`, file: which file or folder stood there}.
  opened: [],
  // From this size on a backup, a processing or a removal needs a written list.
  big: { bytes: 1024 ** 3, files: 5000 },
  // Days until a place is asked about, by kind. None for what stays.
  days: { work: 14, worktree: 14, backup: 30, trial: 7, cache: 3, task: 14, env: 30 },
  quiet_hours: 24,
  // Below this, whoever holds most is told and no big folder is opened. Free gigabytes, and percent of the group's quota.
  space: { 'C:': 30, hpc_percent: 90 },
  // Optional top folders in the bucket and on Drive that hold standard sub-folders (10_RAW ... 90_ARCHIVE):
  // both share the same paths below them, and nothing belongs beside them.
  cloud_tops: [],
  // The list (CSV) of the folders below it, two levels deep, that may be written into (place-classes.mjs). None: not checked.
  cloud_classes: undefined,
  // The drives and folders the operator takes in besides the work roots and the projects: {path, mode}.
  // `write`: the sessions may work there; `read`: they may look, and change nothing. Only what is
  // named here, the work roots and the projects are ever counted through.
  areas: [],
  // Whose windows may change settings themselves, by program or by window; the others ask (place-config.mjs).
  schedulers: ['Claude'],
  // The number of each of them that is a window, written down when it was named.
  scheduler_windows: {},
  // Programs the sessions started (programs.mjs): from which share of the computer on, and for how many
  // minutes, one counts as heavy; after how long without doing anything as left behind; what is done then.
  // Ended by itself is only one whose conversation is gone, that nothing calls, shows or waits for.
  // From which share of the processor on, and under how much free memory, the computer counts as full:
  // then AGORA puts its own heavy work off (pace.mjs), and sessions are told to use the cloud.
  programs: { cpu: 40, gpu: 60, minutes: 10, idle_minutes: 120, heavy: 'ease', idle: 'close', full_cpu: 85, full_free_gb: 8, cap_cpu: 85 },
  // Read besides the projects for what scripts and reports name, before anything is removed.
  read_too: [],
  // The window that is told of what nobody answers for. None: it is only listed at the console.
  tell: undefined,
  // A session that writes into another window's folder for the first time is told whose it is.
  tell_whose: true,
  // Days the record of who wrote where is kept.
  keep_records: 365,
};

/**
 * What is protected whatever the operator says. `level`:
 *   all    nothing in it is removed, moved or overwritten
 *   final  nothing in it is removed or moved; writing over it comes under the rule `final`
 *   keep   nothing in it is removed or moved; editing it is ordinary work
 *   tree   it is not removed or moved, and nothing in it is removed recursively
 */
export function builtInProtected(home) {
  // `fixed`: no word in a conversation opens it.
  const own = (path, level, note) => ({ path: `${home}/${path}`, level, note, fixed: true });
  return [
    own('.ssh', 'all', 'keys'),
    own('.aws', 'all', 'keys'),
    own('.gnupg', 'all', 'keys'),
    own('.config/gcloud', 'all', 'sign-ins'),
    own('.config/rclone', 'all', 'sign-ins'),
    own('.config/gh', 'all', 'sign-ins'),
    own('.config/colab-cli', 'all', 'sign-ins'),
    own('.acm/admin-token.txt', 'all', 'AGORA own key'),
    own('.acm/identities', 'all', 'AGORA own keys'),
    own('.acm/places/rules.json', 'all', 'the rules in force: changed at the console or with place config'),
    own('.acm/b2/key.json', 'all', 'AGORA own key'),
    own('.acm/thunder/rclone.conf', 'all', 'AGORA own key'),
    own('.claude/.credentials.json', 'all', 'sign-ins'),
    own('.codex/auth.json', 'all', 'sign-ins'),
    own('.grok/auth.json', 'all', 'sign-ins'),
    own('.gemini/oauth_creds.json', 'all', 'sign-ins'),
    // The clients' own folders: their files are edited every day, the folders themselves stay.
    own('.claude', 'tree', 'client settings and records'),
    own('.codex', 'tree', 'client settings and records'),
    own('.grok', 'tree', 'client settings and records'),
    own('.gemini', 'tree', 'client settings and records'),
    own('.cursor', 'tree', 'client settings and records'),
    own('.cockpit_tools', 'tree', 'accounts'),
    own('.acm', 'tree', 'AGORA own data'),
    own('AppData/Local/Google/Chrome/User Data', 'all', 'browser sign-ins'),
    own('AppData/Local/Microsoft/Edge/User Data', 'all', 'browser sign-ins'),
    own('AppData/Roaming/Mozilla/Firefox', 'all', 'browser sign-ins'),
    own('AppData/Roaming/rclone', 'all', 'sign-ins'),
    ...['Claude', 'Codex', 'Antigravity', 'Cursor'].map((name) => own(`AppData/Roaming/${name}`, 'tree', 'desktop client sign-in and settings')),
    ...['Claude_*', 'OpenAI.*'].map((name) => own(`AppData/Local/Packages/${name}`, 'tree', 'desktop client sign-in and settings')),
    ...['Colab Notebooks', 'Google AI Studio', 'Computers', '\u8ba1\u7b97\u673a']
      .map((name) => ({ path: `drive:${name}`, level: 'all', note: 'operator Drive folder', fixed: true })),
  ];
}
/** Any folder or file with this in its name, in every store. */
export const SEALED_NAME = '80_sealed';
/** Made by tools and made again by them: gone without a question, wherever they lie. */
export const CACHE_NAMES = ['__pycache__', '.pytest_cache', '.hypothesis', '.mypy_cache', '.ruff_cache'];

const whole = (value, low, high, fallback) => (Number.isFinite(value) && value >= low && value <= high ? value : fallback);

/** The policy in force: the defaults with what the operator changed, brought into bounds. */
export function policyOf(stored) {
  const given = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const rules = { ...RULES };
  for (const [name, mode] of Object.entries(given.rules ?? {})) if (name in RULES && MODES.includes(mode)) rules[name] = mode;
  const texts = (value, fallback) => (Array.isArray(value) ? value.filter((each) => typeof each === 'string' && each.trim() !== '') : fallback);
  const level = (value) => (['all', 'final', 'keep', 'tree'].includes(value) ? value : 'all');
  const guarded = (list) => (Array.isArray(list) ? list : []).filter((each) => typeof each?.path === 'string').map((each) => ({ path: each.path, level: level(each.level), ...(each.note === undefined ? {} : { note: String(each.note).slice(0, 200) }) }));
  const days = { ...DEFAULT_POLICY.days };
  for (const [kind, count] of Object.entries(given.days ?? {})) if (kind in days) days[kind] = whole(count, 1, 365, days[kind]);
  return {
    record_only: given.record_only === true,
    rules,
    work_roots: texts(given.work_roots, DEFAULT_POLICY.work_roots),
    projects: (Array.isArray(given.projects) ? given.projects.filter((each) => typeof each?.name === 'string' && typeof each?.path === 'string') : DEFAULT_POLICY.projects).map(({ name, path }) => ({ name, path })),
    protected: guarded(given.protected),
    imported: guarded(given.imported),
    opened: (Array.isArray(given.opened) ? given.opened : []).filter((each) => typeof each?.path === 'string' && typeof each.until === 'string' && Date.parse(each.until) <= Date.now() + OPEN_MS + 3_600_000).slice(-200)
      .map((each) => ({ path: each.path, until: each.until, by: plain(each.by, 48), said: plain(each.said, 300), ...(Array.isArray(each.over) ? { over: each.over.filter((one) => typeof one === 'string').slice(0, 20) } : {}), ...(typeof each.file === 'string' ? { file: each.file } : {}) })),
    big: { bytes: whole(given.big?.bytes, 1024 ** 2, 1024 ** 5, DEFAULT_POLICY.big.bytes), files: whole(given.big?.files, 100, 1e7, DEFAULT_POLICY.big.files) },
    days,
    quiet_hours: whole(given.quiet_hours, 1, 24 * 30, DEFAULT_POLICY.quiet_hours),
    space: { ...DEFAULT_POLICY.space, ...Object.fromEntries(Object.entries(given.space ?? {}).filter(([, value]) => Number.isFinite(value) && value >= 0)) },
    cloud_tops: texts(given.cloud_tops, DEFAULT_POLICY.cloud_tops),
    ...(typeof given.cloud_classes === 'string' && given.cloud_classes.trim() !== '' ? { cloud_classes: given.cloud_classes.trim().slice(0, 400) } : {}),
    read_too: texts(given.read_too, DEFAULT_POLICY.read_too),
    areas: (Array.isArray(given.areas) ? given.areas : []).filter((each) => typeof each?.path === 'string' && each.path.trim() !== '').slice(0, 60).map((each) => ({ path: each.path.trim(), mode: each.mode === 'write' ? 'write' : 'read' })),
    schedulers: texts(given.schedulers, DEFAULT_POLICY.schedulers).map((each) => each.trim().slice(0, 48)).slice(0, 20),
    scheduler_windows: Object.fromEntries(Object.entries(given.scheduler_windows ?? {}).filter(([name, id]) => name.length <= 48 && /^win_\w{1,60}$/.test(id)).slice(0, 20)),
    programs: {
      cpu: whole(given.programs?.cpu, 5, 100, DEFAULT_POLICY.programs.cpu), gpu: whole(given.programs?.gpu, 5, 100, DEFAULT_POLICY.programs.gpu),
      minutes: whole(given.programs?.minutes, 1, 240, DEFAULT_POLICY.programs.minutes), idle_minutes: whole(given.programs?.idle_minutes, 10, 10_080, DEFAULT_POLICY.programs.idle_minutes),
      heavy: ['off', 'tell', 'ease'].includes(given.programs?.heavy) ? given.programs.heavy : DEFAULT_POLICY.programs.heavy,
      idle: ['off', 'tell', 'close'].includes(given.programs?.idle) ? given.programs.idle : DEFAULT_POLICY.programs.idle,
      full_cpu: whole(given.programs?.full_cpu, 50, 99, DEFAULT_POLICY.programs.full_cpu), full_free_gb: whole(given.programs?.full_free_gb, 1, 256, DEFAULT_POLICY.programs.full_free_gb),
      // What the sessions' programs that give way may take of the processor together.
      cap_cpu: whole(given.programs?.cap_cpu, 25, 100, DEFAULT_POLICY.programs.cap_cpu),
    },
    // Old conversations and caches, a group: after how many days unused, and who decides: the operator each time,
    // the sessions as well, or AGORA by itself once a day (old.mjs).
    old: Object.fromEntries(Object.entries(GROUPS).map(([group, { days: usual, by: usualBy = 'operator' }]) => [group, { days: whole(given.old?.[group]?.days, 0, 3650, usual), by: ['operator', 'ai', 'auto'].includes(given.old?.[group]?.by) ? given.old[group].by : usualBy }])),
    tell_whose: given.tell_whose !== false,
    keep_records: whole(given.keep_records, 30, 3650, DEFAULT_POLICY.keep_records),
    ...(typeof given.tell === 'string' && given.tell.trim() !== '' ? { tell: given.tell.trim().slice(0, 48) } : {}),
  };
}

/**
 * The policy as the rules use it, every path a key. `machine`: {home, temp}, the computer's own.
 * Written to the local copy the hooks read, so that they need to work nothing out.
 */
export function compiled(policy, { home, temp, sessionTemp = [] }) {
  const key = (path) => locationKey(path, { home }).key;
  const listed = [...builtInProtected(home.replaceAll('\\', '/')), ...policy.protected, ...(policy.imported ?? [])]
    .map((each) => ({ key: key(each.path), level: each.level, ...(each.note === undefined ? {} : { note: each.note }), ...(each.fixed === true ? { fixed: true } : {}) }))
    .filter((each) => each.key !== undefined);
  return {
    record_only: policy.record_only,
    tell_whose: policy.tell_whose,
    rules: policy.rules,
    work_roots: policy.work_roots.map(key).filter(Boolean),
    projects: policy.projects.map((each) => ({ name: each.name, key: key(each.path) })).filter((each) => each.key !== undefined),
    areas: policy.areas.map((each) => ({ key: key(each.path), mode: each.mode })).filter((each) => each.key !== undefined),
    protected: listed,
    opened: (policy.opened ?? []).map((each) => ({ key: key(each.path), until: Date.parse(each.until), by: each.by, over: each.over ?? [], ...(each.file === undefined ? {} : { file: each.file }) })).filter((each) => each.key !== undefined),
    cloud_tops: policy.cloud_tops.map(key).filter(Boolean),
    home: key(home),
    temp: [temp, ...sessionTemp].filter(Boolean).map(key).filter(Boolean),
  };
}
