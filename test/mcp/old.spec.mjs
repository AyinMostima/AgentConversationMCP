// Old conversations of the AI programs, caches and folders that are over: which are told apart,
// what never goes, and who may order it. All of it in a home folder of the test's own.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { asker, belongs, clearOne, look, marked } from '../../src/mcp/old-look.mjs';
import { startOld } from '../../src/mcp/old.mjs';
import { startPace } from '../../src/mcp/pace.mjs';
import { policyOf } from '../../src/mcp/place-policy.mjs';

const base = realpathSync.native(mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-old-')));
const DAY = 86_400_000;
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let home; let count = 0;
const put = (path, text = 'x', days = 0) => { const at = join(home, path); mkdirSync(join(at, '..'), { recursive: true }); writeFileSync(at, text); const when = new Date(Date.now() - days * DAY); utimesSync(at, when, when); return at; };
const database = (path, sql, rows) => { const at = join(home, path); mkdirSync(join(at, '..'), { recursive: true }); const db = new DatabaseSync(at); db.exec(sql); for (const [query, ...values] of rows) db.prepare(query).run(...values); db.close(); };
const at = (name) => join(home, name);
const P = '.claude/projects/F--work';

/** A home as the four programs leave it: for each a task and a conversation of one's own, old and new. */
function fill() {
  // Claude: a conversation of today with an old and a new sub-agent, an old conversation, a run without a window.
  put(`${P}/${id(1)}.jsonl`, '{"type":"user","entrypoint":"claude-desktop","cwd":"F:\\\\work"}\n');
  put(`${P}/${id(1)}/subagents/agent-old.jsonl`, 'o'.repeat(5000), 40); put(`${P}/${id(1)}/subagents/agent-old.meta.json`, '{}', 40);
  put(`${P}/${id(1)}/subagents/agent-new.jsonl`, 'n', 2);
  put(`${P}/${id(2)}.jsonl`, '{"type":"user","entrypoint":"claude-desktop"}\n', 120); put(`${P}/${id(2)}/custom-title.json`, '{"customTitle":"My old talk"}', 120);
  put(`${P}/${id(3)}.jsonl`, '{"type":"user","entrypoint":"sdk-cli"}\n', 50);
  put(`${P}/memory/MEMORY.md`, 'remember', 400);
  // Codex: known by its index; one packed, known by its own first line; one nobody can place.
  const day = '.codex/sessions/2026/08/01';
  put(`${day}/rollout-2026-08-01T00-00-00-${id(11)}.jsonl`, 'task', 45);
  put(`${day}/rollout-2026-08-01T00-00-00-${id(12)}.jsonl`, 'own', 200);
  put(`${day}/rollout-2026-08-01T00-00-00-${id(13)}.jsonl.zst`, zstdCompressSync(Buffer.from('{"type":"session_meta","payload":{"originator":"codex_exec","source":{"subagent":{"thread_spawn":{}}}}}\n')), 45);
  put(`${day}/rollout-2026-08-01T00-00-00-${id(14)}.jsonl`, '{"payload":{"source":"something else"}}\n', 45);
  put(`${day}/rollout-2026-08-01T00-00-00-${id(15)}.jsonl`, 'pinned', 200);
  put('.codex/auth.json', 'secret', 400);
  database('.codex/state_5.sqlite', 'create table threads (id text, source text, updated_at integer, title text, cwd text, is_pinned integer)', [[11, 'exec', 0], [12, 'vscode', 0], [15, 'vscode', 1]].map(([n, source, pin]) => ['insert into threads values (?,?,?,?,?,?)', id(n), source, Math.round((Date.now() - 200 * DAY) / 1000), 'about plants', 'F:\\work', pin]));
  // Antigravity: from the command line, a worker below another, one's own; what it made stays.
  put(`.gemini/antigravity-cli/conversations/${id(21)}.db`, 'db', 60); put(`.gemini/antigravity-cli/brain/${id(21)}/.system_generated/logs/transcript.jsonl`, 'log', 60); put(`.gemini/antigravity-cli/brain/${id(21)}/report.md`, 'made', 60);
  put(`.gemini/antigravity/conversations/${id(22)}.db`, 'db', 60); put(`.gemini/antigravity/conversations/${id(23)}.db`, 'db', 200);
  database('.gemini/antigravity/conversation_summaries.db', 'create table conversation_summaries (conversation_id text, title text, preview text, last_modified_time text, nesting_depth integer, app_data_dir text)', [[22, 1], [23, 0]].map(([n, depth]) => ['insert into conversation_summaries values (?,?,?,?,?,?)', id(n), '', 'a talk', '2026-04-12 09:14:13.6534346+00:00', depth, 'antigravity']));
  const cli = (n, step, more = {}) => ['insert into conversation_summaries values (?,?,?,?,?,?,?,?)', id(n), 'antigravity-cli', 0, more.parent ?? '', step, more.at ?? '2026-04-12 09:14:13.65+00:00', '2026-04-12 09:20:13.65+00:00', more.pin ?? 0];
  // Written to a second time, typed by hand, without a word about it, pinned.
  for (const n of [24, 25, 26, 27]) put(`.gemini/antigravity-cli/conversations/${id(n)}.db`, 'db', 200);
  put('.gemini/antigravity-cli/history.jsonl', `{"display":"hello","timestamp":${Date.parse('2026-04-13T10:00:00Z')},"workspace":"C:\\\\x"}\n`, 200);
  database('.gemini/antigravity-cli/conversation_summaries.db', 'create table conversation_summaries (conversation_id text, app_data_dir text, nesting_depth integer, parent_conversation_id text, last_user_input_step_index integer, last_user_input_time text, last_modified_time text, pinned integer)', [cli(21, -1), cli(24, 12), cli(25, -1, { at: '2026-04-13 10:01:00+00:00' }), cli(27, -1, { pin: 1 })]);
  // Grok: headless, and a window that is open.
  put(`.grok/sessions/F%3A/${id(31)}/summary.json`, `{"session_kind":"headless","info":{"cwd":"F:\\\\work"}}`, 40); put(`.grok/sessions/F%3A/${id(31)}/chat_history.jsonl`, 'chat', 40);
  put(`.grok/sessions/F%3A/${id(32)}/summary.json`, '{"session_summary":"open talk"}', 200);
  put('.grok/active_sessions.json', JSON.stringify([{ session_id: id(32) }]));
  put('AppData/Local/pip/cache/a/b.whl', 'wheel', 3);
  put('.vscode/extensions/extensions.json', JSON.stringify([{ relativeLocation: 'maker.tool-2.0.0' }])); put('.vscode/extensions/maker.tool-2.0.0/x.js', 'now', 90); put('.vscode/extensions/maker.tool-1.0.0/x.js', 'then', 90);
}
const groups = (made) => { const all = {}; for (const item of made.items) (all[item.g] ??= []).push(item.id.slice(-4)); for (const list of Object.values(all)) list.sort(); return all; };

beforeEach(() => { home = join(base, `home${count += 1}`); mkdirSync(home); fill(); });
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

describe('old conversations: which there are', () => {
  it('tells tasks from the operator’s own conversations by the marks of each program', async () => {
    const made = await look({ home });
    const found = groups(made);
    assert.deepEqual(found['claude-tasks'], ['0003', '-new', '-old'].sort());
    assert.deepEqual(found['claude-talks'], ['0001', '0002']);
    assert.deepEqual(found['codex-tasks'], ['0011', '0013']);
    assert.deepEqual(found['codex-talks'], ['0012', '0015']);
    assert.deepEqual(found['agy-tasks'], ['0021', '0022', '0027']);
    assert.deepEqual(found['agy-talks'], ['0023', '0024', '0025'], 'one’s own in the command line: written to again, or typed by hand');
    assert.equal(made.unclear['agy-talks'].items, 1); assert.ok(made.items.find((each) => each.id === id(27)).pin);
    assert.deepEqual(found['grok-tasks'], ['0031']);
    assert.deepEqual(found['grok-talks'], ['0032']);
    assert.equal(found.caches.length, 1); assert.deepEqual(made.items.filter((each) => each.g === 'extensions').map((each) => each.path), [at('.vscode\\extensions\\maker.tool-1.0.0')]);
    assert.equal(made.unclear['codex-talks'].items, 1, 'what cannot be told is counted and not offered');
    assert.ok(made.items.find((each) => each.id === id(15)).pin); assert.ok(made.items.find((each) => each.id === id(32)).open);
    assert.equal(made.items.find((each) => each.id === id(2)).title, 'My old talk');
    assert.ok(!JSON.stringify(made).includes('auth.json') && !JSON.stringify(made).includes('MEMORY.md'));
  });
});

it('counts as the operator’s own in Antigravity’s command line what nobody can tell', async () => {
  writeFileSync(at('.gemini/antigravity-cli/history.jsonl'), 'not a list\n');
  assert.deepEqual(groups(await look({ home }))['agy-tasks'], ['0022']);
  rmSync(at('.gemini/antigravity-cli/history.jsonl'));
  assert.deepEqual(groups(await look({ home }))['agy-tasks'], ['0022']);
});

describe('old conversations: the removal of one', () => {
  const one = async (n) => { const made = await look({ home }); return made.items.find((each) => each.id === (typeof n === 'number' ? id(n) : n)); };
  const clear = (item, more = {}) => clearOne(item, { home, before: Date.now() - 30 * DAY, run: 'old_t', ...more });
  it('takes a conversation whole and leaves what it made', async () => {
    assert.equal(clear(await one(21)).state, 'removed');
    assert.ok(!existsSync(at(`.gemini/antigravity-cli/conversations/${id(21)}.db`))); assert.ok(!existsSync(at(`.gemini/antigravity-cli/brain/${id(21)}/.system_generated`)));
    assert.equal(readFileSync(at(`.gemini/antigravity-cli/brain/${id(21)}/report.md`), 'utf8'), 'made');
    assert.equal(clear(await one('agent-old')).state, 'removed');
    assert.deepEqual(readdirSync(at(`${P}/${id(1)}/subagents`)), ['agent-new.jsonl']);
    assert.ok(existsSync(at(`${P}/${id(1)}.jsonl`)) && existsSync(at(`${P}/memory/MEMORY.md`)));
  });
  it('leaves one that was used again, changed, is open in its program, or is gone', async () => {
    const used = await one(11); put(`.codex/sessions/2026/08/01/rollout-2026-08-01T00-00-00-${id(11)}.jsonl`, 'task and more');
    assert.deepEqual(clear(used), { state: 'stays', why: 'used again', bytes: 0 });
    const grown = await one(31); put(`.grok/sessions/F%3A/${id(31)}/more.json`, '{}', 39);
    assert.equal(clear(grown).why, 'changed since it was listed');
    assert.equal(clear(await one(3), { ask: () => 'open now' }).why, 'open now');
    const lost = await one(22); rmSync(at(`.gemini/antigravity/conversations/${id(22)}.db`));
    assert.equal(clear(lost).why, 'gone already');
  });
  it('leaves one whose file a program holds open, all of it', { skip: process.platform !== 'win32' }, async () => {
    const item = await one(21);
    const log = at(`.gemini/antigravity-cli/brain/${id(21)}/.system_generated/logs/transcript.jsonl`);
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${log}','Open','Read','Read'); 'held'; [Console]::In.ReadLine(); $f.Close()`], { stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise((done) => { holder.stdout.once('data', done); });
    try { assert.deepEqual(clear(item), { state: 'stays', why: 'in use', bytes: 0 }); } finally { holder.stdin.end('\n'); await new Promise((done) => { holder.once('close', done); }); }
    assert.ok(existsSync(log) && existsSync(at(`.gemini/antigravity-cli/conversations/${id(21)}.db`)), 'what was put aside is back');
  });
  it('takes of Claude’s conversation only what the program wrote down: its workers, pictures and documents stay', async () => {
    for (const name of ['tool-results/a.txt', 'tool-results/page.pdf', 'precompact.json', 'notes.md']) put(`${P}/${id(2)}/${name}`, name, 120);
    put(`${P}/${id(2)}/subagents/agent-kept.jsonl`, 'k', 120);
    const before = Date.now() - 90 * DAY;
    assert.equal(clear(await one(2), { before }).state, 'removed');
    assert.ok(!existsSync(at(`${P}/${id(2)}.jsonl`)));
    assert.deepEqual(readdirSync(at(`${P}/${id(2)}`), { recursive: true }).map((each) => each.replaceAll('\\', '/')).sort(), ['notes.md', 'subagents', 'subagents/agent-kept.jsonl', 'tool-results', 'tool-results/page.pdf']);
    assert.ok((await look({ home })).unclear['claude-talks'].items > 0, 'what is left is counted');
    // A worker of it was busy since then: the conversation is no old one.
    put(`${P}/${id(5)}.jsonl`, '{"entrypoint":"cli"}', 120); put(`${P}/${id(5)}/subagents/agent-busy.jsonl`, 'b', 3);
    const busy = await one(5); assert.ok(busy.last > before); assert.equal(clear(busy, { before }).why, 'used again');
    // With nothing else in it the folder goes as well.
    put(`${P}/${id(6)}.jsonl`, '{"entrypoint":"cli"}', 120); put(`${P}/${id(6)}/tool-results/b.txt`, 'b', 120);
    assert.equal(clear(await one(6), { before }).state, 'removed'); assert.ok(!existsSync(at(`${P}/${id(6)}`)) && existsSync(at(P)));
  });
  it('asks the programs about each right before it goes', async () => {
    const keptFile = put('marks.json', '[]');
    const now = await asker(home, { keptFile });
    const before = Date.now() - 30 * DAY;
    const row = (file, query, ...values) => { const db = new DatabaseSync(at(file)); db.prepare(query).run(...values); db.close(); };
    try {
      const [task, talk, grok, agy, below, claude, sub] = await Promise.all([11, 12, 31, 21, 22, 3, 'agent-old'].map(one));
      for (const item of [task, talk, grok, agy, below, claude, sub]) assert.equal(now.why(item, before), undefined, item.path);
      row('.codex/state_5.sqlite', 'update threads set is_pinned = 1 where id = ?', id(12)); assert.equal(now.why(talk, before), 'pinned');
      assert.equal(now.why({ ...task, of: id(12) }, before), 'pinned', 'the work of a pinned conversation');
      row('.codex/state_5.sqlite', 'update threads set updated_at = ? where id = ?', Math.round(Date.now() / 1000), id(11)); assert.equal(now.why(task, before), 'used again');
      row('.gemini/antigravity-cli/conversation_summaries.db', 'update conversation_summaries set pinned = 1 where conversation_id = ?', id(21)); assert.equal(now.why(agy, before), 'pinned');
      row('.gemini/antigravity/conversation_summaries.db', 'update conversation_summaries set last_modified_time = ? where conversation_id = ?', new Date().toISOString(), id(22)); assert.equal(now.why(below, before), 'used again');
      put('.grok/active_sessions.json', JSON.stringify([{ session_id: id(31) }])); assert.equal(now.why(grok, before), 'open now');
      put('.claude/sessions/1.json', JSON.stringify({ sessionId: id(1) })); assert.equal(now.why(sub, before), 'open now', 'a worker of the conversation that is open');
      // Its conversation was used within the day, in a program that does not say what it has open.
      row('.codex/state_5.sqlite', 'update threads set updated_at = ? where id = ?', Math.round(Date.now() / 1000), id(15)); row('.codex/state_5.sqlite', 'update threads set is_pinned = 0');
      const packed = await one(13); assert.equal(now.why(packed, before), undefined); assert.equal(now.why({ ...packed, of: id(15) }, before), 'its conversation is in use');
      // It was in the list of its program, and is not any more: whether it is pinned is not known.
      row('.codex/state_5.sqlite', 'delete from threads where id = ?', id(12)); assert.match(now.why(talk, before), /cannot be read/);
      put('marks.json', JSON.stringify([claude.path])); assert.equal(now.why(claude, before), 'to be kept');
      put('marks.json', '{half', -1); assert.match(now.why(claude, before), /cannot be read/);
    } finally { now.close(); }
    const torn = await asker(home); const item = await one(13);
    rmSync(at('.codex/state_5.sqlite')); put('.codex/state_5.sqlite', 'no database at all');
    try { assert.match(torn.why(item, before), /cannot be read/); } finally { torn.close(); }
  });
  it('removes nothing a changed list names elsewhere, and goes through no link', async () => {
    const victim = put('papers/final.csv', 'result', 400);
    for (const g of ['claude-tasks', 'codex-tasks', 'agy-tasks', 'grok-tasks', 'caches', 'extensions', 'folders']) {
      for (const path of [victim, at('.codex/auth.json'), at(`${P}/memory`), at('.claude'), at(`.codex/sessions/2026/08/01/../../../../auth.json`)]) assert.equal(belongs(g, path, home), false, `${g} ${path}`);
      assert.equal(clear({ g, id: 'x', path: victim, paths: [victim], files: 1, seen: 0, bytes: 6 }).state, 'stays');
    }
    // The folder of the sessions is a link to somewhere else.
    const away = join(base, `away${count}`); mkdirSync(join(away, id(41)), { recursive: true }); writeFileSync(join(away, id(41), 'summary.json'), '{"session_kind":"headless"}'); utimesSync(join(away, id(41), 'summary.json'), 1e9, 1e9);
    symlinkSync(away, at('.grok/sessions/linked'), 'junction');
    const path = at(`.grok/sessions/linked/${id(41)}`);
    assert.equal(clear({ g: 'grok-tasks', id: id(41), path, paths: [path], files: 1, seen: 1e12, bytes: 1 }).why, 'a link leads elsewhere');
    assert.ok(existsSync(join(away, id(41), 'summary.json')) && existsSync(victim));
  });
  it('puts a half-moved conversation back together before it looks at it again', async () => {
    const item = await one(21);
    renameSync(item.paths[0], `${item.paths[0]}.acm-clean-old_t`);
    put(`.gemini/antigravity-cli/brain/${id(21)}/.system_generated/logs/transcript.jsonl`, 'used since then');
    assert.equal(clear(item, { resume: true }).why, 'used again');
    assert.ok(item.paths.every((path) => existsSync(path)), 'nothing of it is gone');
    // The order is a day old: what was begun is put back, and nothing is begun.
    const late = await one(2); renameSync(late.paths[0], `${late.paths[0]}.acm-clean-old_t`);
    assert.equal(clear(late, { resume: true, over: true }).why, 'the order is a day old'); assert.ok(late.paths.every((path) => existsSync(path)));
    // Its program wrote it anew meanwhile: the earlier part is not thrown away.
    const [path] = late.paths; renameSync(path, `${path}.acm-clean-old_t`); writeFileSync(path, 'anew');
    assert.match(clear(late, { resume: true }).why, /written anew/); assert.ok(existsSync(`${path}.acm-clean-old_t`) && readFileSync(path, 'utf8') === 'anew');
  });
  it('finishes what was put aside when it was broken off', async () => {
    const item = await one(21);
    const proven = marked(item.paths);
    renameSync(item.paths[0], `${item.paths[0]}.acm-clean-old_t`);
    renameSync(item.paths[1], `${item.paths[1]}.acm-clean-old_t`);
    assert.equal(clear(item, { resume: true, over: true, proven }).state, 'removed');
    assert.ok(!existsSync(item.paths[0]) && !existsSync(`${item.paths[0]}.acm-clean-old_t`));
    // Put aside whole, and marked to stay before the rest was done, or found to stay by the order: it is back.
    for (const more of [{ ask: () => 'to be kept' }, { stays: 'named by f:/paper/a.py' }]) {
      const other = await one(22); const seen = marked(other.paths);
      renameSync(other.paths[0], `${other.paths[0]}.acm-clean-old_t`);
      assert.match(clear({ ...other, ...more }, { resume: true, proven: seen, ...more }).why, /^(to be kept|named by)/); assert.ok(existsSync(other.paths[0]));
    }
  });
  it('never writes over what took the name meanwhile', async () => {
    // Its name was taken again while it lay aside: nothing is written over, and the order is kept for the earlier part.
    const taken = await one(21); const away = (path) => `${path}.acm-clean-old_t`; const fresh = taken.paths[0];
    const said_ = clear(taken, { prove: () => { writeFileSync(fresh, 'new'); throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } });
    assert.match(said_.why, /not all of it could be put back/); assert.deepEqual([said_.left, readFileSync(fresh, 'utf8'), readFileSync(away(fresh), 'utf8'), existsSync(taken.paths[1])], [true, 'new', 'db', true]);
  });
  it('takes only the very files that were listed', async () => {
    // Another one under the same name, as large and older than the newest beside it.
    const item = await one(31); const file = join(item.paths[0], 'chat_history.jsonl'); const was = statSync(file);
    rmSync(file); writeFileSync(file, 'CHAT'); utimesSync(file, was.atime, was.mtime);
    assert.equal(clear(item).why, 'changed since it was listed'); assert.equal(readFileSync(file, 'utf8'), 'CHAT');
  });
  it('deletes after a break only what had been looked at where it was put aside', async () => {
    // Broken off right after the last of it was put aside: nobody had looked whether something came in.
    const item = await one(21);
    const away = (path) => `${path}.acm-clean-old_t`;
    for (const path of item.paths) renameSync(path, away(path));
    writeFileSync(join(away(item.paths[1]), 'logs', 'new.jsonl'), 'came in');
    assert.match(clear(item, { resume: true }).why, /^used again$/); assert.ok(item.paths.every((path) => existsSync(path)));
    assert.equal(readFileSync(join(item.paths[1], 'logs', 'new.jsonl'), 'utf8'), 'came in');
    // It had been looked at, and something came in since.
    const other = await one(22);
    const proven = marked(other.paths);
    renameSync(other.paths[0], away(other.paths[0])); writeFileSync(away(other.paths[0]), 'longer than it was');
    assert.equal(clear(other, { resume: true, proven }).why, 'used again'); assert.ok(existsSync(other.paths[0]));
    // A large one of it is gone, and a small old one came in: together they are less than before, and it is another file all the same.
    const mixed = await one(21); const before_ = marked(mixed.paths);
    for (const path of mixed.paths) renameSync(path, away(path));
    rmSync(away(mixed.paths[0])); const late = join(away(mixed.paths[1]), 'z.txt'); writeFileSync(late, ''); utimesSync(late, 1e9, 1e9);
    assert.match(clear(mixed, { resume: true, proven: before_ }).why, /^used again/); assert.ok(existsSync(join(mixed.paths[1], 'z.txt')));
    // That it was looked at is written down before the first of it is deleted.
    const third = await one(11); let said;
    // What cannot be written down is not deleted: it is back.
    assert.match(clear(third, { prove: () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } }).why, /written down: ENOSPC/); assert.ok(existsSync(third.paths[0]));
    const had = marked(third.paths);
    clear(third, { prove: (sum) => { said = { ...sum, there: existsSync(away(third.paths[0])) }; } });
    assert.deepEqual(said, { ...had, there: true });
  });
});

