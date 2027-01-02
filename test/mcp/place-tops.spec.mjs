// The first level of the cloud: what a call to a cloud tool would make there, and what is let through.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { madeBy, startTops } from '../../src/mcp/place-tops.mjs';

const HOME = '/lustre/home/acct-lab/user';
const there = { 'drive|': ['WORK_DRIVE', 'Colab Notebooks'], 'drive|WORK_DRIVE': ['40_RUNS', '90_ARCHIVE'], 'b2|': ['WORK_DRIVE', '10_RAW'], 'b2|WORK_DRIVE': ['40_RUNS'], 'hpc|': ['agora', 'other_proj'] };
function start(more = {}) {
  const asked = []; const noted = []; let mode = 'deny';
  const tops = startTops({ bucketOf: () => 'lab', tops: () => ['b2:lab/WORK_DRIVE', 'drive:WORK_DRIVE'], homeOf: () => HOME, mode: () => mode, note: (line) => noted.push(line), names: async (store, path) => { asked.push(`${store}|${path}`); return there[`${store}|${path}`]; }, ...more });
  return { tops, asked, noted, set: (next) => { mode = next; } };
}
const colab = (command, more = {}) => ['compute_exec', { target: 'colab:a100', op: 'exec', args: { command, ...more } }];
const pi = (command, more = {}) => ['compute_exec', { target: 'hpc:pi', op: 'job', args: { command, ...more } }];

