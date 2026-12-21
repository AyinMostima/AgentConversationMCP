// Code sources and their version ledger, against local git repositories standing in for
// connected ones: any repository can be connected under a name, only its commits are taken,
// facts come from the mirror, records stay.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { codeVersions, LedgerError } from '../../src/mcp/code-versions.mjs';

const root = mkdtempSync(join(tmpdir(), 'acm-code-'));
const dev = join(root, 'dev');
const other = join(root, 'other');
const commits = {};
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const commit = (cwd, file, message) => {
  writeFileSync(join(cwd, file), message);
  sh(cwd, 'add', '.');
  sh(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message);
  return sh(cwd, 'rev-parse', 'HEAD');
};

before(() => {
  execFileSync('git', ['init', '-q', '-b', 'codex/colab-runtime', dev]);
  commits.one = commit(dev, 'one.txt', 'Add one');
  commits.two = commit(dev, 'two.txt', 'Add two');
  commits.three = commit(dev, 'three.txt', 'Add three');
  sh(dev, 'checkout', '-q', '-b', 'side', commits.one);
  commits.side = commit(dev, 'side.txt', 'Side work');
  sh(dev, 'checkout', '-q', 'codex/colab-runtime');
  execFileSync('git', ['init', '-q', '-b', 'main', other]);
  commits.other = commit(other, 'x.txt', 'Other project');
});

after(() => rmSync(root, { recursive: true, force: true }));

const by = { window: 'worker-a', session_id: 'ses_x' };
const fresh = (extra = {}) => codeVersions({ dataDir: mkdtempSync(join(root, 'data-')), allowLocal: true, ...extra });
const connected = async (extra) => {
  const book = fresh(extra);
  await book.call(by, { action: 'add_source', name: 'core', url: dev, ref: 'codex/colab-runtime', note: 'Core repository' });
  return book;
};

test('any repository is connected under a name; its default branch is followed when none is named', async () => {
  const book = fresh();
  await assert.rejects(book.call(by, { kind: 'publish', commit: commits.two }), (error) => error.code === 'SOURCE_REQUIRED' && /add_source/.test(error.message));
  const added = await book.call(by, { action: 'add_source', name: 'core', url: dev, ref: 'codex/colab-runtime' });
  assert.deepEqual(added, { added: 'core', url: dev, ref: 'codex/colab-runtime', head: commits.three.slice(0, 12) });
  const second = await book.call(by, { action: 'add_source', name: 'tools', url: other });
  assert.equal(second.ref, 'main');
  await assert.rejects(book.call(by, { action: 'add_source', name: 'core', url: other }), (error) => error.code === 'SOURCE_EXISTS');
  await assert.rejects(book.call(by, { action: 'add_source', name: 'again', url: `${dev}.git` }), (error) => error.code === 'SOURCE_EXISTS' && /core/.test(error.message));
  await assert.rejects(book.call(by, { action: 'add_source', name: 'x', url: dev, ref: 'no-such' }), (error) => error.code === 'SOURCE_EXISTS' || error.code === 'UNKNOWN_REF');
  await assert.rejects(book.call(by, { action: 'add_source', name: 'Bad Name', url: dev }), (error) => error.code === 'INVALID_ARGUMENT');
  const listed = book.sources().sources;
  assert.deepEqual(listed.map((source) => [source.name, source.ref, source.added_by]), [['core', 'codex/colab-runtime', 'worker-a'], ['tools', 'main', 'worker-a']]);
  // With two sources, a record names its source.
  await assert.rejects(book.call(by, { kind: 'publish', commit: commits.two }), (error) => error.code === 'SOURCE_REQUIRED' && /core, tools/.test(error.message));
  const done = await book.call(by, { source: 'tools', kind: 'publish', commit: commits.other });
  assert.equal(done.source, 'tools');
});

