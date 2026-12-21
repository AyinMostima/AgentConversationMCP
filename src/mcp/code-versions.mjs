// Code sources and their version ledger. A code source is a git repository connected under a
// name (any https repository, GitHub above all: e.g. "core" for a project's main repository).
// Sessions write down which commit of a source was published, pinned by a project or paper,
// or used by a run, and anyone can look it up later. Records are appended to
// <dataDir>/code/versions.jsonl and never changed. A commit is taken only when it is on the
// source's repository: a bare, blob-less mirror of it (<dataDir>/code/mirrors/<name>.git) is
// fetched to check, and gives the commit's facts (parents, tree, date, subject).
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// What sessions record. 'source' entries are written here when a source is connected,
// configured or removed, so that every change leaves a trace.
const KINDS = ['publish', 'pin', 'run', 'remove'];
const FETCH_FRESH_MS = 60 * 1000;
const FETCH_ATTEMPTS = 3;
// A mirror is tidied (git gc --auto) at most once a day.
const TIDY_EVERY_MS = 24 * 60 * 60 * 1000;
// What counts as old when nothing happens on it: branches, pins.
const STALE_DAYS = 30;
const MAX_KEEP = 20;
// Each source is fetched in the background at least this often, so that one that can no
// longer be read is noticed without anybody asking (see health()).
const HEALTH_FETCH_MS = 30 * 60 * 1000;
// Machines delete only what is at least this large (GB); smaller things stay, as a trace.
const CLEAN_OVER_GB = 1;
const LIST_DEFAULT = 20;
const LIST_MAX = 50;
const MAX_SOURCES = 50;
const SOURCE_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

export class LedgerError extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function runGit(args, { cwd, timeout = 120000, env = {} } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...env },
    }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const cut = (text, max) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 3)}...` : value;
};

// A clean https address: no credentials, query or fragment (credentials stay with git's own
// helper on this computer). Local paths are taken only where tests allow them.
function cleanUrl(value, allowLocal) {
  const text = String(value ?? '').trim();
  if (allowLocal && !/^[a-z]+:\/\//i.test(text)) {
    return text;
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname.split('/').filter(Boolean).length < 2) {
    return undefined;
  }
  return `https://${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
}

const sameRepo = (a, b) => a.toLowerCase().replace(/\.git$/, '') === b.toLowerCase().replace(/\.git$/, '');

/**
 * codeVersions({dataDir}) -> {call(by, args), sources(), addSource(by, args), removeSource(name), summary(args), list(args), get(args)}
 * `by` is who acts: {window, session_id}. `git(args, {cwd})` may be replaced in tests;
 * `allowLocal` lets tests connect a local repository.
 */
