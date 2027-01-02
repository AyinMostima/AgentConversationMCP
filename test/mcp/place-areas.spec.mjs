// The drives and folders the operator takes in: what may be written where, how full they are,
// what is followed. And the settings: who changes what, who asks, who decides, what is undone.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { merged, operatorOnly, startConfig } from '../../src/mcp/place-config.mjs';
import { recent, startFollow } from '../../src/mcp/place-follow.mjs';
import { compiled, policyOf } from '../../src/mcp/place-policy.mjs';
import { areaOf, effectsOf, judge, protectionOf } from '../../src/mcp/place-rules.mjs';
import { startSurvey } from '../../src/mcp/place-survey.mjs';

const base = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-areas-'));
after(() => rmSync(base, { recursive: true, force: true }));
const put = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
const low = (path) => path.replaceAll('\\', '/').toLowerCase();

/** A register that only holds a policy. */
function register(policy = {}, list = []) {
  let stored = policy;
  let now = policyOf(stored);
  return {
    core: async (what, args) => { if (what === 'window') return args.name === 'night shift' ? { window_id: 'win_77', session_id: 'ses_9', window: 'night shift' } : {}; if (args.policy !== undefined) stored = JSON.parse(JSON.stringify(args.policy)); return { policy: stored }; },
    readPolicy: async () => { now = policyOf(stored); return now; }, readPlaces: async () => list, writeRules: async () => undefined,
    policy: () => now, rules: () => compiled(now, { home: 'C:\\Users\\nobody', temp: 'C:\\Temp' }), places: () => list, stored: () => stored,
  };
}

describe('folders that are only read', () => {
  const policy = compiled(policyOf({ work_roots: ['F:\\work'], projects: [{ name: 'P', path: 'F:\\code\\p' }], areas: [{ path: 'G:\\data', mode: 'read' }, { path: 'G:\\data\\mine', mode: 'write' }, { path: 'H:\\', mode: 'write' }] }), { home: 'C:\\Users\\nobody', temp: 'C:\\Temp' });
  const disk = { exists: (key) => /^[a-z]:(\/(data|data\/old|data\/mine|code|code\/p|work))?$/.test(key), isDir: () => true, children: () => [], size: () => undefined };
  const says = (effect, more = {}) => judge([effect], { policy, places: [], caller: { session: 's' }, cwd: 'f:/code/p', disk, now: Date.now(), alive: true, ...more }).map((each) => each.rule);
  it('takes the nearest folder that was named', () => {
    assert.deepEqual(['g:/data/x', 'g:/data/mine/x', 'h:/anything', 'f:/work/a', 'f:/code/p/src', 'e:/x'].map((key) => areaOf(key, policy)?.mode), ['read', 'write', 'write', 'write', 'write', undefined]);
  });
  it('refuses to write there, and lets read', () => {
    for (const kind of ['make', 'write', 'delete', 'move']) assert.ok(says({ kind, key: 'g:/data/old/x.csv', via: 'Write', text: '' }).includes('read-only'), kind);
    assert.ok(!says({ kind: 'write', key: 'g:/data/mine/x.csv', via: 'Write', text: '' }).includes('read-only'));
    assert.ok(!says({ kind: 'make', key: 'h:/new/deep', via: 'mkdir', dir: true, folder: true, text: '' }).includes('area'), 'a folder in a drive that was opened for writing is no stray');
    assert.ok(says({ kind: 'make', key: 'e:/other/new', via: 'mkdir', dir: true, folder: true, text: '' }, { disk: { ...disk, exists: (key) => key === 'e:/other' || key === 'e:' } }).includes('area'));
    assert.ok(says({ kind: 'make', key: 'h:/new', via: 'mkdir', dir: true, folder: true, text: '' }).includes('root'), 'the root of a drive stays clear all the same');
  });
  it('lets whoever holds a place there write in it', () => {
    const mine = { id: 'plc_1', key: 'g:/data/old', state: 'open', kind: 'work', session: 's', project: 'P' };
    const at = { caller: { session: 's', place: 'plc_1' } };
    assert.ok(!says({ kind: 'write', key: 'g:/data/old/x.csv', via: 'Write', text: '' }, { places: [mine], ...at }).includes('read-only'));
    // Finished results are registered where they lie: that opens nothing.
    assert.ok(says({ kind: 'write', key: 'g:/data/old/x.csv', via: 'Write', text: '' }, { places: [{ ...mine, kind: 'support' }], ...at }).includes('read-only'));
  });
  it('takes an archive of what is there for reading, and unpacking there for writing', () => {
    const tar = (command) => effectsOf({ client: 'claude', tool: 'Bash', input: { command }, cwd: 'F:/work' }, { disk }).flatMap((effect) => says(effect)).includes('read-only');
    for (const command of ['tar -czf F:/work/o.tgz -C G:/data/old .', 'tar cf F:/work/o.tar -C G:/data/old x.csv', 'tar -C G:/data/old --create -f F:/work/o.tar .', 'tar -tf F:/work/o.tar -C G:/data/old']) assert.equal(tar(command), false, command);
    for (const command of ['tar -xf F:/work/archive.tar -C G:/data/old', 'tar xzf F:/work/car.tgz -C G:/data/old', 'tar --extract -f F:/work/a.tar -C G:/data/old']) assert.equal(tar(command), true, command);
  });
  it('looks at where a path really leads, and at what lies in a folder that goes as a whole', () => {
    const through = { ...disk, real: (key) => key.replace('f:/work/link', 'g:/data/old') };
    assert.ok(says({ kind: 'write', key: 'f:/work/link/x.csv', via: 'Write', text: '' }, { disk: through }).includes('read-only'));
    const nested = compiled(policyOf({ work_roots: ['F:\\work'], projects: [], areas: [{ path: 'F:\\work\\a\\raw', mode: 'read' }] }), { home: 'C:\\Users\\nobody', temp: 'C:\\Temp' });
    assert.ok(says({ kind: 'delete', key: 'f:/work/a', via: 'rm', tree: true, text: '' }, { policy: nested, disk: { ...disk, isDir: () => false } }).includes('read-only'));
    assert.ok(!says({ kind: 'write', key: 'f:/work/a/new.txt', via: 'Write', text: '' }, { policy: nested }).includes('read-only'));
  });
});