test('concurrent connections retain both sources and refuse competing names and URLs', async () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const book = fresh({ dataDir });
  await Promise.all([
    book.addSource(by, { name: 'core', url: dev }),
    book.call(by, { action: 'add_source', name: 'tools', url: other }),
  ]);
  const reopened = codeVersions({ dataDir, allowLocal: true });
  assert.deepEqual(reopened.sources().sources.map((source) => source.name).sort(), ['core', 'tools']);
  assert.equal(reopened.list({ kind: 'source' }).total, 2);
  for (const rival of [{ name: 'core', url: other }, { name: 'second', url: dev }]) {
    const race = fresh();
    const results = await Promise.allSettled([race.addSource(by, { name: 'core', url: dev }), race.addSource(by, rival)]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.find((result) => result.status === 'rejected').reason.code, 'SOURCE_EXISTS');
    assert.equal(race.list({ kind: 'source' }).total, 1);
  }
});

test('only clean https addresses are connected outside tests', async () => {
  const book = codeVersions({ dataDir: mkdtempSync(join(root, 'data-')), git: async () => ({ code: 0, stdout: '', stderr: '' }) });
  for (const url of [dev, 'http://github.com/a/b.git', 'https://user:secret@github.com/a/b.git', 'https://github.com/a/b.git?token=x', 'https://github.com/a']) {
    await assert.rejects(book.call(by, { action: 'add_source', name: 'x', url }), (error) => error.code === 'INVALID_ARGUMENT', url);
  }
});

test('a publish is recorded with its facts from the repository', async () => {
  const book = await connected();
  const done = await book.call(by, { kind: 'publish', commit: commits.two, receipt: 'F:\\sync\\source_sync_receipt.json', bundle_sha256: 'a'.repeat(64), note: 'Forest v3 runtime' });
  // cv1 is the trace of connecting the source.
  assert.deepEqual({ id: done.recorded, on_ref: done.on_ref, behind: done.behind_head }, { id: 'cv2', on_ref: true, behind: 1 });
  const line = JSON.parse(readFileSync(book.file, 'utf8').trim().split('\n').pop());
  assert.equal(line.source, 'core');
  assert.equal(line.commit, commits.two);
  assert.deepEqual(line.parents, [commits.one]);
  assert.equal(line.subject, 'Add two');
  assert.equal(line.by.window, 'worker-a');
  assert.match(line.tree, /^[0-9a-f]{40}$/);
});

const failMirrorCommand = (command) => async (args, { cwd }) => {
  if (args[0] === command && !args.includes('--verify')) {
    return { code: 128, stdout: '', stderr: 'mirror operation failed' };
  }
  return { code: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8' }), stderr: '' };
};

test('a failed keep ref leaves no record and a retry records the commit once', async () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const book = await connected({ dataDir, git: failMirrorCommand('update-ref') });
  const run = { kind: 'run', scope: 'paper', run_id: 'r1', commit: commits.two };
  await assert.rejects(book.call(by, run), (error) => error instanceof LedgerError && /update-ref/.test(error.message));
  assert.equal(book.sources().sources[0].records, 0);
  const reopened = codeVersions({ dataDir, allowLocal: true });
  assert.equal((await reopened.call(by, run)).recorded, 'cv2');
  assert.equal(reopened.list({ kind: 'run' }).total, 1);
  assert.equal(sh(join(dataDir, 'code', 'mirrors', 'core.git'), 'rev-parse', `refs/acm/keep/${commits.two}`), commits.two);
});

test('a failed commit query cannot leave incomplete facts in the ledger', async () => {
  for (const command of ['show', 'branch', 'rev-parse', 'rev-list']) {
    const book = await connected({ git: failMirrorCommand(command) });
    await assert.rejects(book.call(by, { kind: 'pin', scope: 'paper', commit: commits.two }),
      (error) => error instanceof LedgerError && error.message.includes(command), command);
    assert.equal(book.sources().sources[0].records, 0);
  }
});