describe('the first level of the cloud', () => {
  it('refuses something new there, whichever tool would make it', async () => {
    const { tops } = start();
    for (const call of [
      ['b2_call', { op: 'to_drive', args: { path: 'my_backup/x' } }],
      ['hpc_call', { op: 'drive', args: { action: 'copy', direction: 'to_drive', drive: 'MyDrive/new_runs/a' } }],
      ['hpc_call', { op: 'drive', args: { action: 'copy', direction: 'to_b2', b2: 'WORK_DRIVE/scratch/a' } }],
      ['hpc_call', { op: 'files', args: { action: 'mkdir', path: '~/proj_tmp', any: true } }],
      ['hpc_call', { op: 'files', args: { action: 'copy', path: '~/agora/a', to: `${HOME}/copy_of_a` } }],
      ['compute_exec', { target: 'colab:a100', op: 'job', args: { command: 'python fit.py', results: 'fit_out/run1' } }],
      ['compute_exec', { target: 'hpc:pi', op: 'job', args: { command: 'python fit.py', results: 'fit_out/run1', important: true } }],
      ['compute_exec', { target: 'colab:a100', op: 'upload', args: { from: 'D:/a.py', to: '/content/drive/MyDrive/a.py' } }],
      colab('mkdir -p /content/drive/MyDrive/tmp_runs/a && python fit.py'), colab('cd "/content/drive/My Drive" && mkdir trial2'), colab('cp -r out /content/drive/MyDrive/WORK_DRIVE/out_old'),
      colab("import os\nos.makedirs('/content/drive/MyDrive/ckpt_old', exist_ok=True)", { python: true }), colab('rclone copy out b2:lab/dryrun_1'),
      pi('mkdir -p ~/proj_scratch/a'), pi('mkdir -p $HOME/proj_scratch'), pi(`cp -r $RESULTS_DIR ${HOME}/results_backup`),
      // To be kept: on the supercomputer as well it goes to both, unless the call says otherwise.
      ['compute_exec', { target: 'hpc:pi', op: 'job', args: { command: 'python fit.py', results: 'fit_out/run1', keep: 'final' } }],
      ['compute_exec', { target: 'colab:a100', op: 'exec', args: { command: 'python fit.py', results: 'fit_out/run1' } }],
      ['compute_exec', { target: 'hpc:pi', op: 'upload', args: { from: 'D:/a', to: '~/new_folder/a' } }], ['compute_exec', { target: 'hpc:any', op: 'job', args: { command: 'mkdir ~/b' } }],
      pi('mkdir -p "$DRIVE_DIR/new"', { drive: 'mount' }), pi('cp -r out ${DRIVE_DIR}/out_old', { drive: { folder: 'WORK_DRIVE' } }),
      // They tell large letters from small ones: this would be a folder beside the other.
      ['b2_call', { op: 'to_drive', args: { path: 'work_drive/40_RUNS/x' } }], ['b2_call', { op: 'to_drive', args: { path: 'WORK_DRIVE/40_runs/x' } }],
      ['colab_call', { tool: 'run_code', args: { code: "!mkdir -p /content/drive/MyDrive/nb_tmp\nprint(1)" } }], ['colab_call', { tool: 'run_code', args: { code: 'mkdir /content/drive/MyDrive/nb_tmp', language: 'bash' } }],
    ]) assert.equal((await tops.before(...call))?.code, 'CLOUD_ROOT', JSON.stringify(call));
  });
  it('lets through what goes below a folder that exists, what reads, and what programs keep for themselves', async () => {
    const { tops } = start();
    for (const call of [
      ['b2_call', { op: 'to_drive', args: { path: 'WORK_DRIVE/40_RUNS/2027-01/x' } }], ['b2_call', { op: 'list', args: { path: 'nowhere' } }],
      // A list is looked at job by job, as it is taken up (exec.mjs).
      ['compute_exec', { target: 'hpc:any', op: 'job', args: { jobs: [{ name: 'a', command: 'hostname' }, { name: 'b', command: 'mkdir ~/b' }] } }],
      ['compute_exec', { target: 'hpc:pi', op: 'job', args: { command: 'python fit.py', results: 'fit_out/run1', keep: 'final', important: false } }], ['compute_exec', { target: 'hpc:pi', op: 'upload', args: { from: 'D:/a', to: 'agora/work/x/a' } }],
      pi('mkdir -p "$DRIVE_DIR/new"', { drive: { folder: 'WORK_DRIVE/40_RUNS' } }), pi('mkdir -p "$DRIVE_DIR/new"'),
      ['compute_exec', { target: 'colab:a100', op: 'job', args: { command: 'python fit.py > log.txt', results: 'WORK_DRIVE/40_RUNS/2027-01/new_run' } }],
      // Kept on the supercomputer: the path is a name there and goes nowhere yet.
      ['compute_exec', { target: 'hpc:pi', op: 'job', args: { command: 'python fit.py', results: 'fit_out/run1' } }],
      colab('mkdir -p /content/work/x; ls /content/drive/MyDrive/nowhere; cat /content/drive/MyDrive/nowhere/a'), colab('mkdir -p "$OUT/a"'), colab("echo 'mkdir /content/drive/MyDrive/said_only'"),
      colab('mkdir -p /content/drive/MyDrive/WORK_DRIVE/40_RUNS/new/deep'), colab('rclone copy b2:lab/nowhere/x /content/work/x'), colab('rclone copy out b2:lab/10_RAW/new'),
      pi('mkdir -p ~/.cache/x ~/agora/work/x ~/other_proj/new'), pi('mkdir -p /tmp/x $TMPDIR/y'), pi('mkdir -p out && cp a out/'),
      ['hpc_call', { op: 'files', args: { action: 'mkdir', path: '~/agora/x' } }], ['hpc_call', { op: 'files', args: { action: 'list', path: '~/nowhere' } }], ['colab_call', { tool: 'get_status' }],
    ]) assert.equal(await tops.before(...call), undefined, JSON.stringify(call));
  });
  it('asks anew before it refuses, holds nothing up when the cloud cannot say, and writes down what it saw', async () => {
    const list = ['WORK_DRIVE']; let at = 0; let asked = 0;
    const { tops, noted, set } = start({ now: () => at, names: async () => { asked += 1; return list; } });
    const call = ['b2_call', { op: 'to_drive', args: { path: 'NEW_ONE/x' } }];
    const refused = await tops.before(...call, { client: 'claude', session: 's1' });
    assert.match(refused.message, /NEW_ONE would be new in the first level of Drive.*WORK_DRIVE\/40_RUNS/);
    assert.deepEqual([noted[0].rule, noted[0].act, noted[0].key, noted[0].session], ['root', 'deny', 'drive:NEW_ONE', 's1']);
    // The operator made it meanwhile.
    list.push('NEW_ONE'); at += 10_000;
    assert.equal(await tops.before(...call), undefined); assert.equal(asked, 2);
    assert.equal(await tops.before(...call), undefined); assert.equal(asked, 2, 'what is known is not asked again');
    for (const names of [async () => undefined, async () => { throw new Error('no answer'); }]) assert.equal(await start({ names }).tops.before(...call), undefined);
    set('record'); assert.equal(await tops.before('b2_call', { op: 'to_drive', args: { path: 'OTHER/x' } }), undefined);
    await new Promise((done) => { setTimeout(done, 5); }); assert.equal(noted.at(-1).act, 'record');
    set('off'); await tops.before('b2_call', { op: 'to_drive', args: { path: 'THIRD/x' } }); assert.equal(noted.length, 2);
  });
  it('waits for a slow cloud no longer than it may, asks it once for all, and refuses nothing it saw only a part of', async () => {
    let asked = 0;
    const slow = start({ limitMs: 30, names: () => { asked += 1; return new Promise(() => undefined); } });
    const call = ['b2_call', { op: 'to_drive', args: { path: 'NEW_ONE/x' } }];
    const began = Date.now();
    assert.deepEqual(await Promise.all([slow.tops.before(...call), slow.tops.before(...call)]), [undefined, undefined]);
    assert.ok(Date.now() - began < 1000); assert.equal(asked, 1);
    assert.equal(await start({ names: async () => ({ names: ['WORK_DRIVE'], whole: false }) }).tops.before(...call), undefined);
    // Only written down: the call does not wait at all.
    slow.set('record'); assert.equal(await slow.tops.before(...call), undefined);
  });
  it('looks into the home folder of the account the call means', () => {
    const made = (args, target = 'hpc:pi') => madeBy('compute_exec', { target, op: 'job', args: { command: 'mkdir ~/project/x', ...args } }, { homeOf: () => HOME });
    assert.deepEqual([made({})[0].target, made({ account: 'other' })[0].target, made({ account: 'other' }, 'hpc:pi@lab')[0].target], ['pi', 'pi@other', 'pi@lab']);
  });
  it('takes the folder a job asked for as one name, and what is asked for twice as sent to both', () => {
    const made = (op, args) => madeBy('compute_exec', { target: 'hpc:pi', op, args }, { bucket: 'lab', homeOf: () => HOME }).map((each) => `${each.store}:${each.path}`);
    assert.deepEqual(made('job', { command: 'mkdir -p $DRIVE_DIR/out', drive: { folder: 'Colab Notebooks' } }), ['drive:Colab Notebooks/out']);
    assert.deepEqual(made('exec', { command: 'true', results: 'r/a', important: true }), ['b2:r/a', 'drive:r/a']);
    assert.deepEqual(made('exec', { command: 'true', results: 'r/a', keep: 'final' }), []);
  });
  it('reads a call of any shape', () => {
    for (const args of [{}, { args: null }, { args: [] }, { op: 'job', args: { jobs: [null, 3, {}] } }, { op: 'job', target: 'hpc:pi', args: { drive: null, results: 4, command: 'mkdir $DRIVE_DIR/x' } }, { target: 5, args: { command: 7 } }]) for (const tool of ['compute_exec', 'b2_call', 'hpc_call', 'colab_call']) assert.deepEqual(madeBy(tool, args), []);
  });
});
