// Who wrote where: the line a hook leaves, how the service adds them up, and what comes of it for
// the console, for a session that asks, and for whoever comes back to tidy.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { guard } from '../../src/mcp/place-guard.mjs';
import { startLedger } from '../../src/mcp/place-ledger.mjs';
import { localKey } from '../../src/mcp/place-paths.mjs';
import { compiled, policyOf } from '../../src/mcp/place-policy.mjs';
import { effectsOf } from '../../src/mcp/place-rules.mjs';

const base = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-ledger-'));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const key = (path) => localKey(path).key;
let count = 0;

/** A register with two windows, as the service and the hooks see it. */
function scene({ places = [], processes = [], stored = {}, core } = {}) {
  const root = join(base, `s${count += 1}`);
  const dataDir = join(root, 'data');
  const [work, paper, home, temp] = ['_work', 'Paper', 'home', 'temp'].map((name) => { const path = join(root, name); mkdirSync(path, { recursive: true }); return path; });
  const policy = policyOf({ work_roots: [work], projects: [{ name: 'Paper', path: paper }], ...stored });
  const rules = compiled(policy, { home, temp });
  const list = [
    { id: 'plc_aaaaaaaaaa', root: join(work, 'mine'), kind: 'work', state: 'open', session: 'me', owner: 'My window', created_at: new Date().toISOString() },
    { id: 'plc_bbbbbbbbbb', root: join(work, 'theirs'), kind: 'work', state: 'open', session: 'them', owner: 'Their window', created_at: new Date().toISOString() },
    ...places,
  ].map((place) => { mkdirSync(place.root, { recursive: true }); return { data: {}, session_id: 'ses_shared', ...place, key: key(place.root) }; });
  mkdirSync(join(dataDir, 'places'), { recursive: true });
  const write = (now = Date.now()) => writeFileSync(join(dataDir, 'places', 'rules.json'), JSON.stringify({ at: now, policy: rules, places: list.map(({ id, key: at, kind, state, session, owner, parent, transition }) => ({ id, key: at, kind, state, session, owner, parent, transition })) }));
  write();
  const clock = { now: Date.now() };
  const register = {
    policy: () => policy, rules: () => rules, places: () => list, free: () => 123.45,
    core: core ?? (async (what, { client_session: session }) => { assert.equal(what, 'window'); const found = { me: 'My window', them: 'Their window' }[session]; return found === undefined ? {} : { window: found, session_id: 'ses_shared' }; }),
    running: async () => processes,
  };
  const begin = () => startLedger({ dataDir, places: register, now: () => clock.now, settleMs: 5 });
  let ledger = begin();
  const call = (session, command, { tool = 'Bash', cwd = paper, env = {}, now = clock.now, ...more } = {}) => guard({ client: 'claude', dataDir, home, temp, env, now, input: { session_id: session, tool_name: tool, tool_input: typeof command === 'string' ? { command } : command, cwd, tool_use_id: `t${count += 1}`, ...more } });
  return { root, dataDir, work, paper, home, temp, get ledger() { return ledger; }, again: () => { ledger = begin(); }, call, clock, list, write, slash: (path) => path.replaceAll('\\', '/') };
}

test('a call that writes leaves one line with folders, never the command; one that reads leaves none', async () => {
  const { dataDir, call, paper, slash } = scene();
  const file = join(dataDir, 'places', 'writes.jsonl');
  for (const text of ['ls -la', 'git status', 'cat a.txt | head', 'grep -r x .']) assert.equal(call('me', text).out, '');
  assert.ok(!existsSync(file));
  call('me', `mkdir -p out/run1 && python scripts/fit.py --token s3cr3t > out/run1/log.txt`);
  call('me', { file_path: join(paper, 'notes', 'a.md'), content: 'private words' }, { tool: 'Write', agent_id: 'agent-7', agent_type: 'Explore' });
  const text = readFileSync(file, 'utf8');
  const [first, second] = text.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(!/s3cr3t|private words|--token/.test(text), text);
  assert.ok(Buffer.byteLength(text) < 1600, 'two lines are short');
  assert.deepEqual(first.v.sort(), ['mkdir', 'python', 'python fit.py'].filter((name) => first.v.includes(name)).sort());
  assert.ok(first.v.includes('python fit.py') && first.v.includes('mkdir'), JSON.stringify(first));
  const at = Object.fromEntries(first.f);
  assert.equal(at[key(join(paper, 'out', 'run1'))][1], 1, 'made');
  assert.equal(at[key(join(paper, 'out', 'run1'))][0], 1, 'written into');
  assert.equal(at[key(paper)][4], 1, 'a build is known by the folder it was started in');
  assert.deepEqual(first.n, [key(join(paper, 'out'))], 'the topmost new folder');
  assert.deepEqual([second.a, second.g, second.f[0][0]], ['agent-7', 'Explore', key(join(paper, 'notes'))]);
  assert.ok(slash(paper).length > 0);
});