test('a commit not on the source, an abbreviated one, or one without scope or run_id is refused', async () => {
  const book = await connected();
  await assert.rejects(book.call(by, { kind: 'run', scope: 'proj_a', run_id: 'r1', commit: commits.other }), (error) => error instanceof LedgerError && error.code === 'NOT_ON_REPOSITORY' && /push or publish/.test(error.message));
  await assert.rejects(book.call(by, { kind: 'publish', commit: commits.two.slice(0, 12) }), (error) => error.code === 'INVALID_ARGUMENT');
  await assert.rejects(book.call(by, { kind: 'run', commit: commits.two, scope: 'proj_a' }), (error) => error.code === 'INVALID_ARGUMENT' && /run_id/.test(error.message));
  await assert.rejects(book.call(by, { kind: 'pin', commit: commits.two }), (error) => error.code === 'INVALID_ARGUMENT' && /scope/.test(error.message));
  await assert.rejects(book.call(by, { source: 'nope', kind: 'pin', scope: 'a', commit: commits.two }), (error) => error.code === 'UNKNOWN_SOURCE');
  assert.equal(book.sources().sources[0].records, 0);
  // A commit on another branch of the source is taken, and said so.
  const side = await book.call(by, { kind: 'pin', scope: 'iso_v4', commit: commits.side });
  assert.equal(side.on_ref, false);
  assert.match(side.note, /not on codex\/colab-runtime \(on side\)/);
});

test('pins and runs are summed up per project, with how far behind the branch the pin is', async () => {
  const book = await connected();
  await book.call(by, { kind: 'pin', scope: 'proj_a', commit: commits.one, happened_at: '2026-11-23T00:00:00Z' });
  await book.call(by, { kind: 'run', scope: 'proj_a', run_id: 'w1_01', commit: commits.one, target: 'colab:rt-a100' });
  await book.call(by, { kind: 'run', scope: 'proj_a', run_id: 'w1_02', commit: commits.one, target: 'thunder:box-01' });
  await book.call({ window: 'worker-b' }, { kind: 'pin', scope: 'proj_b', commit: commits.three });
  await book.call({ window: 'worker-b' }, { kind: 'run', scope: 'proj_b', run_id: 'u1', commit: commits.two });
  const { sources: [summary] } = await book.summary();
  assert.equal(summary.source, 'core');
  assert.equal(summary.head.commit, commits.three.slice(0, 12));
  assert.equal(summary.records, 5);
  const nbs = summary.scopes.find((row) => row.scope === 'proj_a');
  assert.deepEqual({ pinned: nbs.pinned, behind: nbs.behind_head, runs: nbs.runs, last: nbs.last_run.run_id }, { pinned: commits.one.slice(0, 12), behind: 2, runs: 2, last: 'w1_02' });
  const ug = summary.scopes.find((row) => row.scope === 'proj_b');
  assert.equal(ug.behind_head, 0);
  assert.equal(ug.last_run_not_on_pin, true);

  const seen = await book.get({ commit: commits.one.slice(0, 8) });
  assert.equal(seen.commit, commits.one);
  assert.equal(seen.behind_head, 2);
  assert.deepEqual(seen.scopes, [{ scope: 'proj_a', pinned_now: true, runs: 2, last_run_at: seen.recent_runs[0].at }]);

  const runs = book.list({ kind: 'run', scope: 'proj_a', limit: 1 });
  assert.deepEqual({ total: runs.total, more: runs.more, first: runs.records[0].run_id }, { total: 2, more: true, first: 'w1_02' });
  assert.equal(book.list({ by: 'worker-b' }).total, 2);
  assert.equal(book.list({ commit: commits.three.slice(0, 7) }).records[0].kind, 'pin');
  // Four records since then, and the trace of connecting the source.
  assert.equal(book.list({ source: 'core', since: '2026-12-01T00:00:00Z' }).total, 5);
});

