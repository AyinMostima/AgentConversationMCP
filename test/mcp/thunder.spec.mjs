import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, after, before } from 'node:test';
import { startFakeThunderApi } from '../support/fake-thunder-api.mjs';
import { balanceView, readBalance, cpuOnlyReading, estimatePerHour, idleReading, shapeCatalog, scrub, spentBetween } from '../../src/mcp/thunder.mjs';
import { callTool, connectClient, freePort, repoRoot, startService } from '../support/service.mjs';

const runFile = promisify(execFile);
const ok = (answer) => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.result;
};
const root = fileURLToPath(new URL('../..', import.meta.url));
const scripts = ['drive-mount.sh', 'drive-unmount.sh'].map((name) => join(root, 'scripts', 'thunder', name));
const wslOk = process.platform === 'win32' && spawnSync('wsl', ['-d', 'Ubuntu', '-e', 'true'], { timeout: 30000 }).status === 0;
let fake;
after(async () => fake?.close());

describe('Thunder test support and pure gateway helpers', () => {
  it('serves public fixtures and enforces bearer authentication', async () => {
    fake = await startFakeThunderApi({ token: 'fixture-token' });
    const publicResponse = await fetch(`${fake.url}/v2/pricing`);
    assert.equal(publicResponse.status, 200);
    const pricing = await publicResponse.json();
    assert.equal(pricing.pricing.h100_x1, 3.2);
    const denied = await fetch(`${fake.url}/v1/instances/list`);
    assert.equal(denied.status, 401);
    const allowed = await fetch(`${fake.url}/v1/instances/list`, { headers: { authorization: 'Bearer fixture-token' } });
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), {});
  });

  it('records API requests without retaining secrets', async () => {
    await fetch(`${fake.url}/v1/instances/create`, {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-token', 'content-type': 'application/json' },
      body: JSON.stringify({ public_key: 'private-marker', token: 'secret-marker', gpu_type: 'h100', num_gpus: 1 }),
    });
    const last = fake.calls.at(-1);
    assert.equal(last.method, 'POST');
    assert.equal(last.body.public_key, '[REDACTED]');
    assert.equal(last.body.token, '[REDACTED]');
    assert.equal(JSON.stringify(fake.calls).includes('private-marker'), false);
  });

  it('computes the contract cost estimate and shapes catalog entries', () => {
    assert.equal(estimatePerHour({ pricing: { h100_x1: 3.2, additional_vcpus: 0.04, disk_gb: 0.0003 }, specs: { h100_x1: { vcpuOptions: [4] } } }, { spec: 'h100_x1', vcpus: 8, disk_gb: 100 }), 3.39);
    const catalog = shapeCatalog({ h100_x1: 3.2, additional_vcpus: 0.04, disk_gb: 0.0003 }, { h100_x1: { vcpuOptions: [4, 8], storageGB: { min: 100, max: 500 } } }, { h100_x1: 'available' }, { base: {} });
    assert.equal(catalog.templates[0].name, 'base');
    assert.equal(catalog.specs[0].spec, 'h100_x1');
    assert.equal(catalog.specs[0].per_hour, 3.2);
    assert.equal(scrub('token=private-marker', ['private-marker']), 'token=***');
  });

  it('calls an instance idle only when GPUs, CPUs and jobs all rest', () => {
    assert.equal(idleReading('0\n0\nLOAD 0.05 0.10\n'), true);
    // A CPU-bound job leaves the GPUs at 0 % but not the load.
    assert.equal(idleReading('0\nLOAD 22.00 21.80\n'), false);
    assert.equal(idleReading('37\nLOAD 0.20 0.30\n'), false);
    assert.equal(idleReading('0\nLOAD 0.10 0.10\n', 1), false, 'a compute_exec job runs');
    // Nothing to go by is not idle.
    assert.equal(idleReading('0\n'), false);
    assert.equal(idleReading(''), false);
    // GPUs resting while CPUs work: a cheaper machine would do.
    assert.equal(cpuOnlyReading('0\n0\nLOAD 22.00 21.80\n'), true);
    assert.equal(cpuOnlyReading('40\nLOAD 22.00 21.80\n'), false);
    assert.equal(cpuOnlyReading('0\nLOAD 0.10 0.10\n'), false);
  });

  it('estimates the balance from what was entered and what was spent since', () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const registry = {
      a: { per_hour: 2, created_at: '2026-12-20T08:00:00Z' },
      b: { per_hour: 1, created_at: '2026-12-19T00:00:00Z', ended_at: '2026-12-20T06:00:00Z' },
    };
    assert.equal(spentBetween(registry, Date.parse('2026-12-20T00:00:00Z'), now), 14);
    // Entered at 10:00: 2 h of instance a since, $4 off.
    const view = balanceView({ usd: 100, at: '2026-12-20T10:00:00Z' }, registry, 2, now);
    assert.deepEqual([view.estimate_usd, view.hours_left, view.trend], [96, 48, [100, 98, 96]]);
    assert.equal(balanceView(null, registry, 2, now), null);
    assert.equal(balanceView({ usd: 10, at: '2026-12-20T10:00:00Z' }, {}, 0, now).hours_left, null);
    assert.equal(view.from, 'entered');
  });

  it('takes the balance Thunder says, and what was entered only when that is newer', () => {
    assert.equal(readBalance({ net_account_position_cents: -195, current_credit: 3 }), -1.95);
    assert.equal(readBalance({ current_credit: 80, upcoming_invoice: { subtotal: 1250 } }), 67.5);
    for (const other of [undefined, {}, { current_credit: 80 }, { net_account_position_cents: null }]) assert.equal(readBalance(other), undefined);
    const now = Date.parse('2026-12-20T12:00:00Z');
    const registry = { a: { per_hour: 2, created_at: '2026-12-20T08:00:00Z' } };
    const read = { usd: 40, at: '2026-12-20T11:30:00Z', trend: [[Date.parse('2026-12-18T11:00:00Z'), 9], [Date.parse('2026-12-20T09:00:00Z'), 10], [Date.parse('2026-12-20T10:30:00Z'), 42]] };
    const view = balanceView({ usd: 100, at: '2026-12-20T10:00:00Z' }, registry, 2, now, read);
    // Half an hour since at $2; the top-up between the readings stays visible, the old one is gone.
    assert.deepEqual([view.from, view.estimate_usd, view.trend], ['thunder', 39, [10, 42, 39]]);
    assert.equal(balanceView({ usd: 100, at: '2026-12-20T11:45:00Z' }, registry, 2, now, read).from, 'entered');
    assert.equal(balanceView(null, registry, 2, now, read).from, 'thunder');
  });

  it('keeps the drive scripts valid bash', async (t) => {
    const bash = process.env.BASH ?? (process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash');
    if (!existsSync(bash) && bash.includes('\\')) return t.skip('bash unavailable');
    for (const script of scripts) {
      await runFile(bash, ['-n', script]);
    }
  });

  it('says which files only the cache of a mount holds', async (t) => {
    if (process.platform !== 'win32' || !wslOk) return t.skip('needs WSL Ubuntu');
    const at = join(root, 'scripts', 'thunder', 'drive-unmount.sh').replaceAll('\\', '/');
    const there = `/mnt/${at[0].toLowerCase()}${at.slice(2)}`;
    const unmount = (text) => {
      const script = `H=$(mktemp -d); export HOME="$H"; mkdir -p "$H/.cache/rclone/vfsMeta/gdrive"; echo '${text}' > "$H/.cache/rclone/vfsMeta/gdrive/f"; sed 's/\\r$//' '${there}' > "$H/u.sh"; bash "$H/u.sh" "$H/none" 5; echo "EXIT=$?"; rm -rf "$H"`;
      return execFileSync('wsl', ['-d', 'Ubuntu', '-e', 'bash', '-s'], { input: script, encoding: 'utf8' });
    };
    assert.match(unmount('{"Dirty": true}'), /DRIVE_DRAINED=NO unsent=1\nEXIT=3/);
    assert.match(unmount('{"Dirty": false}'), /DRIVE=NONE\nEXIT=0/);
  });

  it('fake ssh writes argv and stdin and follows control files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acm-fake-ssh-'));
    writeFileSync(join(dir, 'mount.out'), 'DRIVE_MOUNT=FUSE\n');
    const fakeSsh = join(root, 'test', 'support', 'fake-ssh.mjs');
    const stdout = execFileSync(process.execPath, [fakeSsh, 'host', 'bash', '-s'], { input: 'drive-mount.sh', encoding: 'utf8', env: { ...process.env, FAKE_SSH_DIR: dir }});
    assert.match(stdout, /DRIVE_MOUNT=FUSE/);
    assert.match(readFileSync(join(dir, 'calls.log'), 'utf8'), /drive-mount/);
  });
});

