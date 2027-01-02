// Lists of what may go although the keep list names it: checked line by line, put in groups,
// decided by the operator as a whole, and then only what is on the list as it was listed goes.
// A real control service behind the register; the bucket and Drive are folders of this test.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs_ from 'node:fs';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createCoreClient } from '../../src/mcp/mcp-server.mjs';
import { startExec } from '../../src/mcp/exec.mjs';
import { startCloud } from '../../src/mcp/place-cloud.mjs';
import { placeConsole } from '../../src/mcp/place-console.mjs';
import { grouped, numbered, startReleases } from '../../src/mcp/place-release.mjs';
import { startPlaces } from '../../src/mcp/places.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const base = realpathSync.native(mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-release-')));
const dataDir = join(base, 'data');
const bucket = join(base, 'b2'); const drive = join(base, 'drive'); const project = join(base, 'PaperX');
const sha1 = (path) => createHash('sha1').update(readFileSync(path)).digest('hex');
// Asked for one file it gives that file, as rclone does.
const files = (root) => (!existsSync(root) ? [] : (statSync(root).isFile() ? [basename(root)] : readdirSync(root, { recursive: true })).map((name) => [name, statSync(root).isFile() ? root : join(root, name)]).filter(([, at]) => statSync(at).isFile()).map(([name, at]) => ({ path: name.replaceAll('\\', '/'), size: statSync(at).size, sha1: sha1(at), at: statSync(at).mtime.toISOString() })));
const OLD = new Date(Date.now() - 86_400_000);
/** A file of yesterday, as the listed ones are. */
const put = (root, path, text = 'x') => { const at = join(root, path); mkdirSync(join(at, '..'), { recursive: true }); writeFileSync(at, text); utimesSync(at, OLD, OLD); return at; };