describe('the settings and who changes them', () => {
  const claude = { session_id: 'ses_1', agent_id: 'agt_claude', label: 'Claude', window: 'desk' };
  const codex = { session_id: 'ses_2', agent_id: 'agt_codex', label: 'Codex', window: 'build' };
  const grok = { session_id: 'ses_3', label: 'Grok', window: 'checks' };
  const begin = (policy = {}) => {
    const dataDir = mkdtempSync(join(base, 'config-'));
    const places = register({ work_roots: [join(base, 'work')], projects: [], ...policy });
    const told = [];
    return { dataDir, places, told, config: startConfig({ dataDir, places, tell: async (owner, text) => { told.push([owner.window, text]); return true; } }) };
  };
  const code = async (work, expected) => { await assert.rejects(work, (error) => { assert.equal(error.code, expected, error.message); return true; }); };

  it('works a list in entry by entry, and numbers by their name', () => {
    assert.deepEqual(merged('areas', [{ path: 'G:\\a', mode: 'read' }], { path: 'g:/A/', mode: 'write' }), [{ path: 'g:/A/', mode: 'write' }]);
    assert.deepEqual(merged('work_roots', ['F:\\w'], ['G:\\w']), ['F:\\w', 'G:\\w']);
    assert.deepEqual(merged('read_too', ['F:\\w', 'F:\\x'], [{ path: 'f:/W', remove: true }]), ['F:\\x']);
    assert.deepEqual(merged('big', { bytes: 1, files: 5000 }, { bytes: 3 }), { bytes: 3, files: 5000 });
    assert.throws(() => merged('big', { bytes: 1, files: 5000 }, { size: 3 }), /is not in big/);
    assert.throws(() => merged('big', { bytes: 1, files: 5000 }, 3), /takes an object/);
  });
  it('a scheduler changes what is theirs to weigh at once, and it is written down', async () => {
    const { config, places, dataDir } = begin();
    const done = await config.use({ set: { days: { trial: 10 }, big: { bytes: 2e9 } }, reason: 'longer runs' }, claude);
    assert.equal(done.state, 'changed');
    assert.deepEqual([places.policy().days.trial, places.policy().big.bytes], [10, 2e9]);
    const [entry] = config.log();
    assert.deepEqual([entry.by, entry.what, entry.reason, entry.before.big.bytes, entry.after.big.bytes], ['desk', 'changed', 'longer runs', 1024 ** 3, 2e9]);
    assert.ok(readFileSync(join(dataDir, 'places', 'config-log.jsonl'), 'utf8').includes('longer runs'));
    await config.undo(entry.id);
    assert.deepEqual([places.policy().days.trial, places.policy().big.bytes], [7, 1024 ** 3]);
    await code(config.undo(entry.id), 'CHANGED_SINCE');
    await code(config.use({ set: { big: { bytes: 2e9 } } }, claude), 'INVALID_ARGUMENT');
    await code(config.use({ set: { nonsense: 1 }, reason: 'x' }, claude), 'INVALID_ARGUMENT');
    await code(config.use({ set: { rules: { area: 'loud' } }, reason: 'x' }, claude), 'INVALID_ARGUMENT');
    assert.equal((await config.use({ set: { big: { bytes: 1024 ** 3 } }, reason: 'the same' }, claude)).state, 'unchanged');
  });
  it('others ask; a scheduler decides, and whoever asked is told', async () => {
    const { config, places, told } = begin();
    const asked = await config.use({ set: { days: { work: 20 } }, reason: 'the fit takes two weeks' }, codex);
    assert.deepEqual([asked.state, asked.decides, places.policy().days.work], ['asked', 'scheduler', 14]);
    assert.equal((await config.use({ set: { days: { work: 20 } }, reason: 'again' }, codex)).request, asked.request, 'the same thing is asked once');
    await code(config.use({ grant: asked.request }, grok), 'NOT_A_SCHEDULER');
    await code(config.use({ refuse: asked.request }, claude), 'INVALID_ARGUMENT');
    assert.equal((await config.use({ grant: asked.request }, claude)).state, 'granted');
    assert.equal(places.policy().days.work, 20);
    assert.ok(told.some(([window, text]) => window === 'build' && /was granted by desk/.test(text)));
    await code(config.use({ grant: asked.request }, claude), 'SETTLED');
    const other = await config.use({ set: { days: { work: 30 } }, reason: 'more' }, codex);
    assert.equal((await config.use({ withdraw: other.request }, codex)).state, 'withdrawn');
    assert.equal(places.policy().days.work, 20);
  });
  it('what protects is the operator’s, whoever asks', async () => {
    mkdirSync(join(base, 'keys'), { recursive: true });
    const { config, places } = begin({ protected: [{ path: join(base, 'keys'), level: 'all', note: 'keys' }], areas: [{ path: join(base, 'keys'), mode: 'read' }], schedulers: ['Claude'] });
    for (const set of [
      { protected: [{ path: join(base, 'keys'), remove: true }] }, { protected: [{ path: join(base, 'keys'), level: 'tree' }] }, { rules: { root: 'record' } }, { rules: { protected: 'warn' } }, { rules: { 'read-only': 'record' } }, { rules: { area: 'off' } },
      { record_only: true }, { schedulers: ['Codex'] }, { quiet_hours: 2 }, { areas: [{ path: join(base, 'keys'), mode: 'write' }] }, { areas: [{ path: 'F:\\', mode: 'write' }] }, { old: { 'codex-talks': { by: 'ai' } } }, { old: { 'codex-tasks': { days: 2 } } },
    ]) {
      const asked = await config.use({ set, reason: 'I need it' }, claude);
      assert.deepEqual([asked.state, asked.decides], ['asked', 'operator'], JSON.stringify(set));
      await code(config.use({ grant: asked.request }, { ...claude, window: 'other desk' }), 'OPERATOR_DECIDES');
      await config.use({ withdraw: asked.request }, claude);
    }
    assert.equal(places.policy().protected.find((each) => each.note === 'keys').level, 'all');
    // More protection, a louder rule and a further folder to read are anybody's who schedules.
    for (const set of [{ protected: [{ path: 'F:\\more', level: 'keep' }] }, { rules: { area: 'warn' } }, { areas: [{ path: base, mode: 'read' }] }]) assert.equal((await config.use({ set, reason: 'safer' }, claude)).state, 'changed', JSON.stringify(set));
    const asked = await config.use({ set: { rules: { root: 'record' } }, reason: 'I need it' }, claude);
    assert.equal((await config.settle(asked.request, 'grant', 'operator')).state, 'granted');
    assert.equal(places.policy().rules.root, 'record');
  });
  describe('folders the user lets go by name', () => {
    const paper = join(base, 'paper', 'final');
    const held = (more = {}) => ({ imported: [{ path: paper, level: 'final', note: 'ProjA final_workdir' }, { path: join(base, 'pilot'), level: 'keep', note: 'ProjA trial' }, { path: join(paper, 'figures'), level: 'final', note: 'ProjA figures' }, { path: 'b2:lab/40_RUNS/x', level: 'final', note: 'ProjA run' }], protected: [{ path: join(base, 'data'), level: 'keep', note: 'research data' }, { path: join(base, 'vault'), level: 'all', note: 'keys' }], ...more });
    before(() => { for (const name of ['paper/final/old_1', 'paper/final/old_2', 'paper/final/figures/old', 'paper/final/.git/x', 'pilot', 'data/a', 'vault/a', 'plain']) mkdirSync(join(base, name), { recursive: true }); });
    const guarded = (places, path) => protectionOf(low(path), places.rules())?.note;
    it('inside a protected folder the word the user gave is enough, for three days; the rest stays protected', async () => {
      const { config, places } = begin(held());
      await code(config.use({ unprotect: [join(paper, 'old_1')] }, codex), 'INVALID_ARGUMENT');
      const done = await config.use({ unprotect: [join(paper, 'old_1'), join(paper, 'old_2')], user_said: 'yes, the old versions may go' }, codex);
      assert.deepEqual([done.state, done.paths.length, Math.round((Date.parse(done.until) - Date.now()) / 86_400_000)], ['open', 2, 3]);
      assert.match(done.next, /place plan/);
      assert.deepEqual([join(paper, 'old_1', 'a'), join(paper, 'old_2'), paper, join(paper, 'new'), join(paper, 'figures', 'old')].map((path) => guarded(places, path)), [undefined, undefined, 'ProjA final_workdir', 'ProjA final_workdir', 'ProjA figures']);
      const [entry] = config.log();
      assert.deepEqual([entry.by, entry.reason, entry.after.opened.map((each) => [each.by, each.said])[0]], ['build', 'yes, the old versions may go', ['build', 'yes, the old versions may go']]);
      // One is protected again by anyone; taking the change back protects what it let go.
      assert.deepEqual((await config.use({ protect: [join(paper, 'old_2')], reason: 'still cited' }, grok)).closed, [join(paper, 'old_2')]);
      assert.deepEqual([guarded(places, join(paper, 'old_1')), guarded(places, join(paper, 'old_2'))], [undefined, 'ProjA final_workdir']);
      await config.undo(entry.id);
      assert.equal(guarded(places, join(paper, 'old_1')), 'ProjA final_workdir');
      await code(config.undo(entry.id), 'CHANGED_SINCE');
    });
    it('lifts what protected it then, and nothing that is said of it later', async () => {
      const { config, places } = begin(held());
      await config.use({ unprotect: [join(paper, 'old_1')], user_said: 'yes' }, codex);
      assert.equal(guarded(places, join(paper, 'old_1')), undefined);
      await config.replace({ protected: [...places.policy().protected, { path: join(paper, 'old_1'), level: 'keep', note: 'cited after all' }] });
      assert.equal(guarded(places, join(paper, 'old_1')), 'cited after all');
      // Protected more by the same entry, it is another one.
      await config.use({ unprotect: [join(base, 'pilot')], user_said: 'yes' }, codex);
      await config.replace({ protected: [...places.policy().protected, { path: join(base, 'pilot'), level: 'final', note: 'submitted' }] });
      assert.equal(guarded(places, join(base, 'pilot')), 'submitted');
    });
    it('taking back what protected it lets nothing go again, and a second yes is asked for like the first', async () => {
      const { config, places } = begin(held());
      await config.use({ unprotect: [join(paper, 'old_1')], user_said: 'yes' }, codex);
      await config.use({ protect: [join(paper, 'old_1')], reason: 'wait' }, codex);
      await code(config.undo(config.log()[0].id), 'CHANGED_SINCE');
      assert.equal(guarded(places, join(paper, 'old_1')), 'ProjA final_workdir');
      // What another yes let go since is not closed by taking the first back.
      const [, first] = config.log();
      await config.use({ unprotect: [join(paper, 'old_1')], user_said: 'yes, now' }, claude);
      await code(config.undo(first.id), 'CHANGED_SINCE');
      assert.equal(guarded(places, join(paper, 'old_1')), undefined);
      const { request } = await config.use({ unprotect: join(base, 'data'), user_said: 'yes' }, claude);
      await config.settle(request, 'grant', 'operator');
      assert.deepEqual([(await config.use({ unprotect: join(base, 'data'), user_said: 'longer' }, claude)).state, places.policy().opened.find((each) => each.path === join(base, 'data')).said], ['asked', 'yes']);
    });
    it('an entry of no form, or for longer than the days there are, lets nothing go and breaks nothing', () => {
      const entry = { path: join(paper, 'old_1'), by: 'x', said: 'x', over: [`final ${low(paper)}`] };
      for (const until of ['2099-01-01', 2030, ['2099-01-01'], { toString: 0 }, 'soon', undefined]) assert.deepEqual(policyOf({ opened: [{ ...entry, until }, null, 'x'] }).opened, [], JSON.stringify(until));
      const until = new Date(Date.now() + 60_000).toISOString();
      assert.equal(protectionOf(low(join(paper, 'old_1')), compiled(policyOf(held({ opened: [{ ...entry, until }] })), { home: 'C:\\U', temp: 'C:\\T' })), undefined);
      assert.equal(protectionOf(low(join(paper, 'old_1')), compiled(policyOf(held({ opened: [{ ...entry, until, over: undefined }] })), { home: 'C:\\U', temp: 'C:\\T' })).note, 'ProjA final_workdir');
    });
    it('is over by itself after that time', async () => {
      const { places } = begin(held({ opened: [{ path: join(paper, 'old_1'), until: new Date(Date.now() - 1000).toISOString(), by: 'build', said: 'yes' }] }));
      assert.equal(guarded(places, join(paper, 'old_1')), 'ProjA final_workdir');
    });
    it('the whole of a finished folder, what the operator protected, and the cloud wait for a click at the console', async () => {
      const { config, places } = begin(held());
      for (const path of [join(base, 'data'), 'b2:lab/40_RUNS/x/y']) {
        const asked = await config.use({ unprotect: path, user_said: 'yes' }, claude);
        assert.deepEqual([asked.state, asked.decides, /Tell the user/.test(asked.note)], ['asked', 'operator', true], JSON.stringify(asked));
      }
      assert.equal(guarded(places, join(base, 'data')), 'research data');
      const { request } = await config.use({ unprotect: join(base, 'data'), user_said: 'yes' }, claude);
      await config.settle(request, 'grant', 'operator');
      assert.equal(guarded(places, join(base, 'data')), undefined);
      // One entry of the imported list that is no finished work goes by the word.
      assert.equal((await config.use({ unprotect: join(base, 'pilot'), user_said: 'yes' }, codex)).state, 'open');
    });
    it('keys, what AGORA protects by itself, a folder that holds something protected, and what is not protected at all are refused', async () => {
      const { config } = begin(held());
      for (const [path, why] of [[join(base, 'vault', 'a'), /not let go this way: keys/], [paper, /holds what is protected by itself/], [join(paper, '.git', 'x'), /history/], [join(base, 'plain'), /nothing protects/], [join(paper, 'none'), /not there/], ['relative', /full path/], [join(base, 'work'), /not there|work area/]]) {
        await assert.rejects(config.use({ unprotect: [path], user_said: 'yes' }, claude), (error) => { assert.match(error.message, why, path); return true; });
      }
      await code(config.use({ set: { opened: [{ path: join(paper, 'old_1'), until: '2099-01-01' }] }, reason: 'x' }, claude), 'INVALID_ARGUMENT');
      await code(config.use({ unprotect: Array.from({ length: 21 }, (_, at) => join(paper, String(at))), user_said: 'yes' }, claude), 'INVALID_ARGUMENT');
    });
    it('protecting more waits for nobody', async () => {
      const { config, places } = begin(held());
      assert.equal((await config.use({ protect: [join(base, 'plain')], level: 'final', reason: 'submitted' }, codex)).state, 'protected');
      assert.deepEqual([guarded(places, join(base, 'plain')), (await config.use({ protect: [join(paper, 'old_1')], reason: 'x' }, codex)).state], ['submitted', 'unchanged']);
      await code(config.use({ protect: [join(base, 'plain')] }, codex), 'INVALID_ARGUMENT');
      await code(config.use({ protect: [join(base, 'plain')], level: 'all', reason: 'x' }, codex), 'INVALID_ARGUMENT');
    });
  });
  it('a folder to write in cannot be slipped into one that is only read', () => {
    const before_ = policyOf({ areas: [{ path: 'G:\\data', mode: 'read' }] });
    const next = policyOf({ areas: [{ path: 'G:\\data', mode: 'read' }, { path: 'G:\\data\\sub', mode: 'write' }] });
    assert.match(operatorOnly(before_, next, ['areas']).join(), /only/);
    // Nor as a project or a work root, and no drive as a whole.
    assert.match(operatorOnly(before_, policyOf({ areas: before_.areas, projects: [...before_.projects, { name: 'sample', path: 'G:\\data\\sample' }] }), ['projects']).join(), /only/);
    assert.match(operatorOnly(before_, policyOf({ areas: before_.areas, work_roots: [...before_.work_roots, 'G:\\data\\work'] }), ['work_roots']).join(), /only/);
    assert.match(operatorOnly(before_, policyOf({ areas: before_.areas, projects: [...before_.projects, { name: 'all', path: 'H:\\' }] }), ['projects']).join(), /whole drive/);
  });
  it('weaker protection inside what is protected more is the operator’s, also where nobody set it', async () => {
    const { config } = begin({ protected: [{ path: 'F:\\private', level: 'all', note: 'keys' }] });
    for (const path of ['F:\\private\\sub', 'C:\\Users\\nobody\\.ssh\\old']) {
      const asked = await config.use({ set: { protected: [{ path, level: 'keep' }] }, reason: 'x' }, claude);
      assert.deepEqual([asked.state, asked.decides], ['asked', 'operator'], path);
    }
    assert.equal((await config.use({ set: { protected: [{ path: 'F:\\other', level: 'keep' }] }, reason: 'x' }, claude)).state, 'changed');
  });
  it('who schedules is known by what it is, not by what it is called', async () => {
    const { config, places } = begin();
    // A window of another application that calls itself so.
    assert.equal(config.isScheduler({ ...codex, window: 'Claude' }), false);
    assert.equal(config.isScheduler({ ...codex, label: 'Claude-2' }), false);
    assert.equal(config.isScheduler({ ...claude, window: 'anything' }), true);
    await config.replace({ schedulers: ['Claude', 'night shift'] });
    assert.deepEqual(places.policy().scheduler_windows, { 'night shift': 'win_77' });
    assert.equal(config.isScheduler({ ...codex, window: 'night shift', window_id: 'win_77' }), true);
    assert.equal(config.isScheduler({ ...codex, window: 'night shift', window_id: 'win_78' }), false);
    await code(config.replace({ schedulers: ['Claude', 'nobody here'] }), 'INVALID_ARGUMENT');
    assert.deepEqual(places.policy().schedulers, ['Claude', 'night shift']);
  });
  it('a list of cloud folders is no way to have a protected or a very large file read', async () => {
    const { config } = begin({ protected: [{ path: join(base, 'vault'), level: 'all', note: 'keys' }] });
    put(join(base, 'vault', 'key.csv'), 'path,status\n10_RAW,active\n');
    put(join(base, 'huge.csv'), `path,status\n10_RAW,active\n${'x'.repeat(1_100_000)}`);
    put(join(base, 'list.json'), 'path,status\n10_RAW,active\n');
    for (const [name, why] of [['vault/key.csv', /protected/], ['huge.csv', /larger than 1 MB/], ['list.json', /CSV file/]]) await assert.rejects(config.use({ set: { cloud_classes: join(base, name) }, reason: 'x' }, codex), (error) => error.code === 'CHECK_FAILED' && why.test(error.message), name);
  });
  it('a scheduler names the list of cloud folders; only the operator takes it out, or changes what the cloud refuses by', async () => {
    const list = join(base, 'folders.csv');
    writeFileSync(list, 'path,status\n10_RAW,active\n10_RAW/11_METEO,active\n');
    const { config, places } = begin();
    await code(config.use({ set: { cloud_classes: join(base, 'no-list.csv') }, reason: 'x' }, claude), 'CHECK_FAILED');
    assert.equal((await config.use({ set: { cloud_classes: list }, reason: 'the standard of today' }, claude)).state, 'changed');
    assert.equal(places.policy().cloud_classes, list);
    const out = await config.use({ set: { cloud_classes: null }, reason: 'x' }, claude);
    assert.deepEqual([out.state, out.decides], ['asked', 'operator']);
    await config.settle(out.request, 'grant', 'operator');
    assert.equal(places.policy().cloud_classes, undefined);
    assert.match(operatorOnly(policyOf({ cloud_classes: list, rules: { 'cloud-class': 'deny' } }), policyOf({ cloud_classes: 'F:\\other.csv', rules: { 'cloud-class': 'deny' } }), ['cloud_classes']).join(), /refuses by/);
  });
  it('refuses what is not there, and holds no more than five requests of one window', async () => {
    const { config } = begin();
    await code(config.use({ set: { areas: [{ path: join(base, 'nowhere'), mode: 'read' }] }, reason: 'x' }, claude), 'CHECK_FAILED');
    for (let at = 0; at < 5; at += 1) assert.equal((await config.use({ set: { days: { work: 20 + at } }, reason: 'x' }, codex)).state, 'asked');
    await code(config.use({ set: { days: { work: 30 } }, reason: 'x' }, codex), 'TOO_MANY');
  });
  it('the operator’s own change is written down too, and a setting only the console knows is not lost', async () => {
    const { config, places } = begin({ imported_note: 'x' });
    await config.replace({ quiet_hours: 48 });
    assert.deepEqual([places.policy().quiet_hours, places.stored().imported_note, config.log()[0].by], [48, 'x', 'operator']);
  });
  it('one entry of the imported keep list is let go by the operator, written down by itself, and can come back', async () => {
    const imported = ['drive:T/10_RAW/a_sup/x', 'drive:T/10_RAW/a_sup/y', 'drive:T/40_RUNS/b'].map((path) => ({ path, level: 'keep', note: 'n' }));
    const { config, places } = begin({ imported });
    assert.deepEqual([config.kept('a_SUP').found, config.kept('a_sup\\x').items.map((each) => each.path), config.kept('', 2).items.length, config.kept('').all], [2, [imported[0].path], 2, 3]);
    await code(config.release('drive:T/10_RAW/a_sup'), 'NOT_FOUND');
    await config.release(imported[0].path);
    assert.deepEqual(places.policy().imported.map((each) => each.path), [imported[1].path, imported[2].path]);
    const [entry] = config.log();
    assert.deepEqual([entry.by, entry.before.imported, entry.after.imported], ['operator', [imported[0]], []]);
    await config.undo(entry.id);
    assert.deepEqual(places.policy().imported.map((each) => each.path).sort(), imported.map((each) => each.path).sort());
    await code(config.undo(entry.id), 'CHANGED_SINCE');
    // The taking back is a change as well, and can be taken back.
    await config.undo(config.log()[0].id);
    assert.deepEqual(places.policy().imported.map((each) => each.path), [imported[1].path, imported[2].path]);
    // No session asks for it or does it: it is not among what can be set.
    await code(config.use({ set: { imported: [] }, reason: 'x' }, claude), 'INVALID_ARGUMENT');
  });
});