describe('Thunder gateway service contract', { concurrency: false }, () => {
  const base = mkdtempSync(join(tmpdir(), 'acm-thunder-service-'));
  const dataDir = join(base, 'data');
  const fakeSshDir = join(base, 'ssh');
  const confPath = join(base, 'rclone.conf');
  let api;
  let service;
  let client;
  let secondClient;
  let token;
  let originalPath;

  async function pair(label) {
    const agent = await service.admin('POST', '/api/v1/agents', {
      agent_id: `agt_${label}`,
      provider: 'openai',
      client_kind: 'codex-desktop',
      display_name: label,
    });
    void agent;
    const pairing = await service.admin('POST', '/api/v1/pairings', {
      agent_id: `agt_${label}`,
      project_id: 'thunder-project',
      label,
    });
    const connected = await connectClient(service.mcpUrl, pairing.token, `${label}-thunder-test`);
    await callTool(connected, 'request_pairing', {
      client_kind: 'codex-desktop',
      cwd: base,
      run_id: `thunder-${label}`,
    });
    await service.admin('POST', `/api/v1/pairings/${pairing.session_id}/approve`);
    return connected;
  }

  before(async () => {
    mkdirSync(fakeSshDir, { recursive: true });
    // The operator's settings hold more than the Drive that is mounted: none of the rest may leave this computer.
    writeFileSync(confPath, '[drive]\ntype = drive\nmarker = RCLONE-CONF-MARKER\ntoken = {"refresh_token":"fixture-refresh"}\n\n[other]\ntype = s3\nsecret_access_key = OTHER-REMOTE-MARKER\n');
    api = await startFakeThunderApi({ token: 'thunder-good' });
    process.env.ACM_THUNDER_API = `${api.url}/v1`;
    process.env.ACM_THUNDER_SSH = join(repoRoot, 'test', 'support', 'fake-ssh.mjs');
    process.env.FAKE_SSH_DIR = fakeSshDir;
    originalPath = process.env.PATH;
    const rcloneDir = join(dataDir, 'thunder', 'bin');
    mkdirSync(rcloneDir, { recursive: true });
    const rclone = join(rcloneDir, 'rclone.cmd');
    writeFileSync(rclone, '@echo off\nif "%1"=="version" echo rclone v1.76.1\nif "%1"=="lsf" echo WORK_DRIVE/\nif "%1"=="lsf" echo Papers/\n');
    process.env.PATH = `${rcloneDir};${process.env.PATH}`;
    process.env.ACM_THUNDER_INTERVAL_MS = '300';
    process.env.ACM_THUNDER_TICK_MS = '200';
    service = await startService({ dataDir, mcpPort: await freePort(), corePort: await freePort() });
    await service.admin('POST', '/api/v1/projects', {
      project_id: 'thunder-project',
      name: 'Thunder',
      root_path: base,
    });
    client = await pair('lead');
    secondClient = await pair('second');
    token = 'thunder-good';
  });

  after(async () => {
    await client?.close().catch(() => undefined);
    await secondClient?.close().catch(() => undefined);
    await service?.stop();
    await api?.close();
    delete process.env.ACM_THUNDER_API;
    delete process.env.ACM_THUNDER_SSH;
    delete process.env.FAKE_SSH_DIR;
    process.env.PATH = originalPath;
    delete process.env.ACM_THUNDER_INTERVAL_MS;
    delete process.env.ACM_THUNDER_TICK_MS;
  });

  it('reports setup states and never exposes the token', async () => {
    const initial = await callTool(client, 'thunder_status');
    assert.equal(initial.ok, true);
    assert.equal(initial.result.setup.ready, false);
    assert.deepEqual(initial.result.setup.missing, ['token']);
    const bad = await fetch(`${service.mcpBase}/connectors/thunder/setup/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': service.adminToken },
      body: JSON.stringify({ token: 'thunder-bad' }),
    });
    const badBody = await bad.json();
    assert.equal(badBody.result.token.state, 'invalid');
    const good = await fetch(`${service.mcpBase}/connectors/thunder/setup/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': service.adminToken },
      body: JSON.stringify({ token }),
    });
    const goodBody = await good.json();
    assert.equal(goodBody.result.ready, true);
    const drive = await fetch(`${service.mcpBase}/connectors/thunder/setup/drive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': service.adminToken },
      body: JSON.stringify({ text: readFileSync(confPath, 'utf8') }),
    });
    const driveBody = await drive.json();
    assert.equal(driveBody.result.drive.state, 'ok');
    await fetch(`${service.mcpBase}/connectors/thunder/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': service.adminToken },
      body: JSON.stringify({ limits: { max_per_hour_usd: 10 } }),
    });
    const state = await fetch(`${service.mcpBase}/connectors/thunder`, {
      headers: { 'x-acm-admin-token': service.adminToken },
    }).then((response) => response.json());
    assert.equal(JSON.stringify(state).includes(token), false);
  });

  it('supports catalog, preview, create, name checks and parallel ownership', async () => {
    const catalog = await callTool(client, 'thunder_call', { op: 'catalog', args: {} });
    assert.equal(catalog.ok, true);
    const preview = await callTool(client, 'thunder_call', {
      op: 'create',
      args: { name: 'train-a', spec: 'h100_x1', vcpus: 8, disk_gb: 100 },
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.result.per_hour, 3.39);
    // Instances and GPUs are not counted unless the operator sets a number; money caps still are.
    assert.deepEqual([preview.result.room_after.instances, preview.result.room_after.gpus], [null, null]);
    const status = await callTool(client, 'thunder_status', {});
    assert.deepEqual([status.result.limits.max_instances, status.result.limits.max_gpus], [null, null]);
    assert.match(status.result.reminder, /Delete once results are on Drive/);
    // A spec Thunder has no free GPU of is refused with free ones to choose from.
    const busy = await callTool(client, 'thunder_call', { op: 'create', args: { name: 'train-x', spec: 'l40_x1', vcpus: 8 } });
    assert.equal(busy.code, 'UNAVAILABLE');
    assert.ok(busy.error.details.alternatives.length > 0);
    assert.ok(busy.error.details.alternatives.every((entry) => !entry.spec.startsWith('l40')));
    assert.ok(busy.error.details.alternatives[0].per_hour <= busy.error.details.alternatives.at(-1).per_hour);
    assert.equal(api.calls.some((entry) => entry.path === '/v1/instances/create'), false);
    const created = await callTool(client, 'thunder_call', {
      op: 'create',
      args: { name: 'train-a', spec: 'h100_x1', vcpus: 8, disk_gb: 100, yes: true },
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.match(created.result.reminder, /Yours: train-a \$3\.39\/h/);
    const request = api.calls.findLast((entry) => entry.path === '/v1/instances/create');
    assert.equal(request.body.mode, undefined);
    assert.equal(request.body.gpu_type, 'h100');
    const duplicate = await callTool(client, 'thunder_call', {
      op: 'create',
      args: { name: 'train-a', gpu: 'h100' },
    });
    assert.equal(duplicate.code, 'NAME_TAKEN');
    const other = await callTool(secondClient, 'thunder_call', {
      op: 'create',
      args: { name: 'train-b', gpu: 'h100', yes: true },
    });
    assert.equal(other.ok, true, JSON.stringify(other));
    const denied = await callTool(secondClient, 'thunder_call', {
      op: 'delete',
      args: { instance: 'train-a', yes: true },
    });
    assert.equal(denied.code, 'NOT_YOURS');
    assert.match(denied.error.message, /once AGORA has found it idle/);
    // Keeping another session's instance longer is allowed: its own session may have ended.
    const kept = await callTool(secondClient, 'thunder_call', {
      op: 'keep',
      args: { instance: 'train-a', hours: 2 },
    });
    assert.equal(kept.ok, true, JSON.stringify(kept));
    assert.ok(Date.parse(kept.result.instance.delete_at) > Date.now() + 3600_000);
    // Running code there is not.
    const ran = await callTool(secondClient, 'thunder_call', {
      op: 'run',
      args: { instance: 'train-a', command: 'true' },
    });
    assert.equal(ran.code, 'NOT_YOURS');
  });

  it('keeps delete preview side-effect free and drains Drive before deletion', async () => {
    const status = await callTool(client, 'thunder_status');
    const instance = status.result.instances.find((item) => item.name === 'train-a') ?? status.result.instances[0];
    assert.ok(instance, JSON.stringify(status.result));
    const originalCwd = process.cwd();
    process.chdir(mkdtempSync(join(tmpdir(), 'acm-thunder-cwd-')));
    let mounted;
    try {
      mounted = await callTool(client, 'thunder_call', {
        op: 'drive',
        args: { instance: instance.id, action: 'mount' },
      });
    } finally {
      process.chdir(originalCwd);
    }
    assert.equal(mounted.ok, true, JSON.stringify(mounted));
    writeFileSync(join(fakeSshDir, 'calls.log'), '');
    const preview = await callTool(client, 'thunder_call', {
      op: 'delete',
      args: { instance: instance.id },
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.result.will_drain, true);
    assert.equal(readFileSync(join(fakeSshDir, 'calls.log'), 'utf8').includes('drive-unmount'), false);
    writeFileSync(join(fakeSshDir, 'unmount.exit'), '3');
    const busy = await callTool(client, 'thunder_call', {
      op: 'delete',
      args: { instance: instance.id, yes: true },
    });
    assert.equal(busy.code, 'DRIVE_BUSY');
    writeFileSync(join(fakeSshDir, 'unmount.exit'), '0');
    const deleted = await callTool(client, 'thunder_call', {
      op: 'delete',
      args: { instance: instance.id, yes: true, force: true },
    });
    assert.equal(deleted.ok, true, JSON.stringify(deleted));
    const remaining = (await callTool(client, 'thunder_status')).result.instances.find((item) => item.name === 'train-b');
    if (remaining) {
      const noDrivePreview = await callTool(secondClient, 'thunder_call', {
        op: 'delete',
        args: { instance: remaining.id },
      });
      assert.equal(noDrivePreview.ok, true);
      assert.equal(noDrivePreview.result.will_drain, false);
      await callTool(secondClient, 'thunder_call', {
        op: 'delete',
        args: { instance: remaining.id, yes: true, force: true },
      });
    }
  });

  it('runs commands and streams rclone configuration through stdin', async () => {
    const created = await callTool(client, 'thunder_call', {
      op: 'create',
      args: { name: 'drive-test', gpu: 'h100', yes: true },
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const settings = await fetch(`${service.mcpBase}/connectors/thunder/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': service.adminToken },
      body: JSON.stringify({ limits: { max_per_hour_usd: 10 } }),
    });
    assert.equal(settings.status, 200);
    const run = await callTool(client, 'thunder_call', {
      op: 'run',
      args: { instance: 'drive-test', command: 'printf hello', timeout_sec: 5 },
    });
    assert.equal(run.ok, true, JSON.stringify(run));
    const sshRecords = readFileSync(join(fakeSshDir, 'calls.log'), 'utf8')
      .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(sshRecords.some((record) => record.stdin.includes('printf hello')), true);
    // Each instance keeps its own host key file: a later instance on the same address is not refused.
    const hostsArg = sshRecords.find((record) => record.stdin.includes('printf hello')).argv.find((arg) => String(arg).startsWith('UserKnownHostsFile='));
    assert.match(hostsArg, /known_hosts\.d[\\/][A-Za-z0-9._-]+$/);
    const mounted = await callTool(client, 'thunder_call', {
      op: 'drive',
      args: { instance: 'drive-test', action: 'mount' },
    });
    assert.equal(mounted.ok, true, JSON.stringify(mounted));
    const logs = readFileSync(join(fakeSshDir, 'calls.log'), 'utf8');
    assert.equal(logs.includes('RCLONE-CONF-MARKER'), true);
    const records = logs.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(records.some((record) => record.stdin.includes('RCLONE-CONF-MARKER')), true);
    assert.equal(logs.includes('OTHER-REMOTE-MARKER'), false, 'a remote that is not mounted is not sent');
    assert.equal(records.some((record) => JSON.stringify(record.argv).includes('RCLONE-CONF-MARKER')), false);
    assert.equal(mounted.result.path, '/content/drive/MyDrive', 'where Colab has Drive');
    // A snapshot would keep the credential the mount needs: refused until Drive is unmounted.
    const snap = await callTool(client, 'thunder_call', {
      op: 'snapshot',
      args: { instance: 'drive-test', name: 'with-drive', yes: true },
    });
    assert.equal(snap.ok, false);
    assert.equal(snap.error.code, 'DRIVE_MOUNTED');
    const unmounted = await callTool(client, 'thunder_call', {
      op: 'drive',
      args: { instance: 'drive-test', action: 'unmount' },
    });
    assert.equal(unmounted.ok, true, JSON.stringify(unmounted));
    assert.equal(unmounted.result.state, 'none');
    // A credential left on the instance (a mount that failed half-way) also stops a snapshot.
    writeFileSync(join(fakeSshDir, 'conf.out'), 'CONF=PRESENT\n');
    const leftover = await callTool(client, 'thunder_call', {
      op: 'snapshot',
      args: { instance: 'drive-test', name: 'leftover', yes: true },
    });
    rmSync(join(fakeSshDir, 'conf.out'));
    assert.equal(leftover.ok, false);
    assert.equal(leftover.error.code, 'DRIVE_MOUNTED');
    // Without FUSE nothing is copied both ways: the mount is refused, plainly.
    writeFileSync(join(fakeSshDir, 'mount.exit'), '42');
    const callsBefore = readFileSync(join(fakeSshDir, 'calls.log'), 'utf8').split('\n').length;
    const noFuse = await callTool(client, 'thunder_call', {
      op: 'drive',
      args: { instance: 'drive-test', action: 'mount' },
    });
    assert.equal(noFuse.ok, false, JSON.stringify(noFuse));
    assert.equal(noFuse.error.code, 'DRIVE_NO_FUSE');
    const bisyncCalls = readFileSync(join(fakeSshDir, 'calls.log'), 'utf8').trim().split('\n').slice(callsBefore - 1)
      .filter((line) => line.includes('rclone bisync'));
    assert.equal(bisyncCalls.length, 0);
    writeFileSync(join(fakeSshDir, 'mount.exit'), '0');
    // An instance that still runs a compute_exec job is not deleted unless forced.
    writeFileSync(join(fakeSshDir, 'default.out'), 'JOB_STARTED=4242\n');
    const job = await callTool(client, 'compute_exec', {
      target: 'thunder:drive-test',
      op: 'job',
      args: { command: 'sleep 600', name: 'long-one', yes: true },
    });
    writeFileSync(join(fakeSshDir, 'default.out'), '');
    assert.equal(job.ok, true, JSON.stringify(job));
    assert.equal(job.result.state, 'running');
    const kept = await callTool(client, 'thunder_call', {
      op: 'delete',
      args: { instance: 'drive-test', yes: true },
    });
    assert.equal(kept.ok, false);
    assert.equal(kept.error.code, 'JOB_RUNNING');
    const listed = await callTool(client, 'thunder_call', { op: 'delete', args: { instance: 'drive-test' } });
    assert.deepEqual(listed.result.running_jobs, [job.result.run_id]);
  });

  it('makes each machine once, within the limit, and keeps those whose answer or listing was lost', async () => {
    const ask = (op, args) => callTool(client, 'thunder_call', { op, args });
    const asked = () => api.calls.filter((entry) => entry.path === '/v1/instances/create').length;
    const named = async (name) => (await callTool(client, 'thunder_status')).result.instances.find((one) => one.name === name);
    const soon = () => new Promise((done) => setTimeout(done, 1500));
    const make = (name) => ask('create', { name, gpu: 'h100', yes: true });
    // 10 USD an hour, one machine of 3.2 there: of three asked for at once two fit.
    let before = asked();
    const three = await Promise.all(['one', 'two', 'three'].map(make));
    assert.equal(three.filter((one) => one.ok).length, 2, JSON.stringify(three));
    assert.equal(three.find((one) => !one.ok).error.code, 'OVER_LIMIT');
    assert.equal(asked() - before, 2);
    const [first, second] = three.filter((one) => one.ok).map((one) => one.result.instance);
    ok(await ask('delete', { instance: first.id, yes: true }));
    ok(await ask('delete', { instance: second.id, yes: true }));
    const same = await Promise.all([make('twin'), make('twin')]);
    assert.deepEqual(same.map((one) => (one.ok ? 'ok' : one.error.code)).sort(), ['NAME_TAKEN', 'ok']);
    ok(await ask('delete', { instance: 'twin', yes: true }));
    // Thunder made it and its answer never came: found, not asked for again.
    before = asked();
    api.loseAnswers();
    ok(await make('no-answer'));
    assert.equal(asked() - before, 1);
    const found = await named('no-answer');
    assert.equal(found.yours ?? true, true);
    ok(await ask('run', { instance: 'no-answer', command: 'true' }));
    // A list that cannot be read makes nothing gone; one that leaves it out for a while, not for good.
    api.setGarbage();
    await soon();
    api.setGarbage(false);
    assert.ok(await named('no-answer'));
    api.hide([...api.instances.values()].filter((one) => one.uuid === found.uuid || one.name === 'no-answer' || String(found.id) === String(one.uuid).slice(5)).map((one) => one.uuid));
    for (let n = 0; n < 20 && (await named('no-answer')) !== undefined; n += 1) await soon();
    assert.equal(await named('no-answer'), undefined);
    api.hide([]);
    for (let n = 0; n < 20 && (await named('no-answer')) === undefined; n += 1) await soon();
    ok(await ask('run', { instance: 'no-answer', command: 'true' }));
  });

  it('deletes no machine that holds files Drive never got, and starts nothing on one that goes', async () => {
    const ask = (op, args) => callTool(client, 'thunder_call', { op, args });
    // A path with a space arrives as one word.
    ok(await ask('drive', { instance: 'no-answer', action: 'mount', path: '/content/my drive' }));
    assert.match(readFileSync(join(fakeSshDir, 'calls.log'), 'utf8').trim().split('\n').at(-1), /"'\/content\/my drive'"/);
    writeFileSync(join(fakeSshDir, 'unmount.out'), 'DRIVE_DRAINED=NO unsent=2\n');
    writeFileSync(join(fakeSshDir, 'unmount.exit'), '3');
    assert.equal(ok(await ask('drive', { instance: 'no-answer', action: 'unmount' })).state, 'unsent');
    const kept = await ask('delete', { instance: 'no-answer', yes: true });
    assert.equal(kept.error.code, 'DRIVE_BUSY');
    assert.match(kept.error.message, /2 files .* never reached Drive/);
    writeFileSync(join(fakeSshDir, 'unmount.out'), 'DRIVE_DRAINED=YES\n');
    writeFileSync(join(fakeSshDir, 'unmount.exit'), '0');
    writeFileSync(join(fakeSshDir, 'unmount.wait'), '2000');
    ok(await ask('drive', { instance: 'no-answer', action: 'mount' }));
    const going = ask('delete', { instance: 'no-answer', yes: true });
    await new Promise((done) => setTimeout(done, 700));
    const late = await callTool(client, 'compute_exec', { target: 'thunder:no-answer', op: 'job', args: { command: 'true', name: 'late', yes: true } });
    assert.equal(late.error?.code, 'BEING_DELETED', JSON.stringify(late));
    ok(await going);
    rmSync(join(fakeSshDir, 'unmount.wait'));
  });

  it('rejects console access without operator credentials and records core state', async () => {
    const denied = await fetch(`${service.mcpBase}/connectors/thunder`);
    assert.equal(denied.status, 401);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const load = await service.admin('GET', '/api/v1/running');
    assert.ok(load.load.thunder);
    assert.equal(load.load.thunder.sessions_may_use, true);
    const ports = {
      mcpPort: Number(new URL(service.mcpBase).port),
      corePort: Number(new URL(service.coreUrl).port),
    };
    // A token that may not see the balance (403): there is none until it is entered.
    const unread = await fetch(`${service.mcpBase}/connectors/thunder`, { headers: { 'x-acm-admin-token': service.adminToken } }).then((response) => response.json());
    assert.equal(unread.result.balance, null);
    api.state.balanceCents = 4200;
    await service.stop();
    service = await startService({ dataDir, ...ports });
    const restarted = await fetch(`${service.mcpBase}/connectors/thunder`, {
      headers: { 'x-acm-admin-token': service.adminToken },
    }).then((response) => response.json());
    assert.equal(restarted.result.setup.ready, true);
    assert.equal(restarted.result.balance.from, 'thunder');
    assert.ok(Math.abs(restarted.result.balance.entered_usd - 42) < 0.01, JSON.stringify(restarted.result.balance));
    // The balance is entered at the console; a bad one is refused.
    const entered = await fetch(`${service.mcpBase}/connectors/thunder/balance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': service.adminToken },
      body: JSON.stringify({ usd: 50 }),
    }).then((response) => response.json());
    // Entered after the last reading: it counts until the next one.
    assert.deepEqual([entered.result.balance.entered_usd, entered.result.balance.from], [50, 'entered']);
    const refused = await fetch(`${service.mcpBase}/connectors/thunder/balance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': service.adminToken },
      body: JSON.stringify({ usd: -1 }),
    });
    assert.equal(refused.status, 400);
    assert.equal(restarted.result.setup.drive.state, 'ok');
    assert.equal(JSON.stringify(restarted).includes(token), false);
    assert.ok(restarted.result.instances.length >= 1);
    // Console rows carry the key their actions are addressed by, and the details they show.
    const row = restarted.result.instances[0];
    assert.equal(typeof row.key, 'string');
    assert.equal(typeof row.drive.state, 'string');
    assert.ok('uuid' in row && 'template' in row && 'ip' in row && 'port' in row);
    const kept = await fetch(`${service.mcpBase}/connectors/thunder/instances/${encodeURIComponent(row.key)}/keep`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-acm-admin-token': service.adminToken },
      body: JSON.stringify({ hours: 2 }),
    });
    assert.equal(kept.status, 200, await kept.clone().text());
  });
});






