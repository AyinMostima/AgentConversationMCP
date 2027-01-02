// The register of working places from end to end: a real control service, real folders below one
// of the test's own, and the gateway's part run inside the test so that it can be looked at.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createCoreClient } from '../../src/mcp/mcp-server.mjs';
import { startConfig } from '../../src/mcp/place-config.mjs';
import { guard, rulesOf } from '../../src/mcp/place-guard.mjs';
import { placeConsole } from '../../src/mcp/place-console.mjs';
import { startLedger } from '../../src/mcp/place-ledger.mjs';
import { agentMade, startPatrol } from '../../src/mcp/place-patrol.mjs';
import { localKey } from '../../src/mcp/place-paths.mjs';
import { startPlaces } from '../../src/mcp/places.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const base = realpathSync.native(mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-place-')));
const dataDir = join(base, 'data');
const work = join(base, '_work');
const project = join(base, 'PaperX');
const put = (path, text = 'x', age = 0) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); if (age > 0) { const at = new Date(Date.now() - age * 3_600_000); utimesSync(path, at, at); } return path; };
const key = (path) => localKey(path).key;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let config; let service; let places; let patrol; let console_; let instance; let trace;
/** What the hook of a client sees before a command runs. */
const does = (session, command, more = {}) => guard({ client: 'claude', dataDir, input: { session_id: session, tool_name: 'Bash', tool_input: { command }, cwd: project, tool_use_id: 't', ...more }, env: {} });
const busy = [];
const sent = [];
const cloudKept = [];
const scheduled = { there: new Set(), asked: [] };
const decide = async (ids, more = {}) => (await console_.handle({ method: 'POST', path: '/connectors/places/decide', body: { places: ids, act: 'clean', ...more } })).results[0];
/** What the page would send: the plan that stands beside each folder now. */
const onScreen = async () => Object.fromEntries((await console_.handle({ method: 'GET', path: '/connectors/places' })).asking.filter((each) => each.ask !== undefined).map((each) => [each.place, each.ask.plan_id]));
const tokens = {};
/** One call of the tool as a conversation of an application. */
async function place(who, op, args = {}) {
  const [client, clientSession] = who.split('/');
  const answer = await places.handle(tokens[client], 'place', { op, args }, { client, clientSession });
  if (!answer.ok) throw Object.assign(new Error(`${answer.error.code}: ${answer.error.message}`), answer.error);
  return answer.result;
}
const fails = (promise, code) => assert.rejects(promise, (error) => { assert.equal(error.code, code, error.message); return true; });
const ME = 'claude/conv-a';
const OTHER = 'claude/conv-b';
const CODEX = 'codex/thread-1';

