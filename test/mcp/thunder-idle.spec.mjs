// Who an idle Thunder machine belongs to decides whether AGORA deletes it.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { startThunder } from '../../src/mcp/thunder.mjs';
import { startFakeThunderApi } from '../support/fake-thunder-api.mjs';

const base = mkdtempSync(join(tmpdir(), 'acm-thunder-idle-'));
const until = async (what, note = () => '') => {
  for (let i = 0; i < 100 && !what(); i += 1) await new Promise((go) => setTimeout(go, 50));
  assert.ok(what(), `${what} ${JSON.stringify(note())}`);
};
let api;
let thunder;
let checks = 0;
const said = [];
const start = (told) => {
  thunder = startThunder({
    dataDir: base,
    setup: {
      state: async () => ({ ready: true, missing: [], token: { state: 'ok' }, drive: { state: 'missing' }, tools: {} }),
      thunderCall: async (path, { method, headers, body, auth }) => {
        const answer = await fetch(`${api.url}${path}`, { method, headers: auth ? { ...headers, authorization: 'Bearer good' } : headers, body });
        return { status: answer.status, text: await answer.text() };
      },
    },
    callCore: async () => ({ ok: true, result: { session_id: 'ses_x', label: 'x' } }),
    run: async () => {
      checks += 1;
      return { code: 0, stdout: '0\nLOAD 0.01 0.02\n', stderr: '', timedOut: false };
    },
    intervalMs: 200,
    tickMs: 100,
    env: {},
    say: (line) => said.push(line),
    notifyUser: (one) => told.push(one.text),
  });
};
after(async () => {
  await thunder?.stop();
  await api?.close();
  rmSync(base, { recursive: true, force: true });
});

test('an idle machine AGORA made is deleted; one made elsewhere stays, and the operator hears of it once', async () => {
  const long = new Date(Date.now() - 45 * 60_000).toISOString();
  const machine = (uuid, port) => ({ uuid, name: uuid, status: 'RUNNING', cpuCores: '8', numGpus: '1', gpuType: 'a6000', ip: '127.0.0.1', port, storage: 100, template: 'base', createdAt: long, httpPorts: [] });
  const record = (uuid, by) => ({ uuid, name: uuid, by, created_at: long, drive: { state: 'none' }, idle: { rule: 2, since: long, checked_at: long } });
  api = await startFakeThunderApi({ token: 'good', state: { instances: { 0: machine('ours', 2201), 1: machine('theirs', 2202), 2: machine('unknown', 2203) } } });
  const dir = join(base, 'thunder');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'id_ed25519'), 'test');
  writeFileSync(join(dir, 'token'), 'good');
  // The third is not in AGORA's records at all: it appears in Thunder's list.
  writeFileSync(join(dir, 'instances.json'), JSON.stringify({ ours: record('ours', 'operator'), theirs: record('theirs', 'elsewhere') }));
  const told = [];
  start(told);
  // As the console's first look does: the token is known to work from here on.
  await thunder.handle('x', 'thunder_status', {});
  const gone = () => api.calls.filter((one) => /\/delete$/.test(one.path)).map((one) => one.path.split('/').at(-2));
  await until(() => gone().length > 0 && told.some((one) => one.includes('theirs')), () => ({ told, said }));
  await new Promise((go) => setTimeout(go, 1000));
  assert.deepEqual(gone(), ['0']);
  assert.equal(told.filter((one) => one.includes('theirs')).length, 1, JSON.stringify(told));
  assert.ok(checks >= 3);
  // Nor by a session, whatever its idle time, nor by a time a session sets.
  for (const [op, args] of [['delete', { instance: 'theirs', yes: true }], ['keep', { instance: 'theirs', hours: 1 }]]) {
    const answer = await thunder.handle('x', 'thunder_call', { op, args });
    assert.equal(answer.error?.code, 'NOT_YOURS', JSON.stringify(answer));
  }
  assert.deepEqual(gone(), ['0']);
});

test('a session protects its machine from being deleted when idle, for a time and with a reason; then the clock starts', async () => {
  const call = (args) => thunder.handle('x', 'thunder_call', args);
  const list = async () => (await thunder.handle('x', 'thunder_status', {})).result.instances;
  const dir = join(base, 'thunder', 'instances.json');
  const made = await call({ op: 'create', args: { name: 'build-a', gpu: 'a6000', hours: 1, yes: true } });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.match(made.result.reminder, /protect_hours \(at most 12/);
  for (const args of [{ protect_hours: 13, reason: 'x' }, { protect_hours: -1, reason: 'x' }, { protect_hours: 'long', reason: 'x' }, { protect_hours: 2 }]) {
    assert.equal((await call({ op: 'keep', args: { instance: 'build-a', ...args } })).error?.code, 'INVALID_ARGUMENT', JSON.stringify(args));
  }
  const kept = await call({ op: 'keep', args: { instance: 'build-a', protect_hours: 3, reason: 'checks between builds' } });
  assert.equal(kept.ok, true, JSON.stringify(kept));
  // The end set at its making gives way; what it is protected for is said.
  assert.equal(kept.result.instance.delete_at, kept.result.instance.protect.until);
  const seen = (await list()).find((one) => one.name === 'build-a').protected;
  assert.deepEqual([seen.reason, seen.by, Math.round((Date.parse(seen.until) - Date.now()) / 3600_000)], ['checks between builds', 'x', 3]);
  await thunder.stop();
  await api.close();

  // Idle for 45 minutes: protected still, protected until 10 minutes ago, until 31 minutes ago, and by the operator without end.
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const names = { still: ago(-60), fresh: ago(10), over: ago(31), always: null };
  const machine = (uuid, port) => ({ uuid, name: uuid, status: 'RUNNING', cpuCores: '8', numGpus: '1', gpuType: 'a6000', ip: '127.0.0.1', port, storage: 100, template: 'base', createdAt: ago(90), httpPorts: [] });
  api = await startFakeThunderApi({ token: 'good', state: { instances: Object.fromEntries(Object.keys(names).map((name, index) => [index, machine(name, 2300 + index)])) } });
  writeFileSync(dir, JSON.stringify(Object.fromEntries(Object.entries(names).map(([name, until]) => [name, { uuid: name, name, by: { session_id: 'ses_x', label: 'x' }, created_at: ago(90), drive: { state: 'none' }, protect: { until, reason: 'r', by: 'x' }, idle: { rule: 2, since: ago(45), checked_at: ago(45) } }]))));
  start([]);
  await thunder.handle('x', 'thunder_status', {});
  const gone = () => api.calls.filter((one) => /\/delete$/.test(one.path)).map((one) => one.path.split('/').at(-2));
  await until(() => gone().length > 0);
  await new Promise((go) => setTimeout(go, 1000));
  assert.deepEqual(gone(), ['2'], 'only the one whose protection was over for half an hour');
  // Ended early: back to the rule, from now on.
  assert.equal((await call({ op: 'keep', args: { instance: 'still', protect_hours: 0 } })).ok, true);
  assert.equal((await list()).find((one) => one.name === 'still').protected, undefined);
});
