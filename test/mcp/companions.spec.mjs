// Test for the programs beside the service (Colab Playground, Cockpit Tools): started with
// it where they are installed, do not run, and the operator did not switch that off. The
// real service runs against a stand-in for Colab Playground; no real program is started
// here, and Cockpit Tools is named by a file that does not exist.
//
// Run: node --test test/mcp/companions.spec.mjs
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { cockpitLook, cockpitState, companionsState, startCompanions } from '../../src/mcp/companions.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const base = mkdtempSync(join(tmpdir(), `acm-companions-${randomBytes(4).toString('hex')}-`));
const dataDir = join(base, 'data');
const fake = join(base, 'fake');
mkdirSync(fake, { recursive: true });
const stateFile = join(fake, 'state.json');
const closed = () => ({ running: false, control: true, changes: true, active: 'acc1', accounts: [{ id: 'acc1', email: 'someone@example.com', balance: 10, rate: 0 }], runtimes: [], available: { acc1: [] }, operations: {} });
const appRuns = () => JSON.parse(readFileSync(stateFile, 'utf8')).running;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(check, timeoutMs, what) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    if (await check()) {
      return;
    }
    await sleep(150);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const ENV = {
  ACM_AUTOSTART: 'on',
  COLAB_PLAYGROUND_EXE: join(repoRoot, 'test', 'support', 'fake-colab-app.mjs'),
  COLAB_PLAYGROUND_PROXY: 'off',
  FAKE_COLAB_DIR: fake,
  // Whatever this machine has installed, no real Cockpit Tools is started by a test.
  ACM_COCKPIT_APP: join(base, 'no-such-cockpit-tools.exe'),
};