test('what was refused is not written down as done', () => {
  const { dataDir, call } = scene();
  assert.match(call('me', 'mkdir C:/agora_ledger_probe').out, /deny/);
  assert.ok(!existsSync(join(dataDir, 'places', 'writes.jsonl')));
});

test('the lines are added up by window, folder and day, each once, and outlive the service', async () => {
  const s = scene();
  for (let at = 0; at < 5; at += 1) s.call('me', `echo x > ${s.slash(s.work)}/mine/out/a${at}.txt`);
  s.call('me', `rm -rf ${s.slash(s.work)}/mine/tmp/old`);
  s.call('them', `echo x > ${s.slash(s.work)}/theirs/b.txt`);
  s.call('stranger', `echo x > ${s.slash(s.paper)}/c.txt`);
  assert.equal(await s.ledger.take(), 8);
  assert.equal(await s.ledger.take(), 0);
  assert.deepEqual(readdirSync(join(s.dataDir, 'places')).filter((name) => name.startsWith('writes')), []);
  const who = s.ledger.gathered(24);
  assert.deepEqual(who.map((one) => one.window ?? one.session).sort(), ['My window', 'Their window', 'stranger'].sort());
  const mine = who.find((one) => one.window === 'My window');
  assert.deepEqual([mine.writes, mine.removes, mine.folders.every((each) => each.is === 'own' && each.place === 'plc_aaaaaaaaaa')], [5, 1, true], JSON.stringify(mine));
  assert.equal(mine.folders.find((each) => /out$/.test(each.path)).path, join(s.work, 'mine', 'out'), 'written as on the disk, as far as it is there');
  assert.equal(Object.values(mine.series).reduce((sum, each) => sum + each, 0), 6);
  // Another service reads the same from the disk; a file that was counted and left behind is not counted again.
  const [day] = readdirSync(join(s.dataDir, 'places', 'ledger')).filter((name) => /^\d/.test(name));
  const done = JSON.parse(readFileSync(join(s.dataDir, 'places', 'ledger', day), 'utf8')).done;
  writeFileSync(join(s.dataDir, 'places', done[0]), `${JSON.stringify({ at: new Date().toISOString(), c: 'claude', s: 'me', f: [[key(s.paper), [9, 0, 0, 0]]], v: [] })}\n`);
  const again = startLedger({ dataDir: s.dataDir, places: { ...scene().ledger, policy: () => policyOf(null), rules: () => compiled(policyOf(null), { home: s.home, temp: s.temp }), places: () => s.list, core: async () => ({}), running: async () => [] }, settleMs: 5 });
  again.gathered(24);
  await again.take();
  assert.equal(again.gathered(24).find((one) => one.window === 'My window').writes, 5);
});

