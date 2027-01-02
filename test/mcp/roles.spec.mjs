// Test for reference roles: every session reads, with its roster, what each
// application is usually used for and who takes its kind of work when it is
// out of quota; the operator changes this at the console and can put the
// defaults back.
//
// Run: node --test test/mcp/roles.spec.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-roles-${runId}-`));
const dataDir = join(base, 'data');
let service;
let instance;
const ids = {};

async function cli(client, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...args]);
  return JSON.parse(stdout).result;
}
const call = (client, tool, args = {}) => cli(client, 'call', tool, '--json', JSON.stringify(args));
const roster = async (client) => Object.fromEntries((await call(client, 'check_in')).project_sessions.map((entry) => [entry.display_name, entry]));

/** One hook of a client, so that it has a window the service knows the application of. */
function hook(client, event, input) {
  return new Promise((done, fail) => {
    const hookArgs = instance.filter((value, index, all) => value !== '--mcp-port' && all[index - 1] !== '--mcp-port');
    const child = spawn(process.execPath, [join(repoRoot, 'src', 'mcp', 'hook.mjs'), '--client', client, '--event', event, ...hookArgs], { stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', ...(client === 'grok-build' ? { GROK_HOOK_EVENT: 'x', GROK_SESSION_ID: input.session_id } : {}) } });
    child.stdout.resume();
    child.stderr.resume();
    child.once('error', fail);
    child.once('exit', done);
    child.stdin.end(JSON.stringify(input));
  });
}

describe('reference roles', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    for (const client of ['claude', 'codex', 'antigravity', 'grok-build']) {
      ids[client] = (await cli(client, 'call', 'get_session')).session_id;
    }
  });

  after(async () => {
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('tells every session what each application is usually for, and who stands in for it', async () => {
    const seen = await roster('codex');
    assert.match(seen.Claude.role, /^Coordinator: /);
    assert.deepEqual(seen.Claude.stand_ins, ['Grok Build', 'Antigravity']);
    assert.match(seen.Codex.role, /^Executor: /);
    assert.match(seen.Antigravity.role, /^Executor and reviewer: /);
    assert.match(seen['Grok Build'].role, /^Routine worker and reserve: /);
    // Nobody is out of quota: nobody is covered for.
    assert.ok(Object.values(seen).every((entry) => entry.covered_by === undefined));
    // It is a line or two per session, not a document.
    assert.ok(Object.values(seen).every((entry) => Buffer.byteLength(entry.role) <= 400));
    // The operator sees the same, with what the defaults are.
    const view = (await service.admin('GET', '/api/v1/bootstrap')).roles;
    assert.equal(view.customized, false);
    assert.deepEqual(view.agents.map((agent) => agent.agent_id).sort(), ['agt_antigravity', 'agt_claude', 'agt_codex', 'agt_grok_build']);
    assert.ok(view.agents.every((agent) => agent.role === agent.default_role && agent.customized === false));
  });

  it('names who takes the work of an application that is out of quota: the first stand-in that is here and has some left', async () => {
    // The service knows the application of a session by its windows.
    await hook('claude', 'prompt', { session_id: 'claude-conv-1', cwd: repoRoot });
    await hook('grok-build', 'prompt', { session_id: 'c0ffee00-1111-4222-8333-444455556666', cwd: repoRoot });
    const until = new Date(Date.now() + 3600_000).toISOString();
    await service.admin('POST', '/api/v1/delivery/limit', { client: 'claude', until, detail: 'usage limit reached' });
    let seen = await roster('codex');
    assert.equal(seen.Claude.out_of_quota.until, until);
    assert.deepEqual(seen.Claude.covered_by, { display_name: 'Grok Build', session_id: ids['grok-build'] });
    // The first stand-in is out of quota too: the next one covers.
    await service.admin('POST', '/api/v1/delivery/limit', { client: 'grok-build', until, detail: 'usage limit reached' });
    seen = await roster('codex');
    assert.deepEqual(seen.Claude.covered_by, { display_name: 'Antigravity', session_id: ids.antigravity });
    assert.deepEqual(seen['Grok Build'].covered_by, { display_name: 'Codex', session_id: ids.codex });
    await service.admin('POST', '/api/v1/delivery/limit', { client: 'claude' });
    await service.admin('POST', '/api/v1/delivery/limit', { client: 'grok-build' });
    seen = await roster('codex');
    assert.equal(seen.Claude.covered_by, undefined);
  });

  it('follows what the operator sets, and keeps a role short', async () => {
    const changed = await service.admin('PUT', '/api/v1/roles', { agents: { agt_codex: { role: 'Reviewer: reads every change before it lands.', substitutes: ['agt_grok_build'] }, agt_grok_build: { role: '' } } });
    assert.equal(changed.customized, true);
    let seen = await roster('claude');
    assert.equal(seen.Codex.role, 'Reviewer: reads every change before it lands.');
    assert.deepEqual(seen.Codex.stand_ins, ['Grok Build']);
    // An application without a role simply has none in the roster.
    assert.equal(seen['Grok Build'].role, undefined);
    assert.match(seen.Claude.role, /^Coordinator: /);
    await assert.rejects(service.admin('PUT', '/api/v1/roles', { agents: { agt_codex: { role: 'x'.repeat(401) } } }), { code: 'INVALID_ARGUMENT', status: 400 });
    await assert.rejects(service.admin('PUT', '/api/v1/roles', { agents: { agt_codex: { substitutes: ['agt_codex'] } } }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(service.admin('PUT', '/api/v1/roles', { agents: { agt_nobody: { role: 'x' } } }), { code: 'NOT_FOUND', status: 404 });
    // The defaults come back at once.
    const restored = await service.admin('DELETE', '/api/v1/roles');
    assert.equal(restored.customized, false);
    seen = await roster('claude');
    assert.match(seen.Codex.role, /^Executor: /);
    assert.match(seen['Grok Build'].role, /^Routine worker and reserve: /);
    assert.deepEqual(seen.Codex.stand_ins, ['Antigravity', 'Grok Build']);
  });

  it('leaves out an application whose access was revoked, until it has access again', async () => {
    const before = (await service.admin('GET', '/api/v1/bootstrap')).roles.agents.map((agent) => agent.agent_id);
    assert.ok(before.includes('agt_grok_build'));
    await service.admin('POST', `/api/v1/sessions/${ids['grok-build']}/revoke`, {});
    const view = (await service.admin('GET', '/api/v1/bootstrap')).roles;
    assert.ok(!view.agents.some((agent) => agent.agent_id === 'agt_grok_build'));
    const seen = await roster('codex');
    assert.deepEqual([seen.Claude.stand_ins, seen['Grok Build']], [['Antigravity'], undefined]);
  });
});