describe('programs beside the service', { concurrency: false }, () => {
  let service;

  after(async () => {
    await service?.stop();
    for (const name of Object.keys(ENV)) {
      delete process.env[name];
    }
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('starts what is installed and does not run, and nothing else', async () => {
    const launched = [];
    const opened = [];
    const programs = (colab, cockpit) => ({
      colab: { probe: async () => colab, open: async () => (opened.push('colab'), { running: true }) },
      cockpit: { state: async () => cockpit, launch: (exe) => launched.push(exe) },
    });
    const said = [];
    // Both installed, neither runs: both are started.
    assert.deepEqual(await startCompanions({ deps: programs({ installed: true, running: false }, { installed: true, running: false, exe: 'X:/cockpit-tools.exe' }), say: (line) => said.push(line) }), ['colab', 'cockpit']);
    assert.deepEqual([opened, launched, said.length], [['colab'], ['X:/cockpit-tools.exe'], 2]);
    // One that runs is not touched; one that could not be asked may be running and is left alone.
    assert.deepEqual(await startCompanions({ deps: programs({ installed: true, running: true }, { installed: true, running: true, exe: 'X:/cockpit-tools.exe' }) }), []);
    assert.deepEqual(await startCompanions({ deps: programs({ installed: true, running: null }, { installed: false, running: false, exe: null }) }), []);
    // What the operator switched off stays closed, each on its own.
    assert.deepEqual(await startCompanions({ settings: { autostart_colab: false }, deps: programs({ installed: true, running: false }, { installed: true, running: false, exe: 'X:/cockpit-tools.exe' }) }), ['cockpit']);
    assert.deepEqual(await startCompanions({ settings: { autostart_colab: true, autostart_cockpit: false }, deps: programs({ installed: true, running: false }, { installed: true, running: false, exe: 'X:/cockpit-tools.exe' }) }), ['colab']);
    assert.deepEqual([opened.length, launched.length], [2, 2]);
    // A program that fails to start does not keep the other from starting.
    const broken = programs({ installed: true, running: false }, { installed: true, running: false, exe: 'X:/cockpit-tools.exe' });
    broken.colab.open = async () => {
      throw new Error('no such file');
    };
    const lines = [];
    assert.deepEqual(await startCompanions({ deps: broken, say: (line) => lines.push(line) }), ['cockpit']);
    assert.match(lines[0], /Colab Playground could not be started.*no such file/);

    assert.deepEqual(await companionsState({ deps: programs({ installed: true, running: null }, { installed: true, running: true }) }), { colab: { installed: true, running: false }, cockpit: { installed: true, running: true } });
  });

  it('reports a failed Cockpit launch when the child emits an error', async (t) => {
    const lines = [];
    const deps = { cockpit: { state: async () => ({ installed: true, running: false, exe: 'X:/cockpit-tools.exe' }) } };
    const launch = t.mock.method(childProcess, 'spawn', () => {
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit('error', new Error('launch denied')));
      return child;
    });
    try {
      syncBuiltinESMExports();
      const started = await startCompanions({ settings: { autostart_colab: false }, deps, say: (line) => lines.push(line) });
      assert.deepEqual(started, []);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /Cockpit Tools could not be started.*launch denied/);
    } finally {
      launch.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it('reads non-ASCII Cockpit paths even when PowerShell starts with ASCII output', { skip: process.platform !== 'win32' }, async (t) => {
    const folder = join(base, '\u4e2d\u6587 Tools');
    const program = join(folder, 'cockpit-tools.exe');
    const run = childProcess.execFile;
    const query = t.mock.method(childProcess, 'execFile', (file, args, options, done) => {
      // Supply both Windows answers without consulting the machine's installation.
      const setup = [
        '[Console]::OutputEncoding = [Text.Encoding]::ASCII',
        'function Get-Process { [pscustomobject]@{ Path = $env:TEST_PROGRAM } }',
        "function Get-ItemProperty { [pscustomobject]@{ DisplayName = 'Cockpit Tools'; InstallLocation = $env:TEST_FOLDER } }",
      ];
      const script = [...setup, args.at(-1)].join('\n');
      return run(file, [...args.slice(0, -1), script], { ...options, env: { ...process.env, TEST_PROGRAM: program, TEST_FOLDER: folder } }, done);
    });
    try {
      syncBuiltinESMExports();
      assert.deepEqual(await cockpitLook(), { running: program, installed: program });
    } finally {
      query.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it('finds Cockpit Tools where it is named, runs, was registered, or was found before', async () => {
    const folder = join(base, 'cockpit');
    mkdirSync(folder, { recursive: true });
    const program = join(folder, 'cockpit-tools.exe');
    writeFileSync(program, '');
    const nowhere = { LOCALAPPDATA: join(base, 'none'), ProgramFiles: join(base, 'none'), HOME: join(base, 'none') };
    const memory = join(base, 'memory');
    // Not there at all.
    assert.deepEqual(await cockpitState({ env: nowhere, dataDir: memory, look: async () => ({}) }), { installed: false, exe: null, running: false });
    // Registered by its installer, not running.
    assert.deepEqual(await cockpitState({ env: nowhere, dataDir: memory, look: async () => ({ installed: program }) }), { installed: true, exe: program, running: false });
    // Remembered from then on, also when the system no longer tells.
    assert.deepEqual(await cockpitState({ env: nowhere, dataDir: memory, look: async () => ({}) }), { installed: true, exe: program, running: false });
    assert.deepEqual(await cockpitState({ env: nowhere, look: async () => ({ running: program }) }), { installed: true, exe: program, running: true });
    // A named file decides, whatever else is found; one that is not there is not installed.
    assert.deepEqual(await cockpitState({ env: { ...nowhere, ACM_COCKPIT_APP: join(base, 'missing.exe') }, dataDir: memory, look: async () => ({ installed: program }) }), { installed: false, exe: null, running: false });
    assert.deepEqual(await cockpitState({ env: { ...nowhere, ACM_COCKPIT_APP: program }, look: async () => ({}) }), { installed: true, exe: program, running: false });
  });

  it('starts Colab Playground with the service, unless the operator switched that off', async () => {
    Object.assign(process.env, ENV);
    writeFileSync(stateFile, JSON.stringify(closed()));
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    await waitFor(() => appRuns() === true, 20000, 'the app to be started with the service');
    await waitFor(() => service.output.join('').includes('Colab Playground was started with the service'), 40000, 'the service to say so');
    assert.ok(!service.output.join('').includes('Cockpit Tools was started'));

    // Both are on until the operator says otherwise, one by one.
    const settings = async () => (await service.admin('GET', '/api/v1/bootstrap')).settings;
    assert.deepEqual([(await settings()).autostart_colab, (await settings()).autostart_cockpit], [true, true]);
    await assert.rejects(service.admin('PUT', '/api/v1/settings', { autostart_colab: 'no' }), { code: 'INVALID_ARGUMENT' });
    const changed = await service.admin('PUT', '/api/v1/settings', { autostart_colab: false });
    assert.deepEqual([changed.autostart_colab, changed.autostart_cockpit], [false, true]);

    // The console is told what is there, the operator only.
    const asked = (token) => fetch(`${service.mcpBase}/connectors/companions`, { headers: token === undefined ? {} : { 'x-acm-admin-token': token } });
    assert.equal((await asked()).status, 401);
    assert.deepEqual((await (await asked(service.adminToken)).json()).result, { colab: { installed: true, running: true }, cockpit: { installed: false, running: false } });

    // Started again with the app closed: it stays closed now.
    await service.stop();
    writeFileSync(stateFile, JSON.stringify(closed()));
    service = await startService({ dataDir, ...ports });
    await sleep(4000);
    assert.equal(appRuns(), false);
    assert.ok(!service.output.join('').includes('was started with the service'));
  });
});