test('a damaged day is put aside and the count goes on; what could not be counted does not pile up', async () => {
  const s = scene();
  const box = join(s.dataDir, 'places');
  const today = new Date(s.clock.now); const name = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}.json`;
  for (const torn of ['{"rows":{}}', '{"rows":[', '[]', '{"rows":[null,{"id":5},{"id":"a|b||f:/x","folder":"f:/x","hours":null}],"made":[],"done":{}}', 'HOURS']) {
    const one = scene();
    // A row that is there already, its counts by the hour damaged.
    if (torn === 'HOURS') { one.call('me', `echo x > ${one.slash(one.paper)}/c.txt`); await one.ledger.take(); const at = join(one.dataDir, 'places', 'ledger', name); const day = JSON.parse(readFileSync(at, 'utf8')); day.rows[0].by = false; day.rows[0].writes = 0; writeFileSync(at, JSON.stringify(day)); one.again(); one.clock.now += 5; }
    else writeFileSync(join(one.dataDir, 'places', 'ledger', name), torn);
    one.call('me', `echo x > ${one.slash(one.paper)}/c.txt`);
    assert.equal(await one.ledger.take(), 1, torn);
    assert.equal(one.ledger.gathered(24).find((each) => each.window === 'My window').writes, 1);
    assert.equal(existsSync(join(one.dataDir, 'places', 'ledger', `${name}.damaged`)), !/null|HOURS/.test(torn), torn);
    assert.deepEqual(readdirSync(join(one.dataDir, 'places')).filter((each) => each.startsWith('writes')), []);
  }
  for (let at = 0; at < 9; at += 1) mkdirSync(join(box, `writes-${at}-1.jsonl`));
  s.call('me', `echo x > ${s.slash(s.paper)}/c.txt`);
  await s.ledger.take().catch(() => undefined);
  assert.ok(existsSync(join(box, 'writes.jsonl')), 'with many waiting the file is left where its own limit holds');
});

test('a program is named by its script, never by a word of the code it was given', () => {
  const named = (command, tool = 'Bash') => { const runs = []; effectsOf({ client: 'claude', tool, input: { command }, cwd: 'F:/p' }, { home: 'C:/u', temp: 'C:/t', env: {}, disk: { exists: () => false, isDir: () => true }, runs }); return runs.map((each) => each.name); };
  for (const command of ['python -c "x" private_text.py', 'node -e "x" private_text.js', 'bash -lc "x" private_text.sh']) for (const name of named(command)) assert.ok(!name.includes('private_text'), `${command}: ${name}`);
  for (const name of named('pwsh -NoProfile -Command Write-Output private_text.ps1', 'PowerShell')) assert.ok(!name.includes('private_text'), name);
  assert.deepEqual([...named('python -u scripts/fit.py'), ...named('pwsh -NoProfile -File scripts/fit.ps1', 'PowerShell')], ['python fit.py', 'pwsh fit.ps1']);
});

test('two windows of one name are two, a window that got another name is one', async () => {
  const names = { me: { window: 'Report', window_id: 'win_1', session_id: 'ses_1' }, them: { window: 'Report', window_id: 'win_2', session_id: 'ses_2' } };
  const s = scene({ core: async (what, { client_session: session }) => names[session] ?? {} });
  s.call('me', `echo x > ${s.slash(s.paper)}/a.txt`); s.call('them', `echo x > ${s.slash(s.paper)}/b.txt`); s.call('them', `echo x > ${s.slash(s.paper)}/c.txt`);
  await s.ledger.take();
  const who = s.ledger.gathered(24);
  assert.deepEqual(who.map((one) => one.writes).sort(), [1, 2]); assert.equal(new Set(who.map((one) => one.id)).size, 2, 'told apart on the page as well');
  names.me = { ...names.me, window: 'Report 2' }; s.clock.now += 11 * 60_000;
  s.call('me', `echo x > ${s.slash(s.paper)}/a.txt`); await s.ledger.take();
  assert.equal(s.ledger.gathered(48).find((one) => one.window === 'Report 2')?.writes, 2);
});

test('of an hour only what was done in it is counted, and what was written around a folder is said apart', async () => {
  const s = scene();
  const noon = new Date(); noon.setHours(15, 30, 0, 0); s.clock.now = noon.getTime();
  const line = (hours, writes, folder) => JSON.stringify({ at: new Date(noon.getTime() - hours * HOUR).toISOString(), c: 'claude', s: 'me', f: [[key(folder), [writes, 0, 0, 0]]], v: ['cp'] });
  writeFileSync(join(s.dataDir, 'places', 'writes.jsonl'), `${line(6, 100, join(s.paper, 'out'))}\n${line(0.2, 1, join(s.paper, 'out'))}\n`);
  await s.ledger.take();
  assert.equal(s.ledger.gathered(1)[0].writes, 1); assert.equal(s.ledger.gathered(1)[0].folders[0].writes, 1);
  assert.equal(s.ledger.gathered(12)[0].writes, 101);
  const inner = s.ledger.writers(key(join(s.paper, 'out', 'deep')), 12);
  assert.deepEqual(inner.map((one) => [one.writes, one.above]), [[101, true]]);
  assert.deepEqual(s.ledger.writers(key(join(s.paper, 'out')), 12).map((one) => [one.writes, one.above]), [[101, undefined]]);
});

test('a program given in the command itself is never taken for the name of one', async () => {
  const s = scene();
  s.call('me', `bash -c 'echo private_text > report.py'`); s.call('me', `python -c "open('out.txt','w').write('private_text.py')"`); s.call('me', `powershell -Command "Set-Content private_text.ps1 x"`); s.call('me', `node -e "x('private_text.js')" > a.txt`);
  s.call('me', 'node --eval=private_text.js'); s.call('me', `python scripts/fit.py > b.txt`);
  const file = join(s.dataDir, 'places', 'writes.jsonl'); const text = readFileSync(file, 'utf8');
  assert.ok(!text.includes('echo private_text') && !/"v":\[[^\]]*private/.test(text), text); assert.ok(text.includes('python fit.py'));
});

test('half a line, a strange line and a line of nobody stop nothing', async () => {
  const s = scene();
  writeFileSync(join(s.dataDir, 'places', 'writes.jsonl'), `{"at":"2027-\n[]\n{"at":"x","f":[]}\n${JSON.stringify({ at: new Date().toISOString(), c: 'codex', f: [[key(s.paper), [1, 0, 0, 0]]], v: ['apply_patch'] })}\n`);
  await s.ledger.take();
  assert.equal(s.ledger.gathered(24).length, 1);
});