test('records and sources outlive the process; a removed source keeps its records readable', async () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const book = codeVersions({ dataDir, allowLocal: true });
  await book.call(by, { action: 'add_source', name: 'core', url: dev });
  await book.call(by, { kind: 'publish', commit: commits.three });
  const again = codeVersions({ dataDir, allowLocal: true });
  assert.equal(again.list({ kind: 'publish' }).total, 1);
  assert.equal((await again.call(by, { kind: 'pin', scope: 'p', commit: commits.three })).recorded, 'cv3');
  assert.deepEqual(await again.removeSource('core'), { removed: 'core' });
  assert.equal(existsSync(join(dataDir, 'code', 'mirrors', 'core.git')), false);
  await assert.rejects(again.call(by, { source: 'core', kind: 'pin', scope: 'p', commit: commits.three }), (error) => error.code === 'SOURCE_REMOVED');
  assert.equal(again.list({ source: 'core' }).total - again.list({ source: 'core', kind: 'source' }).total, 2);
  assert.match(again.list({ kind: 'source' }).records[0].note, /^removed/);
  assert.equal((await again.get({ source: 'core', commit: commits.three.slice(0, 9) })).scopes[0].pinned_now, true);
  assert.equal(again.sources().sources[0].removed_at !== undefined, true);
  // Connected again, it starts from a fresh mirror and the old records are still its own.
  await again.call(by, { action: 'add_source', name: 'core', url: dev });
  assert.equal(again.sources().sources.find((source) => source.name === 'core').records, 2);
});

test('a repository that cannot be reached refuses after retrying, and a torn line is skipped', async () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  let calls = 0;
  const failing = codeVersions({ dataDir, allowLocal: true, git: async () => { calls += 1; return { code: 128, stdout: '', stderr: 'fatal: unable to access: EOF' }; } });
  await assert.rejects(failing.call(by, { action: 'add_source', name: 'core', url: dev }), (error) => error.code === 'SOURCE_UNREACHABLE' && error.status === 503);
  assert.equal(calls, 3);
  assert.equal(failing.sources().sources.length, 0);
  writeFileSync(join(dataDir, 'code', 'versions.jsonl'), `${JSON.stringify({ id: 'cv1', at: '2026-12-01T00:00:00Z', source: 'core', kind: 'publish', commit: commits.two, by: { window: 'w' } })}\n{"id":"cv2","at":`);
  assert.equal(codeVersions({ dataDir }).list({}).total, 1);
});

test('the first write after a torn line survives another restart', async () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const book = await connected({ dataDir });
  writeFileSync(book.file, '{"id":"cv2","at":', { flag: 'a' });
  const recovered = codeVersions({ dataDir, allowLocal: true });
  const saved = await recovered.record(by, { kind: 'pin', scope: 'paper', commit: commits.two });
  assert.equal(saved.recorded, 'cv2');
  const reopened = codeVersions({ dataDir, allowLocal: true });
  assert.equal(reopened.list({ kind: 'pin' }).total, 1);
  assert.equal((await reopened.resolveRun({ scope: 'paper' })).commit, commits.two);
  assert.equal((await reopened.record(by, { kind: 'publish', commit: commits.three })).recorded, 'cv3');
});

test('a source required for projects is the only one their runs may use', async () => {
  const book = await connected();
  await book.call(by, { action: 'add_source', name: 'tools', url: other });
  await book.configure('core', { required: true, scopes: 'proj_a, proj_b' }, { window: 'operator' });
  assert.deepEqual(book.sources().sources.find((source) => source.name === 'core').scopes, ['proj_a', 'proj_b']);
  await assert.rejects(book.call(by, { source: 'tools', kind: 'run', scope: 'proj_a', run_id: 'r1', commit: commits.other }), (error) => error.code === 'SOURCE_NOT_ALLOWED' && /core/.test(error.message));
  await assert.rejects(book.call(by, { source: 'tools', action: 'resolve', scope: 'proj_b' }), (error) => error.code === 'SOURCE_NOT_ALLOWED');
  // Without a source named, a project that has a required one gets it.
  const done = await book.call(by, { kind: 'pin', scope: 'proj_a', commit: commits.one });
  assert.equal(done.source, 'core');
  // Other projects may still use other sources.
  assert.equal((await book.call(by, { source: 'tools', kind: 'run', scope: 'misc', run_id: 'm1', commit: commits.other })).source, 'tools');
  await assert.rejects(book.configure('tools', { required: true }), (error) => error.code === 'POLICY_CLASH');
  // A refused change leaves the source as it was.
  assert.equal(book.sources().sources.find((source) => source.name === 'tools').required, undefined);
  await assert.rejects(book.configure('core', { stale_days: 0 }), (error) => error.code === 'INVALID_ARGUMENT');
});