describe('old conversations: who orders it', () => {
  const made = {};
  const start = async (stored = {}, more = {}) => {
    const data = join(base, `data${count}`);
    const policy = policyOf({ old: stored });
    const asks = [];
    const places = { readPolicy: async () => policy, readPlaces: async () => [], policy: () => policy, places: () => [], namesUnder: async () => ({ names: [] }), askOperator: async (target) => asks.push(target), ...more };
    const old = startOld({ dataDir: data, places, home, ...(more.startWith ?? {}) });
    await old.look();
    return Object.assign(made, { old, data, asks, policy, places });
  };
  const group = (name) => made.old.view().groups.find((each) => each.group === name);
  const fails = (promise, code) => assert.rejects(promise, (error) => { assert.equal(error.code, code, error.message); return true; });
  const gone = (n) => !existsSync(at(`.codex/sessions/2026/08/01/rollout-2026-08-01T00-00-00-${id(n)}.jsonl`));

  it('does what the operator orders for a group, and writes down what went and what stayed', async () => {
    const { old } = await start();
    assert.deepEqual([group('codex-tasks').old.items, group('codex-tasks').all.items, group('codex-tasks').by], [2, 2, 'operator']);
    assert.deepEqual([30, 60].map((days) => group('codex-tasks').ages[days][0]), [2, 0], 'what another number of days would give');
    await fails(old.clear({ groups: ['codex-tasks'], seen: '2026-01-01T00:00:00.000Z' }, 'operator'), 'CHANGED');
    const begun = await old.clear({ groups: ['codex-tasks', 'grok-tasks'], seen: old.view().at }, 'operator');
    assert.equal(begun.state, 'under way');
    await fails(old.clear({ groups: ['agy-tasks'] }, 'operator'), 'UNDER_WAY');
    await old.settled();
    assert.ok(gone(11) && !gone(12) && !gone(14) && !existsSync(at(`.grok/sessions/F%3A/${id(31)}`)) && existsSync(at('.codex/auth.json')));
    const [run] = old.view().runs;
    assert.deepEqual([run.by, run.removed, run.stays], ['operator', 3, {}]);
    const table = old.table(run.run);
    assert.ok(table.includes(id(11)) && table.includes(id(31)) && table.includes('removed'));
    assert.equal(group('codex-tasks').old.items, 0);
    assert.deepEqual(readdirSync(join(made.data, 'places', 'old')).filter((name) => /order|jsonl/.test(name)), [], 'nothing of its own is left behind');
  });
  it('puts before the operator what a session wants gone, until the operator lets sessions decide', async () => {
    const { old } = await start();
    const asked = await old.clear({ groups: ['codex-tasks'], why: 'the disk is full' }, { window: 'helper' });
    assert.equal(asked.state, 'asking'); await old.settled();
    assert.ok(!gone(11)); assert.deepEqual([group('codex-tasks').asked.by, group('codex-tasks').asked.why, group('codex-tasks').asked.items], ['helper', 'the disk is full', 2]);
    old.refuse(['codex-tasks']); assert.equal(group('codex-tasks').asked, null);
    const may = (await start({ 'codex-tasks': { by: 'ai' }, 'codex-talks': { by: 'ai' } })).old;
    await may.clear({ groups: ['codex-tasks'] }, { window: 'helper' }); await may.settled();
    assert.ok(gone(11)); assert.equal(may.view().runs[0].by, 'helper');
    await fails(may.clear({ groups: ['codex-talks'] }, { window: 'helper' }), 'INVALID_ARGUMENT');
    await may.clear({ ids: [id(12)] }, { window: 'helper' }); await may.settled();
    assert.ok(gone(12) && !gone(15), 'one that was named goes, a pinned one does not');
    // Not for the operator either, by number: it is unpinned in Codex first.
    await may.clear({ ids: [id(15)] }, 'operator'); await may.settled();
    assert.ok(!gone(15)); assert.deepEqual(may.view().runs[0].stays, { pinned: 1 });
    assert.equal(new Set(may.view().runs.map((each) => each.run)).size, may.view().runs.length, 'orders of one second have a name each');
  });
  it('leaves what is set to stay, and what finished work names; and waits while that is not known', async () => {
    const file = `c:/x/.codex/sessions/2026/08/01/rollout-2026-08-01t00-00-00-${id(11)}.jsonl`;
    const { old } = await start({}, { namesUnder: async () => ({ names: [[file, 'f:/paper/methods.py']] }) });
    old.keep([at(`.grok\\sessions\\F%3A\\${id(31)}`)], true);
    assert.deepEqual([group('grok-tasks').old.items, group('grok-tasks').kept], [0, 1]);
    await fails(old.clear({ groups: ['grok-tasks'] }, 'operator'), 'NOTHING');
    await fails(old.clear({ ids: [id(31)] }, 'operator'), 'NOTHING');
    await old.clear({ groups: ['codex-tasks'] }, 'operator'); await old.settled();
    assert.ok(!gone(11)); assert.deepEqual(old.view().runs[0].stays, { 'finished work names it': 1 });
    assert.ok(old.table(old.view().runs[0].run).includes('methods.py'));
    const waiting = (await start({}, { namesUnder: async () => ({ pending: 'being made' }) })).old;
    await fails(waiting.clear({ groups: ['agy-tasks'] }, 'operator'), 'NOT_YET');
    assert.ok(existsSync(at(`.gemini/antigravity-cli/conversations/${id(21)}.db`)));
    // A script with very many names is kept by the folder they are in: it may mean any of them.
    const wide = (await start({}, { namesUnder: async () => ({ names: [[`${home.replaceAll('\\', '/').toLowerCase()}/.codex/sessions/*`, 'f:/paper/all.py']] }) })).old;
    await wide.clear({ groups: ['codex-tasks'] }, 'operator'); await wide.settled();
    assert.deepEqual([wide.view().runs[0].removed, wide.view().runs[0].stays], [0, { 'finished work names it': 1 }]);
  });
  it('reads the names anew for an order that begins late, and begins none that is a day old', async () => {
    let at0 = Date.now(); const asked = [];
    const { old, data } = await start({}, { namesUnder: async (_roots, _kind, since) => { asked.push(since); return since === undefined || asked.length > 2 ? { names: [] } : { pending: 'being renewed' }; }, startWith: { now: () => at0 } });
    const box = join(data, 'places', 'old'); const items = JSON.parse(readFileSync(join(box, 'list.json'), 'utf8')).items.filter((each) => each.g === 'codex-tasks');
    const order = (run, hours) => writeFileSync(join(box, `${run}.order.json`), JSON.stringify({ run, at: new Date(at0 - hours * 3_600_000).toISOString(), by: 'operator', home, groups: ['codex-tasks'], before: { 'codex-tasks': at0 - 30 * DAY }, named: [], items }));
    order('old_late', 1);
    await old.round(); const first = at0; assert.ok(gone(11) === false && old.view().runs.length === 0, 'it waits for the names');
    at0 += 5 * 60_000; await old.round(); await old.settled();
    at0 += 5 * 60_000; await old.round(); await old.settled();
    assert.deepEqual(asked.slice(0, 2), [first, first], 'what was written up to the first time it might have begun');
    assert.equal(old.view().runs[0].removed, 2);
    count += 1;
    const next = await start({}, { startWith: { now: () => at0 } });
    writeFileSync(join(next.data, 'places', 'old', 'old_old.order.json'), JSON.stringify({ run: 'old_old', at: new Date(at0 - 25 * 3_600_000).toISOString(), by: 'operator', home, groups: ['codex-tasks'], before: { 'codex-tasks': at0 }, named: [], items: JSON.parse(readFileSync(join(next.data, 'places', 'old', 'list.json'), 'utf8')).items.filter((each) => each.g === 'codex-tasks') }));
    await next.old.round(); await next.old.settled();
    assert.equal(next.old.view().runs[0]?.removed ?? 0, 0);
  });
  it('keeps an order whose program ended in the middle, and gives back what it had put aside', async () => {
    const wrong = join(base, 'ends.mjs');
    writeFileSync(wrong, `import { readFileSync, renameSync } from 'node:fs'; const o = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--order') + 1], 'utf8')); for (const one of o.items.slice(0, 1)) renameSync(one.paths[0], one.paths[0] + '.acm-clean-' + o.run); process.exit(3);`);
    let at0 = Date.now();
    const { data } = await start();
    const first = startOld({ dataDir: data, places: made.places, home, program: wrong, now: () => at0 });
    await first.clear({ groups: ['codex-tasks'] }, 'operator'); await first.settled();
    const box = join(data, 'places', 'old'); const orders = () => readdirSync(box).filter((name) => name.endsWith('.order.json'));
    const aside = () => readdirSync(at('.codex/sessions/2026/08/01')).filter((name) => name.includes('.acm-clean-'));
    assert.deepEqual([orders().length, aside().length, first.view().runs.length], [1, 1, 0], 'nobody has said what became of it');
    // Taken up again after an hour. While it is not known what finished work names, it goes back and nothing is begun.
    at0 += 30 * 60_000; let names = { pending: 'being made' };
    const next = startOld({ dataDir: data, places: { ...made.places, namesUnder: async () => names }, home, now: () => at0 });
    await next.resume(); assert.equal(aside().length, 1);
    at0 += 40 * 60_000; await next.resume(); assert.deepEqual([aside().length, orders().length, next.view().runs.length], [0, 1, 0]);
    names = { names: [] }; await next.resume();
    assert.deepEqual([orders().length, next.view().runs[0].removed, Object.keys(next.view().runs[0].stays)[0].slice(0, 9)], [0, 1, 'put back:']);
  });
  it('ends an order whose last part is gone by now, and keeps one that still lies aside', async () => {
    const { old, data } = await start(); const box = join(data, 'places', 'old');
    const items = JSON.parse(readFileSync(join(box, 'list.json'), 'utf8')).items.filter((each) => each.g === 'codex-tasks');
    const run = 'old_20270102T000000'; const [one_, two_] = items;
    writeFileSync(join(box, `${run}.order.json`), JSON.stringify({ run, at: new Date(Date.now() - 26 * 3_600_000).toISOString(), by: 'operator', home, groups: ['codex-tasks'], before: { 'codex-tasks': Date.now() - 30 * DAY }, named: [], items }));
    writeFileSync(join(box, `${run}.jsonl`), `${JSON.stringify({ path: one_.path, state: 'stays', why: 'a part', bytes: 1, left: true })}\n${JSON.stringify({ path: two_.path, state: 'stays', why: 'a part', bytes: 1, left: true })}\n`);
    rmSync(one_.paths[0]); renameSync(two_.paths[0], `${two_.paths[0]}.acm-clean-${run}`); writeFileSync(two_.paths[0], 'anew');
    await old.resume();
    const kept = JSON.parse(readFileSync(join(box, `${run}.order.json`), 'utf8'));
    assert.ok(kept.later > Date.now() && kept.tries === 1 && existsSync(`${two_.paths[0]}.acm-clean-${run}`) && readFileSync(two_.paths[0], 'utf8') === 'anew');
    rmSync(two_.paths[0]);
    writeFileSync(join(box, `${run}.order.json`), JSON.stringify({ ...kept, later: 0 })); await old.resume();
    assert.ok(existsSync(two_.paths[0]) && !existsSync(join(box, `${run}.order.json`))); assert.equal(old.view().runs[0].removed, 1);
  });
  it('carries an order on that was broken off, each looked at again', async () => {
    const { old, data } = await start();
    const box = join(data, 'places', 'old');
    const items = JSON.parse(readFileSync(join(box, 'list.json'), 'utf8')).items.filter((each) => each.g === 'codex-tasks');
    const run = 'old_20270101T000000';
    writeFileSync(join(box, `${run}.order.json`), JSON.stringify({ run, at: new Date().toISOString(), by: 'operator', home, groups: ['codex-tasks'], before: { 'codex-tasks': Date.now() - 30 * DAY }, named: [], items }));
    put(`.codex/sessions/2026/08/01/rollout-2026-08-01T00-00-00-${id(11)}.jsonl`, 'used since');
    await old.resume();
    assert.ok(!gone(11)); assert.deepEqual([old.view().runs[0].removed, old.view().runs[0].stays], [1, { 'used again': 1 }]);
  });
  it('asks again about everything in it when an order begins late or is carried on', async () => {
    let at0 = Date.now(); let busy = { cpu: 99, free: 30e9, total: 64e9 }; let names = { names: [] };
    const rollout = (n) => at(`.codex/sessions/2026/08/01/rollout-2026-08-01T00-00-00-${id(n)}.jsonl`);
    let steady = at0;
    const stand = async (stored) => {
      const pace = startPace({ everyMs: 0, now: () => steady, look: () => busy });
      const { old, policy, data } = await start(stored, { namesUnder: async () => names, startWith: { now: () => at0, pace: { ...pace, run: (name, kind, work) => (name === 'old list' ? work() : pace.run(name, kind, work)) } } });
      return { old, policy, data, ends: async (is) => { at0 += 20 * 60_000; steady += 20 * 60_000; busy = { ...busy, cpu: 10 }; pace.sample(); steady += 40_000; pace.sample(); await old.settled(); busy = { ...busy, cpu: 99 }; pace.stop(); return old.view().runs[0]?.stays ?? is; } };
    };
    const mine = { 'codex-tasks': { by: 'auto', days: 30 } };
    // The operator took it back, set more days, or the clock had been wrong: nothing of it goes.
    for (const [change, why] of [[(policy) => { policy.old['codex-tasks'].by = 'operator'; }, 'the operator decides about it by now'], [(policy) => { policy.old['codex-tasks'].days = 90; }, 'not old enough by what is set now'], [() => { at0 -= 30 * DAY; }, 'the clock was set back since the order was given']]) {
      const { old, policy, ends } = await stand(mine);
      await old.round();
      assert.ok(old.view().clearing !== null, 'it waits for the computer');
      change(policy);
      assert.deepEqual(await ends(), { [why]: 2 });
      assert.ok(existsSync(rollout(11)) && existsSync(rollout(13) + '.zst'), why);
      at0 = Date.now(); count += 1;
    }
    // Finished work names one of them by now; and while that is not known the order waits.
    const { old, data, ends } = await stand({});
    await old.clear({ groups: ['codex-tasks'] }, 'operator');
    names = { pending: 'being renewed' };
    assert.equal(await ends('nothing yet'), 'nothing yet');
    assert.ok(existsSync(rollout(11)) && readdirSync(join(data, 'places', 'old')).some((name) => name.endsWith('.order.json')));
    names = { names: [[`c:/x/.codex/sessions/2026/08/01/rollout-2026-08-01t00-00-00-${id(11)}.jsonl`, 'f:/paper/methods.py']] };
    const next = (await start({}, { namesUnder: async () => names, startWith: { now: () => at0 } })).old;
    await next.round(); await next.settled();
    assert.deepEqual(next.view().runs[0].stays, { 'named by f:/paper/methods.py': 1 });
    assert.ok(existsSync(rollout(11)) && !existsSync(`${rollout(13)}.zst`));
  });
  it('takes of the logs only the files that were listed, as they were, and those a program would write', async () => {
    const day = '.grok/logs/sub'; const old1 = put(`${day}/a.log`, 'a', 40); put(`${day}/b.log.1.gz`, 'b', 40);
    const others = ['analysis.log.py', 'notes.txt.bak', 'paper.log.docx', 'x.logs'].map((name) => put(`${day}/${name}`, 'mine', 40));
    const { old } = await start();
    assert.equal(group('logs').all.items, 1);
    // Copied in later with its old date; another one changed, with its old date as well.
    const copied = put(`${day}/copied.log`, 'c', 40); const same = put(`${day}/b.log.1.gz`, 'x', 40);
    await old.clear({ groups: ['logs'] }, 'operator'); await old.settled();
    assert.deepEqual([old1, copied, same, ...others].map(existsSync), [false, true, true, true, true, true, true]);
    // A folder in it became a link that leads elsewhere, to files that look the same.
    const made_ = await look({ home }); const item = made_.items.find((each) => each.g === 'logs');
    const away = join(base, `logs${count}`); mkdirSync(away);
    for (const path of [copied, same]) { const when = new Date(Date.now() - 40 * DAY); const there = join(away, path.split(/[\\/]/).at(-1)); writeFileSync(there, readFileSync(path)); utimesSync(there, when, when); }
    rmSync(at(day), { recursive: true }); symlinkSync(away, at(day), 'junction');
    assert.equal(clearOne(item, { home, before: Date.now(), run: 'old_t' }).state, 'stays'); assert.equal(readdirSync(away).length, 2);
    // Marked to stay since then.
    const last = put('.grok/logs/c.log', 'c', 40); const other = (await look({ home })).items.find((each) => each.g === 'logs');
    assert.equal(clearOne(other, { home, before: Date.now(), run: 'old_t', ask: () => 'to be kept' }).why, 'to be kept'); assert.ok(existsSync(last));
  });
  it('clears the logs of the programs day by day, and nothing else that lies there', async () => {
    const mcp = 'AppData/Local/claude-cli-nodejs/Cache/F--work/mcp-logs-acm';
    const old1 = put(`${mcp}/2026-10-01T00-00-00.jsonl`, 'a'.repeat(100), 40); const old2 = put(`${mcp}/2026-10-01T01-00-00.jsonl`, 'b', 40);
    const fresh = put(`${mcp}/2026-12-31T00-00-00.jsonl`, 'c', 1); const other = put('AppData/Local/claude-cli-nodejs/Cache/F--work/notes.json', '{}', 90);
    const agy = put('.gemini/antigravity-cli/log/cli-1.log', 'd', 30); const dump = put('AppData/Local/CrashDumps/x.exe.1.dmp', 'e', 20);
    const grok = put('.grok/logs/sub/deep.log.2026-01-01', 'f', 90); const script = put('.grok/logs/run.mjs', 'g', 90);
    // A link in it leads elsewhere: what is there is none of it.
    const far = put('elsewhere/keep.log', 'h', 90);
    try { symlinkSync(join(home, 'elsewhere'), at('.grok/logs/link'), 'junction'); } catch { /* without the right to */ }
    const { old } = await start();
    assert.deepEqual([group('logs').by, group('logs').days, group('logs').kind], ['operator', 14, 'logs'], 'nothing goes by itself before the operator said so');
    assert.deepEqual([group('logs').all.items, group('logs').old.items], [5, 4]);
    await old.round(); await old.settled();
    assert.ok(existsSync(old1));
    // One of that day was written in again since the list was made.
    writeFileSync(old2, 'again');
    await old.clear({ groups: ['logs'] }, 'operator'); await old.settled();
    assert.deepEqual([old1, agy, dump, grok].map(existsSync), [false, false, false, false]);
    assert.deepEqual([old2, fresh, other, script, far].map(existsSync), [true, true, true, true, true]);
    assert.ok(!existsSync(at('.grok/logs/sub')) && existsSync(at('.grok/logs')), 'the folder it emptied goes, the place itself stays');
    assert.ok(!belongs('logs', at('.claude/projects'), home) && belongs('logs', at('.grok/logs'), home));
  });
  it('clears by itself once a day what the operator gave over, never what was used lately, and not before it is known who names it', async () => {
    let at0 = Date.now(); let pending = true; let busy = { cpu: 20, free: 30e9, total: 64e9 };
    const pace = startPace({ everyMs: 0, now: () => at0, look: () => busy });
    put(`.codex/sessions/2026/08/01/rollout-2026-08-01T00-00-00-${id(11)}.jsonl`, 'task', 2);
    const { old, data } = await start({ 'codex-tasks': { by: 'auto', days: 0 }, 'codex-talks': { by: 'auto', days: 0 }, 'grok-tasks': { by: 'ai', days: 0 } }, {
      namesUnder: async (_roots, kind) => { assert.equal(kind, 'upkeep', 'nobody waits for it'); return pending ? { pending: 'being made' } : { names: [] }; },
      startWith: { now: () => at0, pace },
    });
    assert.deepEqual([group('codex-tasks').least, group('codex-talks').least, group('codex-tasks').cleared_at], [3, 14, undefined]);
    await old.round(); await old.settled();
    assert.ok(!gone(12), 'waits for the names');
    pending = false;
    await old.round(); await old.settled();
    // The task is two days old: under the three that always count, though 0 was set. The conversation is 200 days old, one is pinned.
    assert.ok(!gone(11) && gone(12) && !gone(15));
    assert.ok(existsSync(join(home, `.grok/sessions/F%3A/${id(31)}`)), 'for sessions to order, not for itself');
    assert.deepEqual([old.view().runs[0].by, old.view().runs[0].removed], ['AGORA', 2]);
    assert.ok(old.table(old.view().runs[0].run).includes(id(12)));
    assert.ok(group('codex-talks').cleared_at !== undefined && existsSync(join(data, 'places', 'old', 'did.json')));
    // Not again on the same day, whatever became old meanwhile.
    put(`.codex/sessions/2026/08/01/rollout-2026-08-01T00-00-00-${id(11)}.jsonl`, 'task', 30);
    await old.look(); await old.round(); await old.settled();
    assert.ok(!gone(11)); assert.equal(old.view().runs.length, 1);
    // The next day, after a restart; and a full computer puts it off.
    const file = join(data, 'places', 'old', 'did.json');
    writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(readFileSync(file, 'utf8'))).map(([name, when]) => [name, when - 25 * 3_600_000]))));
    const next = (await start({ 'codex-tasks': { by: 'auto', days: 0 } }, { startWith: { now: () => at0, pace } })).old;
    for (let n = 0; n < 4; n += 1) { at0 += 10_000; busy = { ...busy, cpu: 99 }; pace.sample(); }
    await next.round();
    assert.ok(!gone(11)); assert.ok(pace.view().waiting.some((each) => each.name === 'old clearing'));
    busy = { ...busy, cpu: 10 }; for (let n = 0; n < 9; n += 1) { at0 += 10_000; pace.sample(); }
    await next.settled();
    assert.ok(gone(11));
    pace.stop();
  });
  it('takes folders of the register through their ten checks, and asks for what lies nowhere else', async () => {
    const over = (n, more) => ({ id: `plc_${n}`, key: `k${n}`, root: `R${n}`, state: 'closed', closed_at: new Date(Date.now() - 20 * DAY).toISOString(), kind: 'work', bytes: 10, files: 1, data: {}, ...more });
    const list = [over(1), over(2, { store: 'b2' }), over(3, { store: 'hpc', data: { run: 'r3' }, kind: 'trial' }), over(4, { kind: 'final' }), over(5, { state: 'open' }), over(6, { store: 'hpc', state: 'open', transition: true, data: { run: 'r6', ended_at: new Date(Date.now() - 20 * DAY).toISOString() } }), over(7, { closed_at: new Date().toISOString() })];
    const docs = {
      plc_1: [], plc_2: [{ n: 7, ok: false, who: 'operator', note: 'only here' }], plc_3: [{ n: 4, ok: false, who: 'nobody', note: 'a job reads it' }], plc_6: [{ n: 1, ok: false, who: 'operator', note: 'from before' }],
    };
    const cleaned = []; const named = [];
    const doc = (plan) => ({ targets: [{ key: plan, place_id: plan, checks: docs[plan], size: { bytes: 10, files: 1 } }] });
    const { old, asks } = await start({ 'cloud-runs': { by: 'ai' } }, {
      places: () => list, cleaner: { load: doc }, cloud: () => ({ doc }),
      operator: { plan: async ({ place }) => ({ plan_id: place }), clean: async ({ plan }, asked) => { cleaned.push(plan); named.push(asked); return { targets: [{ result: { state: 'removed' } }] }; } },
    });
    assert.deepEqual(['folders', 'cloud-folders', 'cloud-runs'].map((each) => group(each).old.items), [1, 1, 2], 'finished results, what is open and what was closed just now are none of it');
    assert.equal(group('cloud-runs').cloud, true);
    await old.clear({ groups: ['folders', 'cloud-folders', 'cloud-runs'] }, 'operator'); await old.settled();
    assert.deepEqual([cleaned, named], [['plc_1', 'plc_6'], [undefined, undefined]]); assert.deepEqual(asks.map((each) => each.place_id), ['plc_2']);
    assert.deepEqual(old.view().runs[0].stays, { 'put before the operator by itself': 1, 'a job reads it': 1 });
    // To be kept: a folder and a run as much as a conversation, also after the list was made anew.
    old.keep(['R6'], true); await old.look();
    assert.deepEqual([group('cloud-runs').kept, group('cloud-runs').old.items], [1, 1]); await fails(old.clear({ ids: ['plc_6'] }, 'operator'), 'NOTHING');
    old.keep(['R6'], false);
    // What is only there is asked about by itself, also when its owner's word would do.
    docs.plc_1 = [{ n: 7, ok: false, who: 'owner', note: 'a trial’s, only here' }]; asks.length = 0; cleaned.length = 0;
    await old.clear({ groups: ['folders'] }, 'operator'); await old.settled();
    assert.deepEqual([cleaned, asks.map((each) => each.place_id)], [[], ['plc_1']]); asks.splice(0, 1, { place_id: 'plc_2' });
    // A session may decide runs, but whose it was is not for it to settle.
    await old.clear({ groups: ['cloud-runs'] }, { window: 'helper' }); await old.settled();
    assert.deepEqual(asks.map((each) => each.place_id), ['plc_2', 'plc_6']);
    // What it may decide goes in its name.
    docs.plc_6 = []; await old.look(); named.length = 0;
    await old.clear({ groups: ['cloud-runs'] }, { window: 'helper' }); await old.settled();
    assert.deepEqual(named, ['helper']);
  });
  it('carries out an order for folders and conversations at once, counts nothing twice, and heeds a mark made meanwhile', async () => {
    const then = new Date(Date.now() - 20 * DAY).toISOString();
    const place = (n, key, bytes, more = {}) => ({ id: `plc_${n}`, key, root: key, state: 'closed', closed_at: then, kind: 'work', bytes, files: 1, data: {}, ...more });
    const run = { store: 'hpc', kind: 'trial', data: { run: 'r1' } };
    const list = [place(1, 'f:/w/a', 10 * 1024 ** 3), place(2, 'f:/w/a/b', 4 * 1024 ** 3), place(3, 'hpc:pi:/w/r1', 5, run), place(4, 'hpc:pi:/w/r1/results', 5, run)];
    const cleaned = []; const doc = (plan) => ({ targets: [{ key: plan, place_id: plan, checks: [], size: { bytes: 1, files: 1 } }] });
    const { old } = await start({}, { places: () => list, cleaner: { load: doc }, cloud: () => ({ doc }), operator: { plan: async ({ place: at }) => { if (at === 'plc_2') old.keep(['f:/w/a'], true); return { plan_id: at }; }, clean: async ({ plan }) => { cleaned.push(plan); return { targets: [{ result: { state: 'removed' } }] }; } } });
    assert.deepEqual([group('folders').all.items, group('folders').all.gb], [2, 10], 'the inner folder is in the size of the outer one');
    assert.equal(group('cloud-runs').all.items, 1, 'the results in the folder of a run are not offered beside it');
    await old.clear({ groups: ['folders', 'codex-tasks'] }, 'operator'); await old.settled();
    assert.deepEqual(cleaned, ['plc_2'], 'the inner one first; the outer one was marked to stay meanwhile'); assert.ok(gone(11));
    assert.deepEqual([old.view().runs[0].removed, old.view().runs[0].stays], [3, { 'to be kept': 1 }]);
  });
});