test('a worker belongs to whoever gave it its place, and a program without a hook is known by its folder', async () => {
  const s = scene({ stored: { space: { 'C:': 30, 'D:': 100 } }, processes: [{ app: 'codex', pid: 41, role: 'job', cwd: 'D:\\somewhere\\else', window: null, started_at: new Date().toISOString() }, { app: 'claude', pid: 42, role: 'app', cwd: 'D:\\app' }] });
  s.call('worker', `echo x > ${s.slash(s.work)}/mine/w.txt`, { env: { AGORA_PLACE: 'plc_aaaaaaaaaa' } });
  await s.ledger.round(); await s.ledger.round();
  const who = s.ledger.gathered(24);
  assert.equal(who.find((one) => one.session === 'worker').window, 'My window');
  const program = who.find((one) => one.client === 'codex');
  assert.deepEqual([program.folders[0].minutes, program.folders[0].is, program.writes], [2, 'outside', 0]);
  assert.ok(!who.some((one) => one.folders.some((each) => each.path === 'D:\\app')), 'the desktop application itself is not at work there');
  assert.deepEqual(s.ledger.days(1)[0].free, { 'C:': 123.5, 'D:': 123.5 });
});

test('what was made and never registered is listed for whoever comes back, until it is dealt with', async () => {
  const s = scene();
  for (const path of ['loose', 'mine/inner']) s.call('me', `mkdir -p ${s.slash(s.work)}/${path}`);
  for (const path of ['figures', 'tmp_fit', 'src_backup', 'figures/deep']) s.call('me', `mkdir -p ${s.slash(s.paper)}/${path}`);
  s.call('me', `mkdir -p ${s.slash(s.temp)}/t ${s.slash(s.home)}/.cache/x ${s.slash(s.home)}/Desktop/new ${s.slash(s.root)}/far/away`);
  for (const path of ['_work/loose', 'Paper/figures/deep', 'Paper/tmp_fit', 'Paper/src_backup', 'temp/t', 'home/.cache/x', 'home/Desktop/new', 'far/away']) mkdirSync(join(s.root, path), { recursive: true });
  await s.ledger.take();
  const why = Object.fromEntries(s.ledger.todo().map((each) => [each.key.slice(key(s.root).length + 1), each.why]));
  assert.deepEqual(why, { '_work/loose': 'unregistered', 'paper/tmp_fit': 'temp', 'paper/src_backup': 'copy', 'home/desktop': 'outside', far: 'outside' }, 'a project grows folders of its own, and a program has its own in the profile');
  const one = s.ledger.todo().find((each) => each.why === 'unregistered');
  assert.deepEqual([one.who, one.via, one.client], ['My window', 'mkdir', 'claude']);
  await s.ledger.weigh(async () => ({ bytes: 3 * 1024 ** 3, files: 7 }));
  assert.ok(s.ledger.todo().some((each) => each.gb === 3 && each.files === 7));
  s.ledger.ignore([one.key], true);
  assert.ok(!s.ledger.todo().some((each) => each.key === one.key));
  assert.deepEqual(s.ledger.todo({ ignored: true }).map((each) => each.key), [one.key]);
  s.ledger.ignore([one.key], false);
  rmSync(join(s.work, 'loose'), { recursive: true });
  s.clock.now += 2 * 60_000;
  assert.ok(!s.ledger.todo().some((each) => each.key === one.key), 'gone is done with');
  assert.ok(existsSync(join(s.paper, 'tmp_fit')), 'the list removes nothing');
});