describe('the register of working places', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort), '--no-autostart'];
    for (const client of ['claude', 'codex']) {
      await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, 'call', 'get_session']);
      tokens[client] = JSON.parse(readFileSync(join(dataDir, 'identities', `${client}.json`), 'utf8')).token;
    }
    mkdirSync(project, { recursive: true }); mkdirSync(work, { recursive: true });
    await service.admin('POST', '/api/v1/places/policy', { policy: { work_roots: [work], projects: [{ name: 'PaperX', path: project }], space: { 'C:': 0, 'F:': 0 }, read_too: [] } });
    const callCore = createCoreClient(service.coreUrl);
    places = startPlaces({
      config: () => config, dataDir, callCore, coreUrl: service.coreUrl, adminToken: () => service.adminToken, tasks: false, trace: () => trace, temp: join(base, 'temp'),
      processes: async () => busy, schtasks: async (args) => { scheduled.asked.push(args); const name = args[args.indexOf('/tn') + 1]; if (args[0] === '/query') return { ok: scheduled.there.has(name), text: '' }; return { ok: scheduled.there.delete(name), text: '' }; }, say: (line) => sent.push(line),
      cloud: () => ({ keep: async (what) => { cloudKept.push(what.source); return { location: `b2:bucket/80_BACKUP/${what.project}/${what.name}_${cloudKept.length}`, checked: 'sha1 of every file' }; }, same: async () => ({ same: new Map(), key: 'b2:x', fault: 'none there' }), plan: async (targets) => ({ plan_id: 'pln_c', targets: targets.map(() => ({ decides: 'nobody: it goes by itself' })) }), holds: (id) => id === 'pln_c', doc: () => ({ plan_id: 'pln_c', targets: [] }), clean: async () => ({ targets: [{ result: { state: 'removed' } }] }) }),
    });
    await places.readPolicy();
    trace = startLedger({ dataDir, places, settleMs: 5 });
    patrol = startPatrol({ places, trace, dataDir, coreUrl: service.coreUrl, adminToken: () => service.adminToken, drives: () => [], say: (line) => sent.push(line) });
    console_ = placeConsole({ places, patrol, trace, jobs: () => [{ run: 'r1', name: 'fit', target: 'hpc:pi@t', state: 'running', dir: '/work/r1', results: '40_RUNS/fit', owner: 'my window', place: null }], dataDir });
  });
  after(async () => {
    await patrol?.stop();
    await service.stop();
    await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  let mine;
  it('open makes one folder with lines that put either shell to work in it', async () => {
    mine = await place(ME, 'open', { project: 'paperx', task: 'fig2', purpose: 'figure 2' });
    assert.equal(mine.path, join(work, 'PaperX', 'fig2'));
    assert.deepEqual(readdirSync(mine.path).sort(), ['PLACE.json', 'code', 'out', 'tmp']);
    assert.equal(JSON.parse(readFileSync(join(mine.path, 'PLACE.json'), 'utf8')).place, mine.place);
    assert.ok(!/\\/.test(mine.bash), 'no backslash for bash');
    const bashExe = process.platform === 'win32'
      ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'), join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe')].find((p) => existsSync(p)) ?? 'bash'
      : 'bash';
    const inBash = execFileSync(bashExe, ['-c', `${mine.bash}\npython -c "import os,tempfile; print(tempfile.gettempdir()); print(os.getcwd()); print(os.environ['AGORA_PLACE'])"`], { encoding: 'utf8' }).trim().split(/\r?\n/);
    const inPower = execFileSync('powershell.exe', ['-NoProfile', '-Command', `${mine.powershell}; python -c "import os,tempfile; print(tempfile.gettempdir()); print(os.getcwd()); print(os.environ['AGORA_PLACE'])"`], { encoding: 'utf8' }).trim().split(/\r?\n/);
    for (const lines of [inBash, inPower]) assert.deepEqual(lines.map((line) => line.toLowerCase().replaceAll('/', '\\')), [join(mine.path, 'tmp'), mine.path, mine.place].map((each) => each.toLowerCase()));
    assert.ok(JSON.stringify(mine).length < 1500, `${JSON.stringify(mine).length} bytes`);
    // The same again is the same folder; another's is not for the taking.
    assert.equal((await place(ME, 'open', { project: 'PaperX', task: 'fig2' })).place, mine.place);
    await fails(place(OTHER, 'open', { project: 'PaperX', task: 'FIG2' }), 'PLACE_TAKEN');
    for (const bad of [{ project: 'PaperX' }, { project: '../x', task: 'a' }, { project: 'PaperX', task: '..' }, { project: 'PaperX', task: 'a/b' }, { project: 'PaperX', task: 'x', kind: 'none' }, { project: 'PaperX', task: 'x', days: -1 }]) await fails(place(ME, 'open', bad), 'INVALID_ARGUMENT');
  });

  it('the command line does the same', async () => {
    const cli = async (...args) => (await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', 'codex', ...instance, 'place', ...args])).stdout;
    const line = await cli('open', '--str', 'project=PaperX', '--str', 'task=by-cli', '--lines', 'bash');
    assert.match(line, /^export AGORA_PLACE='plc_\w+' TEMP='.*by-cli\/tmp'/);
    const listed = JSON.parse(await cli('list', '--arg', 'mine=true')).result.places;
    assert.deepEqual(listed.map((each) => each.path), [join(work, 'PaperX', 'by-cli')]);
    const done = JSON.parse(await cli('close', '--str', `place=${listed[0].place}`)).result;
    assert.equal(done.targets[0].result.state, 'removed', JSON.stringify(done));
  });

  it('everyone can ask where they write, whose a folder is, and what is left to tidy', async () => {
    await places.writeRules();
    const slash = (path) => path.replaceAll('\\', '/');
    assert.equal(does('conv-a', `python fit.py > ${slash(mine.path)}/out/fit.log`).out, '');
    assert.equal(does('conv-a', `mkdir -p ${slash(project)}/tmp_fit && touch ${slash(project)}/tmp_fit/a`).out, '');
    mkdirSync(join(project, 'tmp_fit'), { recursive: true });
    assert.match(does('conv-b', `echo x > ${slash(mine.path)}/out/b.txt`).out, new RegExp(`${mine.place}, a working folder of`));
    const own = await place(ME, 'where');
    assert.ok(own.yours.some((each) => each.place === mine.place));
    assert.ok(own.wrote.some((each) => each.path === join(mine.path, 'out') && each.is === 'own' && each.writes === 1), JSON.stringify(own));
    assert.ok(Buffer.byteLength(JSON.stringify(own)) < 2500);
    assert.deepEqual((await place(OTHER, 'where')).wrote.map((each) => [each.is, each.place]), [['other', mine.place]]);
    const asked = await place(OTHER, 'where', { path: join(mine.path, 'out') });
    assert.deepEqual([asked.place, asked.writers.length], [mine.place, 2], JSON.stringify(asked));
    assert.equal((await place(CODEX, 'where', { path: 'F:\\nowhere_at_all' })).registered, false);
    assert.ok((await place(CODEX, 'where', { project: 'paperx' })).writers.length > 0);
    await fails(place(CODEX, 'where', { project: 'none' }), 'INVALID_ARGUMENT');
    const left = await place(CODEX, 'list', { todo: true });
    assert.ok(left.to_tidy.some((each) => each.why === 'temp' && /tmp_fit$/.test(each.path)), JSON.stringify(left));
    // The same for the operator, with more to it.
    const get = (path, query = {}) => console_.handle({ method: 'GET', path: `/connectors/places${path}`, query });
    const seen = await get('/activity', { hours: '24' });
    assert.ok(seen.who.length >= 2 && seen.who.every((each) => each.folders.length > 0 && !('key' in each.folders[0])));
    assert.deepEqual([seen.jobs[0].run, seen.tasks], ['r1', []]);
    writeFileSync(join(dataDir, 'places', 'tasks.json'), JSON.stringify({ tasks: [['\\\\Fit nightly', [slash(project).toLowerCase() + '/run.py', 'c:/windows/x.exe']], ['\\\\Other', ['c:/windows/y.exe']]] }));
    assert.deepEqual((await get('/activity')).tasks.map((each) => [each.name, each.paths.length]), [['Fit nightly', 1]]);
    const todo = await get('/todo');
    const item = todo.items.find((each) => each.why === 'temp');
    const put_ = (act, keys) => console_.handle({ method: 'POST', path: '/connectors/places/todo', body: { act, keys } });
    assert.ok(!(await put_('ignore', [item.key])).items.some((each) => each.key === item.key));
    assert.equal((await get('/todo', { ignored: '1' })).items.length, 1);
    assert.ok((await put_('restore', [item.key])).items.some((each) => each.key === item.key));
    await fails(put_('burn', [item.key]), 'INVALID_ARGUMENT');
    assert.match((await get('/record', { days: '7' })).csv, /conv-a/);
    const one = await get('/detail', { place: mine.place });
    assert.ok(one.parts.some((each) => each.name === 'out') && one.writers.length === 2 && one.protected === null, JSON.stringify(one));
    const state = await get('');
    assert.ok(state.usage.length > 0 && state.todo.items > 0 && state.policy.built_in.length > 10 && state.defaults.days.trial === 7 && state.days.length === 1);
    const changed = await console_.handle({ method: 'POST', path: '/connectors/places/policy', body: { keep_records: 90, tell_whose: false, days: { trial: 5 } } });
    assert.deepEqual([changed.policy.keep_records, changed.policy.tell_whose, changed.policy.days.trial], [90, false, 5]);
    await console_.handle({ method: 'POST', path: '/connectors/places/policy', body: { keep_records: 365, tell_whose: true, days: { trial: 7 } } });
    rmSync(join(project, 'tmp_fit'), { recursive: true });
  });

  it('child gives a worker its own folder below, and ends with the place', async () => {
    const child = await place(ME, 'child', { place: mine.place, name: 'review' });
    assert.equal(child.path, join(mine.path, 'sub', 'review'));
    for (const each of ['code', 'tmp', 'out']) assert.ok(existsSync(join(child.path, each)), `a card that writes to ${each} finds it`);
    // Who was handed the folder works in it; whoever handed it out answers for it.
    const theirs = await place(CODEX, 'child', { place: mine.place, name: 'codex1' });
    put(join(theirs.path, 'tmp', 'log'));
    await fails(place(OTHER, 'close', { place: theirs.place }), 'NOT_YOURS');
    assert.equal((await place(CODEX, 'close', { place: theirs.place })).targets[0].result.state, 'removed');
    assert.equal(existsSync(theirs.path), false);
  });

  it('the hooks refuse by the copy of the rules the gateway leaves', async () => {
    await places.readPlaces(); await places.writeRules();
    const rules = rulesOf(dataDir);
    assert.ok(rules.places.some((each) => each.id === mine.place && each.session === 'conv-a'));
    const ask = (client, session, command, now) => guard({ client, dataDir, now, env: {}, input: { session_id: session, cwd: project, tool_name: 'Bash', tool_input: { command } } }).out;
    const root = `${base.slice(0, 2)}/new_root_folder`;
    assert.match(ask('claude', 'conv-a', `mkdir ${root}`), /"permissionDecision":"deny"/);
    assert.equal(ask('claude', 'conv-a', `rm -rf "${mine.path.replaceAll('\\', '/')}/tmp/x"`), '');
    // Once the other rules refuse: not one's own, and only while the service runs.
    await console_.handle({ method: 'POST', path: '/connectors/places/policy', body: { rules: { 'bulk-delete': 'deny', subagent: 'deny' } } });
    const theirs = `rm -rf "${mine.path.replaceAll('\\', '/')}"`;
    assert.match(ask('claude', 'conv-b', theirs), /deny/);
    assert.equal(ask('claude', 'conv-a', theirs), '');
    assert.equal(ask('claude', 'conv-b', theirs, Date.now() + 600_000), '', 'a stopped service holds nobody up');
    assert.match(ask('claude', 'conv-b', `mkdir ${root}`, Date.now() + 600_000), /deny/, 'but the roots stay shut');
    // A sub-agent gets a folder below its caller's, and the rounds register it.
    const given = JSON.parse(guard({ client: 'claude', dataDir, env: {}, input: { session_id: 'conv-a', cwd: project, tool_name: 'Agent', tool_use_id: 't1', tool_input: { prompt: 'make the map', subagent_type: 'general-purpose', description: 'the map' } } }).out).hookSpecificOutput;
    assert.equal(given.permissionDecision, 'allow');
    assert.ok(given.updatedInput.prompt.startsWith('make the map') && given.updatedInput.prompt.includes(mine.place) && given.updatedInput.subagent_type === 'general-purpose');
    assert.match(guard({ client: 'claude', dataDir, env: {}, input: { session_id: 'conv-b', cwd: project, tool_name: 'Agent', tool_input: { prompt: 'x' } } }).out, /deny/, 'who has no place is told to open one');
    await patrol.round();
    const folder = (await service.admin('POST', '/api/v1/places/list', { under: mine && key(mine.path) })).places.find((each) => each.data?.sub_agent === true);
    assert.equal(folder.parent_id, mine.place);
    // The switch: everything only notes.
    await console_.handle({ method: 'POST', path: '/connectors/places/policy', body: { record_only: true } });
    assert.equal(ask('claude', 'conv-a', `mkdir ${root}`), '');
    await console_.handle({ method: 'POST', path: '/connectors/places/policy', body: { record_only: false, rules: { 'bulk-delete': 'record', subagent: 'record' } } });
    const log = readFileSync(join(dataDir, 'logs', 'places.jsonl'), 'utf8');
    assert.ok(!log.includes('make the map') && !log.includes('mkdir'), 'paths and rules, never a prompt or a command');
  });

  it('close removes what can be made again and asks about the rest', async () => {
    put(join(mine.path, 'tmp', 'a')); put(join(mine.path, 'code', '__pycache__', 'x.pyc')); put(join(mine.path, 'out', 'fig2.csv'), '1,2');
    const closed = await place(ME, 'close', { place: mine.place });
    assert.match(closed.targets[0].decides, /^the operator/);
    assert.match(closed.targets[0].holds[0], /only here.*fig2\.csv/);
    assert.equal(existsSync(join(mine.path, 'code', '__pycache__')), false, 'caches went at once');
    // Where the same file is: then it is its owner's word.
    put(join(project, 'results', 'fig2.csv'), '1,2');
    const plan = await place(ME, 'plan', { place: mine.place, copies: [{ from: 'out', to: join(project, 'results') }] });
    assert.match(plan.targets[0].decides, /^you/);
    await fails(place(ME, 'clean', { plan: mine.path }), 'INVALID_ARGUMENT');
    const done = await place(ME, 'clean', { plan: plan.plan_id });
    assert.equal(done.targets[0].result.state, 'removed', JSON.stringify(done));
    assert.equal(existsSync(mine.path), false);
    // The copy it went for cannot go for the same reason.
    const copy = await place(ME, 'plan', { path: join(project, 'results') });
    assert.ok(copy.targets[0].holds.some((each) => /it is the one that stays/.test(each)), JSON.stringify(copy));
  });

  it('the operator decides at the console about what only they may let go, and about what they saw', async () => {
    const one = await place(ME, 'open', { project: 'PaperX', task: 'only-copy' });
    put(join(one.path, 'out', 'gpu.csv'), 'unique');
    const closed = await place(ME, 'close', { place: one.place });
    assert.equal((await place(ME, 'clean', { plan: closed.plan_id })).targets[0].result.code, 'OPERATOR_DECIDES');
    const seen = await console_.handle({ method: 'GET', path: '/connectors/places' });
    assert.deepEqual(seen.asking.map((each) => each.place), [one.place]);
    assert.equal(seen.projects.find((each) => each.project === 'PaperX').asking, 1);
    put(join(one.path, 'out', 'later.csv'), 'came after');
    const changed = await decide([one.place], { plans: await onScreen() });
    assert.equal(changed.state, 'changed');
    assert.ok(existsSync(join(one.path, 'out', 'gpu.csv')));
    // Another list was made since the page was read, or the page says nothing of what it showed: nothing goes.
    const old = await onScreen();
    put(join(one.path, 'out', 'third.csv'), 'later still');
    const anew = await place(ME, 'plan', { place: one.place });
    await place(ME, 'clean', { plan: anew.plan_id });
    assert.notEqual((await onScreen())[one.place], old[one.place]);
    for (const more of [{ plans: old }, {}]) assert.equal((await decide([one.place], more)).state, 'changed');
    // Nor when the list it was shown with cannot be read any more.
    const lost = await onScreen();
    rmSync(join(dataDir, 'places', 'plans', `${lost[one.place]}.json`));
    assert.equal((await decide([one.place], { plans: lost })).state, 'changed');
    assert.ok(existsSync(join(one.path, 'out', 'third.csv')));
    const gone = await decide([one.place], { plans: await onScreen() });
    assert.equal(gone.state, 'removed', JSON.stringify(gone));
    const two = await place(ME, 'open', { project: 'PaperX', task: 'kept' });
    put(join(two.path, 'out', 'x.csv'), 'unique');
    const again = await place(ME, 'close', { place: two.place });
    await place(ME, 'clean', { plan: again.plan_id });
    assert.equal((await console_.handle({ method: 'POST', path: '/connectors/places/decide', body: { places: [two.place], act: 'keep', reason: 'wanted' } })).results[0].state, 'kept');
    assert.ok(existsSync(join(two.path, 'out', 'x.csv')));
    for (const body of [{ places: [], act: 'clean' }, { places: ['F:\\'], act: 'clean' }, { places: [two.place], act: 'burn' }]) await fails(console_.handle({ method: 'POST', path: '/connectors/places/decide', body }), 'INVALID_ARGUMENT');
  });

  it('a scheduled task that was there before is only written down; one made under this name goes with the work', async () => {
    scheduled.there.add('\\PaperArchive');
    const theirs = await place(ME, 'open', { project: 'PaperX', kind: 'task', location: 'PaperArchive' });
    assert.match(theirs.note, /does not take it out/);
    assert.equal((await place(ME, 'close', { place: theirs.place })).state, 'kept');
    const own = await place(ME, 'open', { project: 'PaperX', kind: 'task', location: 'acm-test\\nightly' });
    scheduled.there.add('\\acm-test\\nightly');
    assert.equal((await place(ME, 'close', { place: own.place })).state, 'removed');
    assert.deepEqual([...scheduled.there], ['\\PaperArchive']);
    assert.deepEqual(scheduled.asked.filter((each) => each[0] === '/delete'), [['/delete', '/tn', '\\acm-test\\nightly', '/f']]);
    for (const name of ['*', 'a*', 'a?', '..', 'a & b']) await fails(place(ME, 'open', { project: 'PaperX', kind: 'task', location: name }), 'INVALID_ARGUMENT');
  });

  it('a folder for a worker is made new: nothing that is there is taken over or written over', async () => {
    const lead = await place(ME, 'open', { project: 'PaperX', task: 'lead' });
    const data = put(join(project, 'data.json'), '{"only":"copy"}');
    mkdirSync(join(lead.path, 'sub', 'rev'), { recursive: true });
    linkSync(data, join(lead.path, 'sub', 'rev', 'PLACE.json'));
    await fails(place(OTHER, 'child', { place: lead.place, name: 'rev' }), 'EXISTS');
    assert.equal(readFileSync(data, 'utf8'), '{"only":"copy"}');
    symlinkSync(project, join(lead.path, 'sub', 'aside'), 'junction');
    await fails(place(OTHER, 'child', { place: lead.place, name: 'aside' }), 'BEHIND_LINK');
    put(join(project, 'accepted', 'main.txt'), 'text');
    const text = await place(ME, 'open', { location: join(project, 'accepted'), project: 'PaperX', kind: 'final' });
    await fails(place(OTHER, 'child', { place: text.place, name: 'rev2' }), 'NOT_FOR_WORK');
    assert.ok(!existsSync(join(project, 'accepted', 'sub')));
    await fs.rm(join(lead.path, 'sub'), { recursive: true });
    await place(ME, 'close', { place: lead.place });
  });

  it('closing takes caches only, by the same checks: not behind a link, not what is to stay, not what is finished', async () => {
    const at = await place(ME, 'open', { project: 'PaperX', task: 'caches' });
    const final = join(base, 'Final'); put(join(final, 'pytest', 'table.csv'), 'result'); put(join(final, 'pycache', 'fig.png'), 'result');
    await fs.rm(join(at.path, 'tmp'), { recursive: true });
    symlinkSync(final, join(at.path, 'tmp'), 'junction');
    put(join(at.path, 'out', 'a.csv'), 'only here'); put(join(at.path, 'code', '__pycache__', 'a.pyc')); put(join(at.path, 'out', '__pycache__', 'kept.pyc'));
    const looked = await place(ME, 'close', { place: at.place, keep: ['out/__pycache__', 'tmp'] });
    assert.ok(existsSync(join(final, 'pytest', 'table.csv')) && existsSync(join(final, 'pycache', 'fig.png')), 'what a link points at is not entered');
    assert.ok(existsSync(join(at.path, 'out', '__pycache__', 'kept.pyc')) && !existsSync(join(at.path, 'code', '__pycache__')), JSON.stringify(looked));
  });

  it('closing a folder does not close the finished results in it', async () => {
    const at = await place(ME, 'open', { project: 'PaperX', task: 'holds-final' });
    put(join(at.path, 'tmp', 'paper', 'table.csv'), 'the result');
    const inner = await place(ME, 'open', { location: join(at.path, 'tmp', 'paper'), project: 'PaperX', kind: 'final' });
    const closed = await place(ME, 'close', { place: at.place });
    assert.ok(closed.targets[0].holds.some((each) => /holds finished results/.test(each)), JSON.stringify(closed));
    assert.ok(existsSync(join(at.path, 'tmp', 'paper', 'table.csv')));
    assert.equal((await places.register.get(inner.place)).state, 'open');
  });

  it('what the operator let go is taken away in the background, and the page is told how far it is', async () => {
    const ids = [];
    for (const task of ['along-1', 'along-2', 'along-3', 'along-4']) {
      const one = await place(ME, 'open', { project: 'PaperX', task });
      put(join(one.path, 'out', 'x.csv'), `only here ${task}`);
      const closed = await place(ME, 'close', { place: one.place });
      await place(ME, 'clean', { plan: closed.plan_id });
      ids.push([one.place, one.path]);
    }
    const plans = await onScreen();
    const ask = (method, path, body) => console_.handle({ method, path: `/connectors/places${path}`, body });
    const begun = await ask('POST', '/decide', { places: ids.slice(0, 2).map(([id]) => id), act: 'clean', plans, background: true });
    assert.deepEqual([begun.clearing.total, begun.clearing.done, begun.clearing.over, begun.results], [2, 0, false, undefined]);
    // More is added to what is under way, and the same one is not counted twice.
    await ask('POST', '/decide', { places: [ids[1][0], ids[2][0], ids[3][0]], act: 'clean', plans, background: true });
    // The last word counts: one that still waits is to stay after all.
    await ask('POST', '/decide', { places: [ids[3][0]], act: 'keep', reason: 'needed after all', background: true });
    let now;
    for (let turn = 0; turn < 300; turn += 1) { now = (await ask('GET', '/clearing')).clearing; if (now.over) break; await new Promise((done) => { setTimeout(done, 100); }); }
    assert.deepEqual([now.total, now.over, now.waiting, now.results.map((each) => each.state)], [4, true, [], ['removed', 'removed', 'removed', 'kept']]);
    assert.deepEqual(now.results.map((each) => each.path), ids.map(([, path]) => path));
    for (const [, path] of ids.slice(0, 3)) assert.ok(!existsSync(path));
    assert.ok(existsSync(join(ids[3][1], 'out', 'x.csv')));
    assert.equal((await ask('GET', '')).clearing.over, true);
  });

  it('a folder that is being looked at to be cleared stays when that is said of it meanwhile, and the work is not over before all of it is', async () => {
    const one = await place(ME, 'open', { project: 'PaperX', task: 'along-back' });
    put(join(one.path, 'out', 'x.csv'), 'only here');
    await place(ME, 'clean', { plan: (await place(ME, 'close', { place: one.place })).plan_id });
    const plans = await onScreen();
    const ask = (method, path, body) => console_.handle({ method, path: `/connectors/places${path}`, body });
    const { plan } = places.operator;
    let looks; const looking = new Promise((done) => { looks = done; });
    let go; const held = new Promise((done) => { go = done; });
    places.operator.plan = async (args) => { const made = await plan(args); looks(); await held; return made; };
    try {
      await ask('POST', '/decide', { places: [one.place], act: 'clean', plans, background: true });
      await looking;
      await ask('POST', '/decide', { places: [one.place], act: 'keep', reason: 'after all', background: true });
      go();
      let now;
      for (let turn = 0; turn < 300; turn += 1) { now = (await ask('GET', '/clearing')).clearing; if (now.over) break; assert.ok(now.done < now.total || now.now.length === 0); await new Promise((done) => { setTimeout(done, 50); }); }
      assert.deepEqual([now.over, now.total, now.results.map((each) => each.state), now.now], [true, 2, ['stays', 'kept'], []]);
      assert.ok(existsSync(join(one.path, 'out', 'x.csv')));
    } finally { places.operator.plan = plan; go(); }
  });

  it('the same when the page waits for it, and up to the last moment: what was moved aside is put back', async () => {
    const one = await place(ME, 'open', { project: 'PaperX', task: 'along-front' });
    put(join(one.path, 'out', 'x.csv'), 'only here');
    await place(ME, 'clean', { plan: (await place(ME, 'close', { place: one.place })).plan_id });
    let asked = 0;
    const fresh = await places.operator.plan({ place: one.place });
    const said = (await places.operator.clean({ plan: fresh.plan_id }, undefined, () => { asked += 1; return asked < 2; })).targets[0].result;
    assert.deepEqual([said.state, said.holds, asked, existsSync(join(one.path, 'out', 'x.csv'))], ['stays', ['something else was said of it while it was looked at'], 2, true]);
    const plans = await onScreen();
    const ask = (body) => console_.handle({ method: 'POST', path: '/connectors/places/decide', body: { places: [one.place], ...body } });
    const { plan } = places.operator;
    let looks; const looking = new Promise((done) => { looks = done; });
    let go; const held = new Promise((done) => { go = done; });
    places.operator.plan = async (args) => { const made = await plan(args); looks(); await held; return made; };
    try {
      const first = ask({ act: 'clean', plans });
      await looking;
      const second = await ask({ act: 'keep', reason: 'after all' });
      go();
      assert.deepEqual([(await first).results.map((each) => each.state), second.results.map((each) => each.state)], [['stays'], ['kept']]);
      assert.ok(existsSync(join(one.path, 'out', 'x.csv')));
      // Of several in one order, one that was said to stay meanwhile is passed over, and the rest is done.
      const more = [];
      for (const task of ['front-a', 'front-b', 'front-c']) { const each = await place(ME, 'open', { project: 'PaperX', task }); put(join(each.path, 'out', 'x.csv'), `only ${task}`); await place(ME, 'clean', { plan: (await place(ME, 'close', { place: each.place })).plan_id }); more.push(each); }
      let begins; const begun = new Promise((done) => { begins = done; });
      let on; const wait = new Promise((done) => { on = done; });
      places.operator.plan = async (args) => { const made = await plan(args); begins(); await wait; return made; };
      const all = console_.handle({ method: 'POST', path: '/connectors/places/decide', body: { places: more.map((each) => each.place), act: 'clean', plans: await onScreen() } });
      await begun;
      await console_.handle({ method: 'POST', path: '/connectors/places/decide', body: { places: [more[1].place], act: 'keep', reason: 'b stays' } });
      on();
      assert.deepEqual([(await all).results.map((each) => each.state), more.map((each) => existsSync(each.path))], [['removed', 'stays', 'removed'], [false, true, false]]);
    } finally { places.operator.plan = plan; go(); }
  });

  it('a word an operation does not know is said, and nothing is done', async () => {
    await assert.rejects(place(ME, 'backup', { path: project, target: 'b2' }), (error) => { assert.equal(error.code, 'INVALID_ARGUMENT'); assert.match(error.message, /does not know target.*Nothing was done/s); return true; });
    await fails(place(ME, 'open', { project: 'PaperX', task: 'odd', colour: 'red' }), 'INVALID_ARGUMENT');
    await fails(place(ME, 'config', {}), 'UNAVAILABLE');
  });

  it('the console names the list of cloud folders, not one that cannot be read, and takes it out again', async () => {
    const policy = (body) => console_.handle({ method: 'POST', path: '/connectors/places/policy', body });
    const list = put(join(base, 'folders.csv'), 'path,status\n10_RAW,active\n');
    await fails(policy({ cloud_classes: join(base, 'nowhere.csv') }), 'INVALID_ARGUMENT');
    await policy({ cloud_classes: list });
    assert.deepEqual(places.rules().classes, { first: { '10_RAW': 'b2 drive' }, second: {} });
    await policy({ cloud_classes: null });
    assert.equal(places.rules().classes, undefined);
  });

  it('a large backup is looked at first, and sent when that was said', async () => {
    const source = join(project, 'many');
    for (let at = 0; at < 120; at += 1) put(join(source, `f${at}.txt`), `text ${at}`);
    put(join(source, 'old.zip'), 'PK');
    const stored = (await places.core('policy', {})).policy;
    await places.core('policy', { policy: { ...stored, big: { files: 100 } } });
    const before_ = cloudKept.length;
    const seen = await place(ME, 'backup', { path: source });
    assert.deepEqual([seen.state, seen.files, seen.packed, cloudKept.length], ['not sent yet', 121, 1, before_]);
    assert.match((await place(ME, 'backup', { path: source, yes: true })).path, /^b2:/);
    await places.core('policy', { policy: stored });
    await places.readPolicy();
    rmSync(source, { recursive: true, force: true });
  });

  it('a backup is one copy: none when git has it, the new one checked before the old one goes', async () => {
    const repo = join(base, 'repo');
    mkdirSync(repo); git(repo, 'init', '-q'); put(join(repo, 'a.md'), '1'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'one');
    assert.equal((await place(ME, 'backup', { path: join(repo, 'a.md') })).in_git, git(repo, 'rev-parse', 'HEAD'));
    const had = cloudKept.length;
    const source = put(join(project, 'draft.docx'), 'd'.repeat(5000));
    const first = await place(ME, 'backup', { path: source });
    assert.match(first.path, /^b2:/);
    put(source, 'd'.repeat(5200));
    const second = await place(ME, 'backup', { path: source });
    assert.deepEqual(second.earlier.map((each) => [each.place, each.state]), [[first.place, 'removed']]);
    put(source, 'd');
    await fails(place(ME, 'backup', { path: source }), 'SMALLER');
    put(source, '');
    await fails(place(ME, 'backup', { path: source }), 'EMPTY');
    assert.equal(cloudKept.length, had + 2, 'nothing was written for these');
    // Before an edit, beside the work.
    put(source, 'text');
    const at = await place(ME, 'open', { project: 'PaperX', task: 'edit' });
    await fails(place(ME, 'backup', { path: source, local: true }), 'INVALID_ARGUMENT');
    const local = await place(ME, 'backup', { path: source, local: true, place: at.place, accept_smaller: 'a new draft' });
    assert.ok(local.path.startsWith(join(at.path, 'tmp', 'backup')) && readFileSync(local.path, 'utf8') === 'text');
    assert.equal((await place(ME, 'close', { place: at.place })).targets[0].result.state, 'removed');
  });

  it('a newer result takes the place of an older one only with something that says it was accepted', async () => {
    const old = await place(ME, 'open', { project: 'PaperX', task: 'run1' });
    const next = await place(ME, 'open', { project: 'PaperX', task: 'run2' });
    put(join(old.path, 'out', 'r.nc'), 'old'); put(join(next.path, 'out', 'r.nc'), 'new');
    await fails(place(ME, 'supersede', { new: next.place, old: old.place }), 'INVALID_ARGUMENT');
    await fails(place(ME, 'supersede', { new: next.place, old: old.place, evidence: join(next.path, 'none.txt') }), 'NO_EVIDENCE');
    await fails(place(ME, 'supersede', { new: next.place, old: old.place, evidence: put(join(old.path, 'report.txt'), 'ok') }), 'INSIDE');
    // Something newer that holds nothing, or a report from before it, is no reason.
    const bare = await place(ME, 'open', { project: 'PaperX', task: 'run-bare' });
    put(join(bare.path, 'tmp', 'half.nc'), 'not a result');
    await fails(place(ME, 'supersede', { new: bare.place, old: old.place, evidence: put(join(project, 'report.txt'), 'ok') }), 'NOT_THERE');
    await place(ME, 'close', { place: bare.place });
    await fails(place(ME, 'supersede', { new: bare.place, old: old.place, evidence: join(project, 'report.txt') }), 'NOT_THERE');
    await fails(place(ME, 'supersede', { new: next.place, old: old.place, evidence: put(join(project, 'submitted', 'old-report.txt'), 'ok', 5) }), 'NO_EVIDENCE');
    const report = put(join(next.path, 'out', 'report.txt'), '42 passed');
    await fails(place(OTHER, 'supersede', { new: next.place, old: old.place, evidence: report }), 'NOT_YOURS');
    assert.ok(existsSync(join(old.path, 'out', 'r.nc')));
    const done = await place(ME, 'supersede', { new: next.place, old: [old.place], evidence: report });
    assert.equal(done.old[0].result.state, 'removed', JSON.stringify(done));
    assert.ok(!existsSync(old.path) && existsSync(join(next.path, 'out', 'r.nc')));
    assert.equal((await place(ME, 'list', { place: old.place })).superseded_by, next.place);
  });

  it('lets a copy of its database go only when a whole one came after it', async () => {
    const copies = join(dataDir, 'backups'); mkdirSync(copies, { recursive: true });
    const copy = (name, days, bytes) => { const at = join(copies, `acm-before-${name}.db`); if (bytes === whole) { const made = new DatabaseSync(at); made.exec('CREATE TABLE messages (body TEXT); INSERT INTO messages VALUES (1)'); made.close(); } else writeFileSync(at, bytes); const when = new Date(Date.now() - days * 86_400_000); utimesSync(at, when, when); return at; };
    // As long as it says of itself, and nothing in it.
    const hollow = Buffer.alloc(8192); hollow.write('SQLite format 3\0', 'latin1'); hollow.writeUInt16BE(4096, 16); hollow.writeUInt32BE(2, 28);
    const whole = 'a whole one';
    const sweep = () => startPatrol({ places, dataDir, coreUrl: service.coreUrl, adminToken: () => service.adminToken, drives: () => [], say: () => undefined }).round();
    const oldest = copy('a', 90, whole); const older = copy('b', 60, whole);
    const broken = [copy('c', 50, ''), copy('d', 40, hollow.subarray(0, 5000)), copy('e', 1, hollow)];
    await sweep();
    assert.deepEqual([oldest, older, ...broken].map(existsSync), [false, true, true, true, true], 'the last that is whole stays, however old');
    const newest = copy('f', 2, whole); writeFileSync(`${older}-wal`, '');
    await sweep();
    assert.deepEqual([older, `${older}-wal`, broken[0], broken[1], broken[2], newest].map(existsSync), [false, false, false, false, true, true]);
    rmSync(copies, { recursive: true });
  });

  let paper;
  it('C7, A9: finished results read no working folder, and an undeclared change is told', async () => {
    const final = join(project, 'final');
    const script = put(join(final, 'make.py'), `x = open(r"${join(work, 'PaperX', 'run2', 'out', 'r.nc')}")`);
    put(join(final, 'main.docx'), 'final text');
    await assert.rejects(place(ME, 'open', { project: 'PaperX', kind: 'final', location: final }), (error) => { assert.equal(error.code, 'READS_SCRATCH'); assert.match(error.details.scripts[0], /^make\.py: /); return true; });
    put(script, 'x = open("data/r.nc")');
    paper = await place(ME, 'open', { project: 'PaperX', kind: 'final', location: final });
    await places.settled();
    await patrol.round();
    await patrol.settled();
    assert.equal((await console_.handle({ method: 'GET', path: '/connectors/places' })).changed.length, 0);
    put(join(final, 'main.docx'), 'word wrote here');
    // One of them a round.
    for (const _each of places.places().filter((each) => each.kind === 'final')) { await patrol.round(); await patrol.settled(); }
    const seen = (await console_.handle({ method: 'GET', path: '/connectors/places' })).changed;
    assert.deepEqual(seen.map((each) => [each.place, each.changed]), [[paper.place, ['changed: main.docx']]]);
    const told = async () => (await service.admin('GET', '/api/v1/bootstrap')).conversations.find((each) => each.kind === 'lobby');
    const lobby = (await told()).conversation_id;
    const messages = (await service.admin('GET', `/api/v1/conversations/${lobby}/messages`)).messages ?? [];
    assert.equal(messages.filter((each) => /finished results changed without being declared/.test(each.body)).length, 1);
    // Declared: nobody is told, and the list is made anew.
    await place(ME, 'revise', { place: paper.place, reason: 'the proofs' });
    await place(ME, 'revise', { place: paper.place, done: true });
    await patrol.round();
    assert.equal((await console_.handle({ method: 'GET', path: '/connectors/places' })).changed.length, 0);
    await fails(place(OTHER, 'revise', { place: paper.place, reason: 'x' }), 'NOT_YOURS');
    await fails(place(OTHER, 'revise', { path: join(final, 'main.docx'), reason: 'x' }), 'NOT_YOURS');
    // Finished before the register was: the window that makes the next version says so by path.
    const earlier = join(project, 'paper_v3');
    put(join(earlier, 'make.py'), 'x = open(r"D:/proj_tmp/r.nc")');
    await fails(place(OTHER, 'revise', { path: earlier }), 'INVALID_ARGUMENT');
    const taken = await place(OTHER, 'revise', { path: earlier, reason: 'the second round' });
    assert.ok(Date.parse(taken.writable_until) > Date.now());
    assert.deepEqual(places.places().filter((each) => each.id === taken.place).map((each) => [each.kind, each.project]), [['final', 'PaperX']]);
    await fails(place(ME, 'revise', { path: join(earlier, 'sub'), reason: 'mine now' }), 'NOT_YOURS');
  });

  it('a script of finished work that names a folder holds it', async () => {
    const used = await place(ME, 'open', { project: 'PaperX', task: 'used' });
    put(join(used.path, 'tmp', 'table.csv'), '1');
    put(join(project, 'analysis', 'fig.py'), `pd.read_csv("${join(used.path, 'tmp', 'table.csv').replaceAll('\\', '/')}")`);
    await places.refreshRefs();
    const plan = await place(ME, 'close', { place: used.place });
    assert.match(plan.targets[0].holds[0], /finished work.*fig\.py/i, JSON.stringify(plan));
    assert.ok(existsSync(join(used.path, 'tmp', 'table.csv')));
    put(join(project, 'analysis', 'fig.py'), 'pd.read_csv("data/table.csv")');
    await places.refreshRefs();
    assert.equal((await place(ME, 'plan', { place: used.place })).targets[0].holds, undefined);
    // Finished work that cannot be read may name anything: while that is so nothing is known.
    const locked = join(project, 'analysis', 'fig.py'); const user = process.env.USERNAME;
    put(locked, 'pd.read_csv("data/other.csv")');
    execFileSync('icacls', [locked, '/deny', `${user}:(RD)`], { windowsHide: true, stdio: 'ignore' });
    try {
      await places.refreshRefs();
      assert.match((await places.namesUnder([used.path])).pending, /fig\.py could not be read/);
      assert.match((await places.references(used.path.replaceAll('\\', '/').toLowerCase())).pending, /fig\.py could not be read/);
    } finally { execFileSync('icacls', [locked, '/remove:d', user], { windowsHide: true, stdio: 'ignore' }); }
    await places.refreshRefs();
    assert.deepEqual(await places.namesUnder([used.path]), { names: [] });
  });

  it('what is to stay is named below its folder or in full, and a name that is nowhere changes nothing', async () => {
    const at = await place(ME, 'open', { project: 'PaperX', task: 'says' });
    put(join(at.path, 'out', 'Final.csv'), 'the only one');
    put(join(at.path, 'out', 'made.csv'), 'again');
    const script = join(base, 'makes_it.py'); put(script, 'print(1)');
    for (const keep of [join(at.path, 'out', 'missing.csv'), 'out/missing.csv', join(base, 'elsewhere.csv'), '../x', at.path]) {
      await fails(place(ME, 'close', { place: at.place, keep: [keep], rebuild: [{ path: 'out', by: script }] }), 'INVALID_ARGUMENT');
      assert.equal(places.places().find((each) => each.id === at.place).state, 'open', `${keep}: nothing was changed`);
    }
    await fails(place(ME, 'close', { place: at.place, rebuild: [{ path: 'out/none.csv', by: script }] }), 'INVALID_ARGUMENT');
    await fails(place(ME, 'plan', { place: at.place, keep: ['out/missing.csv'] }), 'INVALID_ARGUMENT');
    const plan = await place(ME, 'close', { place: at.place, keep: [join(at.path, 'out', 'Final.csv')], rebuild: [{ path: join(at.path, 'out').replaceAll('\\', '/'), by: script }] });
    assert.deepEqual([plan.targets[0].decides, plan.targets[0].stays], ['you: place clean with this plan', ['out/Final.csv']], JSON.stringify(plan));
    // Asked about by its path, the folder is still the one its owner spoke of.
    assert.deepEqual((await place(ME, 'plan', { path: at.path })).targets[0].stays, ['out/Final.csv']);
    await place(ME, 'clean', { plan: plan.plan_id });
    assert.ok(existsSync(join(at.path, 'out', 'Final.csv')), 'named in full, it stays');
    assert.equal(existsSync(join(at.path, 'out', 'made.csv')), false);
  });

  it('what was said to stay stays, however it was written, whoever closes the folder around it, and whatever is said of another', async () => {
    // Not as it is listed: tidied first, and compared by the name the folder has for it.
    for (const [n, said] of ['tmp/./only.csv', 'tmp//only.csv', '.\\tmp\\ONLY.csv'].entries()) {
      const one = await place(ME, 'open', { project: 'PaperX', task: `written${n}` });
      put(join(one.path, 'tmp', 'only.csv'), 'the only one');
      put(join(one.path, 'tmp', 'else.csv'), 'goes');
      const done = await place(ME, 'close', { place: one.place, keep: [said] });
      assert.ok(existsSync(join(one.path, 'tmp', 'only.csv')), `${said}: ${JSON.stringify(done)}`);
    }
    // A sub-agent's word holds when the folder around it is closed.
    const at = await place(ME, 'open', { project: 'PaperX', task: 'around' });
    const sub = await place(ME, 'child', { place: at.place, name: 'one' });
    put(join(sub.path, 'tmp', 'only.csv'), 'the only one');
    put(join(sub.path, 'out', 'result.csv'), 'a result');
    await place(ME, 'close', { place: sub.place, keep: ['tmp/only.csv'] });
    await place(ME, 'close', { place: at.place, keep: ['sub/one/out'] });
    assert.ok(existsSync(join(sub.path, 'tmp', 'only.csv')) && existsSync(join(sub.path, 'out', 'result.csv')));
    // Closing once more without a word of it takes nothing back.
    await place(ME, 'close', { place: at.place });
    assert.ok(existsSync(join(sub.path, 'tmp', 'only.csv')) && existsSync(join(sub.path, 'out', 'result.csv')));
    // Through a link it would be another file's name: refused, with nothing changed.
    const linked = await place(ME, 'open', { project: 'PaperX', task: 'linked' });
    put(join(linked.path, 'tmp', 'real', 'only.csv'), 'the only one');
    symlinkSync(join(linked.path, 'tmp', 'real'), join(linked.path, 'tmp', 'alias'), 'junction');
    for (const through of ['tmp/alias/only.csv', 'tmp/alias']) await fails(place(ME, 'close', { place: linked.place, keep: [through] }), 'INVALID_ARGUMENT');
    assert.ok(existsSync(join(linked.path, 'tmp', 'real', 'only.csv')));
    // To name one more adds to it; only an empty list takes it back, and nothing else is taken for one.
    const more = await place(ME, 'open', { project: 'PaperX', task: 'adds-up' });
    put(join(more.path, 'tmp', 'pytest', 'only.csv'), 'the only one'); put(join(more.path, 'out', 'result.csv'), 'a result');
    await place(ME, 'close', { place: more.place, keep: ['tmp/pytest/only.csv'] });
    await place(ME, 'close', { place: more.place, keep: ['out/result.csv'] });
    for (const nothing of [null, '', [' ']]) await fails(place(ME, 'close', { place: more.place, keep: nothing }), 'INVALID_ARGUMENT');
    assert.ok(existsSync(join(more.path, 'tmp', 'pytest', 'only.csv')) && existsSync(join(more.path, 'out', 'result.csv')));
    // What the owner of the folder around it keeps holds for the sub-agent's own close, a file or all of it.
    const lead = await place(ME, 'open', { project: 'PaperX', task: 'keeps-below' });
    const [part, whole] = [await place(ME, 'child', { place: lead.place, name: 'part' }), await place(ME, 'child', { place: lead.place, name: 'whole' })];
    for (const each of [part, whole]) { put(join(each.path, 'tmp', 'pytest', 'only.csv'), each.place); put(join(each.path, 'tmp', 'else.csv'), 'goes'); }
    await place(ME, 'close', { place: lead.place, keep: ['sub/part/tmp/pytest/only.csv', 'sub/whole'] });
    for (const each of [part, whole]) await place(ME, 'close', { place: each.place });
    assert.ok(existsSync(join(part.path, 'tmp', 'pytest', 'only.csv')) && existsSync(join(whole.path, 'tmp', 'pytest', 'only.csv')) && existsSync(join(whole.path, 'tmp', 'else.csv')));
    // Of two folders in one plan, what is said of one leaves what was said of the other.
    const script = join(base, 'again.py'); put(script, 'print(1)');
    const [a, b] = [await place(ME, 'open', { project: 'PaperX', task: 'first' }), await place(ME, 'open', { project: 'PaperX', task: 'second' })];
    for (const each of [a, b]) { put(join(each.path, 'out', 'final.csv'), each.place); put(join(each.path, 'out', 'more.csv'), 'again'); }
    await place(ME, 'close', { place: a.place, keep: ['out/final.csv'], rebuild: [{ path: 'out', by: script }] });
    const plan = await place(ME, 'plan', { places: [a.place, b.place], keep: [join(b.path, 'out', 'final.csv')] });
    assert.deepEqual(plan.targets.map((each) => each.stays), [['out/final.csv'], ['out/final.csv']]);
    await place(ME, 'clean', { plan: plan.plan_id });
    assert.ok(existsSync(join(a.path, 'out', 'final.csv')) && existsSync(join(b.path, 'out', 'final.csv')));
    // Said after a plan was made: the plan does not count any more.
    const late = await place(ME, 'open', { project: 'PaperX', task: 'said-late' });
    put(join(late.path, 'out', 'x.csv'), 'x'); put(join(late.path, 'out', 'y.csv'), 'y');
    const old = await place(ME, 'close', { place: late.place, rebuild: [{ path: 'out', by: script }] });
    await place(ME, 'close', { place: late.place, keep: ['out/x.csv'] });
    assert.match(JSON.stringify(await place(ME, 'clean', { plan: old.plan_id })), /is to stay, as its owner said/);
    assert.ok(existsSync(join(late.path, 'out', 'x.csv')) && existsSync(join(late.path, 'out', 'y.csv')));
  });

  it('a record says who did what to it: a window, the operator, or the service by itself', async () => {
    const story = async (id) => (await places.core('get', { place_id: id, log: true })).log.toReversed().map((each) => [each.action, each.by]);
    const mine = await place(ME, 'open', { project: 'PaperX', task: 'who-did-it' });
    put(join(mine.path, 'out', 'r.csv'), 'r');
    const script = join(base, 'who.py'); put(script, 'print(1)');
    const me = (await places.core('get', { place_id: mine.place })).owner;
    const one = await places.register.get(mine.place);
    await places.register.change(one.id, one.version, 'measured', { files: 1 });
    const plan = await place(ME, 'close', { place: mine.place, rebuild: [{ path: 'out', by: script }] });
    if (plan.targets[0].result === undefined) await place(ME, 'clean', { plan: plan.plan_id });
    assert.deepEqual(await story(mine.place), [['opened', me], ['measured', 'agora'], ['closed', me], ['cleaning', me], ['removed', me]]);
    const theirs = await place(OTHER, 'open', { project: 'PaperX', task: 'who-did-it-2' });
    put(join(theirs.path, 'out', 'only.csv'), 'only here');
    await place(OTHER, 'close', { place: theirs.place });
    const asked = await place(OTHER, 'plan', { place: theirs.place });
    await place(OTHER, 'clean', { plan: asked.plan_id });
    assert.equal((await decide([theirs.place], { plans: await onScreen() })).state, 'removed');
    assert.deepEqual((await story(theirs.place)).slice(-2), [['cleaning', 'operator'], ['removed', 'operator']]);
    // What the operator left to sessions is done with the operator's authority and in the name of the one who did it, however long that is.
    const third = await place(ME, 'open', { project: 'PaperX', task: 'who-did-it-3' });
    put(join(third.path, 'out', 'only.csv'), 'only here');
    await place(ME, 'close', { place: third.place });
    const whole = '助手'.repeat(20);
    const given = await places.operator.plan({ place: third.place });
    assert.equal((await places.operator.clean({ plan: given.plan_id }, whole)).targets[0].result.state, 'removed');
    assert.deepEqual((await story(third.place)).slice(-2), [['cleaning', '助手'.repeat(16)], ['removed', '助手'.repeat(16)]]);
    // Tried in vain by one and carried out by another: in the name of the other.
    const fourth = await place(ME, 'open', { project: 'PaperX', task: 'who-did-it-4' });
    put(join(fourth.path, 'out', 'only.csv'), 'only here');
    await place(ME, 'close', { place: fourth.place });
    const twice = await places.operator.plan({ place: fourth.place });
    const extra = put(join(fourth.path, 'out', 'extra.csv'), 'new');
    assert.equal((await places.operator.clean({ plan: twice.plan_id }, 'helper')).targets[0].result.state, 'stays');
    rmSync(extra);
    assert.equal((await places.operator.clean({ plan: twice.plan_id })).targets[0].result.state, 'removed');
    assert.deepEqual((await story(fourth.place)).slice(-2), [['cleaning', 'operator'], ['removed', 'operator']]);
  });

  it('old versions inside a finished folder go once the user said so to the session that asks, and nothing beside them', async () => {
    config = startConfig({ dataDir, places });
    const paper = join(project, 'report_v2');
    const [first, second] = ['export_1', 'export_2'].map((name) => join(paper, name));
    put(join(first, 'text.docx'), 'first', 48); put(join(second, 'text.docx'), 'second', 48); put(join(paper, 'export_3', 'text.docx'), 'third', 48);
    put(join(project, 'archive', 'export_1', 'text.docx'), 'first', 48);
    put(join(paper, 'README.md'), `The version before is ${first}`, 48); put(join(second, 'build.py'), `open(r"${first}\\text.docx")`, 48);
    const before = (await places.core('policy', {})).policy;
    await service.admin('POST', '/api/v1/places/policy', { policy: { ...before, imported: [{ path: paper, level: 'final', note: 'ProjA final_workdir' }] } });
    try {
      await places.readPolicy(); await places.writeRules(); await places.refreshRefs();
      const copies = [{ from: '.', to: join(project, 'archive', 'export_1') }];
      const held = (await place(ME, 'plan', { paths: [first], copies })).targets[0];
      assert.ok(held.holds.includes('protected: ProjA final_workdir'), JSON.stringify(held));
      assert.match(held.way, /"unprotect":\[".*export_1"\]/i);
      assert.match(JSON.stringify(await does('conv-a', `rm -rf "${first.replaceAll('\\', '/')}"`)), /unprotect/);
      await place(ME, 'config', { unprotect: [first, second], user_said: 'the two old exports may go' });
      assert.doesNotMatch(JSON.stringify(await does('conv-a', `rm -rf "${first.replaceAll('\\', '/')}"`)), /unprotect/);
      assert.match(JSON.stringify(await does('conv-a', `rm -rf "${join(paper, 'export_3').replaceAll('\\', '/')}"`)), /unprotect/);
      const plan = await place(ME, 'plan', { paths: [first], copies });
      assert.equal(plan.targets[0].holds, undefined, JSON.stringify(plan));
      // Without a copy the files that are nowhere else are still asked about.
      assert.match((await place(ME, 'plan', { paths: [second] })).targets[0].holds.join(), /only here/);
      const done = await place(ME, 'clean', { plan: plan.plan_id });
      assert.equal(done.targets[0].result.state, 'removed', JSON.stringify(done));
      assert.deepEqual([existsSync(first), existsSync(second), existsSync(join(paper, 'export_3', 'text.docx'))], [false, true, true]);
      // A single file goes the same way, and what stands beside it stays.
      const old = put(join(paper, 'tracked.zip'), 'old', 48); put(join(paper, 'tracked.docx'), 'new', 48); put(join(project, 'archive', 'tracked.zip'), 'old', 48);
      assert.ok((await place(ME, 'plan', { paths: [old] })).targets[0].holds.includes('protected: ProjA final_workdir'));
      await place(ME, 'config', { unprotect: [old], user_said: 'the old file may go' });
      const single = await place(ME, 'plan', { paths: [old], copies: [{ from: '.', to: join(project, 'archive', 'tracked.zip') }] });
      assert.equal(single.targets[0].holds, undefined, JSON.stringify(single));
      assert.equal((await place(ME, 'clean', { plan: single.plan_id })).targets[0].result.state, 'removed');
      assert.deepEqual([existsSync(old), existsSync(join(paper, 'tracked.docx'))], [false, true]);
      // Something new under the name that was let go is protected as before, in the hook as well.
      const again = `rm -rf "${first.replaceAll('\\', '/')}"`;
      put(join(first, 'text.docx'), 'made anew', 48);
      assert.match(JSON.stringify(await does('conv-a', again)), /unprotect/);
      assert.ok((await place(ME, 'plan', { paths: [first], copies })).targets[0].holds.includes('protected: ProjA final_workdir'));
      // The console shows what is let go, and protects it again.
      const shown_ = await console_.handle({ method: 'GET', path: '/connectors/places' });
      assert.deepEqual(shown_.opened.map((each) => [each.path, each.said]), [[second, 'the two old exports may go']]);
    } finally { config = undefined; await service.admin('POST', '/api/v1/places/policy', { policy: before }); await places.readPolicy(); await places.writeRules(); }
  });

  it('a list made before a project was added says nothing about what that project reads', async () => {
    const at = await place(ME, 'open', { project: 'PaperX', task: 'read-by-another' });
    put(join(at.path, 'tmp', 'x.csv'), 'x');
    const settled = async () => { for (let n = 0; ; n += 1) { const plan = await place(ME, 'plan', { place: at.place }); const holds = (plan.targets[0].holds ?? []).join(); if (!/is being made/.test(holds) || n > 20) return holds; await new Promise((done) => setTimeout(done, 250)); } };
    await place(ME, 'keep', { place: at.place, days: 5, reason: 'for this test' });
    assert.doesNotMatch(await settled(), /named by finished work/);
    const other = join(base, 'Other');
    put(join(other, 'analysis', 'fig.py'), `read("${at.path.replaceAll('\\', '/')}/tmp/x.csv")`);
    const before = (await places.core('policy', {})).policy;
    await service.admin('POST', '/api/v1/places/policy', { policy: { ...before, projects: [...before.projects, { name: 'Other', path: other }] } });
    try {
      assert.match(await settled(), /named by finished work[^,]*fig\.py/);
    } finally { await service.admin('POST', '/api/v1/places/policy', { policy: before }); await places.readPolicy(); }
  });

  it('closing a place takes the temporary files of its sub-agents for temporary', async () => {
    const at = await place(ME, 'open', { project: 'PaperX', task: 'leads' });
    const sub = await place(ME, 'child', { place: at.place, name: 'one' });
    put(join(sub.path, 'tmp', 'half.bin'), 'half');
    assert.equal((await place(ME, 'close', { place: at.place })).targets[0].result.state, 'removed');
    assert.equal(existsSync(at.path), false);
    const other = await place(ME, 'open', { project: 'PaperX', task: 'leads2' });
    const own = await place(ME, 'child', { place: other.place, name: 'one' });
    put(join(own.path, 'out', 'result.csv'), 'the only one');
    assert.match((await place(ME, 'close', { place: other.place })).targets[0].holds.join(), /1 file\(s\).*only here.*sub\/one\/out\/result\.csv/);
  });

  it('C5: a folder moved somewhere else is the same place with the same date', async () => {
    const at = await place(ME, 'open', { project: 'PaperX', task: 'mover', days: 3 });
    const to = join(base, 'archive_elsewhere');
    renameSync(at.path, to);
    const claimed = await place(OTHER, 'claim', { path: to, project: 'PaperX' });
    assert.deepEqual([claimed.place, claimed.path, claimed.until], [at.place, to, at.until]);
    assert.equal((await place(ME, 'close', { place: at.place })).targets[0].result.state, 'removed');
  });

  it('the first round takes over what agents made in a drive root, and no installed program', () => {
    const program = join(base, 'programs', 'agora_viewer');
    put(join(program, 'viewer.exe'));
    for (const name of ['proj_tmp', 'proj_coord_tmp', 'proj_cleanup_1', 'agora_tmp_agy', 'codex_wt', 'agy_runs', 'tmp', 'my_temp', 'wt_a', 'claude_scratch']) assert.equal(agentMade(name, join(base, 'nothing')), true, name);
    for (const name of ['Antigravity', 'Antigravity IDE', 'Grokbot', 'CodeCleaner', 'Codex', 'Games', 'Template', 'attempts', 'userdata']) assert.equal(agentMade(name, join(base, 'nothing')), false, name);
    assert.equal(agentMade('agora_viewer', program), false);
  });

  it('C1, C12: what turns up unregistered is listed once, can be claimed, and is not removed', async () => {
    const stray = join(work, 'PaperX', 'stray');
    put(join(stray, 'a.txt'), 'x', 50);
    await patrol.round();
    const seen = (await console_.handle({ method: 'GET', path: '/connectors/places' })).unclaimed;
    assert.deepEqual(seen.map((each) => each.path), [stray]);
    await patrol.round();
    assert.equal((await console_.handle({ method: 'GET', path: '/connectors/places' })).unclaimed.length, 1);
    assert.ok(existsSync(join(stray, 'a.txt')));
    assert.match((await place(ME, 'plan', { path: stray })).targets[0].decides, /operator|nothing/);
    const claimed = await place(OTHER, 'claim', { place: seen[0].place });
    await fails(place(ME, 'claim', { place: claimed.place }), 'NOT_YOURS');
    // C4: a renamed copy in the project's root.
    put(join(project, 'notes_bak_2.md')); mkdirSync(join(project, 'chapter3'));
    await patrol.round();
    assert.deepEqual((await console_.handle({ method: 'GET', path: '/connectors/places' })).unclaimed.map((each) => each.path), [join(project, 'notes_bak_2.md')]);
    // Seen by the hooks: the window that made it is told.
    const made = join(work, 'PaperX', 'made_by_me');
    guard({ client: 'claude', dataDir, env: {}, input: { session_id: 'conv-a', cwd: project, tool_name: 'Bash', tool_input: { command: `mkdir "${made.replaceAll('\\', '/')}"` } } });
    mkdirSync(made);
    await patrol.round();
    assert.ok((await console_.handle({ method: 'GET', path: '/connectors/places' })).unclaimed.find((each) => each.path === made).maker, 'known by the hook’s note');
  });

  it('a date that came is said once, in check-in and by message, and keep moves it with a reason', async () => {
    const at = await place(ME, 'open', { project: 'PaperX', task: 'late', days: 0.00001 });
    await new Promise((done) => setTimeout(done, 1200));
    await patrol.round();
    const context = { client: 'claude', clientSession: 'conv-a' };
    const caught = await createCoreClient(service.coreUrl)(tokens.claude, 'check_in', {}, context);
    assert.ok(caught.result.places_due.first.some((each) => each.startsWith(at.place)));
    await fails(place(ME, 'keep', { place: at.place }), 'INVALID_ARGUMENT');
    assert.equal((await place(ME, 'keep', { place: at.place, days: 5, reason: 'still running' })).state, 'open');
    await place(ME, 'close', { place: at.place });
    const quiet = await createCoreClient(service.coreUrl)(tokens.codex, 'check_in', {}, { client: 'codex', clientSession: 'thread-1' });
    assert.equal('places_due' in quiet.result, false, 'nothing due, nothing said');
  });

  it('another window’s folder in use is not closed, superseded, planned away or cleaned', async () => {
    const at = await place(OTHER, 'open', { project: 'PaperX', task: 'in-use' });
    put(join(at.path, 'tmp', 'x'));
    for (const [op, args] of [['close', { place: at.place }], ['keep', { place: at.place, reason: 'x' }], ['child', { place: 'plc_nope' }]]) await assert.rejects(place(ME, op, args));
    const plan = await place(ME, 'plan', { place: at.place });
    const done = await place(ME, 'clean', { plan: plan.plan_id });
    assert.equal(done.targets[0].result.state, 'stays');
    assert.ok(existsSync(join(at.path, 'tmp', 'x')));
    busy.push({ pid: 99, name: 'python.exe', text: `python ${key(at.path)}/tmp/x` });
    const own = await place(OTHER, 'close', { place: at.place });
    assert.match(own.targets[0].holds[0], /in use by python\.exe \(99\)/);
    busy.pop();
    assert.equal((await place(OTHER, 'clean', { plan: own.plan_id })).targets[0].result.state, 'removed');
  });

  it('one folder cleaned from two sides at once goes once, and what was made there afterwards stays', async () => {
    const at = await place(ME, 'open', { project: 'PaperX', task: 'twice' });
    for (let n = 0; n < 60; n += 1) put(join(at.path, 'out', `r${n}.csv`), `row ${n}`);
    for (let n = 0; n < 60; n += 1) put(join(project, 'results', 'twice', `r${n}.csv`), `row ${n}`);
    const copies = [{ from: 'out', to: join(project, 'results', 'twice') }];
    await place(ME, 'close', { place: at.place, copies });
    const plans = [await place(ME, 'plan', { place: at.place, copies }), await places.operator.plan({ place: at.place, copies })];
    // A second gateway on the same register, as while the service is being replaced.
    const other = startPlaces({ dataDir, callCore: createCoreClient(service.coreUrl), coreUrl: service.coreUrl, adminToken: () => service.adminToken, tasks: false, temp: join(base, 'temp'), processes: async () => busy });
    await other.readPolicy(); await other.readPlaces();
    const answers = await Promise.allSettled([place(ME, 'clean', { plan: plans[0].plan_id }), place(ME, 'clean', { plan: plans[0].plan_id }), places.operator.clean({ plan: plans[1].plan_id }), other.operator.clean({ plan: plans[1].plan_id })]);
    const states = answers.map((each) => (each.status === 'fulfilled' ? each.value.targets[0].result.state : each.reason.code));
    assert.ok(states.includes('removed'), JSON.stringify(states));
    assert.equal(existsSync(at.path), false);
    assert.equal(readdirSync(join(project, 'results', 'twice')).length, 60, 'the copies it went for are whole');
    const log = (await places.core('get', { place_id: at.place, log: true })).log.filter((each) => each.action === 'removed');
    assert.equal(log.length, 1, JSON.stringify(log));
    // The same name again: the old plans say nothing about the new folder.
    const fresh = await place(ME, 'open', { project: 'PaperX', task: 'twice' });
    put(join(fresh.path, 'out', 'new.csv'), 'new');
    for (const again of [place(ME, 'clean', { plan: plans[0].plan_id }), places.operator.clean({ plan: plans[1].plan_id })]) await again.catch(() => undefined);
    assert.equal(readFileSync(join(fresh.path, 'out', 'new.csv'), 'utf8'), 'new');
  });
});