let service; let places; let cloud; let releases; let consoled; const tokens = {};
const marks = []; const told = []; const said = []; const jobs = [];
const state = {};
const b2 = {
  set: () => true, bucket: () => state.bucket ?? 'lab',
  waits: async (path) => (state.waits === path ? ['it'] : []),
  list: async (path, { recursive } = {}) => (recursive !== true ? { items: existsSync(join(bucket, path)) ? readdirSync(join(bucket, path), { withFileTypes: true }).map((each) => ({ path: each.name, dir: each.isDirectory() })) : [] } : { items: files(join(bucket, path)).map((each) => ({ ...each, dir: false, ...(state.mute ? {} : { sent: path.endsWith('/late') ? state.sent : OLD.toISOString() }) })) }),
  // As strict as the real one: single files only, each asked about right before it goes.
  removeFiles: async (paths, { fits, sure, ended, by, note }) => {
    state.removals.push({ paths, by, note });
    const ends = { push: (end) => ended(end) };
    for (const path of paths) {
      const at = join(bucket, path);
      if (!existsSync(at) || statSync(at).isDirectory()) { ends.push({ path, code: 'no_file', why: 'no file has this name' }); continue; }
      const why = fits(path, { bytes: statSync(at).size, at: statSync(at).mtime.toISOString() });
      if (why !== undefined) { ends.push({ path, ...why }); continue; }
      try { await state.during?.(path); if (state.broken) throw new Error('503 busy'); await sure(path); rmSync(at); } catch (error) { ends.push({ path, ...(error.stays ?? { code: 'failed', why: error.message }) }); continue; }
      ends.push({ path, removed: true, bytes: 1 });
    }
  },
  removeWaste: async (path, { yes, files: count, looked, sure }) => { assert.equal(yes, true); assert.equal(count, files(join(bucket, path)).length); assert.equal(await looked(), true); sure(); rmSync(join(bucket, path), { recursive: true }); state.purged.push(path); },
  removedSince: (path, since) => (state.direct ?? []).find((each) => each.at > since && (path === each.path || path.startsWith(`${each.path}/`))),
  view: () => ({}),
};
const exec = {
  touching: (key) => jobs.filter((each) => each.key === key || each.key.startsWith(`${key}/`)).map((each) => each.name),
  drive: {
    list: async (path) => ({ ...(existsSync(join(drive, path)) ? {} : { gone: true }), entries: files(join(drive, path)).map((each) => ({ Path: each.path, Size: each.size, ModTime: each.at, Hashes: { sha1: each.sha1 } })) }),
    inside: async (path) => (state.deaf ? undefined : existsSync(join(drive, path)) ? readdirSync(join(drive, path), { withFileTypes: true }).map((each) => ({ name: each.name, dir: each.isDirectory(), bytes: each.isDirectory() ? -1 : statSync(join(drive, path, each.name)).size, at: statSync(join(drive, path, each.name)).mtime.toISOString(), id: `id-${path}/${each.name}`, made: (state.made ?? {})[each.name] ?? OLD.toISOString() })).concat((state.twins ?? []).filter((each) => each.in === path)) : []),
    trash: async (path, { sure }) => { await state.during?.(path); sure(); if (state.untrashed === path) throw new Error('quota'); rmSync(join(drive, path), { recursive: true }); },
    trashFiles: async (path, names, { sure }) => { sure(); for (const name of names) { assert.ok(statSync(join(drive, path, name)).isFile()); rmSync(join(drive, path, name)); } },
    open: async () => false,
  },
};
const release = () => startReleases({ dataDir, places, cloud, b2, exec: () => exec, tell: async (...one) => { told.push(one); return true; }, say: (line) => said.push(line) });
async function place(who, op, args = {}) {
  const [client, clientSession] = who.split('/');
  const answer = await places.handle(tokens[client], 'place', { op, args }, { client, clientSession });
  if (!answer.ok) throw Object.assign(new Error(`${answer.error.code}: ${answer.error.message}`), answer.error);
  return answer.result;
}
const ME = 'claude/conv-a'; const OTHER = 'codex/conv-b';
const fails = (promise, code) => assert.rejects(promise, (error) => { assert.equal(error.code, code, error.message); return true; });
const console_ = (method, path, { query, body } = {}) => consoled.handle({ method, path, query, body });
let count = 0;
/** A list as a session writes one: [store, path, {bytes, ...}]. */
function listOf(rows, name = `list-${count += 1}.csv`) {
  const heads = ['store', 'path', 'bytes', 'files', 'paper', 'kind', 'wait_for', 'what', 'stays_elsewhere', 'evidence', 'rebuild'];
  const at = join(base, name);
  const held = (store, path) => { const full = join(store === 'drive' ? drive : bucket, path); return !existsSync(full) ? { bytes: 1 } : statSync(full).isFile() ? { bytes: statSync(full).size } : { path: `${path}/`, bytes: files(full).reduce((sum, each) => sum + each.size, 0), files: files(full).length }; };
  writeFileSync(at, `\uFEFF${heads.join(',')}\n${rows.map(([store, path, more = {}]) => heads.map((head) => `"${String(({ store, path, ...held(store, path), paper: 'ProjA', kind: 'checkpoints', ...more })[head] ?? '').replaceAll('"', '""')}"`).join(',')).join('\r\n')}\n`);
  return at;
}
// What finished work names is read by a program of its own: the first time it takes a moment.
async function submit(path, who = ME, reason = 'checkpoints of runs that are over') {
  for (let tries = 0; ; tries += 1) try { return await place(who, 'config', { release: path, reason }); } catch (error) { if (error.code !== 'NOT_YET' || tries > 200) throw error; await new Promise((go) => { setTimeout(go, 100); }); }
}
const RUN = 'WORK/40_RUNS/exp_v5';
const KEPT = `${RUN}/final_result`;

describe('lists the operator lets go', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    for (const client of ['claude', 'codex']) {
      await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, '--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort), '--no-autostart', 'call', 'get_session']);
      tokens[client] = JSON.parse(readFileSync(join(dataDir, 'identities', `${client}.json`), 'utf8')).token;
    }
    for (const each of [project, bucket, drive]) mkdirSync(each, { recursive: true });
    await service.admin('POST', '/api/v1/places/policy', { policy: {
      work_roots: [join(base, '_work')], projects: [{ name: 'PaperX', path: project }], cloud_tops: ['b2:lab/WORK', 'drive:WORK'], space: { 'C:': 0, 'F:': 0 }, read_too: [], tell: 'lead',
      protected: [{ path: `b2:lab/${RUN}/own`, level: 'keep', note: 'the operator’s own' }, { path: 'b2:lab/WORK/40_RUNS/exp_v5/part_*/gold', level: 'keep', note: 'gold' }],
      imported: [{ path: `b2:lab/${KEPT}`, level: 'final', note: 'ProjA final' }, { path: `drive:${KEPT}`, level: 'final', note: 'ProjA final' }, { path: `b2:lab/${RUN}/deep/er/kept.nc`, level: 'keep', note: 'one file' }],
    } });
    const callCore = createCoreClient(service.coreUrl);
    places = startPlaces({ dataDir, callCore, coreUrl: service.coreUrl, adminToken: () => service.adminToken, tasks: false, old: () => ({ marked: (key) => marks.filter((each) => each === key || each.startsWith(`${key}/`) || key.startsWith(`${each}/`)) }), processes: async () => [], temp: join(base, 'temp'), say: (line) => said.push(line), cloud: () => cloud, releases: () => releases });
    cloud = startCloud({ dataDir, places: () => places, b2, exec: () => exec, say: (line) => said.push(line), tell: async () => true });
    await places.readPolicy();
    releases = release();
    consoled = placeConsole({ places, dataDir, get releases() { return releases; } });
  });
  after(async () => { await service.stop(); await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  beforeEach(() => { Object.assign(state, { during: undefined, broken: false, deaf: false, twins: undefined, untrashed: undefined, bucket: undefined, waits: undefined, mute: false, made: undefined, direct: undefined, removals: [], purged: [] }); marks.length = 0; jobs.length = 0; told.length = 0; });

  it('a list is checked line by line; what may not go is refused with its reason, and nothing is protected less', async () => {
    for (const name of ['ckpt/a.pt', 'ckpt/b.pt', 'table.csv']) put(bucket, `${KEPT}/${name}`);
    for (const name of ['own/x', 'part_1/gold/g', 'part_1/y', 'deep/er/kept.nc', 'deep/z', 'free/f', 'marked/m', '80_SEALED/s']) put(bucket, `${RUN}/${name}`);
    marks.push(`b2:lab/${RUN}/marked/m`);
    const before_ = JSON.stringify(places.rules());
    const answer = await submit(listOf([
      ['b2', `${KEPT}/ckpt/a.pt`], ['b2', `${RUN}/free/f`],
      ['b2', `${RUN}/own/x`], ['b2', `${RUN}/part_1`], ['b2', `${RUN}/part_1/gold/g`], ['b2', `${RUN}/deep`], ['b2', `${RUN}/marked/m`], ['b2', `${RUN}/80_SEALED/s`],
      ['b2', `${KEPT}/ckpt/a.pt`], ['b2', `${KEPT}/ckpt/b.pt`, { wait_for: 'the repack' }], ['b2', `${KEPT}/*.csv`], ['b2', `${KEPT}/../table.csv`], ['b2', 'WORK/40_RUNS'], ['hpc', 'x/y/z'], ['b2', `${KEPT}/table.csv`, { bytes: '' }],
    ]));
    assert.deepEqual([answer.state, answer.items, answer.protected, answer.refused], ['waiting', 2, 1, 13], JSON.stringify(answer));
    const { refusals } = releases.one(answer.release);
    assert.deepEqual(Object.fromEntries(refusals.map((each) => [each.code, each.items])), { protected: 2, holds: 2, path: 2, marked: 1, sealed: 1, twice: 1, waits: 1, shallow: 1, store: 1, bytes: 1 });
    assert.equal(JSON.stringify(places.rules()), before_);
    assert.equal(files(bucket).length, 11, 'nothing went');
    // Any other way it stays as it was, and is told of this one.
    const held = await cloud.removing(`${KEPT}/ckpt`, { yes: true }).then(() => 'it went', (error) => error.message);
    assert.match(held, /protected \(ProjA final\)\. What in there .* goes by a list the operator approves: place config \{"release"/);
    // The same list again is the same list; only who handed it in takes it back.
    assert.equal((await submit(releases.one(answer.release).file)).release, answer.release);
    await fails(place(OTHER, 'config', { withdraw: answer.release }), 'NOT_YOURS');
    assert.equal((await place(ME, 'config', { withdraw: answer.release })).state, 'withdrawn');
    assert.equal((await place(ME, 'clean', { release: answer.release })).state, 'withdrawn');
    await fails(place(ME, 'clean', { release: 'rel_00000000' }), 'NOT_FOUND');
  });

  it('what a list needs: a CSV file of this computer with its columns, a reason, and something that may go', async () => {
    await fails(place(ME, 'config', { release: 'list.csv', reason: 'x' }), 'INVALID_ARGUMENT');
    await fails(place(ME, 'config', { release: listOf([['b2', `${KEPT}/table.csv`]]) }), 'INVALID_ARGUMENT');
    await fails(place(ME, 'config', { release: join(base, 'no.csv'), reason: 'x' }), 'NOT_FOUND');
    writeFileSync(join(base, 'odd.csv'), 'path,size\na,1\n');
    await fails(place(ME, 'config', { release: join(base, 'odd.csv'), reason: 'x' }), 'INVALID_ARGUMENT');
    await fails(submit(listOf([['b2', `${RUN}/own/x`]])), 'NOTHING_LEFT');
  });

  it('a registered folder in an item, finished results around it, and what its owner said stays are left alone', async () => {
    for (const name of ['reg/in/a', 'fin/a', 'fin/b', 'lean/keep.csv', 'lean/go.bin']) put(bucket, `${RUN}/${name}`);
    await place(ME, 'open', { project: 'PaperX', location: `b2:lab/${RUN}/reg/in`, kind: 'work' });
    await place(ME, 'open', { project: 'PaperX', location: `b2:lab/${RUN}/fin`, kind: 'final' });
    const lean = await place(ME, 'open', { project: 'PaperX', location: `b2:lab/${RUN}/lean`, kind: 'work' });
    await place(ME, 'close', { place: lean.place, keep: ['keep.csv'] });
    const answer = await submit(listOf([['b2', `${RUN}/reg`], ['b2', `${RUN}/fin/a`], ['b2', `${RUN}/lean/keep.csv`], ['b2', `${RUN}/lean/go.bin`]]));
    const codes = (await releases.items(answer.release, { state: 'refused' })).items.map((each) => each.code);
    assert.deepEqual([answer.items, codes], [1, ['registered', 'finished', 'kept']]);
    await releases.decide(answer.release, 'refuse', { reason: 'not now' });
    assert.match(told.at(-1)[1], /refused your list .*: not now/);
    assert.equal(told.at(-1)[0].window, releases.one(answer.release).by);
  });

  it('what finished work names stays', async () => {
    put(bucket, `${RUN}/named/used.nc`); put(bucket, `${RUN}/named/other.nc`);
    const at = join(project, 'final'); mkdirSync(at, { recursive: true });
    await place(ME, 'open', { project: 'PaperX', location: at, kind: 'final' });
    writeFileSync(join(at, 'figure.py'), `data = 'b2:lab/${RUN}/named/used.nc'\n`);
    await places.refreshRefs();
    const answer = await submit(listOf([['b2', `${RUN}/named/used.nc`], ['b2', `${RUN}/named/other.nc`]]));
    assert.deepEqual([answer.items, answer.refused], [1, 1], JSON.stringify(answer));
    assert.match(answer.refused_why[0].why, /finished work names it: .*figure\.py/);
    await releases.decide(answer.release, 'refuse');
  });

  it('notes beside the list say what things are and do not use them; finished results around a list do', async () => {
    put(bucket, `${RUN}/noted/a.nc`);
    const notes = join(project, '_coordination', 'sorting'); const done = join(project, 'results');
    for (const [at, kind] of [[notes, 'support'], [done, 'final']]) { mkdirSync(at, { recursive: true }); await place(ME, 'open', { project: 'PaperX', location: at, kind }); writeFileSync(join(at, 'table.csv'), `store,path\nb2,${RUN}/noted/a.nc\nb2,WORK/40_RUNS/exp_v5/noted/a.nc\n`); }
    await places.refreshRefs();
    const list = listOf([['b2', `${RUN}/noted/a.nc`]]);
    const beside = join(notes, 'list.csv'); const among = join(done, 'list.csv');
    for (const each of [beside, among]) writeFileSync(each, readFileSync(list));
    await fails(submit(beside), 'NOTHING_LEFT');
    rmSync(join(done, 'table.csv')); rmSync(among);
    await places.refreshRefs();
    await fails(submit(list), 'NOTHING_LEFT');
    const answer = await submit(beside);
    assert.equal(answer.items, 1, JSON.stringify(answer));
    await releases.decide(answer.release, 'refuse');
    // A program there uses what it names, its settings do, and so does a finished folder within the notes.
    for (const [name, text] of [['reproduce.py', `open("${RUN}/noted/a.nc")\n`], ['reproduce.cmd', `py figure.py ${RUN}/noted/a.nc\r\n`], ['run.yaml', `input: ${RUN}/noted/a.nc\n`]]) {
      writeFileSync(join(notes, name), text);
      await places.refreshRefs();
      await fails(submit(beside), 'NOTHING_LEFT');
      rmSync(join(notes, name));
    }
    mkdirSync(join(notes, 'final'));
    await place(ME, 'open', { project: 'PaperX', location: join(notes, 'final'), kind: 'final' });
    writeFileSync(join(notes, 'final', 'sources.csv'), `path\n${RUN}/noted/a.nc\n`);
    await places.refreshRefs();
    await fails(submit(beside), 'NOTHING_LEFT');
  });

  it('the operator decides the whole with one word, without what is taken out of it; then only what is as it was listed goes', async () => {
    const names = ['m/one.pt', 'm/two.pt', 'm/grown.pt', 'm/late.pt', 'm/marked.pt', 'm/gone.pt', 'm/busy.pt'];
    const OUT = 'WORK/40_RUNS/exp_v6/final_result/out.pt';
    for (const root of [bucket, drive]) { for (const name of names) put(root, `${KEPT}/${name}`); put(root, OUT); put(root, `${KEPT}/m/not_listed.nc`); put(root, `${RUN}/cache/deep/a`); put(root, `${RUN}/cache/b`); }
    const rows = ['b2', 'drive'].flatMap((each) => [...names.map((name) => [each, `${KEPT}/${name}`, { what: 'a checkpoint', stays_elsewhere: 'the best one' }]), [each, OUT], [each, `${RUN}/cache`, { kind: 'cache', rebuild: 'run.py' }]]);
    const { release: id } = await submit(listOf(rows));
    await fails(place(ME, 'clean', { release: id }), 'OPERATOR_DECIDES');
    await fails(place(OTHER, 'clean', { release: id }), 'NOT_YOURS');
    const seen = await console_('GET', '/release', { query: { id } });
    assert.deepEqual(seen.groups.map((each) => [each.id, each.paper, each.kind, each.b2.items, each.drive.items, each.both]), [['g1', 'ProjA', 'checkpoints', 8, 8, 8], ['g2', 'ProjA', 'cache', 1, 1, 1]]);
    assert.equal(seen.groups[0].runs[0].what.text, 'a checkpoint');
    assert.equal(seen.groups.some((each) => each.runs.some((run) => 'mine' in run)), false, 'the items come by themselves');
    assert.equal((await console_('GET', '/release/items', { query: { id, run: seen.groups[0].runs[0].id } })).all, seen.groups[0].runs[0].items);
    await fails(console_('POST', '/release', { body: { id, act: 'grant', except: ['g9'] } }), 'INVALID_ARGUMENT');
    await fails(console_('POST', '/release', { body: { id, act: 'grant', except: ['g1', 'g2'] } }), 'INVALID_ARGUMENT');
    const out = seen.groups[0].runs.find((run) => run.path === '40_RUNS/exp_v6/final_result');
    const granted = await console_('POST', '/release', { body: { id, act: 'grant', except: [out.id] } });
    assert.deepEqual([granted.state, granted.left_out.items], ['approved', 2]);
    assert.match(told.at(-1)[1], /approved your list/);
    assert.equal(files(bucket).some((each) => each.path.endsWith('m/one.pt')), true, 'the word alone takes nothing away');
    await fails(console_('POST', '/release', { body: { id, act: 'refuse' } }), 'SETTLED');
    // Since it was listed: one grew, one was written anew, one is set to stay, one went, one is in use.
    for (const root of [bucket, drive]) {
      put(root, `${KEPT}/m/grown.pt`, 'xxxx');
      const late = new Date(Date.now() + 5000); utimesSync(join(root, `${KEPT}/m/late.pt`), late, late);
      rmSync(join(root, `${KEPT}/m/gone.pt`));
    }
    marks.push(`b2:lab/${KEPT}/m/marked.pt`, `drive:${KEPT}/m/marked.pt`);
    jobs.push({ key: `b2:lab/${KEPT}/m/busy.pt`, name: 'job-1' }, { key: `drive:${KEPT}/m/busy.pt`, name: 'job-1' });
    const begun = await place(ME, 'clean', { release: id });
    assert.equal(begun.state, 'clearing');
    await releases.settled();
    const over = await place(ME, 'clean', { release: id });
    assert.deepEqual([over.state, over.removed.items, over.were_gone, over.stay, over.left_out], ['done', 6, 2, 8, 2], JSON.stringify(over));
    assert.deepEqual(Object.fromEntries(releases.one(id).stayed.map((each) => [each.code, each.items])), { size: 2, newer: 2, marked: 2, busy: 2 });
    for (const root of [bucket, drive]) {
      const there = files(join(root, KEPT, 'm')).map((each) => each.path).sort();
      assert.deepEqual(there, ['busy.pt', 'grown.pt', 'late.pt', 'marked.pt', 'not_listed.nc']);
      assert.equal(existsSync(join(root, RUN, 'cache')), false);
      assert.equal(existsSync(join(root, OUT)), true);
    }
    assert.match(told.at(-1)[1], /is done: \d+ item\(s\) removed/);
    assert.match(readFileSync(over.results, 'utf8'), /grown\.pt","1","stays","it has 4 bytes/);
    assert.equal(state.removals.every((each) => each.note === `list ${id}`), true);
  });

  it('it can be stopped between two items, and what is left is protected again', async () => {
    for (const name of ['1', '2', '3']) put(bucket, `${KEPT}/stop/${name}`);
    const { release: id } = await submit(listOf(['1', '2', '3'].map((name) => ['b2', `${KEPT}/stop/${name}`])));
    await releases.decide(id, 'grant');
    state.during = async (path) => { if (path.endsWith('/2')) await releases.decide(id, 'stop'); };
    await place(ME, 'clean', { release: id });
    await releases.settled();
    const one = releases.one(id);
    assert.deepEqual([one.state, one.removed.items, one.waiting.items], ['withdrawn', 1, 2]);
    assert.deepEqual(files(join(bucket, KEPT, 'stop')).map((each) => each.path), ['2', '3']);
    await releases.order(id, { session_id: 'x' }).catch((error) => assert.equal(error.code, 'NOT_YOURS'));
    assert.equal((await place(ME, 'clean', { release: id })).state, 'withdrawn');
  });

  it('what could not be removed is said and tried again on the next word; a store that cannot be read removes nothing', async () => {
    put(bucket, `${KEPT}/try/1`); put(drive, `${KEPT}/try/1`);
    const { release: id } = await submit(listOf([['b2', `${KEPT}/try/1`], ['drive', `${KEPT}/try/1`]]));
    await releases.decide(id, 'grant');
    Object.assign(state, { broken: true, deaf: true });
    await place(ME, 'clean', { release: id });
    await releases.settled();
    const held = releases.one(id);
    assert.deepEqual([held.state, held.removed.items, held.waiting.items], ['approved', 0, 2]);
    assert.match(held.halt, /503 busy|could not be read/);
    Object.assign(state, { broken: false, deaf: false });
    await place(ME, 'clean', { release: id });
    await releases.settled();
    assert.deepEqual([releases.one(id).state, releases.one(id).removed.items], ['done', 2]);
    assert.equal(told.some((each) => /came to a halt/.test(each[1])), true);
  });

  it('two things of one name on Drive stay, and what waits to be copied there stays in the bucket', async () => {
    put(drive, `${KEPT}/two/1`); put(bucket, `${KEPT}/two/w`);
    const { release: id } = await submit(listOf([['drive', `${KEPT}/two/1`], ['b2', `${KEPT}/two/w`]]));
    await releases.decide(id, 'grant');
    Object.assign(state, { twins: [{ in: `${KEPT}/two`, name: '1', dir: false, bytes: 1, at: OLD.toISOString(), id: 'other' }], waits: `${KEPT}/two/w` });
    await releases.decide(id, 'start');
    await releases.settled();
    assert.deepEqual(Object.fromEntries(releases.one(id).stayed.map((each) => [each.code, each.items])), { two: 1, busy: 1 });
  });

  it('after a restart an ordered list goes on, one that waits still waits, and an approval runs out', async () => {
    for (const name of ['1', '2', '3']) put(bucket, `${KEPT}/again/${name}`);
    const { release: id } = await submit(listOf(['1', '2', '3'].map((name) => ['b2', `${KEPT}/again/${name}`])));
    put(bucket, `${KEPT}/later/1`);
    const { release: waits } = await submit(listOf([['b2', `${KEPT}/later/1`]]));
    await releases.decide(id, 'grant');
    // As a service leaves it that was stopped in the middle: ordered, the first one written down, a line half written.
    const doc = join(dataDir, 'places', 'releases', `${id}.json`);
    writeFileSync(doc, readFileSync(doc, 'utf8').replace('"state":"approved"', '"state":"clearing"'));
    rmSync(join(bucket, KEPT, 'again/1'));
    appendFileSync(join(dataDir, 'places', 'releases', `${id}.log`), '{"n":1,"state":"removed"}\n{"n":2,"sta');
    releases = release();
    releases.resume(0);
    await new Promise((go) => { setTimeout(go, 50); });
    await releases.settled();
    const lines = readFileSync(join(dataDir, 'places', 'releases', `${id}.log`), 'utf8').split('\n').slice(0, -1);
    assert.deepEqual(lines.filter((line) => line.endsWith('}')).map((line) => JSON.parse(line)).filter((each) => each.sent === undefined).map((each) => each.n), [1, 2, 3], 'the half line is closed, and none after it is lost');
    releases = release();
    assert.equal(releases.one(id).removed.items, 3, 'the same after one more restart');
    assert.deepEqual([releases.one(id).state, releases.one(id).removed.items, files(join(bucket, KEPT, 'again')).length], ['done', 3, 0]);
    assert.deepEqual([releases.one(waits).state, existsSync(join(bucket, KEPT, 'later/1'))], ['waiting', true]);
    const late = startReleases({ dataDir, places, cloud, b2, exec: () => exec, now: () => Date.now() + 15 * 86_400_000 });
    await releases.decide(waits, 'grant');
    const then = startReleases({ dataDir, places, cloud, b2, exec: () => exec, now: () => Date.now() + 15 * 86_400_000 });
    await fails(then.decide(waits, 'start'), 'EXPIRED');
    assert.equal(late.one(waits).state, 'waiting');
    assert.equal(then.view().find((each) => each.id === waits).state, 'expired');
    await releases.decide(waits, 'stop');
  });

  it('a folder that would take a line along that stays, stays too; so does one without its number of files', async () => {
    for (const name of ['take/a', 'take/important', 'free2/a', 'same/f', 'count/a']) put(bucket, `${RUN}/${name}`);
    const answer = await submit(listOf([
      ['b2', `${RUN}/take`], ['b2', `${RUN}/take/a`], ['b2', `${RUN}/take/important`, { wait_for: 'the copy' }], ['b2', `${RUN}/free2`],
      ['b2', `${RUN}/same/f`], ['b2', `${RUN}/same/f`, { wait_for: 'the copy' }], ['b2', `${RUN}/count`, { files: '' }],
    ]));
    assert.deepEqual((await releases.items(answer.release, { state: 'refused' })).items.map((each) => [each.path.slice(`b2:lab/${RUN}/`.length), each.code]), [['take/', 'holds'], ['take/important', 'waits'], ['same/f', 'holds'], ['same/f', 'waits'], ['count', 'bytes']]);
    assert.equal(answer.items, 2, 'what lies in a folder that stays may go by itself');
    await releases.decide(answer.release, 'refuse');
  });

  it('a folder another window works in is theirs; one’s own may be listed', async () => {
    put(bucket, `${RUN}/theirs/a`); put(bucket, `${RUN}/mine/a`);
    await place(OTHER, 'open', { project: 'PaperX', location: `b2:lab/${RUN}/theirs`, kind: 'work' });
    await place(ME, 'open', { project: 'PaperX', location: `b2:lab/${RUN}/mine`, kind: 'work' });
    const answer = await submit(listOf([['b2', `${RUN}/theirs/a`], ['b2', `${RUN}/mine/a`]]));
    assert.deepEqual([answer.items, releases.one(answer.release).refusals[0].code], [1, 'others']);
    assert.match(answer.refused_why[0].why, /still works: they hand it in, or close it first/);
    await releases.decide(answer.release, 'refuse');
  });

  it('a file stays a file and a folder a folder; one file more in it, or one sent later, and it stays', async () => {
    for (const root of [bucket, drive]) for (const name of ['turn/file', 'turn/dir/a', 'turn/more/a', 'turn/well/a']) put(root, `${KEPT}/${name}`);
    put(bucket, `${KEPT}/turn/late/a`);
    const { release: id } = await submit(listOf([...['b2', 'drive'].flatMap((each) => ['turn/file', 'turn/dir', 'turn/more', 'turn/well'].map((name) => [each, `${KEPT}/${name}`])), ['b2', `${KEPT}/turn/late`]]));
    await releases.decide(id, 'grant');
    // Written long ago, and sent into the bucket after the list was made.
    state.sent = new Date(Date.now() + 5000).toISOString();
    for (const root of [bucket, drive]) {
      rmSync(join(root, KEPT, 'turn/file')); put(root, `${KEPT}/turn/file/result.nc`);
      rmSync(join(root, KEPT, 'turn/dir'), { recursive: true }); put(root, `${KEPT}/turn/dir`);
      put(root, `${KEPT}/turn/more/empty`, '');
    }
    await releases.decide(id, 'start');
    await releases.settled();
    const one = releases.one(id);
    assert.deepEqual([one.state, one.removed.items, one.gone.items], ['done', 2, 0], JSON.stringify(one.stayed));
    assert.deepEqual(Object.fromEntries(one.stayed.map((each) => [each.code, each.items])), { form: 4, size: 2, newer: 1 });
    for (const root of [bucket, drive]) assert.deepEqual(files(join(root, KEPT, 'turn')).map((each) => each.path).filter((each) => each !== 'late/a').sort(), ['dir', 'file/result.nc', 'more/a', 'more/empty']);
    assert.equal(existsSync(join(bucket, KEPT, 'turn/late/a')), true);
  });

  it('with another bucket set nothing of the list is taken for one of its files', async () => {
    put(bucket, `${KEPT}/moved/1`);
    const { release: id } = await submit(listOf([['b2', `${KEPT}/moved/1`]]));
    await releases.decide(id, 'grant');
    state.bucket = 'bal';
    await releases.decide(id, 'start');
    await releases.settled();
    assert.deepEqual([releases.one(id).state, releases.one(id).waiting.items, existsSync(join(bucket, KEPT, 'moved/1'))], ['approved', 1, true]);
    assert.match(releases.one(id).halt, /another bucket/);
    state.bucket = undefined;
    await releases.decide(id, 'start');
    await releases.settled();
    assert.equal(releases.one(id).removed.items, 1);
  });

  it('a folder on the way down that has a twin on Drive: what lies below stays', async () => {
    put(drive, `${KEPT}/way/1`); put(drive, `${KEPT}/way/sub/1`);
    const { release: id } = await submit(listOf([['drive', `${KEPT}/way/1`], ['drive', `${KEPT}/way/sub/1`]]));
    await releases.decide(id, 'grant');
    state.twins = [{ in: RUN, name: 'final_result', dir: true, bytes: -1, at: OLD.toISOString(), id: 'other' }];
    await releases.decide(id, 'start');
    await releases.settled();
    assert.deepEqual(releases.one(id).stayed.map((each) => [each.code, each.items]), [['two', 2]]);
    assert.equal(files(join(drive, KEPT, 'way')).length, 2);
  });

  it('what went is written down although something after it went wrong', async () => {
    put(drive, `${KEPT}/part/1`); put(drive, `${KEPT}/part/dir/1`);
    const { release: id } = await submit(listOf([['drive', `${KEPT}/part/1`], ['drive', `${KEPT}/part/dir`]]));
    await releases.decide(id, 'grant');
    state.untrashed = `${KEPT}/part/dir`;
    await releases.decide(id, 'start');
    await releases.settled();
    assert.deepEqual([releases.one(id).state, releases.one(id).removed.items, releases.one(id).waiting.items], ['approved', 1, 1]);
    assert.match(releases.one(id).halt, /still on Drive: quota/);
    await releases.decide(id, 'stop');
  });

  it('a job that began meanwhile, or a word of the operator, keeps an item that is next', async () => {
    for (const name of ['1', '2', '3']) put(bucket, `${KEPT}/while/${name}`);
    const { release: id } = await submit(listOf(['1', '2', '3'].map((name) => ['b2', `${KEPT}/while/${name}`])));
    await releases.decide(id, 'grant');
    state.during = async (path) => { if (path.endsWith('/1')) { jobs.push({ key: `b2:lab/${KEPT}/while/2`, name: 'job-2' }); marks.push(`b2:lab/${KEPT}/while/3`); } };
    await releases.decide(id, 'start');
    await releases.settled();
    assert.deepEqual([releases.one(id).state, releases.one(id).removed.items, releases.one(id).stayed.map((each) => each.code).sort()], ['done', 1, ['busy', 'marked']]);
  });

  it('while it is worked on no other removal may lean on a copy of the list', async () => {
    put(bucket, `${KEPT}/lean/1`);
    const { release: id } = await submit(listOf([['b2', `${KEPT}/lean/1`]]));
    await releases.decide(id, 'grant');
    let seen;
    state.during = async () => { seen = cloud.leaves(`b2:lab/${KEPT}/lean/1`); };
    await releases.decide(id, 'start');
    await releases.settled();
    assert.deepEqual([seen, cloud.leaves(`b2:lab/${KEPT}/lean/1`)], [true, false]);
  });

  it('an approval that runs out while it is cleared ends there; the log changes nothing but how an item ended', async () => {
    for (const name of ['1', '2']) put(bucket, `${KEPT}/out${name}/f`);
    const { release: id } = await submit(listOf([['b2', `${KEPT}/out1/f`], ['b2', `${KEPT}/out2/f`], ['b2', `${KEPT}/out3/f`, { wait_for: 'x' }]]));
    const left = releases.one(id).groups[0].runs[0].id;
    await fails(releases.decide(id, 'grant', { except: 'g1' }), 'INVALID_ARGUMENT');
    await fails(releases.decide(id, 'grant', { except: [left] }), 'INVALID_ARGUMENT');
    await releases.decide(id, 'grant');
    // Whoever writes into the log makes nothing of what was refused, and no other file of a listed one.
    appendFileSync(join(dataDir, 'places', 'releases', `${id}.log`), `${JSON.stringify({ n: 3, state: 'ready' })}\n${JSON.stringify({ n: 1, state: 'ready', key: `b2:lab/${RUN}/own/x` })}\n`);
    let days = 0;
    releases = startReleases({ dataDir, places, cloud, b2, exec: () => exec, now: () => Date.now() + days * 86_400_000, tell: async (...one) => { told.push(one); return true; } });
    assert.deepEqual([releases.one(id).waiting.items, releases.one(id).refused.items, (await releases.items(id, { state: 'ready' })).items.map((each) => each.path)], [2, 1, [`b2:lab/${KEPT}/out1/f`, `b2:lab/${KEPT}/out2/f`]]);
    state.during = async () => { days = 15; };
    await releases.decide(id, 'start');
    await releases.settled();
    const one = releases.one(id);
    assert.deepEqual([one.state, one.waiting.items + one.removed.items, files(join(bucket, KEPT)).filter((each) => /^out/.test(each.path)).length], ['expired', 2, 2], JSON.stringify(one.halt));
    assert.match(told.at(-1)[1], /Hand in what is left as a new list/);
    await fails(releases.decide(id, 'start'), 'EXPIRED');
    releases = release();
    await releases.decide(id, 'stop');
  });

  it('a service that stops begins nothing more, and goes on after the next start', async () => {
    for (const name of ['1', '2', '3']) put(bucket, `${KEPT}/halt/${name}`);
    const { release: id } = await submit(listOf(['1', '2', '3'].map((name) => ['b2', `${KEPT}/halt/${name}`])));
    await releases.decide(id, 'grant');
    const before_ = releases;
    let stopped;
    state.during = async (path) => { if (path.endsWith('/2')) stopped = before_.stop(); };
    await releases.decide(id, 'start');
    await releases.settled(); await stopped;
    assert.deepEqual([releases.one(id).state, files(join(bucket, KEPT, 'halt')).length], ['clearing', 2]);
    releases = release();
    state.during = undefined;
    assert.equal((await place(ME, 'clean', { release: id })).state, 'clearing', 'the same call has it go on');
    await releases.settled();
    assert.deepEqual([releases.one(id).state, releases.one(id).removed.items], ['done', 3]);
  });

  it('a name with a space in it that running text cut short still counts', async () => {
    mkdirSync(join(project, 'spaced'), { recursive: true });
    put(bucket, `${RUN}/spaced/a.nc`); put(bucket, 'WORK/40_RUNS/my runs/one/a.nc');
    await place(ME, 'open', { project: 'PaperX', location: join(project, 'spaced'), kind: 'final' });
    put(bucket, 'WORK/40_RUNS/exp/(v2)/x.nc');
    writeFileSync(join(project, 'spaced', 'figure.py'), 'data = open("WORK/40_RUNS/my runs/one/a.nc")\nmore = open("WORK/40_RUNS/exp/(v2)/x.nc")\n');
    await places.refreshRefs();
    const answer = await submit(listOf([['b2', 'WORK/40_RUNS/my runs/one/a.nc'], ['b2', `${RUN}/spaced/a.nc`], ['b2', 'WORK/40_RUNS/exp/(v2)/x.nc']]));
    assert.deepEqual([answer.items, releases.one(answer.release).refusals.map((each) => [each.code, each.items])], [1, [['named', 2]]], JSON.stringify(answer));
    await releases.decide(answer.release, 'refuse');
  });

  it('single files on Drive go into its trash by their names, and never without one', async () => {
    const asked = []; let listed;
    let answer = { code: 0, stdout: '', stderr: '' };
    const side = startExec({ dataDir: join(base, 'exec'), callCore: async () => ({ ok: false }), code: {}, github: {}, tickMs: 3_600_000, driveSide: async (args) => { asked.push(args); const at = args.indexOf('--files-from-raw'); if (at > 0) listed = readFileSync(args[at + 1], 'utf8'); return answer; } });
    await side.drive.trashFiles('WORK/a b', ['x 1.nc', '# y']);
    assert.deepEqual([asked[0][0], asked[0][1], listed, asked[0].includes('--drive-use-trash=true'), asked[0][asked[0].indexOf('--max-delete') + 1]], ['delete', 'gdrive:WORK/a b', 'x 1.nc\n# y\n', true, '2']);
    for (const names of [[], [''], ['a/b'], ['a\nb']]) await fails(side.drive.trashFiles('WORK/a', names), 'INVALID_ARGUMENT');
    await assert.rejects(side.drive.trashFiles('WORK/a', ['x'], { sure: () => { throw new Error('set to stay'); } }), /set to stay/);
    assert.equal(asked.length, 1, 'nothing was asked of Drive');
    answer = { code: 0, stdout: JSON.stringify([{ Name: 'x', Size: 3, ModTime: '2026-12-01T00:00:00Z', IsDir: false, ID: '1a' }, { Name: 'd', Size: -1, ModTime: '2026-12-01T00:00:00Z', IsDir: true }]), stderr: '' };
    assert.deepEqual(await side.drive.inside('WORK/a'), [{ name: 'x', dir: false, bytes: 3, at: '2026-12-01T00:00:00Z', id: '1a' }, { name: 'd', dir: true, bytes: -1, at: '2026-12-01T00:00:00Z' }]);
    answer = { code: 3, stdout: '', stderr: '' }; assert.deepEqual(await side.drive.inside('WORK/a'), []);
    answer = { code: 1, stdout: '', stderr: 'quota' }; assert.equal(await side.drive.inside('WORK/a'), undefined);
    await fails(side.drive.trashFiles('WORK/a', ['x']), 'DRIVE_FAILED');
    assert.deepEqual(readdirSync(join(base, 'exec', 'exec')).filter((each) => each.startsWith('trash-')), []);
    await side.stop();
  });

  it('a line that cannot be taken keeps the folder around it, and a folder B2 does not date stays', async () => {
    for (const name of ['odd/keepA.nc', 'odd/b', 'undated/a']) put(bucket, `${RUN}/${name}`);
    const answer = await submit(listOf([['b2', `${RUN}/odd`], ['b2', `${RUN}/odd/keep?.nc`, { wait_for: 'the copy' }], ['b2', `${RUN}/undated`]]));
    assert.deepEqual((await releases.items(answer.release, { state: 'refused' })).items.map((each) => each.code), ['holds', 'path']);
    await releases.decide(answer.release, 'grant');
    state.mute = true;
    await releases.decide(answer.release, 'start');
    await releases.settled();
    assert.deepEqual([releases.one(answer.release).stayed.map((each) => each.code), files(join(bucket, RUN, 'undated')).length], [['unread'], 1]);
  });

  it('what is said in the register while a list is cleared counts for the next item at once', async () => {
    for (const name of ['1', '2', '3']) put(bucket, `${KEPT}/said/${name}`);
    const mine = await place(ME, 'open', { project: 'PaperX', location: `b2:lab/${KEPT}/said`, kind: 'work' });
    const { release: id } = await submit(listOf(['1', '2', '3'].map((name) => ['b2', `${KEPT}/said/${name}`])));
    await releases.decide(id, 'grant');
    state.during = async (path) => { if (path.endsWith('/2')) await place(ME, 'keep', { place: mine.place, days: 30, reason: 'still read' }); };
    await releases.decide(id, 'start');
    await releases.settled();
    assert.deepEqual([releases.one(id).removed.items, releases.one(id).stayed.map((each) => [each.code, each.items])], [1, [['kept', 2]]]);
  });

  it('what came to Drive after the list was made stays, and so does the last copy of what was removed on B2 since', async () => {
    for (const name of ['new/1', 'new/2', 'new/dir/a', 'last/a']) put(drive, `${KEPT}/${name}`);
    const { release: id } = await submit(listOf(['new/1', 'new/2', 'new/dir', 'last/a'].map((name) => ['drive', `${KEPT}/${name}`])));
    await releases.decide(id, 'grant');
    const after_ = new Date(Date.now() + 60_000).toISOString();
    Object.assign(state, { made: { 2: after_, dir: after_ }, direct: [{ at: after_, path: `${KEPT}/last`, by: 'w-b' }] });
    await releases.decide(id, 'start');
    await releases.settled();
    const one = releases.one(id);
    assert.deepEqual([one.removed.items, Object.fromEntries(one.stayed.map((each) => [each.code, each.items]))], [1, { newer: 2, relied: 1 }], JSON.stringify(one.stayed));
    assert.match(one.stayed.find((each) => each.code === 'relied').why, /w-b removed the copy on B2 after the list was made/);
  });

  it('of two copies only one is removed for the sake of the other', async () => {
    const at = 'WORK/40_RUNS/pair/run/data';
    for (const root of [bucket, drive]) put(root, `${at}/a`);
    const { release: id } = await submit(listOf([['drive', at]]));
    await releases.decide(id, 'grant');
    // The bucket's copy is being removed by itself, because Drive has the same.
    const direct = await cloud.removing(at, { yes: true });
    await releases.decide(id, 'start');
    await releases.settled();
    assert.deepEqual(releases.one(id).stayed.map((each) => each.code), ['relied']);
    direct.over();
    // And the other way round: while the list has Drive's copy removed, the bucket's stays.
    const { release: next } = await submit(listOf([['drive', at, { kind: 'again' }]]));
    await releases.decide(next, 'grant');
    let seen;
    state.during = async () => { seen = await cloud.removing(at, { yes: true }).then(({ over }) => { over(); return 'it may'; }, (error) => error.code); };
    await releases.decide(next, 'start');
    await releases.settled();
    assert.deepEqual([seen, releases.one(next).removed.items, files(join(bucket, at)).length], ['COPY_GOES', 1, 1]);
  });

  it('when the log cannot be written nothing more goes; what was asked of a store before is accounted for later', async () => {
    for (const name of ['1', '2', '3']) put(bucket, `${KEPT}/log/${name}`);
    const { release: id } = await submit(listOf(['1', '2', '3'].map((name) => ['b2', `${KEPT}/log/${name}`])));
    await releases.decide(id, 'grant');
    const log = join(dataDir, 'places', 'releases', `${id}.log`);
    const { removeFiles } = b2;
    b2.removeFiles = (paths, asked) => removeFiles(paths, { ...asked, sure: async (path) => { await asked.sure(path); fs_.copyFileSync(log, `${log}.was`); rmSync(log); mkdirSync(log); } });
    try {
      await releases.decide(id, 'start');
      await releases.settled();
    } finally { b2.removeFiles = removeFiles; }
    assert.deepEqual([releases.one(id).state, releases.one(id).halt_code, files(join(bucket, KEPT, 'log')).length], ['approved', 'NOT_WRITTEN', 2]);
    rmSync(log, { recursive: true }); fs_.renameSync(`${log}.was`, log);
    // Stopped by a new start of the service, and by the operator: the one in between is not called untried.
    releases = release();
    await releases.decide(id, 'stop');
    await new Promise((go) => { setTimeout(go, 50); });
    const table_ = () => readFileSync(join(dataDir, 'places', 'releases', `${id}.csv`), 'utf8').split('\n').slice(1, 4).map((line) => line.split(',')[3]);
    assert.deepEqual(table_(), ['"asked to go', '"not tried"', '"not tried"']);
    rmSync(join(dataDir, 'places', 'releases', `${id}.csv`));
    releases = release(); releases.resume(1);
    await new Promise((go) => { setTimeout(go, 100); });
    assert.equal(table_()[1], '"not tried"', 'the table of a stopped list is written after a new start');
  });

  it('a long list is read as a few groups, the largest first, and quickly', () => {
    const items = Array.from({ length: 10_000 }, (_, at) => ({ n: at, key: `${at % 2 ? 'b2:lab/' : 'drive:'}WORK/40_RUNS/run_${at % 50}/m${at % 3}/f${Math.floor(at / 2)}`, bytes: at, paper: at % 10 ? 'ProjA' : 'ProjB', kind: 'cache', rebuild: 'run.py' }));
    const from = performance.now();
    const groups = grouped(numbered(items, ['b2:lab/WORK', 'drive:WORK']));
    assert.ok(performance.now() - from < 500);
    assert.deepEqual(groups.map((each) => [each.id, each.paper, each.unsaid]), [['g1', 'ProjA', 0], ['g2', 'ProjB', 0]]);
    assert.ok(groups[0].runs.every((run, at, all) => at === 0 || run.bytes <= all[at - 1].bytes));
    assert.equal(groups.flatMap((each) => each.runs).reduce((sum, run) => sum + run.items, 0), 10_000);
  });
});
