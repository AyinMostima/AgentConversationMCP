// Clearing old instances of Cockpit Tools away: only replaced ones, never through a link, the
// session records kept when asked, the register consistent for a Cockpit that runs beside.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { instanceCleaner, removeTree, replacedInstances } from '../../src/mcp/instance-clean.mjs';

const base = mkdtempSync(join(tmpdir(), 'acm-old-'));
after(() => rmSync(base, { recursive: true, force: true }));
const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));
const skip = DatabaseSync === undefined ? 'needs SQLite' : false;

let count = 0;
let data;
let shared;
let accounts;
let busy;
let handed;
const home = (pool) => join(data, 'instances', 'codex', pool);
const record = (pool, name, text) => {
  const folder = join(home(pool), 'sessions', '2026', '12', '20');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `rollout-${name}.jsonl`), text);
};
const cleaner = (more = {}) => instanceCleaner({ patienceMs: 600, dataDir: () => data, accounts: () => accounts, running: async () => busy, inherit: async (entry) => { handed.push(entry.pool); }, backups: join(data, 'backups'), ...more });
const register = () => {
  const database = new DatabaseSync(join(data, 'instance_registry.sqlite'));
  try {
    return { state: JSON.parse(database.prepare('SELECT state FROM instance_registry').get().state), pools: database.prepare('SELECT instance_id FROM instance_profiles ORDER BY position').all().map((row) => row.instance_id) };
  } finally {
    database.close();
  }
};

beforeEach(() => {
  if (skip) return;
  data = join(base, `cockpit-${++count}`);
  shared = join(base, `shared-${count}`);
  mkdirSync(join(shared, 'skills'), { recursive: true });
  writeFileSync(join(shared, 'skills', 'mine.md'), 'shared by all');
  busy = new Set();
  handed = [];
  for (const pool of ['old-a', 'new-a', 'old-b', 'only-c']) {
    mkdirSync(join(home(pool), 'plugins', 'deep'), { recursive: true });
    writeFileSync(join(home(pool), 'plugins', 'deep', 'x.txt'), 'x'.repeat(1000));
    symlinkSync(join(shared, 'skills'), join(home(pool), 'skills'), 'junction');
    record(pool, `${pool}-1`, `${pool}\n`);
  }
  const database = new DatabaseSync(join(data, 'instance_registry.sqlite'));
  database.exec(`CREATE TABLE instance_registry (registry TEXT PRIMARY KEY, active INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE TABLE instance_profiles (registry TEXT NOT NULL, position INTEGER NOT NULL, instance_id TEXT NOT NULL, user_data_dir TEXT NOT NULL, account_id TEXT, profile TEXT NOT NULL, PRIMARY KEY(registry, position));
    PRAGMA user_version=1;`);
  database.prepare('INSERT INTO instance_registry VALUES (?, 1, ?)').run('codex_instances.json', JSON.stringify({ active: true, revision: 7, defaults: { lastPid: 5 } }));
  ['old-a', 'new-a', 'old-b', 'only-c'].forEach((pool, position) => database.prepare('INSERT INTO instance_profiles VALUES (?, ?, ?, ?, ?, ?)').run('codex_instances.json', position, pool, home(pool), 'x', '{}'));
  database.close();
  const entry = (pool, key, more = {}) => ({ app: 'codex', pool, home: home(pool), key, account: `${key}...@example.com`, ...more });
  accounts = [entry('old-a', 'a', { signed_out: true }), entry('new-a', 'a'), entry('old-b', 'a', { sign_in_until: '2026-12-27T00:00:00.000Z' }), entry('only-c', 'c', { signed_out: true })];
});

