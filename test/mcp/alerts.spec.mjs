// Test for the alerts (src/mcp/alerts.mjs): which states of the routes count as
// a problem worth telling the person about, that each is announced once, and
// that the operator's switch silences the notification but not the log.
//
// Run: node --test test/mcp/alerts.spec.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { sendSignal, startWakeDispatcher } from '../../src/mcp/wake.mjs';
import { findCodeProblems, findProblems, startAlerts } from '../../src/mcp/alerts.mjs';
import { freePort, repoRoot, startService } from '../support/service.mjs';

const runId = randomBytes(4).toString('hex');
const base = mkdtempSync(join(tmpdir(), `acm-alerts-${runId}-`));
const dataDir = join(base, 'data');
const shownFile = join(base, 'shown.jsonl');
const standIn = join(base, 'notify-stand-in.mjs');
// Stands in for the system notification: appends what it was asked to show.
writeFileSync(standIn, `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(shownFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
process.env.ACM_ALERTS = 'on';
process.env.ACM_ALERT_INTERVAL_MS = '300';
process.env.ACM_ALERT_COMMAND = JSON.stringify([process.execPath, standIn]);
process.env.ACM_WAKE_INTERVAL_MS = '250';

let service;
let instance;
let hookStatus = 401;
const hookServer = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    response.writeHead(hookStatus, { 'content-type': 'application/json' });
    response.end('{}');
  });
});
const cli = async (client, ...args) => JSON.parse((await promisify(execFile)(process.execPath, [join(repoRoot, 'src', 'mcp', 'cli.mjs'), '--client', client, ...instance, '--no-autostart', ...args])).stdout).result;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const shown = () => (existsSync(shownFile) ? readFileSync(shownFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
async function waitFor(check, timeoutMs, what) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    if (await check()) {
      return;
    }
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const minute = 60 * 1000;
const at = (msAgo) => new Date(Date.parse('2026-11-20T12:00:00.000Z') - msAgo).toISOString();
const now = Date.parse('2026-11-20T12:00:00.000Z');
/** An operator view with one bot host; `change` adjusts it for a case. */
function view(change = {}) {
  return {
    agents: [{ agent_id: 'agt_grok', display_name: 'Grok Bot' }],
    sessions: [{ session_id: 'ses_g', agent_id: 'agt_grok', label: 'grok-bot', status: 'active', host_seen_at: at(30 * minute), urgent_dispatch: true }],
    bot_requests: [],
    wake_hooks: [],
    client_hooks: [],
    settings: { alerts_enabled: true },
    ...change,
  };
}
const queued = (msAgo) => ({ request_id: `brq_${msAgo}`, status: 'queued', created_at: at(msAgo), host: { session_id: 'ses_g' } });
const hook = (fields) => ({ session_id: 'ses_g', enabled: true, last_status: null, last_detail: null, last_ok_at: null, last_attempt_at: null, ...fields });

describe('alerts', { concurrency: false }, () => {
  before(async () => {
    const ports = { mcpPort: await freePort(), corePort: await freePort() };
    service = await startService({ dataDir, ...ports });
    instance = ['--data-dir', dataDir, '--core-port', String(ports.corePort), '--mcp-port', String(ports.mcpPort)];
    await new Promise((done) => hookServer.listen(0, '127.0.0.1', done));
  });

  after(async () => {
    hookServer.close();
    hookServer.closeAllConnections();
    await service.stop();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('reports unsent wakes without starting another paid run after stop', async (t) => {
    let calls = 0;
    const target = createServer((request, response) => {
      calls += 1;
      request.resume();
      response.end();
    });
    await new Promise((done) => target.listen(0, '127.0.0.1', done));
    const signals = [1, 2].map((attempt_id) => ({
      attempt_id, session_id: 'ses_' + attempt_id, url: 'http://127.0.0.1:' + target.address().port + '/r', key: 'test', body: {},
    }));
    const reports = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (url.endsWith('/report')) {
        reports.push(JSON.parse(options.body));
        if (reports.length === 1) stop();
      }
      return { json: async () => ({ ok: true, result: { signals } }) };
    });
    const stop = startWakeDispatcher({ coreUrl: 'http://wake.invalid', adminToken: () => 'test', intervalMs: 10, say: () => {} });
    try {
      await waitFor(() => reports.length === 2, 3000, 'both wake reports');
      assert.equal(calls, 1);
      assert.deepEqual(reports.map((entry) => [entry.attempt_id, entry.ok]), [[1, true], [2, false]]);
      assert.ok(!reports[1].maybe_delivered);
    } finally {
      stop();
      target.close();
      target.closeAllConnections();
    }
  });

  it('closes a timed out CONNECT before trying the wake directly', async (t) => {
    let expire;
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      if (ms === 15000) expire = fn;
      return schedule(fn, ms, ...args);
    });
    let tunnel;
    const proxy = createServer();
    proxy.on('connect', (request, socket) => {
      tunnel = socket;
      socket.resume();
      socket.on('end', () => socket.end());
      expire();
    });
    await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
    try {
      const result = await sendSignal({ url: `http://127.0.0.1:${hookServer.address().port}/r`, key: 'test', body: {} }, {
        ACM_WAKE_PROXY_LOCAL: '1', ACM_WAKE_PROXY: `http://127.0.0.1:${proxy.address().port}`,
      });
      assert.equal(result.route, 'direct');
      await waitFor(() => tunnel.destroyed, 2000, 'the abandoned tunnel to close');
    } finally {
      tunnel?.destroy();
      proxy.close();
    }
  });

  it('accepts the wake status even when the response body never ends', async () => {
    const target = createServer((req, res) => {
      req.resume();
      res.writeHead(200);
      res.flushHeaders();
    });
    await new Promise((done) => target.listen(0, '127.0.0.1', done));
    try {
      const result = await sendSignal({ url: `http://127.0.0.1:${target.address().port}/r`, key: 'test', body: {} }, { ACM_WAKE_PROXY: 'off' });
      assert.deepEqual(result, { ok: true, http_status: 200, route: 'direct' });
    } finally {
      target.close();
      target.closeAllConnections();
    }
  });

  it('reports a malformed wake address or key without losing the rest of the batch', async () => {
    for (const [url, key] of [['https://bad:port/r', 'test'], ['https://example.invalid/r', 'bad\nkey']]) {
      const result = await sendSignal({ url, key, body: {} }, { ACM_WAKE_PROXY: 'off' });
      assert.equal(result.ok, false);
      assert.doesNotMatch(result.detail, /bad:port|bad\nkey/);
    }
  });

  it('only expects a host to pull work queued by the time it was woken', () => {
    const wake_hooks = [hook({ last_status: 'ok', last_attempt_at: at(6 * minute), last_ok_at: at(5 * minute) })];
    const problems = (...bot_requests) => findProblems(view({ wake_hooks, bot_requests }), now);
    assert.deepEqual(problems(queued(minute)), []);
    assert.deepEqual(problems(queued(5.5 * minute)), []);
    assert.deepEqual(problems(queued(minute), queued(7 * minute)).map((entry) => entry.key), ['wake-silent:ses_g']);
  });

  it('retries failed lobby alerts with the same message without repeating local alerts', async (t) => {
    const snapshot = view({ conversations: [{ kind: 'lobby', conversation_id: 'lobby' }], settings: { alerts_enabled: false } });
    const posts = [];
    let rounds = 0;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (url.endsWith('/bootstrap')) {
        rounds += 1;
        return Response.json({ ok: true, result: snapshot });
      }
      posts.push(options.body);
      if (posts.length === 1) throw new Error('no reply');
      if (posts.length === 2) return Response.json({ ok: false }, { status: 503 });
      if (posts.length === 3) return Response.json({ ok: false });
      return Response.json({ ok: true });
    });
    const dir = join(base, 'lobby-retry');
    const stop = startAlerts({
      coreUrl: 'http://alerts.invalid', adminToken: () => 'test', dataDir: dir, intervalMs: 10, say: () => {},
      codeState: () => ({ token: { state: 'invalid' } }),
    });
    try {
      await waitFor(() => rounds >= 6, 3000, 'polls after the successful lobby post');
      assert.equal(posts.length, 4);
      assert.equal(new Set(posts).size, 1);
      assert.ok(JSON.parse(posts[0]).idempotency_key);
      assert.equal(readFileSync(join(dir, 'logs', 'alerts.log'), 'utf8').trim().split('\n').length, 1);
    } finally {
      stop();
    }
  });

  it('finds what needs a person and nothing else', () => {
    const keys = (state) => findProblems(state, now).map((problem) => problem.key.split(':')[0]);
    // Nothing waits, or what waits is fresh, or the host is listening: quiet.
    assert.deepEqual(keys(view()), []);
    assert.deepEqual(keys(view({ bot_requests: [queued(2 * minute)] })), []);
    assert.deepEqual(keys(view({ bot_requests: [queued(9 * minute)], sessions: [{ ...view().sessions[0], host_seen_at: at(20 * 1000) }] })), []);
    // Work waits, nobody listens, nothing triggers it.
    assert.deepEqual(keys(view({ bot_requests: [queued(9 * minute)] })), ['no-trigger']);
    // A trigger exists and works: quiet, even with work waiting a moment.
    assert.deepEqual(keys(view({ bot_requests: [queued(9 * minute)], wake_hooks: [hook({ last_status: 'ok', last_ok_at: at(1 * minute) })] })), []);
    // Refused: said with what the answer means.
    const refused = findProblems(view({ wake_hooks: [hook({ last_status: 'failed', last_detail: 'HTTP 401' })] }), now);
    assert.equal(refused.length, 1);
    assert.equal(refused[0].key, 'wake-failed:ses_g:401');
    assert.match(refused[0].text, /webhook key/i);
    // The network swallowed it: retried by itself, so not a problem for the first minutes.
    const lost = (detail, okAgo, attemptAgo) => view({ wake_hooks: [hook({ last_status: 'failed', last_detail: detail, last_ok_at: at(okAgo), last_attempt_at: at(attemptAgo) })] });
    assert.deepEqual(keys(lost('UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted addresses: 1.1.1.1:443, 2.2.2.2:443)', 2 * minute, 10 * 1000)), []);
    // Nothing got through for more than five minutes and it is still being tried: now it is one.
    assert.deepEqual(keys(lost('UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted addresses: 1.1.1.1:443, 2.2.2.2:443)', 6 * minute, 10 * 1000)), ['wake-lost']);
    // The same outage worded differently is the same problem, so it is announced once.
    const first = findProblems(lost('UND_ERR_CONNECT_TIMEOUT (attempted addresses: 1.1.1.1:443, 2.2.2.2:443)', 6 * minute, 10 * 1000), now)[0];
    const second = findProblems(lost('UND_ERR_CONNECT_TIMEOUT (attempted addresses: 2.2.2.2:443, 1.1.1.1:443)', 7 * minute, 10 * 1000), now)[0];
    assert.equal(first.key, second.key);
    assert.match(first.text, /retrying automatically/i);
    // Long since the last try: the work is gone, nobody is trying, nothing to tell.
    assert.deepEqual(keys(lost('ETIMEDOUT', 60 * minute, 30 * minute)), []);
    // Accepted long ago, work still waits, the host never came since.
    assert.deepEqual(keys(view({ bot_requests: [queued(9 * minute)], wake_hooks: [hook({ last_status: 'ok', last_ok_at: at(5 * minute) })] })), ['wake-silent']);
    // It came after the signal: that is working.
    assert.deepEqual(keys(view({ bot_requests: [queued(9 * minute)], wake_hooks: [hook({ last_status: 'ok', last_ok_at: at(5 * minute) })], sessions: [{ ...view().sessions[0], host_seen_at: at(4 * minute) }] })), []);
    // A switched-off trigger counts as none; a session that is not active is nobody's problem.
    assert.deepEqual(keys(view({ bot_requests: [queued(9 * minute)], wake_hooks: [hook({ enabled: false, last_status: 'failed' })] })), ['no-trigger']);
    assert.deepEqual(keys(view({ bot_requests: [queued(9 * minute)], sessions: [{ ...view().sessions[0], status: 'revoked' }] })), []);
    // An urgent message that could not be handed to the client's command.
    const failedDelivery = { session_id: 'ses_g', last_urgent: { route: 'command', status: 'failed', at: at(minute), detail: 'exit code 3' } };
    assert.deepEqual(keys(view({ client_hooks: [failedDelivery] })), ['dispatch-failed']);
    assert.deepEqual(keys(view({ client_hooks: [failedDelivery], sessions: [{ ...view().sessions[0], urgent_dispatch: false }] })), []);
    // Exhausted vendor quota surfaces once until the retry time passes.
    const future = new Date(now + 60 * minute).toISOString();
    const past = new Date(now - 60 * minute).toISOString();
    const quotaAlert = findProblems(view({ client_limits: { codex: { until: future, detail: 'usage limit exceeded' } } }), now);
    assert.equal(quotaAlert.length, 1);
    assert.equal(quotaAlert[0].key, `client-quota:codex:${future}`);
    assert.match(quotaAlert[0].text, /usage limit exceeded/);
    assert.deepEqual(keys(view({ client_limits: { codex: { until: past, detail: 'expired' } } })), []);
  });

  it('finds code source problems: token rejected or expiring, a source down, a required source bypassed', () => {
    const now = Date.parse('2026-12-19T12:00:00Z');
    assert.deepEqual(findCodeProblems(undefined, now), []);
    assert.deepEqual(findCodeProblems({ token: { state: 'ok' }, health: { failing: [], refused: [] } }, now), []);
    const found = findCodeProblems({
      token: { state: 'ok', expiring: true, expires_at: '2026-12-22T00:00:00.000Z' },
      health: {
        failing: [{ source: 'core', since: '2026-12-19T11:00:00Z', detail: 'Repository not found' }, { source: 'fresh', since: '2026-12-19T11:58:00Z', detail: 'x' }],
        refused: [{ at: '2026-12-19T11:59:00Z', scope: 'proj_a', used: 'tools', required: 'core' }],
      },
    }, now);
    assert.deepEqual(found.map((problem) => problem.key), ['github-token-expiring:2026-12-22T00:00:00.000Z', 'code-source-down:core', 'code-source-refused:2026-12-19T11:59:00Z:proj_a']);
    assert.ok(found.every((problem) => problem.lobby === true));
    assert.equal(findCodeProblems({ token: { state: 'invalid' } }, now)[0].key, 'github-token-invalid');
  });

  it('announces a refused trigger once, and only logs it when notifications are off', async () => {
    const bot = (await cli('watched-bot', 'call', 'get_session')).session_id;
    await service.admin('PUT', `/api/v1/sessions/${bot}/wake-hook`, { url: `http://127.0.0.1:${hookServer.address().port}/r`, key: 'wk_alert_key' });
    await service.admin('POST', `/api/v1/sessions/${bot}/wake-hook/test`);
    await waitFor(() => shown().length === 1, 8000, 'the notification');
    const [title, text] = shown()[0];
    assert.match(title, /watched-bot/);
    assert.match(text, /webhook key/i);
    // The same problem is not announced over and over.
    await sleep(1200);
    assert.equal(shown().length, 1);
    assert.match(readFileSync(join(dataDir, 'logs', 'alerts.log'), 'utf8'), /watched-bot/);

    // It goes away and comes back while notifications are switched off: logged, not shown.
    assert.equal((await service.admin('PUT', '/api/v1/settings', { alerts_enabled: false })).alerts_enabled, false);
    hookStatus = 200;
    await service.admin('POST', `/api/v1/sessions/${bot}/wake-hook/test`);
    await waitFor(async () => (await service.admin('GET', '/api/v1/bootstrap')).wake_hooks[0].last_status === 'ok', 6000, 'the trigger to work again');
    await sleep(700);
    hookStatus = 403;
    await service.admin('POST', `/api/v1/sessions/${bot}/wake-hook/test`);
    await waitFor(() => readFileSync(join(dataDir, 'logs', 'alerts.log'), 'utf8').trim().split('\n').length === 2, 8000, 'the second problem to be logged');
    await sleep(600);
    assert.equal(shown().length, 1);
    await assert.rejects(service.admin('PUT', '/api/v1/settings', { alerts_enabled: 'yes' }), { code: 'INVALID_ARGUMENT' });
  });
});
