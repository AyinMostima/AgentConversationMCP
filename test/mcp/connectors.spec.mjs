// Test for the gateway's connector endpoints: the console, which is served on
// another port, asks how a desktop app beside the service stands and has it
// opened. Only the operator may, and only that page's origin is let in.
//
// Run: node --test test/mcp/connectors.spec.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { freePort, startService } from '../support/service.mjs';

const base = mkdtempSync(join(tmpdir(), `acm-connectors-${randomBytes(4).toString('hex')}-`));
let service;

describe('connector endpoints of the gateway', { concurrency: false }, () => {
  before(async () => {
    // A place where no copy of the app is: the answers are about this, not about this machine's own copy.
    process.env.COLAB_PLAYGROUND_EXE = join(base, 'nowhere', 'colab-playground.exe');
    service = await startService({ dataDir: join(base, 'data'), mcpPort: await freePort(), corePort: await freePort() });
  });

  after(async () => {
    delete process.env.COLAB_PLAYGROUND_EXE;
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('lets the console in across ports, and nobody without the operator\'s credential', async () => {
    const preflight = await fetch(`${service.mcpBase}/connectors/colab-playground`, { method: 'OPTIONS', headers: { origin: service.coreUrl, 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-acm-admin-token' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), service.coreUrl);
    assert.match(preflight.headers.get('access-control-allow-methods'), /GET/);
    assert.equal((await fetch(`${service.mcpBase}/connectors/colab-playground`)).status, 401);
    assert.equal((await fetch(`${service.mcpBase}/connectors/colab-playground/open`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${service.mcpBase}/connectors/colab-playground`, { headers: { 'x-acm-admin-token': 'acmlogin_not-a-login' } })).status, 401);
    // Nothing else is served under that name.
    assert.equal((await fetch(`${service.mcpBase}/connectors/something-else`, { headers: { 'x-acm-admin-token': service.adminToken } })).status, 404);
  });

  it('says how the app stands, and opens nothing that is not installed', async () => {
    const asked = await fetch(`${service.mcpBase}/connectors/colab-playground`, { headers: { 'x-acm-admin-token': service.adminToken } });
    assert.equal(asked.status, 200);
    assert.equal(asked.headers.get('access-control-allow-origin'), service.coreUrl);
    const status = (await asked.json()).result;
    assert.deepEqual([status.installed, status.running, status.control, status.exe], [false, false, null, null]);
    assert.match(status.next_step, /COLAB_PLAYGROUND_EXE names/);
    const opened = (await (await fetch(`${service.mcpBase}/connectors/colab-playground/open`, { method: 'POST', headers: { 'x-acm-admin-token': service.adminToken } })).json()).result;
    assert.deepEqual([opened.opened, opened.installed], [false, false]);
  });
});