describe('old instances', { concurrency: false, skip }, () => {
  it('names only those whose account has another folder with the current sign-in', async () => {
    assert.deepEqual(replacedInstances(accounts).map((one) => [one.pool, one.into.pool]), [['old-a', 'new-a'], ['old-b', 'new-a']]);
    const list = await cleaner().list();
    assert.deepEqual(list.map((one) => [one.pool, one.sessions, one.into, one.in_use]), [['old-a', 1, 'new-a', false], ['old-b', 1, 'new-a', false]]);
    assert.ok(list[0].bytes >= 1000 && list[0].bytes < 2000, 'what the links point to is not counted');
    assert.deepEqual(replacedInstances(accounts.map((one) => (one.pool === 'new-a' ? { ...one, no_tools: true } : one))), []);
  });

  it('deletes the files, keeps the session records and what links point to, and tells Cockpit', async () => {
    record('new-a', 'both', 'longer, for it went on here\n');
    record('old-a', 'both', 'short\n');
    writeFileSync(join(home('old-a'), 'session_index.jsonl'), '{"id":"1"}\n');
    const digest = createHash('md5').update(`${process.platform === 'win32' ? '\\\\?\\' : ''}${realpathSync.native(home('old-a'))}`.replaceAll('/', '\\').toLowerCase()).digest('hex');
    mkdirSync(join(data, 'instances', 'codex-app-data', digest), { recursive: true });
    mkdirSync(join(data, 'instances', 'codex-app-data', 'another'), { recursive: true });
    const one = cleaner();
    const { done } = await one.clean(['old-a'], { keepSessions: true });
    await one.settled();
    assert.deepEqual(done, [{ pool: 'old-a', ok: true, sessions: 1, into: 'new-a' }]);
    assert.deepEqual(readdirSync(join(data, 'instances', 'codex')).sort(), ['new-a', 'old-b', 'only-c']);
    assert.deepEqual(readdirSync(join(data, 'instances', 'codex-app-data')), ['another']);
    const day = join(home('new-a'), 'sessions', '2026', '12', '20');
    assert.deepEqual(readdirSync(day).sort(), ['rollout-both.jsonl', 'rollout-new-a-1.jsonl', 'rollout-old-a-1.jsonl']);
    assert.match(readFileSync(join(day, 'rollout-both.jsonl'), 'utf8'), /longer/);
    assert.equal(readFileSync(join(home('new-a'), 'session_index.jsonl'), 'utf8'), '{"id":"1"}\n');
    assert.equal(readFileSync(join(shared, 'skills', 'mine.md'), 'utf8'), 'shared by all');
    assert.deepEqual(handed, ['old-a']);
    // Its place in the register is gone and the revision is newer: a Cockpit with the old list cannot save over it.
    assert.deepEqual(register(), { state: { active: true, revision: 8, defaults: { lastPid: 5 } }, pools: ['new-a', 'old-b', 'only-c'] });
    assert.equal(readdirSync(join(data, 'backups')).length, 1);
  });

  it('deletes the session records too when that was said', async () => {
    const one = cleaner();
    await one.clean(['old-b'], { keepSessions: false });
    await one.settled();
    assert.equal(existsSync(home('old-b')), false);
    assert.deepEqual(readdirSync(join(home('new-a'), 'sessions', '2026', '12', '20')), ['rollout-new-a-1.jsonl']);
  });

  it('refuses the only folder of an account, one in use, one elsewhere, and a register it does not know', async () => {
    busy.add('old-a');
    accounts.push({ app: 'codex', pool: 'far', home: join(shared, 'far'), key: 'a', signed_out: true });
    mkdirSync(join(shared, 'far'));
    const refused = await cleaner().clean(['only-c', 'new-a', 'old-a', 'far', 'default'], { keepSessions: true });
    assert.deepEqual(refused.done.map((one) => one.code), ['NOT_REPLACED', 'NOT_REPLACED', 'IN_USE', 'NOT_REPLACED', 'NOT_REPLACED']);
    const database = new DatabaseSync(join(data, 'instance_registry.sqlite'));
    database.exec('PRAGMA user_version=2');
    database.close();
    assert.equal((await cleaner().clean(['old-b'], { keepSessions: false })).done[0].code, 'REGISTER_UNKNOWN');
    assert.ok(existsSync(join(home('old-b'), 'plugins', 'deep', 'x.txt')), 'put back as it was');
    assert.equal(existsSync(join(shared, 'far')), true);
  });

  it('leaves a folder alone whose files are open', { skip: process.platform !== 'win32' }, async () => {
    const open = new DatabaseSync(join(home('old-a'), 'state.sqlite'));
    open.exec('CREATE TABLE x (y)');
    const { done } = await cleaner().clean(['old-a'], { keepSessions: true });
    assert.equal(done[0].code, 'IN_USE');
    open.close();
    assert.deepEqual(register().pools.length, 4);
    assert.ok(existsSync(join(home('old-a'), 'sessions')));
    // Open for a moment only: waited for.
    const brief = new DatabaseSync(join(home('old-a'), 'state.sqlite'));
    brief.exec('SELECT * FROM x');
    setTimeout(() => brief.close(), 700);
    const one = cleaner({ patienceMs: 5000 });
    assert.equal((await one.clean(['old-a'], { keepSessions: true })).done[0].ok, true);
    await one.settled();
    assert.equal(existsSync(home('old-a')), false);
  });

  it('after a stop in the middle puts back what was not finished and deletes what was', async () => {
    const codex = join(data, 'instances', 'codex');
    mkdirSync(join(codex, '.agora-aside-half', 'sessions'), { recursive: true });
    mkdirSync(join(codex, '.agora-removing-gone-1', 'plugins'), { recursive: true });
    const one = cleaner();
    await one.resume();
    await one.settled();
    assert.deepEqual(readdirSync(codex).sort(), ['half', 'new-a', 'old-a', 'old-b', 'only-c']);
  });

  it('never enters a link, deep down or at the top', async () => {
    const tree = join(base, 'tree');
    mkdirSync(join(tree, 'a', 'b'), { recursive: true });
    symlinkSync(shared, join(tree, 'a', 'b', 'link'), 'junction');
    symlinkSync(join(shared, 'nowhere'), join(tree, 'broken'), 'junction');
    await removeTree(tree);
    assert.equal(existsSync(tree), false);
    assert.ok(existsSync(join(shared, 'skills', 'mine.md')));
  });
});