test('a refused URL change leaves the old mirror in use even after a restart', async () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const book = await connected({ dataDir });
  await assert.rejects(book.configure('core', { url: other }), (error) => error.code === 'UNKNOWN_REF');
  assert.equal(book.sources().sources[0].url, dev);
  await assert.rejects(book.record(by, { kind: 'publish', commit: commits.other }), (error) => error.code === 'NOT_ON_REPOSITORY');
  const reopened = codeVersions({ dataDir, allowLocal: true });
  assert.equal((await reopened.resolveRun({})).commit, commits.three);
  await reopened.configure('core', { url: other, ref: 'main' });
  assert.equal((await reopened.resolveRun({})).commit, commits.other);
});

test('a source is configured in place, and every change leaves a trace', async () => {
  const book = await connected();
  const changed = await book.configure('core', { ref: 'side', note: 'Dev repository', clean_over_gb: 2, stale_days: 14 }, { window: 'operator' });
  assert.deepEqual(changed.changed, ['branch codex/colab-runtime -> side', 'note "Dev repository"', 'old after 14 days', 'delete only over 2 GB']);
  assert.deepEqual({ ref: changed.ref, gb: changed.clean_over_gb, days: changed.stale_days }, { ref: 'side', gb: 2, days: 14 });
  assert.deepEqual((await book.configure('core', { ref: 'side', stale_days: 14 })).changed, []);
  await assert.rejects(book.configure('core', { ref: 'no-such' }), (error) => error.code === 'UNKNOWN_REF');
  assert.equal(book.sources().sources[0].ref, 'side');
  await assert.rejects(book.configure('core', { url: 'https://user:pw@github.com/a/b.git' }), (error) => error.code === 'INVALID_ARGUMENT');
  const trail = book.list({ kind: 'source' });
  assert.deepEqual(trail.records.map((row) => row.by), ['operator', 'worker-a']);
  assert.match(trail.records[1].note, /^connected /);
  assert.match(trail.records[0].note, /^branch codex\/colab-runtime -> side/);
  // A scheduling session changes the source through the tool; the trace names it.
  const viaTool = await book.call(by, { action: 'configure', source: 'core', required: true, scopes: ['proj_a'] });
  assert.deepEqual(viaTool.changed, ['required', 'projects proj_a']);
  assert.equal(book.list({ kind: 'source', limit: 1 }).records[0].by, 'worker-a');
  const { sources: [summary] } = await book.summary();
  assert.equal(summary.records, 0);
  assert.equal(summary.changes.length, 3);
  assert.deepEqual((await book.call(by, { action: 'remove_source', source: 'core' })), { removed: 'core' });
  assert.equal(book.list({ kind: 'source', limit: 1 }).records[0].by, 'worker-a');
  assert.equal(summary.clean_over_gb, 2);
});

test('resolve gives the commit to run, fetched now, and which cached checkouts to keep', async () => {
  const book = await connected();
  const head = await book.call(by, { action: 'resolve', scope: 'proj_a' });
  assert.deepEqual({ commit: head.commit, by: head.chosen_by, ref: head.ref, in_use: head.in_use, gb: head.clean_over_gb }, { commit: commits.three, by: 'branch', ref: 'codex/colab-runtime', in_use: [commits.three.slice(0, 12)], gb: 1 });
  assert.match(head.then, /delete only what is 1 GB or more/);
  await book.call(by, { kind: 'pin', scope: 'proj_a', commit: commits.one });
  await book.call(by, { kind: 'pin', scope: 'proj_b', commit: commits.two });
  const pinned = await book.call(by, { action: 'resolve', scope: 'proj_a' });
  assert.deepEqual({ commit: pinned.commit, by: pinned.chosen_by, behind: pinned.behind_head, cache: pinned.cache }, { commit: commits.one, by: 'pin', behind: 2, cache: `core/${commits.one.slice(0, 12)}` });
  assert.deepEqual(pinned.in_use.sort(), [commits.one, commits.two].map((commit) => commit.slice(0, 12)).sort());
  const branch = await book.call(by, { action: 'resolve', scope: 'proj_a', ref: 'side' });
  assert.equal(branch.commit, commits.side);
  const asked = await book.call(by, { action: 'resolve', commit: commits.two.slice(0, 9) });
  assert.equal(asked.chosen_by, 'commit');
  await assert.rejects(book.call(by, { action: 'resolve', commit: commits.other }), (error) => error.code === 'NOT_ON_REPOSITORY');
  await assert.rejects(book.call(by, { action: 'resolve', ref: 'no-such' }), (error) => error.code === 'UNKNOWN_REF');
});