export function codeVersions({ dataDir, git: gitRun = runGit, gitEnv = () => ({}), now = () => new Date(), allowLocal = false }) {
  // Every git call carries the shared GitHub token's environment, when one is saved. A network
  // call that fails with it is tried once more without it, so that a token which cannot see a
  // repository never hides access this machine's own git login has.
  const git = async (args, options = {}) => {
    const token = gitEnv();
    const first = await gitRun(args, { ...options, env: { ...token, ...(options.env ?? {}) } });
    if (first.code === 0 || Object.keys(token).length === 0 || !['clone', 'fetch', 'ls-remote', 'push'].includes(args[0])) {
      return first;
    }
    return gitRun(args, { ...options, env: options.env ?? {} });
  };
  const dir = join(dataDir, 'code');
  const file = join(dir, 'versions.jsonl');
  const sourcesFile = join(dir, 'sources.json');
  let records;
  let needsNewline = false;
  let sourceList;
  const fetchedAt = new Map();
  const tidiedAt = new Map();
  const fetching = new Map();
  // Health: when each source was last tried in the background, which ones fail and since when,
  // and refused attempts to bypass a required source.
  const triedAt = new Map();
  const failing = new Map();
  const refused = [];
  let writing = Promise.resolve();

  const load = () => {
    if (records === undefined) {
      records = [];
      if (existsSync(file)) {
        const contents = readFileSync(file, 'utf8');
        needsNewline = contents.length > 0 && !contents.endsWith('\n');
        for (const line of contents.split('\n')) {
          if (line.trim() !== '') {
            try {
              records.push(JSON.parse(line));
            } catch {
              // A torn last line (a crash while appending) is skipped, not fatal.
            }
          }
        }
      }
    }
    return records;
  };

  const loadSources = () => {
    if (sourceList === undefined) {
      try {
        sourceList = JSON.parse(readFileSync(sourcesFile, 'utf8')).sources ?? [];
      } catch {
        sourceList = [];
      }
    }
    return sourceList;
  };

  const saveSources = () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${sourcesFile}.tmp`, `${JSON.stringify({ sources: sourceList }, null, 2)}\n`, 'utf8');
    renameSync(`${sourcesFile}.tmp`, sourcesFile);
  };

  const mirrorOf = (source) => join(dir, 'mirrors', `${source.name}.git`);

  // The source a call is about: named, or the only one connected.
  const sourceFor = (name, { forWriting = false } = {}) => {
    const live = loadSources().filter((source) => !source.removed_at);
    if (name === undefined) {
      if (live.length === 1) {
        return live[0];
      }
      throw new LedgerError('SOURCE_REQUIRED', live.length === 0 ? 'no code source is connected yet: connect one with action add_source {name, url}' : `name the code source (source): ${live.map((source) => source.name).join(', ')}`);
    }
    const found = loadSources().find((source) => source.name === String(name).toLowerCase());
    if (found === undefined) {
      throw new LedgerError('UNKNOWN_SOURCE', `no code source is named ${cut(name, 40)}; connected: ${live.map((source) => source.name).join(', ') || 'none'}`, 404);
    }
    if (forWriting && found.removed_at) {
      throw new LedgerError('SOURCE_REMOVED', `the code source ${found.name} was removed; its records stay readable`, 409);
    }
    return found;
  };

  // Fetches a source's repository into its mirror (made on first use), one fetch at a time
  // per source, retried on network failures (a proxy may drop connections now and then).
  const fetchMirror = (source) => {
    if (!fetching.has(source.name)) {
      const mirror = mirrorOf(source);
      fetching.set(source.name, (async () => {
        let last = '';
        for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
          mkdirSync(join(dir, 'mirrors'), { recursive: true });
          const result = existsSync(join(mirror, 'HEAD'))
            ? await git(['fetch', '--quiet', '--prune', 'origin', '+refs/heads/*:refs/heads/*'], { cwd: mirror })
            : await git(['clone', '--quiet', '--bare', '--filter=blob:none', source.url, mirror], { cwd: join(dir, 'mirrors') });
          if (result.code === 0) {
            fetchedAt.set(source.name, now().getTime());
            failing.delete(source.name);
            await anchor(source);
            // Nothing piles up in the mirror: deleted branches went with --prune, loose
            // objects go here.
            if (now().getTime() - (tidiedAt.get(source.name) ?? 0) > TIDY_EVERY_MS) {
              tidiedAt.set(source.name, now().getTime());
              await git(['gc', '--auto', '--quiet'], { cwd: mirror });
            }
            return;
          }
          if (!existsSync(join(mirror, 'HEAD'))) {
            rmSync(mirror, { recursive: true, force: true });
          }
          last = cut(result.stderr, 200);
          await new Promise((done) => setTimeout(done, attempt * 500));
        }
        failing.set(source.name, { since: failing.get(source.name)?.since ?? now().toISOString(), detail: last || 'no answer' });
        throw new LedgerError('SOURCE_UNREACHABLE', `the repository of ${source.name} could not be fetched (${last || 'no answer'}); try again shortly`, 503);
      })().finally(() => {
        fetching.delete(source.name);
      }));
    }
    return fetching.get(source.name);
  };

  const inMirror = async (source, name) => {
    if (!existsSync(join(mirrorOf(source), 'HEAD'))) {
      return undefined;
    }
    const result = await git(['rev-parse', '--quiet', '--verify', `${name}^{commit}`], { cwd: mirrorOf(source) });
    return result.code === 0 ? result.stdout.trim() : undefined;
  };

  // The full commit a name (a full or abbreviated hash, or a ref) stands for on the source's
  // repository, fetching first when it is not known yet or the mirror is old.
  const resolve = async (source, name, { fresh = false } = {}) => {
    let full = fresh ? undefined : await inMirror(source, name);
    if (full === undefined || now().getTime() - (fetchedAt.get(source.name) ?? 0) > FETCH_FRESH_MS) {
      await fetchMirror(source);
      full = await inMirror(source, name);
    }
    return full;
  };

  const checkedGit = async (mirror, args) => {
    const result = await git(args, { cwd: mirror });
    if (result.code !== 0) {
      throw new LedgerError('GIT_FAILED', `git ${args[0]} failed in the mirror (${cut(result.stderr, 200) || result.code})`, 500);
    }
    return result.stdout;
  };

  const facts = async (source, commit) => {
    const mirror = mirrorOf(source);
    const shown = await checkedGit(mirror, ['show', '-s', '--format=%P%n%T%n%cI%n%s', commit]);
    const [parents = '', tree = '', committedAt = '', subject = ''] = shown.split('\n');
    const refs = await checkedGit(mirror, ['branch', '--contains', commit, '--format=%(refname:short)']);
    const onRefs = refs.split('\n').map((line) => line.trim()).filter(Boolean);
    let head;
    let behind;
    if (onRefs.includes(source.ref)) {
      head = (await checkedGit(mirror, ['rev-parse', `refs/heads/${source.ref}`])).trim();
      const count = await checkedGit(mirror, ['rev-list', '--count', `${commit}..${head}`]);
      behind = Number.parseInt(count.trim(), 10);
    }
    return {
      parents: parents.split(' ').filter(Boolean),
      tree,
      committed_at: committedAt,
      subject: cut(subject, 120),
      on_ref: onRefs.includes(source.ref),
      refs: onRefs.slice(0, 5),
      refs_total: onRefs.length,
      ...(Number.isFinite(behind) ? { behind_head: behind } : {}),
      head_of_ref: head === commit,
    };
  };

  const text = (value, max, field) => {
    if (value === undefined || value === null || value === '') {
      return undefined;
    }
    if (typeof value !== 'string') {
      throw new LedgerError('INVALID_ARGUMENT', `${field} must be text`);
    }
    return cut(value, max);
  };

  const sourceRow = (source) => ({
    name: source.name,
    url: source.url,
    ref: source.ref,
    ...(source.required ? { required: true, scopes: source.scopes ?? [] } : {}),
    stale_days: source.stale_days ?? STALE_DAYS,
    clean_over_gb: source.clean_over_gb ?? CLEAN_OVER_GB,
    ...(source.note ? { note: source.note } : {}),
    added_at: source.added_at,
    ...(source.added_by ? { added_by: source.added_by } : {}),
    ...(source.changed_at ? { changed_at: source.changed_at } : {}),
    ...(source.removed_at ? { removed_at: source.removed_at } : {}),
    records: load().filter((entry) => entry.source === source.name && entry.kind !== 'source').length,
  });

  const sources = () => ({ sources: loadSources().slice(0, MAX_SOURCES).map(sourceRow) });

  // Appends one entry to the ledger, one after another so that ids and lines stay in step.
  const append = async (entry) => {
    const done = writing.then(() => {
      entry.id = `cv${load().length + 1}`;
      mkdirSync(dir, { recursive: true });
      // Keep a torn last line separate from the next complete record.
      appendFileSync(file, `${needsNewline ? '\n' : ''}${JSON.stringify(entry)}\n`, 'utf8');
      needsNewline = false;
      load().push(entry);
    });
    writing = done.catch(() => undefined);
    await done;
    return entry;
  };

  // A change to a source is written down like a version: who, when, what.
  const trace = (source, by, note) => append({
    id: '',
    at: now().toISOString(),
    source: source.name,
    kind: 'source',
    note: cut(note, 300),
    by: { window: cut(by.window ?? 'operator', 60), ...(by.session_id ? { session_id: by.session_id } : {}) },
  });

  // Every recorded commit keeps a ref in the mirror (refs/acm/keep/<commit>), so that it
  // stays readable here even when the branch that held it is deleted upstream.
  async function anchor(source) {
    const mirror = mirrorOf(source);
    const listed = await git(['for-each-ref', 'refs/acm/keep', '--format=%(refname:lstrip=3)'], { cwd: mirror });
    const have = new Set(listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean));
    const wanted = new Set(load().filter((entry) => entry.source === source.name && entry.commit).map((entry) => entry.commit));
    for (const commit of wanted) {
      if (!have.has(commit)) {
        await git(['update-ref', `refs/acm/keep/${commit}`, commit], { cwd: mirror });
      }
    }
  }

  const checkUrl = (value, except) => {
    const url = cleanUrl(value, allowLocal);
    if (url === undefined) {
      throw new LedgerError('INVALID_ARGUMENT', 'url is the repository\'s https address, without credentials, e.g. https://github.com/owner/repo.git');
    }
    const twin = loadSources().find((source) => source !== except && !source.removed_at && sameRepo(source.url, url));
    if (twin) {
      throw new LedgerError('SOURCE_EXISTS', `this repository is connected already as ${twin.name}`, 409);
    }
    return url;
  };

  // Fetches a source afresh into a new mirror and settles its branch: the one named, or the
  // repository's own default branch.
  // A fetch under way finishes before its mirror is deleted or replaced.
  const quiet = async (name) => {
    await fetching.get(name)?.catch(() => undefined);
  };

  const settle = async (source, ref) => {
    await quiet(source.name);
    rmSync(mirrorOf(source), { recursive: true, force: true });
    fetchedAt.delete(source.name);
    await fetchMirror(source);
    if (ref === undefined) {
      const head = await git(['symbolic-ref', '--short', 'HEAD'], { cwd: mirrorOf(source) });
      if (head.code === 0 && REF.test(head.stdout.trim())) {
        source.ref = head.stdout.trim();
      }
    }
    if (await inMirror(source, `refs/heads/${source.ref}`) === undefined) {
      throw new LedgerError('UNKNOWN_REF', `the repository has no branch ${source.ref}`, 404);
    }
  };

  // Only writers of sources.json queue here. A fetch can outlive another change.
  let changing = Promise.resolve();
  const changeSource = (change) => (...args) => {
    const done = changing.then(() => change(...args));
    changing = done.catch(() => undefined);
    return done;
  };

  // Connects a repository under a name: it is fetched once to check that it can be read.
  const addSource = changeSource(async (by, args) => {
    const name = String(args.name ?? '').toLowerCase();
    if (!SOURCE_NAME.test(name)) {
      throw new LedgerError('INVALID_ARGUMENT', 'name the source: lowercase letters, digits, ".", "_", "-", at most 40');
    }
    const ref = args.ref === undefined || args.ref === '' ? undefined : String(args.ref);
    if (ref !== undefined && !REF.test(ref)) {
      throw new LedgerError('INVALID_ARGUMENT', 'ref is a branch name');
    }
    const list = loadSources();
    const same = list.find((source) => source.name === name);
    if (same && !same.removed_at) {
      throw new LedgerError('SOURCE_EXISTS', `a code source is named ${name} already (${same.url})`, 409);
    }
    const url = checkUrl(args.url);
    // A removed name keeps its records: it comes back only for the same repository, so that
    // two repositories' records never mix under one name.
    if (same && same.removed_at && !sameRepo(same.url, url)) {
      throw new LedgerError('SOURCE_EXISTS', `${name} was used for ${same.url} and keeps its records; choose another name`, 409);
    }
    if (list.filter((source) => !source.removed_at).length >= MAX_SOURCES) {
      throw new LedgerError('TOO_MANY_SOURCES', `at most ${MAX_SOURCES} code sources`, 409);
    }
    const source = { name, url, ref: ref ?? 'main' };
    await settle(source, ref);
    Object.assign(source, {
      ...(text(args.note, 200, 'note') ? { note: text(args.note, 200, 'note') } : {}),
      added_at: now().toISOString(),
      ...(by.window ? { added_by: cut(by.window, 60) } : {}),
    });
    sourceList = [...list.filter((entry) => entry.name !== name), source];
    saveSources();
    await trace(source, by, `connected ${url} following ${source.ref}`);
    await anchor(source);
    return { added: name, url: source.url, ref: source.ref, head: (await inMirror(source, `refs/heads/${source.ref}`)).slice(0, 12) };
  });

  // Removes a source from use; what was recorded for it stays readable.
  const removeSource = changeSource(async (name, by = {}) => {
    const source = sourceFor(name, { forWriting: true });
    source.removed_at = now().toISOString();
    saveSources();
    await trace(source, by, `removed (was ${source.url} following ${source.ref})`);
    await quiet(source.name);
    rmSync(mirrorOf(source), { recursive: true, force: true });
    return { removed: source.name };
  });

  // The source a project must take its compute code from, when one is required for it.
  function requiredFor(scope) {
    return loadSources().find((source) => !source.removed_at && source.required && (scope === undefined || (source.scopes ?? []).length === 0 || source.scopes.includes(String(scope))));
  }

  function allowed(source, scope) {
    // Without a project named, a source required for every project still binds.
    const required = scope === undefined
      ? loadSources().find((entry) => !entry.removed_at && entry.required && (entry.scopes ?? []).length === 0)
      : requiredFor(scope);
    if (required !== undefined && required.name !== source.name) {
      refused.push({ at: now().toISOString(), scope: cut(scope ?? 'all projects', 60), used: source.name, required: required.name });
      refused.splice(0, Math.max(0, refused.length - 20));
      throw new LedgerError('SOURCE_NOT_ALLOWED', `compute code for ${cut(scope ?? 'every project', 60)} comes from ${required.name} (${required.url}) only`, 409);
    }
  }

  // The operator configures a source: its address, branch, note, whether compute code for
  // all or the listed projects comes from it only, after how many idle days pins count as
  // old, and from what size machines may delete. Each change is written down.
  const configure = changeSource(async (name, args, by = {}) => {
    const source = sourceFor(name, { forWriting: true });
    const next = { ...source };
    const changes = [];
    if (args.url !== undefined && args.url !== '' && !sameRepo(cleanUrl(args.url, allowLocal) ?? '', source.url)) {
      next.url = checkUrl(args.url, source);
      changes.push(`url ${source.url} -> ${next.url}`);
    }
    if (args.ref !== undefined && args.ref !== '' && String(args.ref) !== source.ref) {
      if (!REF.test(String(args.ref))) {
        throw new LedgerError('INVALID_ARGUMENT', 'ref is a branch name');
      }
      next.ref = String(args.ref);
      changes.push(`branch ${source.ref} -> ${next.ref}`);
    }
    if (args.note !== undefined && (text(args.note, 200, 'note') ?? '') !== (source.note ?? '')) {
      next.note = text(args.note, 200, 'note');
      changes.push(`note "${next.note ?? ''}"`);
    }
    if (args.required !== undefined && (args.required === true) !== (source.required === true)) {
      next.required = args.required === true;
      changes.push(next.required ? 'required' : 'no longer required');
    }
    if (args.scopes !== undefined) {
      const scopes = [...new Set((Array.isArray(args.scopes) ? args.scopes : String(args.scopes).split(',')).map((value) => String(value).trim()).filter(Boolean))];
      if (scopes.length > 50 || scopes.some((value) => !SCOPE.test(value))) {
        throw new LedgerError('INVALID_ARGUMENT', 'scopes are project or paper ids, at most 50');
      }
      if (scopes.join(',') !== (source.scopes ?? []).join(',')) {
        next.scopes = scopes;
        changes.push(`projects ${scopes.length === 0 ? 'all' : scopes.join(', ')}`);
      }
    }
    if (args.stale_days !== undefined && args.stale_days !== '') {
      const days = Number.parseInt(args.stale_days, 10);
      if (!Number.isFinite(days) || days < 1 || days > 365) {
        throw new LedgerError('INVALID_ARGUMENT', 'stale_days is 1 to 365');
      }
      if (days !== (source.stale_days ?? STALE_DAYS)) {
        next.stale_days = days;
        changes.push(`old after ${days} days`);
      }
    }
    if (args.clean_over_gb !== undefined && args.clean_over_gb !== '') {
      const gb = Number(args.clean_over_gb);
      if (!Number.isFinite(gb) || gb < 0.1 || gb > 10000) {
        throw new LedgerError('INVALID_ARGUMENT', 'clean_over_gb is 0.1 to 10000');
      }
      if (gb !== (source.clean_over_gb ?? CLEAN_OVER_GB)) {
        next.clean_over_gb = gb;
        changes.push(`delete only over ${gb} GB`);
      }
    }
    if (next.required) {
      const clash = loadSources().find((other) => other !== source && !other.removed_at && other.required
        && ((other.scopes ?? []).length === 0 || (next.scopes ?? []).length === 0 || other.scopes.some((scope) => next.scopes.includes(scope))));
      if (clash !== undefined) {
        throw new LedgerError('POLICY_CLASH', `${clash.name} is already required for some of these projects`, 409);
      }
    }
    if (changes.length === 0) {
      return { ...sourceRow(source), changed: [] };
    }
    if (next.url === source.url && next.ref !== source.ref) {
      // A branch change must keep commits anchored only in the current mirror.
      if (await resolve(source, `refs/heads/${next.ref}`, { fresh: true }) === undefined) {
        throw new LedgerError('UNKNOWN_REF', `the repository has no branch ${next.ref}`, 404);
      }
    }
    const candidate = next.url === source.url ? undefined : { ...next, name: `.next-${source.name}` };
    try {
      if (candidate) {
        // Verify the new repository without changing the live mirror's origin.
        await settle(candidate, next.ref);
        await quiet(source.name);
        rmSync(mirrorOf(source), { recursive: true, force: true });
        fetchedAt.delete(source.name);
      }
      Object.assign(source, next, { changed_at: now().toISOString() });
      saveSources();
      // A restart before the rename simply fetches the new source on first use.
      if (candidate) renameSync(mirrorOf(candidate), mirrorOf(source));
    } finally {
      if (candidate) {
        rmSync(mirrorOf(candidate), { recursive: true, force: true });
        fetchedAt.delete(candidate.name);
        tidiedAt.delete(candidate.name);
        failing.delete(candidate.name);
      }
    }
    await trace(source, by, changes.join('; '));
    await anchor(source);
    return { ...sourceRow(source), changed: changes };
  });

  // The current pin of each project of a source.
  const pinsOf = (source) => {
    const pins = new Map();
    for (const entry of load()) {
      if (entry.source === source.name && entry.kind === 'pin' && (!pins.has(entry.scope) || when(entry) >= when(pins.get(entry.scope)))) {
        pins.set(entry.scope, entry);
      }
    }
    return pins;
  };

  // Which commit a run is to use, fetched just now from the source: the one asked for, else
  // the project's pin, else the head of a branch. Says too which commits a machine may keep
  // in its cache of this source: everything else there is to be removed.
  const resolveRun = async (args) => {
    const source = sourceFor(args.source ?? requiredFor(args.scope)?.name, { forWriting: true });
    allowed(source, args.scope);
    const ref = args.ref === undefined ? source.ref : String(args.ref);
    if (!REF.test(ref)) {
      throw new LedgerError('INVALID_ARGUMENT', 'ref is a branch name');
    }
    const pin = args.scope === undefined ? undefined : pinsOf(source).get(String(args.scope));
    let chosenBy;
    let name;
    if (args.commit !== undefined) {
      name = String(args.commit).toLowerCase();
      if (!/^[0-9a-f]{7,40}$/.test(name)) {
        throw new LedgerError('INVALID_ARGUMENT', 'commit is 7 to 40 hex characters');
      }
      chosenBy = 'commit';
    } else if (pin !== undefined && args.ref === undefined) {
      name = pin.commit;
      chosenBy = 'pin';
    } else {
      name = `refs/heads/${ref}`;
      chosenBy = 'branch';
    }
    const full = await resolve(source, name, { fresh: chosenBy === 'branch' });
    if (full === undefined) {
      throw new LedgerError(chosenBy === 'branch' ? 'UNKNOWN_REF' : 'NOT_ON_REPOSITORY', chosenBy === 'branch' ? `${source.name} has no branch ${ref}` : `commit ${name.slice(0, 12)} is not on ${source.name}; push or publish it there first`, chosenBy === 'branch' ? 404 : 409);
    }
    const known = await facts(source, full);
    const inUse = [...new Set([full, ...[...pinsOf(source).values()].map((entry) => entry.commit)])].slice(0, MAX_KEEP).map((commit) => commit.slice(0, 12));
    const over = source.clean_over_gb ?? CLEAN_OVER_GB;
    return {
      source: source.name,
      url: source.url,
      commit: full,
      chosen_by: chosenBy,
      ...(chosenBy === 'branch' ? { ref } : {}),
      subject: known.subject,
      on_ref: known.on_ref,
      ...(known.behind_head !== undefined ? { behind_head: known.behind_head } : {}),
      cache: `${source.name}/${full.slice(0, 12)}`,
      in_use: inUse,
      clean_over_gb: over,
      then: `record the run (kind run) once it starts. On the machine delete only what is ${over} GB or more and no longer needed (results already on Drive and checked); keep smaller things. Record each deletion (kind remove).`,
    };
  };

  // What has gathered in a source, for the record: branches (all kept: in the cloud they
  // leave a trace), those merged into its branch and those idle for stale_days, pins no run
  // has used for that long, and the removals machines recorded.
  const cleanup = async (args) => {
    const source = sourceFor(args.source, { forWriting: true });
    await resolve(source, `refs/heads/${source.ref}`, { fresh: true });
    const mirror = mirrorOf(source);
    const days = source.stale_days ?? STALE_DAYS;
    const old = now().getTime() - days * 24 * 60 * 60 * 1000;
    const merged = (await git(['branch', '--merged', `refs/heads/${source.ref}`, '--format=%(refname:short)'], { cwd: mirror })).stdout.split('\n').map((line) => line.trim()).filter((branch) => branch !== '' && branch !== source.ref);
    const all = (await git(['for-each-ref', 'refs/heads', '--format=%(committerdate:iso-strict) %(refname:short)'], { cwd: mirror })).stdout.split('\n').map((line) => line.trim()).filter(Boolean)
      .map((line) => ({ at: line.slice(0, line.indexOf(' ')), name: line.slice(line.indexOf(' ') + 1) }));
    const idle = all.filter((branch) => branch.name !== source.ref && !merged.includes(branch.name) && Date.parse(branch.at) < old).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const lastRun = new Map();
    for (const entry of load()) {
      if (entry.source === source.name && entry.kind === 'run' && (!lastRun.has(entry.scope) || when(entry) > lastRun.get(entry.scope))) {
        lastRun.set(entry.scope, when(entry));
      }
    }
    const unused = [...pinsOf(source).values()].filter((pin) => when(pin) < old && (lastRun.get(pin.scope) ?? 0) < old)
      .map((pin) => ({ scope: pin.scope, pinned: pin.commit.slice(0, 12), pinned_at: pin.happened_at ?? pin.at, ...(lastRun.has(pin.scope) ? { last_run_at: new Date(lastRun.get(pin.scope)).toISOString() } : {}) }));
    const removals = load().filter((entry) => entry.source === source.name && entry.kind === 'remove');
    const kept = (await git(['for-each-ref', 'refs/acm/keep', '--format=x'], { cwd: mirror })).stdout.split('\n').filter(Boolean).length;
    return {
      source: source.name,
      ref: source.ref,
      stale_days: days,
      clean_over_gb: source.clean_over_gb ?? CLEAN_OVER_GB,
      branches: all.length,
      merged_total: merged.length,
      idle_total: idle.length,
      idle: idle.slice(0, 20).map((branch) => ({ name: branch.name, last_commit_at: branch.at })),
      unused_pins: unused.slice(0, 30),
      commits_kept: kept,
      removals: removals.length,
      removed_gb: Math.round(removals.reduce((sum, entry) => sum + (entry.size_gb ?? 0), 0) * 10) / 10,
      rule: 'branches are never deleted; machines delete only what is over the size and record it',
    };
  };

  const record = async (by, args) => {
    const kind = args.kind;
    if (!KINDS.includes(kind)) {
      throw new LedgerError('INVALID_ARGUMENT', `kind must be one of ${KINDS.join(', ')}`);
    }
    const source = sourceFor(args.source ?? requiredFor(args.scope)?.name, { forWriting: true });
    allowed(source, args.scope);
    if (kind === 'remove') {
      return recordRemoval(source, by, args);
    }
    if (typeof args.commit !== 'string' || !/^[0-9a-f]{40}$/.test(args.commit)) {
      throw new LedgerError('INVALID_ARGUMENT', 'commit must be the full 40-character hash');
    }
    const scope = args.scope === undefined ? undefined : String(args.scope);
    if (scope !== undefined && !SCOPE.test(scope)) {
      throw new LedgerError('INVALID_ARGUMENT', 'scope is the project or paper id: letters, digits, ".", "_", "-", at most 60');
    }
    if ((kind === 'pin' || kind === 'run') && scope === undefined) {
      throw new LedgerError('INVALID_ARGUMENT', `a ${kind} names the project or paper it is for (scope)`);
    }
    const runId = args.run_id === undefined ? undefined : String(args.run_id);
    if (kind === 'run' && (runId === undefined || !RUN_ID.test(runId))) {
      throw new LedgerError('INVALID_ARGUMENT', 'a run names its run_id: letters, digits, ".", "_", "-", at most 100');
    }
    if (args.bundle_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(args.bundle_sha256))) {
      throw new LedgerError('INVALID_ARGUMENT', 'bundle_sha256 is 64 hex characters');
    }
    let happenedAt;
    if (args.happened_at !== undefined) {
      const at = Date.parse(String(args.happened_at));
      if (!Number.isFinite(at) || at > now().getTime() + 5 * 60 * 1000) {
        throw new LedgerError('INVALID_ARGUMENT', 'happened_at is an ISO time, not in the future');
      }
      happenedAt = new Date(at).toISOString();
    }
    // Only what is on the source's repository is taken: runs use published code.
    const full = await resolve(source, args.commit, { fresh: kind === 'publish' });
    if (full === undefined) {
      throw new LedgerError('NOT_ON_REPOSITORY', `commit ${args.commit.slice(0, 12)} is not on ${source.name} (${source.url}); push or publish it there first, then record again`, 409);
    }
    const known = await facts(source, full);
    const entry = {
      id: '',
      at: now().toISOString(),
      source: source.name,
      kind,
      commit: full,
      ...(scope !== undefined ? { scope } : {}),
      ...(runId !== undefined ? { run_id: runId } : {}),
      ...(text(args.target, 80, 'target') ? { target: text(args.target, 80, 'target') } : {}),
      ...(text(args.receipt, 300, 'receipt') ? { receipt: text(args.receipt, 300, 'receipt') } : {}),
      ...(args.bundle_sha256 !== undefined ? { bundle_sha256: String(args.bundle_sha256) } : {}),
      ...(text(args.note, 300, 'note') ? { note: text(args.note, 300, 'note') } : {}),
      ...(happenedAt ? { happened_at: happenedAt } : {}),
      by: { window: cut(by.window ?? '', 60), ...(by.session_id ? { session_id: by.session_id } : {}) },
      parents: known.parents,
      tree: known.tree,
      committed_at: known.committed_at,
      subject: known.subject,
      on_ref: known.on_ref,
    };
    // A failed keep must leave nothing in the ledger for a retry to duplicate.
    await checkedGit(mirrorOf(source), ['update-ref', `refs/acm/keep/${full}`, full]);
    await append(entry);
    return {
      recorded: entry.id,
      source: source.name,
      commit: full,
      on_ref: known.on_ref,
      ...(known.on_ref ? {} : { note: `this commit is on ${source.name} but not on ${source.ref} (on ${known.refs.join(', ') || 'no branch'})` }),
      ...(known.behind_head !== undefined ? { behind_head: known.behind_head } : {}),
    };
  };

  // A machine deleted something of this source (a checkout, a work folder, a cache): what,
  // where, how large, and why, so that it can be traced. Below the size, it is still taken
  // and said so: the trace matters more than the rule.
  const recordRemoval = async (source, by, args) => {
    const target = text(args.target, 80, 'target');
    const what = text(args.note, 300, 'note');
    if (target === undefined || what === undefined) {
      throw new LedgerError('INVALID_ARGUMENT', 'a remove says where (target) and what was deleted and why (note)');
    }
    const size = Number(args.size_gb);
    if (!Number.isFinite(size) || size < 0 || size > 1000000) {
      throw new LedgerError('INVALID_ARGUMENT', 'a remove says its size in GB (size_gb)');
    }
    let commit;
    if (args.commit !== undefined) {
      commit = await resolve(source, String(args.commit).toLowerCase());
      if (commit === undefined) {
        throw new LedgerError('NOT_ON_REPOSITORY', `commit ${String(args.commit).slice(0, 12)} is not on ${source.name}`, 409);
      }
    }
    const scope = args.scope === undefined ? undefined : String(args.scope);
    if (scope !== undefined && !SCOPE.test(scope)) {
      throw new LedgerError('INVALID_ARGUMENT', 'scope is the project or paper id');
    }
    if (args.run_id !== undefined && !RUN_ID.test(String(args.run_id))) {
      throw new LedgerError('INVALID_ARGUMENT', 'run_id: letters, digits, ".", "_", "-", at most 100');
    }
    const entry = await append({
      id: '',
      at: now().toISOString(),
      source: source.name,
      kind: 'remove',
      ...(commit ? { commit } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(args.run_id !== undefined ? { run_id: String(args.run_id) } : {}),
      target,
      size_gb: Math.round(size * 1000) / 1000,
      note: what,
      by: { window: cut(by.window ?? '', 60), ...(by.session_id ? { session_id: by.session_id } : {}) },
    });
    const over = source.clean_over_gb ?? CLEAN_OVER_GB;
    return { recorded: entry.id, source: source.name, ...(size < over ? { below_size: `under ${over} GB: such things are kept, not deleted` } : {}) };
  };

  const row = (entry) => ({
    id: entry.id,
    at: entry.happened_at ?? entry.at,
    source: entry.source,
    kind: entry.kind,
    ...(entry.commit ? { commit: entry.commit.slice(0, 12) } : {}),
    ...(entry.scope ? { scope: entry.scope } : {}),
    ...(entry.size_gb !== undefined ? { size_gb: entry.size_gb } : {}),
    ...(entry.run_id ? { run_id: entry.run_id } : {}),
    ...(entry.target ? { target: entry.target } : {}),
    by: entry.by?.window ?? '',
    ...(entry.note ? { note: cut(entry.note, 80) } : {}),
  });

  const when = (entry) => Date.parse(entry.happened_at ?? entry.at);
  // Newest first; at the same moment, the later record first.
  const newest = (a, b) => when(b) - when(a) || Number.parseInt(b.id.slice(2), 10) - Number.parseInt(a.id.slice(2), 10);

  const list = (args) => {
    const limit = Math.min(LIST_MAX, Math.max(1, Number.parseInt(args.limit ?? LIST_DEFAULT, 10) || LIST_DEFAULT));
    const commit = args.commit === undefined ? undefined : String(args.commit).toLowerCase();
    if (commit !== undefined && !/^[0-9a-f]{7,40}$/.test(commit)) {
      throw new LedgerError('INVALID_ARGUMENT', 'commit is 7 to 40 hex characters');
    }
    const since = args.since === undefined ? undefined : Date.parse(String(args.since));
    if (args.since !== undefined && !Number.isFinite(since)) {
      throw new LedgerError('INVALID_ARGUMENT', 'since is an ISO time');
    }
    const source = args.source === undefined ? undefined : String(args.source).toLowerCase();
    const matched = load().filter((entry) => (source === undefined || entry.source === source)
      && (args.kind === undefined || entry.kind === args.kind)
      && (args.scope === undefined || entry.scope === args.scope)
      && (args.by === undefined || entry.by?.window === args.by)
      && (commit === undefined || (entry.commit ?? '').startsWith(commit))
      && (since === undefined || when(entry) >= since))
      .sort(newest);
    return { total: matched.length, records: matched.slice(0, limit).map(row), ...(matched.length > limit ? { more: true } : {}) };
  };

  const get = async (args) => {
    const source = sourceFor(args.source);
    const name = String(args.commit ?? '').toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(name)) {
      throw new LedgerError('INVALID_ARGUMENT', 'commit is 7 to 40 hex characters');
    }
    let full;
    if (source.removed_at) {
      const matches = [...new Set(load().filter((entry) => entry.source === source.name && (entry.commit ?? '').startsWith(name)).map((entry) => entry.commit))];
      if (matches.length > 1) {
        throw new LedgerError('AMBIGUOUS_COMMIT', `${name} matches ${matches.length} recorded commits; give more characters`, 409);
      }
      full = matches[0];
    } else {
      full = await resolve(source, name);
    }
    if (full === undefined) {
      const recorded = load().some((entry) => entry.source === source.name && (entry.commit ?? "").startsWith(name));
      throw new LedgerError('NOT_ON_REPOSITORY', `commit ${name.slice(0, 12)} is not on ${source.name}${recorded ? ' (it was recorded before; the branch holding it may have been removed)' : ''}`, 404);
    }
    const known = source.removed_at ? {} : await facts(source, full);
    const mine = load().filter((entry) => entry.source === source.name && entry.commit === full).sort((a, b) => when(b) - when(a));
    const scopes = new Map();
    for (const entry of load()) {
      if (entry.source !== source.name || entry.scope === undefined) {
        continue;
      }
      const seen = scopes.get(entry.scope) ?? { scope: entry.scope, pinned: undefined, runs: 0, last_run_at: undefined };
      if (entry.kind === 'pin' && (seen.pinned === undefined || when(entry) >= Date.parse(seen.pinned.at))) {
        seen.pinned = { commit: entry.commit, at: entry.happened_at ?? entry.at };
      }
      if (entry.kind === 'run' && entry.commit === full) {
        seen.runs += 1;
        if (seen.last_run_at === undefined || when(entry) > Date.parse(seen.last_run_at)) {
          seen.last_run_at = entry.happened_at ?? entry.at;
        }
      }
      scopes.set(entry.scope, seen);
    }
    const using = [...scopes.values()].filter((seen) => seen.runs > 0 || seen.pinned?.commit === full)
      .map((seen) => ({ scope: seen.scope, pinned_now: seen.pinned?.commit === full, runs: seen.runs, ...(seen.last_run_at ? { last_run_at: seen.last_run_at } : {}) }))
      .slice(0, 30);
    return {
      source: source.name,
      commit: full,
      ...known,
      published: mine.filter((entry) => entry.kind === 'publish').slice(0, 5).map(row),
      scopes: using,
      recent_runs: mine.filter((entry) => entry.kind === 'run').slice(0, 10).map(row),
    };
  };

  // Per source, and per project or paper in it: the commit pinned now, how far that is
  // behind the source's branch, and its runs.
  const summaryOf = async (source) => {
    let head;
    let headFacts = {};
    let unreachable;
    if (!source.removed_at) {
      try {
        head = await resolve(source, `refs/heads/${source.ref}`);
        if (head) {
          const known = await facts(source, head);
          headFacts = { committed_at: known.committed_at, subject: known.subject };
        }
      } catch (error) {
        unreachable = error instanceof LedgerError ? error.message : 'could not be fetched';
        head = await inMirror(source, `refs/heads/${source.ref}`);
      }
    }
    const scopes = new Map();
    for (const entry of load()) {
      if (entry.source !== source.name || entry.scope === undefined) {
        continue;
      }
      const seen = scopes.get(entry.scope) ?? { scope: entry.scope, runs: 0 };
      if (entry.kind === 'pin' && (seen.pin === undefined || when(entry) >= when(seen.pin))) {
        seen.pin = entry;
      }
      if (entry.kind === 'run') {
        seen.runs += 1;
        if (seen.run === undefined || when(entry) > when(seen.run)) {
          seen.run = entry;
        }
      }
      scopes.set(entry.scope, seen);
    }
    const rows = [];
    for (const seen of [...scopes.values()].sort((a, b) => a.scope.localeCompare(b.scope)).slice(0, LIST_MAX)) {
      let behind;
      if (seen.pin !== undefined && head) {
        const count = await git(['rev-list', '--count', `${seen.pin.commit}..${head}`], { cwd: mirrorOf(source) });
        behind = count.code === 0 ? Number.parseInt(count.stdout.trim(), 10) : undefined;
      }
      rows.push({
        scope: seen.scope,
        ...(seen.pin ? { pinned: seen.pin.commit.slice(0, 12), pinned_at: seen.pin.happened_at ?? seen.pin.at } : {}),
        ...(Number.isFinite(behind) ? { behind_head: behind } : {}),
        runs: seen.runs,
        ...(seen.run ? { last_run: { commit: seen.run.commit.slice(0, 12), run_id: seen.run.run_id, at: seen.run.happened_at ?? seen.run.at } } : {}),
        ...(seen.run && seen.pin && seen.run.commit !== seen.pin.commit ? { last_run_not_on_pin: true } : {}),
      });
    }
    const published = load().filter((entry) => entry.source === source.name && entry.kind === 'publish').sort((a, b) => when(b) - when(a));
    return {
      source: source.name,
      url: source.url,
      ref: source.ref,
      ...(source.removed_at ? { removed_at: source.removed_at } : {}),
      ...(source.required ? { required: true, required_scopes: source.scopes ?? [] } : {}),
      stale_days: source.stale_days ?? STALE_DAYS,
      clean_over_gb: source.clean_over_gb ?? CLEAN_OVER_GB,
      ...(source.note ? { note: source.note } : {}),
      ...(head ? { head: { commit: head.slice(0, 12), ...headFacts } } : {}),
      ...(unreachable ? { unreachable } : {}),
      ...(published[0] ? { last_publish: row(published[0]) } : {}),
      records: load().filter((entry) => entry.source === source.name && entry.kind !== 'source').length,
      // The latest changes to the source itself, newest first: its trace.
      changes: load().filter((entry) => entry.source === source.name && entry.kind === 'source').sort((a, b) => when(b) - when(a)).slice(0, 5).map((entry) => ({ at: entry.at, by: entry.by?.window ?? '', note: cut(entry.note, 160) })),
      scopes: rows,
    };
  };

  const summary = async (args = {}) => {
    if (args.source !== undefined) {
      return summaryOf(sourceFor(args.source));
    }
    const all = [];
    for (const source of loadSources().filter((entry) => !entry.removed_at).slice(0, MAX_SOURCES)) {
      all.push(await summaryOf(source));
    }
    return { sources: all };
  };

  // For the alerts: sources that could not be fetched (and since when), and attempts to take
  // compute code for a project from another source than its required one. A source not
  // fetched for HEALTH_FETCH_MS is fetched now in the background.
  const health = () => {
    for (const source of loadSources().filter((entry) => !entry.removed_at)) {
      const last = Math.max(fetchedAt.get(source.name) ?? 0, triedAt.get(source.name) ?? 0);
      if (now().getTime() - last > HEALTH_FETCH_MS && !fetching.has(source.name)) {
        triedAt.set(source.name, now().getTime());
        void fetchMirror(source).catch(() => undefined);
      }
    }
    return {
      failing: [...failing.entries()].filter(([name]) => loadSources().some((source) => source.name === name && !source.removed_at)).map(([name, value]) => ({ source: name, ...value })),
      // A refusal counts for an hour: announced once, then it is history (the ledger keeps none).
      refused: refused.filter((entry) => now().getTime() - Date.parse(entry.at) < 60 * 60 * 1000),
    };
  };

  const call = async (by, args) => {
    const action = args.action ?? (args.kind !== undefined ? 'record' : 'list');
    const actions = {
      record: () => record(by, args),
      list: () => list(args),
      get: () => get(args),
      summary: () => summary(args),
      sources: () => sources(),
      add_source: () => addSource(by, args),
      // Scheduling sessions may change a source as the operator can; each change is traced
      // with their window and session.
      configure: () => configure(args.source ?? args.name, args, by),
      remove_source: () => removeSource(args.source ?? args.name, by),
      resolve: () => resolveRun(args),
      cleanup: () => cleanup(args),
    };
    if (!Object.hasOwn(actions, action)) {
      throw new LedgerError('INVALID_ARGUMENT', `action is one of ${Object.keys(actions).join(', ')}`);
    }
    return actions[action]();
  };

  return { call, record, list, get, summary, sources, addSource, removeSource, configure, resolveRun, cleanup, health, file };
}
