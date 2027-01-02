// The register where the work is in the cloud: runs, results and backups on stand-ins for the
// bucket and Drive (folders of this test), with a real control service behind the register.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { openToAnyone } from '../../src/mcp/exec.mjs';
import { createCoreClient } from '../../src/mcp/mcp-server.mjs';
import { secretsIn, secretsInside, startCloud } from '../../src/mcp/place-cloud.mjs';
import { sumOf } from '../../src/mcp/place-disk.mjs';
import { placeConsole } from '../../src/mcp/place-console.mjs';
import { startPlaces } from '../../src/mcp/places.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const base = realpathSync.native(mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-cloud-')));
const dataDir = join(base, 'data');
const store = join(base, 'b2'); const drive = join(base, 'drive'); const project = join(base, 'PaperX');
const put = (path, text = 'x') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); return path; };
const sha1 = (path) => createHash('sha1').update(readFileSync(path)).digest('hex');
const files = (root) => (!existsSync(root) ? [] : readdirSync(root, { recursive: true }).filter((name) => statSync(join(root, name)).isFile()).map((name) => ({ path: name.replaceAll('\\', '/'), size: statSync(join(root, name)).size, sha1: sha1(join(root, name)) })));

let service; let places; let cloud; const tokens = {};
const marks = []; const told = []; const said = []; const open = new Set(); const running = [];
const state = { usage: undefined, timesOut: false, damage: false, machine: new Map() };
const b2 = {
  set: () => true, bucket: () => 'lab',
  // As the real one: one level of names unless all below is asked for.
  list: async (path, { recursive } = {}) => { const during = state.during; state.during = undefined; await during?.(); if (recursive !== true) return { items: existsSync(join(store, path)) ? readdirSync(join(store, path), { withFileTypes: true }).map((each) => ({ path: each.name, dir: each.isDirectory() })) : [] }; return { items: files(join(store, path)).map((each) => ({ ...each, dir: false })) }; },
  cancelUnfinished: async (...given) => { state.cancelled?.push(given); return 1; },
  local: async (args) => { state.late?.(); const named = args.indexOf('--files-from-raw'); if (named > 0) { const to = join(store, args[2].replace('AGORAB2:lab/', '')); for (const name of readFileSync(args[named + 1], 'utf8').split('\n').filter((each) => !each.endsWith('.rclonelink'))) { mkdirSync(join(to, name, '..'), { recursive: true }); cpSync(join(args[1], name), join(to, name)); } return { code: 0, stderr: '' }; } const to = join(store, args[2].replace('AGORAB2:lab/', '')); const from = args[1]; mkdirSync(to, { recursive: true }); cpSync(from, statSync(from).isFile() ? join(to, from.split('\\').pop()) : to, { recursive: true }); if (state.damage) writeFileSync(join(to, files(to)[0].path), 'broken'); return { code: 0, stderr: '' }; },
  removeWaste: async (path, { yes, files: count, looked }) => { assert.equal(yes, true); assert.equal(count, files(join(store, path)).length); if (looked !== undefined) try { assert.equal(await looked(), true); } catch (error) { error.unsent = true; throw error; } rmSync(join(store, path), { recursive: true }); if (state.timesOut) throw Object.assign(new Error('timed out'), { code: 'B2_FAILED', status: 502 }); },
  view: () => ({ usage: state.usage }),
};
const exec = {
  touching: (key) => running.filter((each) => each.key === key || each.key.startsWith(`${key}/`)).map((each) => each.name),
  sums: async (target, path) => state.machine.get(`${target}:${path}`) ?? 'gone',
  dropRun: async (run) => { for (const key of state.machine.keys()) if (key.includes(run)) state.machine.delete(key); return { removed: true, bytes: 10, files: 1 }; },
  drive: { list: async (path) => ({ ...(existsSync(join(drive, path)) ? {} : { gone: true }), entries: files(join(drive, path)).map((each) => ({ Path: each.path, Size: each.size, Hashes: { sha1: each.sha1 } })) }), trash: async (path) => rmSync(join(drive, path), { recursive: true }), open: async (path) => { if (state.mute) throw new Error('no answer'); return open.has(path); } },
};
async function place(who, op, args = {}) {
  const [client, clientSession] = who.split('/');
  const answer = await places.handle(tokens[client], 'place', { op, args }, { client, clientSession });
  if (!answer.ok) throw Object.assign(new Error(`${answer.error.code}: ${answer.error.message}`), answer.error);
  return answer.result;
}
const ME = 'claude/conv-a';
const fails = (promise, code) => assert.rejects(promise, (error) => { assert.equal(error.code, code, error.message); return true; });
let owner; let count = 0;
/** One run, as exec has it on record when it is over. */
async function run(args, { results, exit = 0, verified = true, both = false, name = `run-${count += 1}`, by = owner, check = {}, during } = {}) {
  const entry = { run_id: name, target: 'hpc:pi', run_dir: `/work/${name}`, name, scope: 'PaperX', state: 'running', owner: by, life: cloud.lifeOf(args, results) };
  state.machine.set(`hpc:pi:/work/${name}`, new Map([['logs/run.log', { size: 3, sha1: 'a'.repeat(40) }], ['half.nc', { size: 9, sha1: 'b'.repeat(40) }]]));
  await cloud.started(entry);
  Object.assign(entry, { state: 'done', exit, ...(results === undefined ? {} : { results, important: both, check: { verified, where: 'b2', ...check } }) });
  await during?.(entry);
  let dropped = 0;
  const text = await cloud.ended(entry, { drop: async () => { dropped += 1; state.machine.delete(`hpc:pi:/work/${name}`); return { removed: true, bytes: 12, files: 2 }; } });
  return { entry, text, dropped };
}
const get = async (id) => places.register.get(id);