test('cleanup reports what gathered and deletes nothing; removals are recorded with their size', async () => {
  sh(dev, 'branch', 'merged-feature', commits.one);
  let clock = Date.now();
  const book = await connected({ now: () => new Date(clock) });
  await book.call(by, { kind: 'pin', scope: 'old_paper', commit: commits.one });
  const fresh = await book.call(by, { action: 'cleanup' });
  assert.deepEqual({ merged: fresh.merged_total, idle: fresh.idle_total, unused: fresh.unused_pins.length, gb: fresh.clean_over_gb }, { merged: 1, idle: 0, unused: 0, gb: 1 });
  assert.match(fresh.rule, /never deleted/);
  clock += 40 * 24 * 60 * 60 * 1000;
  const later = await book.call(by, { action: 'cleanup' });
  assert.deepEqual(later.idle.map((branch) => branch.name), ['side']);
  assert.deepEqual(later.unused_pins.map((pin) => pin.scope), ['old_paper']);
  assert.notEqual(sh(dev, 'branch', '--list', 'merged-feature'), '');

  const big = await book.call(by, { kind: 'remove', scope: 'old_paper', commit: commits.one.slice(0, 10), target: 'colab:rt-a100', size_gb: 42.5, note: '/content/work/w1 after results were on Drive and checked' });
  assert.equal(big.below_size, undefined);
  const small = await book.call(by, { kind: 'remove', target: 'thunder:x1', size_gb: 0.2, note: '/content/envs/code/core/abc' });
  assert.match(small.below_size, /under 1 GB/);
  await assert.rejects(book.call(by, { kind: 'remove', target: 'x', note: 'y' }), (error) => error.code === 'INVALID_ARGUMENT' && /size_gb/.test(error.message));
  await assert.rejects(book.call(by, { kind: 'remove', size_gb: 3 }), (error) => error.code === 'INVALID_ARGUMENT' && /target/.test(error.message));
  const report = await book.call(by, { action: 'cleanup' });
  assert.deepEqual({ removals: report.removals, gb: report.removed_gb }, { removals: 2, gb: 42.7 });
  assert.deepEqual(book.list({ kind: 'remove' }).records.map((row) => row.size_gb), [0.2, 42.5]);
  sh(dev, 'branch', '-D', 'merged-feature');
});