describe('how full what was taken in is', () => {
  const at = join(base, 'area');
  let calls;
  let now;
  let wrote;
  const make = (policy = {}) => {
    const places = register({ work_roots: [join(at, 'work')], projects: [{ name: 'P', path: join(at, 'work', 'p') }], areas: [{ path: join(at, 'data'), mode: 'read' }], ...policy }, [{ id: 'plc_9', key: low(join(at, 'data', 'big')), state: 'open', kind: 'work', owner: 'desk', purpose: 'the runs', bytes: 5 }]);
    const run = async (args) => {
      calls.push(args);
      if (args.includes('--drives')) return [{ drive: 'F:', disk: 0, total: 100, free: 40, label: 'work' }, { drive: 'H:', disk: 1, total: 100, free: 90, label: '' }];
      return { root: args[2], at: 'x', ms: 3, denied: [], tree: { n: '', b: 300, o: 0, f: 4, d: 1, t: 1_700_000_000, k: [{ n: 'Big', b: 200, f: 3, d: 0, t: 1_700_000_000 }] } };
    };
    return { places, run, survey: startSurvey({ dataDir: mkdtempSync(join(base, 'survey-')), run, places, now: () => now, trace: () => ({ writers: () => (wrote === undefined ? [] : [{ last: new Date(wrote).toISOString() }]) }) }) };
  };
  before(() => { for (const each of ['work/p', 'data/Big', 'data/small', 'elsewhere', 'data/keys']) mkdirSync(join(at, each), { recursive: true }); put(join(at, 'data', 'one.txt'), 'x'); });

  it('counts only what was named, one after the other, and again only when it was written in', async () => {
    calls = []; now = Date.parse('2027-01-10T00:00:00Z'); wrote = undefined;
    const { survey } = make();
    const counted = [];
    for (let turn = 0; turn < 5; turn += 1) { const done = await survey.round(); if (done !== undefined) counted.push(done.key); now += 60_000; }
    assert.deepEqual(counted.sort(), [low(join(at, 'data')), low(join(at, 'work'))], 'a project inside a work root is counted with it, and nothing else of the computer');
    now += 30 * 3_600_000;
    assert.equal(survey.round(), undefined, 'nothing was written there');
    wrote = now - 1000;
    assert.notEqual(survey.round(), undefined);
    await survey.settled();
    const view = await survey.view();
    assert.deepEqual(view.drives.map((each) => [each.drive, each.free]), [['F:', 40], ['H:', 90]]);
    assert.deepEqual(view.areas.map((each) => [each.is, each.mode, each.bytes === null]), [['area', 'read', false], ['work', 'write', false], ['project', 'write', true]]);
    assert.equal(view.areas[0].top[0].name, 'Big');
  });
  it('looks into one folder when it is opened, and not into keys', async () => {
    calls = [];
    const { survey } = make({ protected: [{ path: join(at, 'data', 'keys'), level: 'all', note: 'keys' }] });
    await survey.count(low(join(at, 'data')));
    assert.ok(calls.at(-1).includes('--closed'));
    const seen = survey.browse(join(at, 'data'));
    assert.deepEqual(seen.folders.map((each) => [each.name, each.bytes, each.owner, each.shut]), [['Big', 200, 'desk', false], ['keys', null, null, true], ['small', null, null, false]]);
    assert.equal(seen.mode, 'read');
    assert.throws(() => survey.browse(join(at, 'data', 'keys')), (error) => error.code === 'PROTECTED');
    assert.throws(() => survey.browse('data'), (error) => error.code === 'INVALID_ARGUMENT');
    assert.throws(() => survey.count(low(join(at, 'nowhere'))), (error) => error.code === 'NOT_FOUND');
  });
  it('tells what changed last in a folder, and draws how one that is followed grows', async () => {
    const { places, run, survey } = make({ protected: [{ path: join(at, 'data', 'keys'), level: 'all', note: 'keys' }] });
    put(join(at, 'data', 'keys', 'id'), 'secret'); put(join(at, 'data', 'Big', 'new.csv'), 'abc');
    const seen = await recent(join(at, 'data'), { shut: (path) => path.endsWith('keys') });
    assert.ok(seen.recent.some((each) => each.name === 'Big/new.csv'));
    assert.ok(!seen.recent.some((each) => each.name.startsWith('keys/')));
    const follow = startFollow({ dataDir: mkdtempSync(join(base, 'follow-')), places, run, survey, now: () => now });
    follow.follow(join(at, 'data'), true);
    await follow.settled();
    now += 11 * 60_000;
    await follow.round();
    const [one] = follow.view();
    assert.deepEqual([one.points.length, one.bytes, one.files], [2, 300, 4]);
    const looked = await follow.look(join(at, 'data', 'Big'));
    assert.deepEqual([looked.owner, looked.there, looked.recent[0].name], ['desk', true, 'new.csv']);
    assert.deepEqual(follow.follow(join(at, 'data'), false), []);
    await assert.rejects(follow.look(join(at, 'data', 'keys')), (error) => error.code === 'PROTECTED');
    // Followed, and protected since: it is let go, and not looked into.
    follow.follow(join(at, 'data'), true);
    await follow.settled();
    places.rules().protected.push({ key: low(join(at, 'data')), level: 'all' });
    assert.deepEqual(follow.follow(join(at, 'data'), false), []);
    places.rules().protected.pop();
    assert.throws(() => follow.follow('F:\\', true), (error) => error.code === 'INVALID_ARGUMENT');
  });
});