describe('working places in the cloud', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', 'claude', '--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort), '--no-autostart', 'call', 'get_session']);
    tokens.claude = JSON.parse(readFileSync(join(dataDir, 'identities', 'claude.json'), 'utf8')).token;
    for (const each of [project, store, drive]) mkdirSync(each, { recursive: true });
    await service.admin('POST', '/api/v1/places/policy', { policy: { work_roots: [join(base, '_work')], projects: [{ name: 'PaperX', path: project }], protected: [{ path: 'hpc:~/other_proj', level: 'all', note: 'another subject' }, { path: 'hpc:~/study*', level: 'all', note: 'another subject' }, { path: 'drive:personal_lib', level: 'all', note: 'operator folder' }, { path: 'drive:WORK_DRIVE/70_COORDINATION/_private', level: 'all', note: 'sign-ins' }], space: { 'C:': 0, 'F:': 0 }, read_too: [], tell: 'lead' } });
    const callCore = createCoreClient(service.coreUrl);
    places = startPlaces({ answerMs: () => state.answerMs ?? 90_000, dataDir, callCore, coreUrl: service.coreUrl, adminToken: () => service.adminToken, tasks: false, old: () => ({ marked: (key) => marks.filter((each) => each === key || each.startsWith(`${key}/`) || key.startsWith(`${each}/`)) }), processes: async () => [], temp: join(base, 'temp'), say: (line) => said.push(line), cloud: () => cloud });
    cloud = startCloud({ dataDir, places: () => places, b2, exec: () => exec, sha1Of: (path) => sumOf(path, 'sha1'), say: (line) => said.push(line), tell: async (...one) => { told.push(one); return true; }, hpc: () => ({ homeOf: (target) => (/^pi(@|$)/.test(target) ? '/home/u' : undefined), quotas: async () => [{ name: 'pi', percent: 95 }] }) });
    await places.readPolicy();
    const who = (await callCore(tokens.claude, 'place_use', { do: 'who' }, { client: 'claude', clientSession: 'conv-a' })).result;
    owner = { session_id: who.session_id, label: who.label, window: who.window };
  });
  after(async () => { await service.stop(); await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

  it('C8: every run is registered with its owner, a trial of seven days unless it says otherwise', async () => {
    put(join(store, '40_RUNS/2027-01/a/out.nc'), 'new');
    const { entry, text, dropped } = await run({}, { results: '40_RUNS/2027-01/a' });
    assert.equal(dropped, 0, 'without clean_when_done nothing goes by itself');
    assert.equal(text, '');
    const folder = await get(entry.place); const results = await get(entry.results_place);
    assert.deepEqual([folder.state, folder.owner, folder.kind, results.kind, results.state], ['closed', owner.window, 'trial', 'trial', 'open']);
    assert.ok(Math.abs(Date.parse(results.expires_at) - Date.now() - 7 * 86_400_000) < 60_000);
    for (const bad of [[{ keep: 'maybe' }], [{ clean_when_done: 'yes' }], [{ keep: 'final' }]]) assert.throws(() => cloud.lifeOf(...bad), { code: 'INVALID_ARGUMENT' });
  });

  it('a run that said so loses its work folder at the end, and only when its results are kept', async () => {
    put(join(store, '40_RUNS/b/out.nc'), 'b');
    const good = await run({ clean_when_done: true }, { results: '40_RUNS/b' });
    assert.deepEqual([good.dropped, (await get(good.entry.place)).state, (await get(good.entry.results_place)).state], [1, 'removed', 'open']);
    assert.match(good.text, /as said when it was handed in/);
    const unsure = await run({ clean_when_done: true }, { results: '40_RUNS/b2', verified: false });
    assert.deepEqual([unsure.dropped, (await get(unsure.entry.place)).state], [0, 'closed']);
    const broke = await run({ clean_when_done: true, keep: 'trial' }, { exit: 1 });
    assert.equal(broke.dropped, 0, 'a run that failed is for its owner to look at');
  });

  it('results kept on the machine are registered where they are: what is said of them holds for the folder around them', async () => {
    const { entry } = await run({ keep: 'trial' }, { results: '40_RUNS/kept', verified: false, check: { kept: true, kept_at: 'pi:/work/run-kept/results', where: 'hpc' }, name: 'run-kept', during: async () => state.machine.get('hpc:pi:/work/run-kept').set('results/only.csv', { size: 4, sha1: 'c'.repeat(40) }) });
    assert.equal((await get(entry.results_place)).location, 'hpc:pi:/work/run-kept/results');
    await place(ME, 'close', { place: entry.results_place, keep: ['only.csv'] });
    const held = await place(ME, 'plan', { place: entry.place });
    assert.match(held.targets[0].holds.join(), /results\/only\.csv is to stay/);
    await place(ME, 'clean', { plan: held.plan_id });
    assert.ok(state.machine.has('hpc:pi:/work/run-kept'));
    await place(ME, 'close', { place: entry.results_place, keep: [] });
    // Marked to stay at the console: the folder around it stays too, whoever orders it.
    marks.push('hpc:pi:/work/run-kept/results');
    assert.match((await places.operator.plan({ place: entry.place })).targets?.[0].holds.join() ?? '', /set it to stay at the console/);
    marks.length = 0;
    // The folder of a run goes whole: what is registered in it is not planned by itself.
    assert.match((await place(ME, 'plan', { place: entry.results_place })).targets[0].holds.join(), new RegExp(`lies in the folder of its run \\(${entry.place}\\)`));
    assert.ok(state.machine.has('hpc:pi:/work/run-kept'));
    await place(ME, 'clean', { plan: (await place(ME, 'plan', { place: entry.place })).plan_id });
    assert.deepEqual([state.machine.has('hpc:pi:/work/run-kept'), (await get(entry.place)).state, (await get(entry.results_place)).state], [false, 'removed', 'removed']);
  });

  it('what only the bucket holds is not removed from it unawares', async () => {
    const remove = (path, more = {}) => cloud.removing(path, { yes: true, ...more }).then((found) => { found.over(); return undefined; }, (error) => error);
    for (const name of ['a.nc', 'sub/b.nc', 'c.nc']) { put(join(store, '40_RUNS', 'twice', name), name); put(join(drive, '40_RUNS', 'twice', name), name); }
    assert.equal(await remove('40_RUNS/twice'), undefined, 'Drive has all of it');
    // One is missing there, one has another content of the same size.
    rmSync(join(drive, '40_RUNS', 'twice', 'c.nc')); put(join(drive, '40_RUNS', 'twice', 'a.nc'), 'A.nc');
    const refused = await remove('40_RUNS/twice');
    assert.equal(refused.code, 'ONLY_COPY'); assert.match(refused.message, /^2 of 3 files, 1 MB, are not on Drive .*: (a\.nc, c\.nc|c\.nc, a\.nc)\./);
    assert.equal((await remove('40_RUNS/twice', { only_copy: 1 })).code, 'ONLY_COPY', 'another number than the one that was said');
    assert.equal(await remove('40_RUNS/twice', { only_copy: 2 }), undefined);
    assert.deepEqual([(await cloud.removing('40_RUNS/twice')).only_copy, /^2 of 3 /.test((await cloud.removing('40_RUNS/twice')).note)], [2, true], 'the preview says it');
    // However the path is written, the same folder is looked at.
    for (const path of ['content//drive/MyDrive/40_RUNS/twice', '/MyDrive/40_RUNS//twice/']) assert.match((await remove(path)).message, /^2 of 3 files/, path);
    // As large there and without a check value is no proof that it is the same.
    const plain = exec.drive.list;
    exec.drive.list = async (path) => ({ entries: (await plain(path)).entries.map((each) => ({ ...each, Hashes: {} })) });
    try { assert.match((await remove('40_RUNS/twice')).message, /^3 of 3 files.* 2 of them are as large there, without a check value/); } finally { exec.drive.list = plain; }
    // A bucket that cannot be listed whole lets nothing go.
    const whole = b2.list;
    for (const short of [async () => { throw new Error('timed out'); }, async (...given) => ({ ...await whole(...given), more: 5 })]) { b2.list = short; try { assert.equal((await remove('40_RUNS/twice', { only_copy: 2 })).code, 'NOT_LISTED'); } finally { b2.list = whole; } }
    const list = exec.drive.list; exec.drive.list = async () => undefined;
    try { assert.match((await remove('40_RUNS/twice')).message, /could not be read.*only the operator/); assert.equal((await remove('40_RUNS/twice', { only_copy: 'unread' })).code, 'ONLY_COPY', 'not by a session’s word'); assert.equal(await remove('40_RUNS/twice', { only_copy: 'unread', operator: true }), undefined); } finally { exec.drive.list = list; }
    // Right before it goes it is read once more: as large as before, and another content.
    const held = await cloud.removing('40_RUNS/twice', { yes: true, only_copy: 2 });
    assert.equal(await held.same(), true);
    put(join(store, '40_RUNS', 'twice', 'a.nc'), 'B.nc'); assert.equal(await held.same(), false);
    // While it goes, nothing else is removed for the sake of this copy, however it is written.
    const leans = () => places.core('vouch', { for_key: 'drive:40_RUNS/twice', by_key: 'b2:lab/40_RUNS/twice/sub', plan_id: 'pln_c000000001', state: 'planned' });
    await assert.rejects(leans(), { code: 'COPY_GOES' });
    await places.core('vouch', { for_key: 'drive:40_RUNS/twice', by_key: 'b2:lab/40_RUNS/twice/sub', plan_id: 'pln_c000000001', state: 'dropped' });
    assert.match((await cloud.same(store, '', 'b2:lab/MyDrive/40_RUNS/twice', [])).fault, /is being removed itself/);
    held.over(); await leans();
    // And the other way round: something leans on it by now.
    assert.equal((await remove('40_RUNS/twice', { only_copy: 2 })).code, 'STAYS');
    await places.core('vouch', { for_key: 'drive:40_RUNS/twice', by_key: 'b2:lab/40_RUNS/twice/sub', plan_id: 'pln_c000000001', state: 'dropped' });
    // Sealed data further down in it.
    put(join(store, '40_RUNS', 'twice', 'deep', '80_SEALED', 'x.nc'), 'x'); assert.match((await remove('40_RUNS/twice', { only_copy: 3 })).message, /holds sealed data/);
    for (const at of [store, drive]) rmSync(join(at, '40_RUNS', 'twice'), { recursive: true });
  });
  it('a removal asked for directly leaves what is registered, kept, protected or finished', async () => {
    const b2Remove = (path) => cloud.removing(path, { yes: true, only_copy: 1 }).then((found) => { found.over(); return undefined; }, (error) => error.code);
    const there = (action, path, { account } = {}) => cloud.removingThere({ target: account === undefined ? 'pi' : `pi@${account}`, paths: [path.startsWith('/') ? path : `/home/u/${path.replace('~/', '')}`], action, yes: true }).then((found) => { found.over(true); return undefined; }, (error) => error.code);
    const runClean = async (run_id) => (await cloud.before('compute_exec', { target: 'hpc:pi', op: 'clean', args: { run_id, yes: true } }))?.code;
    for (const at of ['direct/a', 'direct/fin/deep', 'direct/held']) put(join(store, '40_RUNS', at, 'x.nc'), at);
    const one = await place(ME, 'open', { location: 'b2:lab/40_RUNS/direct/a', project: 'PaperX', kind: 'trial' });
    await place(ME, 'open', { location: 'b2:lab/40_RUNS/direct/fin', project: 'PaperX', kind: 'final' });
    // Nobody's business of the register's: it goes as before.
    assert.deepEqual([await b2Remove('40_RUNS/waste/old'), await there('delete', 'agora/work/old'), await there('move', '~/agora/old'), await runClean('run-unknown')], [undefined, undefined, undefined, undefined]);
    // Registered, by every way to write it, below and above it.
    for (const path of ['40_RUNS/direct/a', '/content/drive/MyDrive/40_RUNS//direct/a/', 'MyDrive\\40_RUNS\\direct\\a']) assert.equal(await b2Remove(path), 'BY_PLACE', path);
    assert.equal(await b2Remove('40_RUNS/x/../direct/a'), 'INVALID_ARGUMENT');
    assert.match((await cloud.removing('40_RUNS/direct/a').catch((error) => error)).message, new RegExp(`place plan \\{place: "${one.place}"\\}`));
    assert.equal(await b2Remove('40_RUNS/direct'), 'BY_PLACE');
    assert.equal(await b2Remove('40_RUNS/direct/a/part'), undefined, 'a part of one’s own trial');
    assert.deepEqual([await b2Remove('40_RUNS/direct/fin/deep'), await b2Remove('80_SEALED/a/b')], ['STAYS', 'STAYS']);
    // Set to stay at the console: at it, above it, below it.
    marks.push('b2:lab/40_RUNS/direct/a');
    for (const path of ['40_RUNS/direct/a', '40_RUNS/direct', '40_RUNS/direct/a/part']) assert.equal(await b2Remove(path), 'STAYS', path);
    assert.equal(await b2Remove('40_RUNS/direct/held'), undefined);
    marks.length = 0;
    // The supercomputer: another subject, and a run whose folder is kept. An account is a way in, not another place.
    const { entry } = await run({}, { name: 'run-direct' });
    assert.deepEqual([await there('delete', 'other_proj'), await there('delete', '/home/u/other_proj/a'), await there('move', '~/study_2024')], ['STAYS', 'STAYS', 'STAYS']);
    assert.deepEqual([await there('delete', '/work/run-direct'), await there('delete', '/work/run-direct', { account: 'other' }), await there('move', '/work/run-direct')], ['BY_PLACE', 'BY_PLACE', undefined]);
    assert.equal(await runClean('run-direct'), undefined, 'its own command, for a run nothing was said of');
    await places.operator.keep({ place: entry.place, days: 30, reason: 'read again' });
    assert.deepEqual([await runClean('run-direct'), await there('delete', '/work/run-direct/logs'), await there('move', '/work/run-direct')], ['STAYS', 'STAYS', 'STAYS']);
    // The copy for whose sake another one went.
    await places.core('vouch', { for_key: 'f:/gone/x', by_key: 'b2:lab/40_RUNS/relied/x', plan_id: 'pln_0000000001', state: 'done' });
    assert.deepEqual([await b2Remove('40_RUNS/relied/x/y'), await b2Remove('40_RUNS/relied'), await b2Remove('40_RUNS/relied2')], ['STAYS', 'STAYS', undefined]);
    // Written as below MyDrive it is the same copy, for a plan as well; and it is registered by one name.
    put(join(store, '40_RUNS', 'relied', 'x', 'f.nc'));
    assert.match(JSON.stringify(await place(ME, 'plan', { path: 'b2:lab/MyDrive/40_RUNS/relied/x' })), /"path":"b2:lab\/40_RUNS\/relied\/x".*this copy is why/);
    // The path the machine makes of it counts like the one that was given; while it goes, nothing leans on it, by whichever account.
    await assert.rejects(cloud.removingThere({ target: 'pi', paths: ['/home/u/agora/link', '/work/run-direct'], action: 'delete' }), { code: 'STAYS' });
    const going = await cloud.removingThere({ target: 'pi@other', paths: ['/work/free'], action: 'delete', yes: true });
    const leans = () => places.core('vouch', { for_key: 'f:/gone/y', by_key: 'hpc:pi:/work/free/out', plan_id: 'pln_0000000002', state: 'planned' });
    await assert.rejects(leans(), { code: 'COPY_GOES' });
    await places.core('vouch', { for_key: 'f:/gone/y', by_key: 'hpc:pi:/work/free/out', plan_id: 'pln_0000000002', state: 'dropped' });
    going.over(true); await leans(); assert.equal(await there('delete', '/work/free', { account: 'third' }), 'STAYS');
    // More is registered in one store than can be read at once: nothing goes there, and elsewhere all goes on.
    const { cut } = places; places.cut = (store) => store === 'hpc';
    try { assert.deepEqual([await there('delete', 'agora/work/old'), await b2Remove('40_RUNS/waste/old')], ['REGISTER_UNREAD', undefined]); } finally { places.cut = cut; }
    // Nobody answers: nothing goes, and nothing else is held up.
    const { readPlaces } = places; places.readPlaces = async () => { throw new Error('no core'); };
    try { assert.deepEqual([await b2Remove('40_RUNS/waste/old'), await cloud.before('b2_call', { op: 'list', args: { path: '40_RUNS' } })], ['REGISTER_UNREAD', undefined]); } finally { places.readPlaces = readPlaces; }
  });

  it('a copy a part went for stays one, however often the plan is tried again', async () => {
    const mine = await place(ME, 'open', { location: 'b2:lab/40_RUNS/parted/r', project: 'PaperX', kind: 'trial' });
    for (const at of [store, drive]) for (const name of ['a.nc', 'b.nc']) put(join(at, '40_RUNS', 'parted', 'r', name), name);
    await place(ME, 'close', { place: mine.place });
    const plan = () => place(ME, 'plan', { place: mine.place, copies: ['drive:40_RUNS/parted/r'] });
    const leaning = async () => (await places.core('relied_on', { key: 'drive:40_RUNS/parted/r' })).for.length;
    const whole = b2.removeWaste;
    try {
      // Refused before anything was asked to go: nothing leans on the copy, though another file came in.
      b2.removeWaste = async () => { put(join(store, '40_RUNS', 'parted', 'r', 'c.nc')); throw Object.assign(new Error('it changed'), { code: 'CHANGED', unsent: true }); };
      assert.equal((await places.operator.clean({ plan: (await plan()).plan_id })).targets[0].result.state, 'stays'); assert.equal(await leaning(), 0);
      rmSync(join(store, '40_RUNS', 'parted', 'r', 'c.nc'));
      // One of two goes, and then it breaks off.
      b2.removeWaste = async () => { rmSync(join(store, '40_RUNS', 'parted', 'r', 'a.nc')); throw Object.assign(new Error('broke off'), { code: 'B2_FAILED' }); };
      const { plan_id } = await plan();
      for (const _ of [1, 2, 3]) { const { result } = (await places.operator.clean({ plan: plan_id })).targets[0]; assert.equal(result.state, 'stays', JSON.stringify(result)); assert.equal(await leaning(), 1); }
    } finally { b2.removeWaste = whole; }
    // The register does not answer in the middle: the folder is taken up again by the rounds and does not hang.
    const { readPlaces } = places; const second = await plan();
    places.readPlaces = async () => { const list = await readPlaces(); if (list.some((each) => each.id === mine.place && each.state === 'cleaning')) throw new Error('timed out'); return list; };
    try { assert.match(JSON.stringify(await places.operator.clean({ plan: second.plan_id })), /timed out/); } finally { places.readPlaces = readPlaces; }
    assert.equal((await get(mine.place)).state, 'closed');
    assert.equal((await places.operator.clean({ plan: (await plan()).plan_id })).targets[0].result.state, 'removed');
    // A folder on the supercomputer named as its own copy by another account.
    const { entry } = await run({}, { name: 'run-own-copy' });
    state.machine.set('hpc:pi@other:/work/run-own-copy', state.machine.get('hpc:pi:/work/run-own-copy'));
    assert.match(JSON.stringify(await place(ME, 'plan', { place: entry.place, copies: ['hpc:pi@other:/work/run-own-copy'] })), /lies in what is to go, or around it/);
  });

  it('what is said to stay while the folder is being looked at is heard', async () => {
    put(join(store, '40_RUNS/meanwhile/r.nc'), 'r'); put(join(drive, '40_RUNS/meanwhile/r.nc'), 'r');
    const one = await place(ME, 'open', { location: 'b2:lab/40_RUNS/meanwhile', project: 'PaperX', kind: 'trial' });
    await place(ME, 'close', { place: one.place });
    const plan = await place(ME, 'plan', { place: one.place, copies: [{ to: 'drive:40_RUNS/meanwhile' }] });
    state.during = () => place(ME, 'close', { place: one.place, keep: ['r.nc'] });
    const done = await places.operator.clean({ plan: plan.plan_id });
    assert.match(JSON.stringify(done), /r\.nc is to stay, as its owner said meanwhile/);
    assert.ok(existsSync(join(store, '40_RUNS/meanwhile/r.nc')));
    assert.notEqual((await get(one.place)).state, 'cleaning');
  });

  it('an order that was taken back while the folder was looked at is not carried out, up to the last moment', async () => {
    put(join(store, '40_RUNS/backed/r.nc'), 'r'); put(join(drive, '40_RUNS/backed/r.nc'), 'r');
    const one = await place(ME, 'open', { location: 'b2:lab/40_RUNS/backed', project: 'PaperX', kind: 'trial' });
    await place(ME, 'close', { place: one.place });
    const leaning = async () => (await places.core('relied_on', { key: 'drive:40_RUNS/backed' })).for.length;
    for (const turns of [0, 1]) {
      let asked = 0;
      const plan = await place(ME, 'plan', { place: one.place, copies: [{ to: 'drive:40_RUNS/backed' }] });
      const done = await places.operator.clean({ plan: plan.plan_id }, undefined, () => (asked += 1) <= turns);
      assert.match(JSON.stringify(done), /something else was said of it while it was looked at/);
      assert.deepEqual([asked, existsSync(join(store, '40_RUNS/backed/r.nc')), (await get(one.place)).state, await leaning()], [turns + 1, true, 'closed', 0]);
    }
    const last = await place(ME, 'plan', { place: one.place, copies: [{ to: 'drive:40_RUNS/backed' }] });
    assert.equal((await places.operator.clean({ plan: last.plan_id })).targets[0].result.state, 'removed');
  });

  it('an empty folder of Drive is there: its owner or the operator is asked, and gone is only what is gone', async () => {
    const empty = join(drive, 'TOP/10_RAW/18_PRODUCTS/empty');
    mkdirSync(join(empty, 'inner'), { recursive: true });
    const plan = () => place(ME, 'plan', { path: 'drive:TOP/10_RAW/18_PRODUCTS/empty' });
    const { rules } = places; places.rules = () => ({ ...rules(), cloud_tops: ['drive:TOP'] });
    try {
      const made = await plan();
      assert.match(JSON.stringify(made), /"size":"0 MB, 0 files".*the operator/);
      const asked = await place(ME, 'clean', { plan: made.plan_id });
      assert.deepEqual([asked.targets[0].result.state, existsSync(empty)], ['asked', true]);
      const waits = places.places().find((each) => each.key === 'drive:TOP/10_RAW/18_PRODUCTS/empty') ?? (await places.readPlaces()).find((each) => each.key === 'drive:TOP/10_RAW/18_PRODUCTS/empty');
      assert.deepEqual([waits.state, waits.data.ask.plan_id], ['asking', made.plan_id]);
      // One that is made where nothing was is another than the nothing that was planned away.
    const nothing = await place(ME, 'plan', { path: 'drive:TOP/10_RAW/18_PRODUCTS/later' });
    mkdirSync(join(drive, 'TOP/10_RAW/18_PRODUCTS/later'), { recursive: true });
    assert.match(JSON.stringify(await place(ME, 'clean', { plan: nothing.plan_id })), /asked|changed since the plan/);
    assert.ok(existsSync(join(drive, 'TOP/10_RAW/18_PRODUCTS/later')));
    // Drive says yes and does nothing: it is not written down as gone.
      const { trash } = exec.drive;
      exec.drive.trash = async () => undefined;
      try { assert.match(JSON.stringify(await places.operator.clean({ plan: (await plan()).plan_id })), /the folder is still there/); } finally { exec.drive.trash = trash; }
      assert.notEqual((await get(waits.id)).state, 'removed');
      assert.equal((await places.operator.clean({ plan: (await plan()).plan_id })).targets[0].result.state, 'removed');
      assert.equal(existsSync(empty), false);
      assert.match(JSON.stringify(await plan()), /nothing is there/);
    } finally { places.rules = rules; }
  });

  it('a clearing that takes long is answered meanwhile, and the same call tells how it went', async () => {
    put(join(store, '40_RUNS/long/r.nc'), 'r');
    const { entry } = await run({}, { results: '40_RUNS/long' });
    await place(ME, 'close', { place: entry.results_place });
    const { plan_id } = await place(ME, 'plan', { place: entry.results_place });
    let go; const held = new Promise((done) => { go = done; });
    const whole = b2.removeWaste; let orders = 0;
    b2.removeWaste = async (...given) => { orders += 1; await held; return whole(...given); };
    try {
      state.answerMs = 200;
      for (let turn = 0; turn < 2; turn += 1) { const said = await place(ME, 'clean', { plan: plan_id }); assert.deepEqual([said.state, /needs no second order/.test(said.note)], ['going', true], JSON.stringify(said)); }
      go(); state.answerMs = undefined;
      for (let turn = 0; turn < 3; turn += 1) assert.equal((await place(ME, 'clean', { plan: plan_id })).targets[0].result.state, 'removed');
      assert.deepEqual([orders, existsSync(join(store, '40_RUNS/long/r.nc'))], [1, false]);
    } finally { b2.removeWaste = whole; state.answerMs = undefined; go(); }
  });

  it('what is said at the last moment counts, and one order does not take the word out of another’s mouth', async () => {
    put(join(drive, 'TOP/40_RUNS/word/r.nc'), 'w');
    const held = await places.register.add({ root: 'drive:TOP/40_RUNS/word', key: 'drive:TOP/40_RUNS/word', store: 'drive', kind: 'trial', project: 'PaperX', state: 'closed', transition: true });
    const { rules } = places; places.rules = () => ({ ...rules(), cloud_tops: ['drive:TOP'] });
    try {
      const plan = async () => (await places.operator.plan({ place: held.id })).plan_id;
      // Asked before anything is waited for, and once more right before it goes.
      let asked = 0;
      const said = (await places.operator.clean({ plan: await plan() }, undefined, () => { asked += 1; return asked < 2; })).targets[0].result;
      assert.deepEqual([said.state, said.holds, asked, existsSync(join(drive, 'TOP/40_RUNS/word/r.nc')), (await get(held.id)).state], ['stays', ['something else was said of it while it was looked at'], 2, true, 'closed']);
      // A path that is protected again while it is under way holds it too.
    const own = places.rules; let looked = 0;
    const sealed = await plan();
    places.rules = () => { const now_ = own(); looked += 1; return looked < 2 ? now_ : { ...now_, protected: [...now_.protected, { key: 'drive:top/40_runs/word', level: 'keep', note: 'back again' }, { key: 'drive:TOP/40_RUNS/word', level: 'keep', note: 'back again' }] }; };
    try { const kept = (await places.operator.clean({ plan: sealed })).targets[0].result; assert.deepEqual([kept.state, /back again/.test(kept.holds.join())], ['stays', true], JSON.stringify(kept)); } finally { places.rules = own; }
    assert.ok(existsSync(join(drive, 'TOP/40_RUNS/word/r.nc')));
    // Another session that tries the same plan is refused, and the operator's change of mind still counts.
      const id = await plan();
      let wanted = true;
      const going = places.operator.clean({ plan: id }, undefined, () => wanted);
      const tried = places.cloud().clean(id, { session_id: 'ses_other', window: 'x' }).catch((error) => error.code);
      wanted = false;
      assert.deepEqual([await tried, (await going).targets[0].result.state, existsSync(join(drive, 'TOP/40_RUNS/word/r.nc'))], ['NOT_YOURS', 'stays', true]);
      assert.equal((await places.operator.clean({ plan: await plan() })).targets[0].result.state, 'removed');
    } finally { places.rules = rules; }
  });

  it('two copies that each name the other do not both go, however their paths are written', async () => {
    for (const name of ['a', 'b']) put(join(store, '40_RUNS/pair', name, 'r.nc'), 'same');
    const ids = [];
    for (const name of ['a', 'b']) {
      const at = `b2:lab/content/drive/MyDrive/40_RUNS/pair/${name}`;
      const held = await places.register.add({ root: at, key: at, store: 'b2', kind: 'trial', project: 'PaperX', state: 'closed', transition: true });
      assert.equal((await places.register.find(`b2:lab/40_RUNS/pair/${name}`)).id, held.id, 'registered by its one name');
      ids.push(held.id);
    }
    const plans = [];
    for (const [id, other] of [[ids[0], 'b'], [ids[1], 'a']]) plans.push(await places.operator.plan({ place: id, copies: [{ to: `b2:lab/MyDrive/40_RUNS/pair/${other}` }] }));
    await Promise.all(plans.map((each) => places.operator.clean({ plan: each.plan_id })));
    assert.equal(['a', 'b'].filter((name) => existsSync(join(store, '40_RUNS/pair', name, 'r.nc'))).length, 1);
  });

  it('what a new result takes the place of waits to be cleared, and goes with its owner’s word', async () => {
    put(join(store, '40_RUNS/old/o.nc'), 'old'); put(join(store, '40_RUNS/new/o.nc'), 'better');
    const old = await run({}, { results: '40_RUNS/old' });
    const failed = await run({ supersedes: old.entry.run_id }, { results: '40_RUNS/new', verified: false });
    assert.match(failed.text, /not confirmed/);
    assert.equal((await get(old.entry.results_place)).state, 'open');
    const next = await run({ supersedes: old.entry.run_id }, { results: '40_RUNS/new' });
    assert.equal((await get(old.entry.results_place)).superseded_by, next.entry.results_place);
    const plan = await place(ME, 'plan', { place: old.entry.results_place });
    assert.match(plan.targets[0].decides, /^you/, JSON.stringify(plan));
    assert.match(plan.targets[0].after, /no way back/);
    running.push({ key: 'b2:lab/40_RUNS/old', name: 'reader (run-9)' });
    assert.match((await place(ME, 'clean', { plan: plan.plan_id })).targets[0].result.holds[0], /reader/);
    running.pop();
    // A plan is carried out once: asked again it says how it went, and a new one is where it is tried again.
    const told = await place(ME, 'clean', { plan: plan.plan_id });
    assert.deepEqual([told.targets[0].result.state, /make a new plan/.test(told.note), existsSync(join(store, '40_RUNS/old'))], ['stays', true, true]);
    const again = await place(ME, 'plan', { place: old.entry.results_place });
    assert.equal((await place(ME, 'clean', { plan: again.plan_id })).targets[0].result.state, 'removed');
    assert.equal(existsSync(join(store, '40_RUNS/old')), false);
    assert.ok(existsSync(join(store, '40_RUNS/new/o.nc')));
    const last = await run({ keep: 'final' }, { results: '40_RUNS/final1', both: true });
    const after_ = await run({ keep: 'final', supersedes: last.entry.run_id }, { results: '40_RUNS/new', both: false });
    assert.match(after_.text, /on B2 and on Drive/);
    // Supporting results and final ones stay until the operator lets them go, whatever is newer; a run that failed takes nobody's place.
    put(join(store, '40_RUNS/table/t.csv'), 'table');
    const table = await run({ keep: 'support' }, { results: '40_RUNS/table' });
    const broke = await run({ supersedes: table.entry.run_id }, { results: '40_RUNS/new', exit: 1 });
    assert.match(broke.text, /did not end well/);
    assert.equal((await get(table.entry.results_place)).superseded_by, undefined);
    const newer = await run({ keep: 'support', supersedes: table.entry.run_id }, { results: '40_RUNS/new' });
    assert.match(newer.text, /until the operator lets it go/);
    assert.equal((await get(table.entry.results_place)).state, 'kept');
    assert.match((await place(ME, 'plan', { place: table.entry.results_place })).targets[0].decides, /^the operator/);
  });

  it('a run’s folder does not go by itself once something else relies on it, or a copy was not really compared', async () => {
    const vouch = (entry) => places.core('vouch', { for_key: 'f:/work/gone', by_key: `hpc:pi:${entry.run_dir}/stage`, plan_id: 'pln_x', state: 'done' });
    const relied = await run({ clean_when_done: true }, { during: vouch });
    assert.deepEqual([relied.dropped, (await get(relied.entry.place)).state], [0, 'closed']);
    assert.match(relied.text, /it is the one that stays/);
    put(join(store, '40_RUNS/sized/o.nc'), 'o');
    const sized = await run({ clean_when_done: true }, { results: '40_RUNS/sized', check: { by_size_only: 1 } });
    assert.deepEqual([sized.dropped, (await get(sized.entry.place)).state], [0, 'closed']);
    assert.match(sized.text, /by their size alone/);
    const inner = await run({ clean_when_done: true }, { during: async (entry) => places.register.add({ root: `hpc:pi:${entry.run_dir}/fig`, key: `hpc:pi:${entry.run_dir}/fig`, store: 'hpc', kind: 'support', owner }) });
    assert.deepEqual([inner.dropped, (await get(inner.entry.place)).state], [0, 'closed']);
  });

  it('in the cloud a folder goes whole: not when something in it is protected, finished, or to stay', async () => {
    for (const name of ['paper/p.nc', 'rest/r.nc']) { put(join(store, '40_RUNS/whole', name), name); put(join(drive, '40_RUNS/whole', name), name); }
    const one = await place(ME, 'open', { location: 'b2:lab/40_RUNS/whole', project: 'PaperX', kind: 'trial' });
    await place(ME, 'close', { place: one.place, keep: ['paper'] });
    const copies = [{ to: 'drive:40_RUNS/whole' }];
    const kept = await place(ME, 'plan', { place: one.place, copies });
    assert.match(kept.targets[0].holds.join(), /goes whole, and paper is to stay/);
    assert.equal((await place(ME, 'clean', { plan: kept.plan_id })).targets[0].result.state, 'stays');
    // A plan from before something was said to stay does not count.
    const early = await place(ME, 'open', { location: 'b2:lab/40_RUNS/whole/rest', project: 'PaperX', kind: 'trial' });
    const old = await place(ME, 'plan', { place: early.place, copies: [{ to: 'drive:40_RUNS/whole/rest' }] });
    await place(ME, 'close', { place: early.place, keep: ['r.nc'] });
    assert.match(JSON.stringify(await place(ME, 'clean', { plan: old.plan_id })), /r\.nc is to stay/);
    assert.ok(existsSync(join(store, '40_RUNS/whole/rest/r.nc')));
    await place(ME, 'close', { place: early.place, keep: [] });
    // Said once, it holds until it is taken back.
    await place(ME, 'close', { place: one.place });
    assert.match((await place(ME, 'plan', { place: one.place, copies })).targets[0].holds.join(), /paper is to stay/);
    await place(ME, 'close', { place: one.place, keep: [] });
    const inner = await place(ME, 'open', { location: 'b2:lab/40_RUNS/whole/paper', project: 'PaperX', kind: 'final' });
    assert.match((await place(ME, 'plan', { place: one.place, copies })).targets[0].holds.join(), /holds 1 place/);
    await places.register.change(inner.place, (await get(inner.place)).version, 'removed', { state: 'removed' });
    const before = (await places.core('policy', {})).policy;
    await service.admin('POST', '/api/v1/places/policy', { policy: { ...before, protected: [{ path: 'b2:lab/40_RUNS/whole/paper', level: 'keep', note: 'the paper' }] } });
    assert.match((await place(ME, 'plan', { place: one.place, copies })).targets[0].holds.join(), /holds what is protected/);
    await service.admin('POST', '/api/v1/places/policy', { policy: before });
    assert.ok(existsSync(join(store, '40_RUNS/whole/paper/p.nc')));
    const free = await place(ME, 'plan', { place: one.place, copies });
    // It was there before it was registered: the operator's to let go, and then it goes.
    assert.match(free.targets[0].decides, /^the operator/);
    const last = await places.operator.plan({ place: one.place, copies });
    assert.equal((await places.operator.clean({ plan: last.plan_id })).targets[0].result.state, 'removed');
  });

  it('a removal the service was stopped in is settled by what is there', async () => {
    for (const [name, there] of [['halfway', true], ['gone', false]]) {
      if (there) put(join(store, '40_RUNS', name, 'o.nc'), 'o');
      const key = `b2:lab/40_RUNS/${name}`;
      const made = await places.register.add({ root: key, key, store: 'b2', kind: 'trial', state: 'closed', owner });
      await places.register.change(made.id, made.version, 'cleaning', { state: 'cleaning' });
      await places.readPlaces(); await cloud.round({});
      assert.equal((await get(made.id)).state, there ? 'closed' : 'removed');
    }
  });

  it('A7: a removal that timed out is asked about, not made twice; one that changed is not made', async () => {
    put(join(store, '40_RUNS/slow/o.nc'), 's');
    const one = await run({}, { results: '40_RUNS/slow' });
    await place(ME, 'close', { place: one.entry.results_place });
    const plan = await place(ME, 'plan', { place: one.entry.results_place });
    put(join(store, '40_RUNS/slow/late.nc'), 'l');
    assert.equal((await place(ME, 'clean', { plan: plan.plan_id })).targets[0].result.code, 'CHANGED');
    const again = await place(ME, 'plan', { place: one.entry.results_place });
    state.timesOut = true;
    assert.equal((await place(ME, 'clean', { plan: again.plan_id })).targets[0].result.state, 'removed');
    state.timesOut = false;
    assert.equal((await get(one.entry.results_place)).state, 'removed');
  });

  it('the last copy in the cloud is the operator’s; one of two is its owner’s, and the other then stays', async () => {
    put(join(store, '50_RESULTS/x/y/f.nc'), 'same'); put(join(drive, '50_RESULTS/x/y/f.nc'), 'same');
    const here = await place(ME, 'open', { project: 'PaperX', kind: 'support', location: 'b2:lab/50_RESULTS/x/y', purpose: 'tables' });
    await place(ME, 'close', { place: here.place });
    const alone = await place(ME, 'plan', { path: 'b2:lab/50_RESULTS/x/y' });
    assert.match(alone.targets[0].decides, /operator|nothing/);
    const plan = await place(ME, 'plan', { path: 'b2:lab/50_RESULTS/x/y', copies: [{ to: 'drive:50_RESULTS/x/y' }] });
    assert.ok(!plan.targets[0].holds.some((each) => /only here/.test(each)), JSON.stringify(plan));
    for (const path of ['b2:lab/40_RUNS', 'b2:lab', 'drive:personal_lib/x/y', 'drive:WORK_DRIVE/70_COORDINATION/_private/a', 'b2:lab/80_SEALED/a/b']) assert.match((await place(ME, 'plan', { path })).targets[0].decides, /^nothing/, path);
  });

  it('A5: keys and sign-ins are not sent, and are named by their path alone', async () => {
    put(join(project, 'pack/notes.md'), 'text'); put(join(project, 'pack/User Data/Default/Login Data'), 'x');
    const key = ['-----BEGIN OPENSSH', 'PRIVATE KEY-----'].join(' ');
    put(join(project, 'pack/deploy.txt'), `${key}\nabc`);
    await assert.rejects(place(ME, 'backup', { path: join(project, 'pack') }), (error) => { assert.equal(error.code, 'HOLDS_SECRETS'); assert.ok(error.details.files.length === 2 && !JSON.stringify(error).includes('OPENSSH')); return true; });
    assert.deepEqual(files(join(store, '90_ARCHIVE')), []);
    assert.deepEqual(secretsIn([{ path: 'tokenizer.json', bytes: 9 }, { path: 'src/keys.py', bytes: 9 }, { path: '.ssh/config', bytes: 9 }, { path: 'a/id_ed25519', bytes: 9 }]), ['.ssh/config', 'a/id_ed25519']);
    assert.match(cloud.againstSending([{ path: join(project, 'pack/notes.md'), rel: 'rclone.conf', bytes: 3 }]), /not sent/);
    // In files of settings the name in front of a value tells a key of any shape; in others it does not.
    const made = ['q7Zk2', 'Lw9Xc4', 'Vb8Nm3', 'Rt6Yp1'].join('');
    const held = { 'set/.env': `OPENER_API_KEY=${made}`, 'set/config.toml': `bearer_token = "${made}"`, 'set/settings.local.json': `{"env":{"X_SECRET":"${made}"}}`, 'set/mcp.json': '{"env":{"API_KEY":"${API_KEY}"}}', 'set/.env.example': 'API_KEY=your-key-goes-here-please', 'set/run.py': `token = "${made}"`, 'set/model/config.toml': 'max_tokens = 4096\ntokenizer = "a/b"' };
    for (const [name, text] of Object.entries(held)) put(join(project, name), text);
    const listed = Object.entries(held).map(([path, text]) => ({ path: path.slice(4), bytes: Buffer.byteLength(text) }));
    assert.deepEqual(await secretsInside(listed, join(project, 'set')), ['.env', 'config.toml', 'settings.local.json']);
  });

  it('A6: nothing goes to a Drive folder anyone can open, or below one', async () => {
    open.add('SHARED');
    assert.equal((await cloud.before('b2_call', { op: 'to_drive', args: { path: 'SHARED/a/b' } })).code, 'PUBLIC_FOLDER');
    assert.equal((await cloud.before('hpc_call', { op: 'drive', args: { action: 'copy', direction: 'to_drive', drive: 'MyDrive/SHARED/c' } })).code, 'PUBLIC_FOLDER');
    assert.equal((await cloud.before('compute_exec', { op: 'job', args: { results: 'SHARED/r', important: true } })).code, 'PUBLIC_FOLDER');
    assert.equal(await cloud.before('b2_call', { op: 'to_drive', args: { path: 'SHARED/a', public: true } }), undefined);
    assert.equal(await cloud.before('b2_call', { op: 'to_drive', args: { path: '40_RUNS/x' } }), undefined);
    assert.equal(await cloud.before('b2_call', { op: 'list', args: { path: 'SHARED' } }), undefined);
    // Many at once ask about each folder once.
    const asked = []; const open_ = exec.drive.open; exec.drive.open = async (path) => { asked.push(path); return open_(path); };
    await Promise.all(['a', 'b', 'c', 'd'].map((name) => cloud.before('b2_call', { op: 'to_drive', args: { path: `60_MANY/deep/er/${name}` } })));
    exec.drive.open = open_;
    // One that is open is enough, and what is known counts when the rest does not answer in time.
    exec.drive.open = (path) => (path === 'SHARED' ? Promise.resolve(true) : new Promise(() => {}));
    assert.equal(await cloud.openFolder('SHARED/never/answers'), 'SHARED');
    assert.equal(await cloud.openFolder('70_SILENT/a', { limitMs: 30 }), undefined);
    assert.ok(said.some((line) => /did not say in time whether anyone can open 70_SILENT\/a/.test(line)));
    exec.drive.open = open_;
    assert.deepEqual(asked.sort(), ['60_MANY', '60_MANY/deep', '60_MANY/deep/er', '60_MANY/deep/er/a', '60_MANY/deep/er/b', '60_MANY/deep/er/c', '60_MANY/deep/er/d']);
    // Drive does not answer: what is known stays known, the rest is said and goes on.
    state.mute = true;
    assert.equal((await cloud.before('b2_call', { op: 'to_drive', args: { path: 'SHARED/new' } })).code, 'PUBLIC_FOLDER');
    assert.equal(await cloud.before('b2_call', { op: 'to_drive', args: { path: '50_RESULTS/new' } }), undefined);
    assert.ok(said.some((line) => /anyone can open 50_RESULTS/.test(line)));
    state.mute = false;
  });

  it('A6: who can open a folder is read as rclone really gives it', () => {
    const one = (Name, types, IsDir = true) => ({ Name, IsDir, Metadata: types === undefined ? undefined : { permissions: JSON.stringify(types.map((type) => ({ type, role: 'reader' }))) } });
    assert.equal(openToAnyone(JSON.stringify([one('S', ['user', 'anyone'])]), 'S'), true);
    assert.equal(openToAnyone(JSON.stringify([one('S', ['user']), one('S', ['domain'])]), 'S'), true, 'two of one name: either counts');
    assert.equal(openToAnyone(JSON.stringify([one('S', ['user', 'group'])]), 'S'), false);
    assert.equal(openToAnyone('[]', 'S'), undefined);
    assert.throws(() => openToAnyone(JSON.stringify([one('S')]), 'S'), /did not say/);
  });

  it('C10: a bucket named twice is refused once the rule refuses', async () => {
    assert.doesNotThrow(() => cloud.lifeOf({}, 'lab/WORK_DRIVE/x'));
    await places.core('policy', { policy: { ...(await places.core('policy', {})).policy, rules: { 'cloud-path': 'deny' } } }); await places.readPolicy();
    for (const wrong of ['lab/WORK_DRIVE/x', 'dryrun_1']) assert.throws(() => cloud.lifeOf({}, wrong), { code: 'CLOUD_PATH' }, wrong);
    assert.doesNotThrow(() => cloud.lifeOf({}, '40_RUNS/2027-01/x'));
    assert.equal((await cloud.before('hpc_call', { op: 'drive', args: { action: 'copy', direction: 'to_b2', b2: 'lab/x/y' } })).code, 'CLOUD_PATH');
  });

  it('the list of cloud folders is asked before something is sent: told at first, refused when the operator wants that', async () => {
    const stored = (await places.core('policy', {})).policy;
    const list = put(join(base, 'list.csv'), 'path,stores,status\n40_RUNS,drive;b2,active\n40_RUNS/run_a,drive;b2,active\n80_SEALED,drive,active\n90_ARCHIVE,drive;b2,active\n');
    for (const there of ['40_RUNS/run_a/r0/a.nc', '80_SEALED/a/a.nc']) put(join(store, 'TOP', there));
    const set = async (rules) => { await places.core('policy', { policy: { ...stored, cloud_tops: ['b2:lab/TOP', 'drive:TOP'], cloud_classes: list, rules } }); await places.readPolicy(); };
    const copy = (b2) => cloud.before('hpc_call', { op: 'drive', args: { action: 'copy', direction: 'to_b2', b2 } });
    const job = (results) => cloud.before('compute_exec', { op: 'job', target: 'hpc:pi', args: { results, command: 'true', important: true } });
    try {
      await set({});
      assert.match((await copy('TOP/40_RUNS/run_a_v5/r1')).note, /Nearest: TOP\/40_RUNS\/run_a\/…/);
      assert.equal((await copy('TOP/40_RUNS/run_a_v5/r1')).code, undefined);
      assert.equal(await copy('TOP/40_RUNS/run_a/r1'), undefined);
      assert.match((await copy('TOP/80_SEALED/r1')).note, /on Drive only/);
      // Results are looked at where the job is taken up, once, for each store they really go to: on the supercomputer they stay there.
      assert.equal((await job('TOP/40_RUNS/run_a_v5/r1'))?.note, undefined);
      assert.match(cloud.lifeOf({}, 'TOP/40_RUNS/run_a_v5/r1').note, /results: TOP\/40_RUNS\/run_a_v5 is not in the list/);
      assert.match(cloud.lifeOf({}, 'TOP/80_SEALED/r1').note, /on Drive only/);
      assert.equal(cloud.lifeOf({ target: 'hpc:pi' }, 'TOP/80_SEALED/r1').note, undefined);
      assert.match(cloud.lifeOf({ target: 'hpc:pi', important: true }, 'TOP/80_SEALED/r1').note, /on Drive only/);
      assert.equal(cloud.lifeOf({}, 'TOP/40_RUNS/run_a/r1').note, undefined);
      await set({ 'cloud-class': 'deny' });
      assert.equal((await copy('TOP/40_RUNS/run_a_v5/r1')).code, 'CLOUD_CLASS');
      assert.throws(() => cloud.lifeOf({}, 'TOP/40_RUNS/run_a_v5/r1'), { code: 'CLOUD_CLASS' });
      await set({ 'cloud-class': 'off' });
      assert.equal(await copy('TOP/40_RUNS/run_a_v5/r1'), undefined);
    } finally { await places.core('policy', { policy: stored }); await places.readPolicy(); rmSync(join(store, 'TOP'), { recursive: true, force: true }); }
  });

  it('a backup is read back; one that came out different is taken away and the earlier one stays', async () => {
    const source = put(join(project, 'draft.docx'), 'd'.repeat(4000));
    const first = await place(ME, 'backup', { path: source });
    assert.match(first.path, /^b2:lab\/90_ARCHIVE\/backup\/PaperX\/draft/);
    put(source, 'e'.repeat(4100));
    state.damage = true;
    await fails(place(ME, 'backup', { path: source }), 'NOT_THE_SAME');
    state.damage = false;
    assert.equal(files(join(store, '90_ARCHIVE')).length, 1, 'the broken one was taken away');
    const second = await place(ME, 'backup', { path: source });
    assert.deepEqual(second.earlier.map((each) => each.state), ['removed'], JSON.stringify(second));
    assert.equal(files(join(store, '90_ARCHIVE')).length, 1);
    // One that was said to stay stays, whatever comes after it, for as long as ten years.
    const kept = await place(ME, 'keep', { place: second.place, days: 3650, reason: 'the only copy' });
    assert.ok(Date.parse(kept.expires_at ?? kept.until) > Date.now() + 3600 * 86_400_000, JSON.stringify(kept));
    put(source, 'f'.repeat(4200));
    const third = await place(ME, 'backup', { path: source });
    assert.deepEqual(third.earlier.map((each) => [each.place, each.state]), [[second.place, 'stays']]);
    assert.equal(files(join(store, '90_ARCHIVE')).length, 2);
  });

  it('a backup sends what was looked at, by name, and a key by the name of the one file that is sent', async () => {
    const source = join(project, 'tosend');
    put(join(source, 'a.csv'), 'a'.repeat(30)); put(join(source, 'sub', 'b.csv'), 'b'.repeat(30));
    // One more file comes in while the others are on their way.
    state.late = () => put(join(source, 'auth.json'), '{"token":"x"}');
    const sent = await place(ME, 'backup', { path: source });
    state.late = undefined;
    assert.ok(existsSync(join(source, 'auth.json')));
    assert.deepEqual(files(join(store, sent.path.replace('b2:lab/', ''))).map((each) => each.path).sort(), ['a.csv', 'sub/b.csv']);
    await fails(place(ME, 'backup', { path: put(join(project, 'cred', 'credentials.json'), '{"installed":{"client_id":"abc"}}') }), 'HOLDS_SECRETS');
  });

  it('only parts of uploads below the backups are cleared, and older versions are nobody’s waste', async () => {
    state.cancelled = [];
    assert.equal(await cloud.unfinished('90_ARCHIVE/backup/PaperX/a_1', 3_600_000), 1);
    assert.equal(await cloud.unfinished('40_RUNS/90_ARCHIVE/backup/x'), undefined);
    assert.equal(await cloud.unfinished('90_ARCHIVE/backups'), undefined);
    assert.deepEqual(state.cancelled, [['90_ARCHIVE/backup/PaperX/a_1', 3_600_000]]);
  });

  it('C9: a folder that goes on growing with nobody registered for it is told, once', async () => {
    const at = (hour, bytes, more = []) => { state.usage = { at: `2027-01-01T0${hour}:00:00Z`, tree: [{ path: '10_RAW', bytes }, { path: '10_RAW/era5', bytes, files: 7 }, ...more] }; };
    at(1, 100e9);
    assert.deepEqual(await cloud.round(), [], 'what is there the first time is as it is');
    at(2, 110e9);
    assert.deepEqual(await cloud.round(), [], 'a little is not told');
    at(3, 900e9, [{ path: '40_RUNS/stranger', bytes: 5e9 }]);
    const found = await cloud.round();
    assert.deepEqual(found.map((each) => each.key).sort(), ['b2:lab/10_RAW/era5', 'b2:lab/40_RUNS/stranger']);
    assert.ok(told.some(([to, text]) => to.window === 'lead' && /era5/.test(text) && /place claim/.test(text)));
    await places.readPlaces();
    await place(ME, 'claim', { place: found.find((each) => /era5/.test(each.key)).place });
    at(4, 1900e9, [{ path: '40_RUNS/stranger', bytes: 5e9 }]);
    await places.readPlaces();
    assert.deepEqual(await cloud.round(), [], 'somebody answers for it now');
  });

  it('what was only found by its growth is no finished work by that: public data can be let go in parts, the rest stays until somebody says what it is', async () => {
    const at = (hour, more) => { state.usage = { at: `2027-01-01T1${hour}:00:00Z`, tree: [{ path: '10_RAW', bytes: 1900e9 }, { path: '10_RAW/era5', bytes: 1900e9, files: 7 }, ...more.map((path) => ({ path, bytes: 60e9 }))] }; };
    const both = (path) => { put(join(store, path), path); put(join(drive, path), path); };
    for (const path of ['10_RAW/sat/one/a.nc', '20_STAGED/grid/one/a.nc', '50_RESULTS/tables/one/a.nc', '10_RAW/old/one/a.nc', '10_RAW/mine/one/a.nc', '10_RAW/said/one/a.nc']) both(path);
    const refused = (path) => cloud.removing(path, {}).then((found) => { found.over(); return undefined; }, (error) => error.code);
    const key = (path) => `b2:lab/${path}`;
    // Records from before, when all that grew was taken for finished work; one is somebody's, of one it was said.
    const older = async (path, data = {}, more = {}) => places.register.add({ root: key(path), key: key(path), store: 'b2', kind: 'support', data: { found: 'upload', ...data }, ...more });
    const [old, mine, tellsSo] = [await older('10_RAW/old'), await older('10_RAW/mine', {}, { owner }), await older('10_RAW/said', { said: 'support' })];
    const waits = await older('10_RAW/waits', {}, { state: 'asking' });
    const plain = await places.register.add({ root: key('10_RAW/plain'), key: key('10_RAW/plain'), store: 'b2', kind: 'support' });
    await places.readPlaces();
    assert.equal(await refused('10_RAW/old/one'), 'STAYS');
    at(1, ['10_RAW/sat', '20_STAGED/grid', '50_RESULTS/tables']);
    const found = await cloud.round();
    await places.readPlaces();
    const kinds = Object.fromEntries(await Promise.all(found.map(async (each) => [each.key.slice(7), (await get(each.place)).kind])));
    assert.deepEqual(kinds, { '10_RAW/sat': 'work', '20_STAGED/grid': 'work', '50_RESULTS/tables': 'support' });
    assert.deepEqual(await Promise.all([old, waits, mine, tellsSo, plain].map(async (each) => (await get(each.id)).kind)), ['work', 'work', 'support', 'support', 'support'], 'put right is only what nobody claimed or said anything of');
    assert.equal((await get(waits.id)).state, 'asking');
    // A part of it goes when Drive has the same; the whole of it is still asked about.
    for (const path of ['10_RAW/sat/one', '20_STAGED/grid/one', '10_RAW/old/one']) assert.equal(await refused(path), undefined, path);
    for (const path of ['50_RESULTS/tables/one', '10_RAW/mine/one', '10_RAW/said/one']) assert.equal(await refused(path), 'STAYS', path);
    assert.equal(await refused('10_RAW/sat'), 'BY_PLACE');
    // Whoever claims it says what it is, also when "finished work stays" was said of the guess; its removal as a whole stays the operator's.
    assert.equal((await place(ME, 'close', { place: mine.id })).state, 'kept');
    await fails(place(ME, 'claim', { place: mine.id, kind: 'final' }), 'INVALID_ARGUMENT');
    const said = await place(ME, 'claim', { place: mine.id, kind: 'work' });
    assert.deepEqual([said.kind, said.state, /operator confirms/.test(said.note)], ['work', 'open', true], JSON.stringify(said));
    await places.readPlaces();
    assert.equal(await refused('10_RAW/mine/one'), undefined);
    const plan = await place(ME, 'close', { place: mine.id, copies: [{ from: '', to: 'drive:10_RAW/mine' }] });
    assert.equal((await place(ME, 'clean', { plan: plan.plan_id })).targets[0].result.code, 'OPERATOR_DECIDES');
    assert.ok(existsSync(join(store, '10_RAW/mine/one/a.nc')));
    // Claimed without a word of what it is: the same. Nor does it go with a folder around it that its owner may clear.
    const sat = found.find((each) => each.key.endsWith('/sat')).place;
    await fails(place(ME, 'claim', { place: sat, kind: 'work', days: 366 }), 'INVALID_ARGUMENT');
    assert.equal((await get(sat)).session_id, undefined, 'refused is refused: it is nobody\'s still');
    await place(ME, 'claim', { place: sat });
    const closed = await place(ME, 'close', { place: sat, copies: [{ from: '', to: 'drive:10_RAW/sat' }] });
    assert.equal((await place(ME, 'clean', { plan: closed.plan_id })).targets[0].result.code, 'OPERATOR_DECIDES');
    both('40_RUNS/around/in/a.nc');
    const inner = await older('40_RUNS/around/in', { adopted: true, said: 'work' }, { owner, kind: 'work', state: 'closed' });
    const around = await places.register.add({ root: key('40_RUNS/around'), key: key('40_RUNS/around'), store: 'b2', kind: 'work', state: 'closed', owner });
    const held = await place(ME, 'plan', { place: around.id, copies: [{ from: '', to: 'drive:40_RUNS/around' }] });
    assert.match(held.targets[0].holds.join(), new RegExp(`holds 1 place.*${inner.id}`), JSON.stringify(held));
    // Said to stay while the bucket is read for the last time: it stays.
    const going = await cloud.removing('10_RAW/old/one', { yes: true });
    state.during = async () => { await place(ME, 'claim', { place: old.id, kind: 'support' }); };
    await assert.rejects(going.same(), { code: 'STAYS' });
    going.over();
    // Said once; and what was registered with its kind is not changed this way.
    assert.match((await place(ME, 'claim', { place: mine.id, kind: 'support' })).note, /stays work/);
    assert.deepEqual([(await place(ME, 'claim', { place: plain.id, kind: 'work' })).kind, (await get(plain.id)).kind], ['support', 'support']);
  });

  it('what only the operator may let go waits for them at the console, and goes on their word', async () => {
    const consoled = placeConsole({ places, dataDir });
    put(join(store, '40_RUNS/alone/only.nc'), 'nowhere else');
    const one = await place(ME, 'open', { location: 'b2:lab/40_RUNS/alone', project: 'PaperX', kind: 'trial' });
    assert.match((await place(ME, 'plan', { place: one.place })).targets[0].holds.join(), /still in use: close it first/);
    const plan = await place(ME, 'close', { place: one.place });
    const asked = await place(ME, 'clean', { plan: plan.plan_id });
    assert.deepEqual([asked.targets[0].result.state, asked.targets[0].result.code], ['asked', 'OPERATOR_DECIDES'], JSON.stringify(asked));
    assert.ok(existsSync(join(store, '40_RUNS/alone/only.nc')));
    const seen = await consoled.handle({ method: 'GET', path: '/connectors/places' });
    const row = seen.asking.find((each) => each.place === one.place);
    assert.ok(row !== undefined && row.store === 'b2' && row.ask.why.length > 0, JSON.stringify(seen.asking));
    // It grew since it was shown: that is said, and asked again.
    put(join(store, '40_RUNS/alone/later.nc'), 'later');
    const decide = async () => { const plans = { [one.place]: (await consoled.handle({ method: 'GET', path: '/connectors/places' })).asking.find((each) => each.place === one.place).ask.plan_id }; return (await consoled.handle({ method: 'POST', path: '/connectors/places/decide', body: { places: [one.place], act: 'clean', plans } })).results[0]; };
    assert.equal((await decide()).state, 'changed');
    assert.ok(existsSync(join(store, '40_RUNS/alone/only.nc')));
    assert.equal((await decide()).state, 'removed');
    assert.equal(existsSync(join(store, '40_RUNS/alone')), false);
    // The other copy went after the page was read: what was agreed to is not so any more, and it is asked again.
    put(join(store, '40_RUNS/twice/r.nc'), 'r'); put(join(drive, '40_RUNS/twice/r.nc'), 'r');
    const two = await place(ME, 'open', { location: 'b2:lab/40_RUNS/twice', project: 'PaperX', kind: 'final' });
    await place(ME, 'close', { place: two.place });
    await place(ME, 'clean', { plan: (await place(ME, 'plan', { place: two.place, copies: [{ to: 'drive:40_RUNS/twice' }] })).plan_id });
    const agree = async () => { const plans = { [two.place]: (await consoled.handle({ method: 'GET', path: '/connectors/places' })).asking.find((each) => each.place === two.place).ask.plan_id }; return (await consoled.handle({ method: 'POST', path: '/connectors/places/decide', body: { places: [two.place], act: 'clean', plans } })).results[0]; };
    rmSync(join(drive, '40_RUNS/twice'), { recursive: true });
    const again = await agree();
    assert.deepEqual([again.state, existsSync(join(store, '40_RUNS/twice/r.nc'))], ['changed', true], JSON.stringify(again));
    assert.equal((await agree()).state, 'removed', 'agreed to as it is now');
  });

  it('a run belongs to the window that handed it in, not to every window of its application', async () => {
    const { entry } = await run({}, { results: '40_RUNS/mine' });
    put(join(store, '40_RUNS/mine/o.nc'), 'm');
    const made = places.places().find((each) => each.data?.run === entry.run_id) ?? (await places.readPlaces()).find((each) => each.data?.run === entry.run_id);
    assert.ok(made.window_id?.startsWith('win_'), JSON.stringify(made));
    await fails(place('claude/conv-stranger', 'close', { place: made.id }), 'NOT_YOURS');
  });

  it('the first count writes down what lies there as from before: each folder below the top one, and each stray beside it', async () => {
    const before = (await service.admin('POST', '/api/v1/places/policy', {})).policy;
    await service.admin('POST', '/api/v1/places/policy', { policy: { ...before, cloud_tops: ['b2:lab/WORK_DRIVE', 'drive:WORK_DRIVE'] } });
    await places.readPolicy();
    try {
      rmSync(join(dataDir, 'places', 'cloud', 'seen.json'), { force: true });
      state.usage = { at: '2027-01-02T01:00:00Z', folders: [{ name: 'WORK_DRIVE', bytes: 9e12, files: 9 }, { name: 'dryrun_7', bytes: 5, files: 1 }, { name: '.agora-probe', bytes: 1, files: 1 }], tree: [{ path: 'WORK_DRIVE/10_RAW', bytes: 8e12, files: 8 }, { path: 'WORK_DRIVE/10_RAW/era5', bytes: 7e12, files: 7 }] };
      assert.deepEqual(await cloud.round(), []);
      const made = (await places.readPlaces()).filter((each) => each.key.startsWith('b2:') && each.transition).map((each) => each.key).sort();
      assert.deepEqual(made.filter((key) => /WORK_DRIVE|dryrun_7|agora/.test(key)), ['b2:lab/WORK_DRIVE/10_RAW', 'b2:lab/dryrun_7']);
    } finally {
      await service.admin('POST', '/api/v1/places/policy', { policy: before });
      await places.readPolicy();
    }
  });

  it('where the bucket keeps all below one folder, backups go there, its upper folders stay, and a stray beside it is the operator own', async () => {
    const before = (await service.admin('POST', '/api/v1/places/policy', {})).policy;
    await service.admin('POST', '/api/v1/places/policy', { policy: { ...before, cloud_tops: ['b2:lab/WORK_DRIVE', 'drive:WORK_DRIVE'] } });
    await places.readPolicy();
    try {
      const at = await place(ME, 'open', { project: 'PaperX', task: 'below-top' });
      put(join(at.path, 'out/t.csv'), 'table');
      assert.match((await place(ME, 'backup', { path: join(at.path, 'out') })).path, /^b2:lab\/WORK_DRIVE\/90_ARCHIVE\/backup\/PaperX\//);
      put(join(store, 'WORK_DRIVE/40_RUNS/run_b/run/o.nc')); put(join(store, 'dryrun_1/o.nc'));
      for (const path of ['b2:lab/WORK_DRIVE', 'b2:lab/WORK_DRIVE/40_RUNS', 'drive:WORK_DRIVE/40_RUNS', 'drive:Other/x/y']) assert.match((await place(ME, 'plan', { path })).targets[0].decides, /^nothing/, path);
      for (const path of ['b2:lab/WORK_DRIVE/40_RUNS/run_b/run', 'b2:lab/dryrun_1']) assert.match((await place(ME, 'plan', { path })).targets[0].decides, /^the operator/, path);
    } finally {
      await service.admin('POST', '/api/v1/places/policy', { policy: before });
      await places.readPolicy();
    }
  });
});