test('a fetch the token cannot make is made again with this machine\'s own git login', async () => {
  const tried = [];
  // A git that refuses every network call carrying the token, like GitHub for a token that
  // cannot see the repository; everything else is the real git.
  const gitRun = (args, options = {}) => new Promise((done) => {
    const withToken = options.env?.GIT_CONFIG_COUNT !== undefined;
    if (['clone', 'fetch'].includes(args[0])) {
      tried.push(`${args[0]}:${withToken ? 'token' : 'own'}`);
    }
    if (withToken && ['clone', 'fetch'].includes(args[0])) {
      done({ code: 128, stdout: '', stderr: 'remote: Repository not found.' });
      return;
    }
    execFile('git', args, { cwd: options.cwd, env: { ...process.env, ...(options.env ?? {}) } }, (error, stdout, stderr) => done({ code: error ? 1 : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
  const book = codeVersions({ dataDir: mkdtempSync(join(root, 'data-')), allowLocal: true, git: gitRun, gitEnv: () => ({ GIT_CONFIG_COUNT: '0' }) });
  const added = await book.call(by, { action: 'add_source', name: 'core', url: dev, ref: 'codex/colab-runtime' });
  assert.equal(added.head, commits.three.slice(0, 12));
  assert.deepEqual(tried.slice(0, 2), ['clone:token', 'clone:own']);
});

test('health tells which sources fail to fetch and which required source was bypassed', async () => {
  let down = false;
  const gitRun = (args, options = {}) => new Promise((done) => {
    if (down && ['clone', 'fetch'].includes(args[0])) {
      done({ code: 128, stdout: '', stderr: 'fatal: unable to access' });
      return;
    }
    execFile('git', args, { cwd: options.cwd }, (error, stdout, stderr) => done({ code: error ? 1 : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
  let clock = Date.now();
  const book = codeVersions({ dataDir: mkdtempSync(join(root, 'data-')), allowLocal: true, git: gitRun, now: () => new Date(clock) });
  await book.call(by, { action: 'add_source', name: 'core', url: dev });
  await book.call(by, { action: 'add_source', name: 'tools', url: other });
  await book.configure('core', { required: true, scopes: ['proj_a'] });
  assert.deepEqual(book.health(), { failing: [], refused: [] });
  await assert.rejects(book.call(by, { source: 'tools', action: 'resolve', scope: 'proj_a' }), (error) => error.code === 'SOURCE_NOT_ALLOWED');
  assert.deepEqual(book.health().refused.map((entry) => [entry.scope, entry.used, entry.required]), [['proj_a', 'tools', 'core']]);
  down = true;
  clock += 2 * 60 * 1000;
  await assert.rejects(book.call(by, { action: 'resolve', scope: 'proj_a' }), (error) => error.code === 'SOURCE_UNREACHABLE');
  assert.deepEqual(book.health().failing.map((entry) => entry.source), ['core']);
  down = false;
  clock += 2 * 60 * 1000;
  await book.call(by, { action: 'resolve', scope: 'proj_a' });
  assert.deepEqual(book.health().failing, []);
  // A refusal counts for an hour, then is history.
  clock += 61 * 60 * 1000;
  assert.deepEqual(book.health().refused, []);
});

test('a source required for every project binds without a project named; a removed name stays with its repository', async () => {
  const book = await connected();
  await book.call(by, { action: 'add_source', name: 'tools', url: other });
  await book.configure('core', { required: true, scopes: [] });
  await assert.rejects(book.call(by, { source: 'tools', action: 'resolve' }), (error) => error.code === 'SOURCE_NOT_ALLOWED' && /every project/.test(error.message));
  await book.configure('core', { required: false });
  assert.equal((await book.call(by, { source: 'tools', action: 'resolve' })).source, 'tools');
  await book.removeSource('tools');
  await assert.rejects(book.call(by, { action: 'add_source', name: 'tools', url: dev.replace('dev', 'elsewhere') }), (error) => error.code === 'SOURCE_EXISTS' || error.code === 'INVALID_ARGUMENT');
  assert.equal((await book.call(by, { action: 'add_source', name: 'tools', url: other })).added, 'tools');
  await assert.rejects(book.call(by, { source: 'core', kind: 'remove', target: 't', size_gb: 2, note: 'n', run_id: 'bad id!' }), (error) => error.code === 'INVALID_ARGUMENT');
});

test('a recorded commit stays readable after its branch is deleted upstream', async () => {
  const fork = join(root, 'fork');
  execFileSync('git', ['clone', '-q', dev, fork]);
  sh(fork, 'checkout', '-q', '-b', 'short-lived');
  const lost = commit(fork, 'gone.txt', 'Short-lived work');
  sh(fork, 'push', '-q', 'origin', 'short-lived');
  const book = await connected();
  await book.call(by, { kind: 'run', scope: 'p', run_id: 'r1', commit: lost });
  sh(dev, 'branch', '-D', 'short-lived');
  rmSync(fork, { recursive: true, force: true });
  // A fresh fetch drops the branch from the mirror; the recorded commit stays.
  const report = await book.call(by, { action: 'cleanup' });
  const seen = await book.get({ commit: lost.slice(0, 10) });
  assert.equal(seen.commit, lost);
  assert.equal(seen.subject, 'Short-lived work');
  assert.deepEqual(seen.refs, []);
  assert.equal(report.commits_kept, 1);
  await book.configure('core', { ref: 'side' });
  assert.equal((await book.get({ commit: lost })).subject, 'Short-lived work');
});