test('a place nobody has written in for days is on the list, one that is at work is not', async () => {
  const old = new Date(Date.now() - 9 * DAY).toISOString();
  const s = scene({ places: [
    { id: 'plc_cccccccccc', root: join(base, 'idle', 'a'), kind: 'work', state: 'open', session: 'me', owner: 'My window', created_at: old },
    { id: 'plc_dddddddddd', root: join(base, 'idle', 'b'), kind: 'work', state: 'open', session: 'me', owner: 'My window', created_at: old },
    { id: 'plc_eeeeeeeeee', root: join(base, 'idle', 'c'), kind: 'final', state: 'open', session: 'me', owner: 'My window', created_at: old },
    { id: 'plc_ffffffffff', root: join(base, 'idle', 'd'), kind: 'work', state: 'closed', session: 'me', owner: 'My window', created_at: old },
    { id: 'plc_0000000000', root: join(base, 'idle', 'e'), kind: 'work', state: 'open', transition: true, created_at: old },
  ] });
  s.call('me', `echo x > ${s.slash(join(base, 'idle', 'b'))}/x.txt`);
  await s.ledger.take();
  assert.deepEqual(Object.fromEntries(s.ledger.todo().map((each) => [each.place, each.why])), { plc_cccccccccc: 'idle', plc_ffffffffff: 'closed' });
});

test('who writes into another window’s folder is told whose it is, once, and goes on', () => {
  const s = scene();
  const text = `echo x > ${s.slash(s.work)}/theirs/x.txt`;
  const told = JSON.parse(s.call('me', text).out).hookSpecificOutput;
  assert.match(told.additionalContext, /plc_bbbbbbbbbb, a working folder of Their window\. Go on if/);
  assert.equal(told.permissionDecision, undefined, 'nothing is held up');
  assert.equal(s.call('me', text).out, '');
  assert.equal(s.call('them', text).out, '', 'its own');
  assert.equal(s.call('me', `cat ${s.slash(s.work)}/theirs/x.txt`).out, '', 'reading is nobody’s matter');
  const quiet = scene({ stored: { tell_whose: false } });
  assert.equal(quiet.call('me', `echo x > ${quiet.slash(quiet.work)}/theirs/x.txt`).out, '');
});

test('the record is a table for Excel, kept for as long as was said', async () => {
  const s = scene({ stored: { keep_records: 30 } });
  s.call('me', `echo x > "${s.slash(s.paper)}/a, b/x.txt"`);
  await s.ledger.take();
  const text = s.ledger.csv(7);
  assert.ok(text.startsWith('\uFEFFday,who,client'));
  assert.match(text, /"[^"]*a, b"/);
  assert.equal(text.trim().split('\r\n').length, 2);
  const old = join(s.dataDir, 'places', 'ledger', '2020-01-01.json');
  writeFileSync(old, '{"rows":[]}');
  await s.ledger.round();
  assert.ok(!existsSync(old));
});

test('a hook pays little for it', () => {
  const s = scene();
  const began = performance.now();
  for (let at = 0; at < 200; at += 1) s.call('me', `python run.py > ${s.slash(s.paper)}/out/${at}.log`);
  assert.ok((performance.now() - began) / 200 < 12, `${((performance.now() - began) / 200).toFixed(1)} ms a call`);
});
