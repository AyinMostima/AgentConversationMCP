import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { browserOf } from '../../src/mcp/hpc-portal.mjs';
import { readBalance } from '../../src/mcp/thunder.mjs';
import { thunderPortal } from '../../src/mcp/thunder-portal.mjs';

// The console as far as the reader sees it: signed in, its page asks for the balance; signed out, it offers "Log in".
const skip = browserOf(process.env) === undefined ? 'Chrome is not installed' : false;
const dir = mkdtempSync(join(tmpdir(), 'acm-thunder-portal-'));
const site = { signed: false, status: 200, cents: 20223, visits: 0 };
let server;
let env;
const read = [];
const told = [];
const windows = [];
let portal;
const make = () => thunderPortal({
  dir, parse: readBalance, onRead: (usd) => read.push(usd), env, notifyUser: (one) => told.push(one), lookMs: 20_000,
  openWindow: ({ url }) => {
    let close;
    const done = new Promise((go) => { close = go; });
    windows.push({ url, close });
    return { done, close };
  },
});
const until = async (good) => {
  for (let n = 0; n < 160 && !good(); n += 1) await new Promise((go) => setTimeout(go, 250));
  assert.ok(good(), JSON.stringify(portal.view()));
};

before(async () => {
  server = createServer((request, response) => {
    if (request.url === '/v1/invoices/upcoming') {
      response.writeHead(site.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ current_credit: 300, net_account_position_cents: site.cents }));
      return;
    }
    if (request.url === '/settings/billing') site.visits += 1;
    response.writeHead(200, { 'content-type': 'text/html', ...(site.ends ? { 'set-cookie': 'thunder_console_stytch_session=x; Path=/; Max-Age=' + site.ends } : {}) });
    response.end(site.signed
      ? '<p>Billing</p><script>fetch("/v1/invoices/upcoming").then((r) => r.text())</script>'
      : '<p>Billing</p><a href="/login">Log in</a>');
  });
  await new Promise((go) => server.listen(0, '127.0.0.1', go));
  env = { ...process.env, ACM_THUNDER_CONSOLE_URL: `http://127.0.0.1:${server.address().port}` };
  portal = make();
});
after(async () => {
  await portal?.stop();
  server.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
});

test('the balance is read after the operator signed in and closed the window, and again when it is time', { skip }, async () => {
  await portal.refresh(0);
  assert.deepEqual([site.visits, portal.view().state], [0, 'none'], 'nothing is opened before a sign-in');

  // Closed without signing in: said, and not taken for a sign-in.
  await portal.signIn();
  assert.deepEqual([windows.length, portal.view().state, new URL(windows[0].url).pathname], [1, 'signing_in', '/login']);
  windows[0].close();
  await until(() => portal.view().problem === 'NOT_SIGNED_IN');
  assert.deepEqual([portal.view().state, portal.on(), read.length], ['none', false, 0]);

  await portal.signIn();
  site.signed = true;
  windows[1].close();
  await until(() => read.length === 1);
  await until(() => !portal.view().reading);
  assert.deepEqual([read[0], portal.view().state, portal.view().problem, portal.on()], [202.23, 'ok', null, true]);

  // Not before its time, unless asked for; and it goes on after a restart of the service.
  const visits = site.visits;
  await portal.refresh();
  assert.equal(site.visits, visits);
  await portal.stop();
  portal = make();
  site.cents = -150;
  await portal.refresh(0);
  assert.deepEqual([read.at(-1), portal.view().state], [-1.5, 'ok']);
});

test('a sign-in that ran out is told once, a page out of order is not taken for that, and signing out removes it all', { skip }, async () => {
  site.status = 500;
  site.signed = true;
  const short = portal;
  await short.stop();
  portal = thunderPortal({ dir, parse: readBalance, onRead: (usd) => read.push(usd), env, notifyUser: (one) => told.push(one), lookMs: 3000 });
  await portal.refresh(0);
  assert.deepEqual([portal.view().state, portal.view().problem, told.length], ['ok', 'NO_ANSWER', 0]);
  await portal.stop();

  portal = make();
  site.status = 401;
  await portal.refresh(0);
  assert.deepEqual([portal.view().state, portal.on(), told.length], ['signed_out', true, 1]);
  site.status = 200;
  site.signed = false;
  await portal.refresh(0);
  assert.deepEqual([portal.view().state, told.length], ['signed_out', 1]);

  // The page offers "Log in" although the session is there: the sign-in service was out of reach.
  site.ends = 30 * 86400;
  site.signed = true;
  await portal.refresh(0);
  assert.equal(portal.view().state, 'ok');
  assert.ok(Math.abs(Date.parse(portal.view().ends_at) - Date.now() - 30 * 86_400_000) < 60_000);
  site.signed = false;
  await portal.refresh(0);
  assert.deepEqual([portal.view().state, portal.view().problem, told.length], ['ok', 'NO_ANSWER', 1]);
  // Some days before it ends that is said, once.
  site.ends = 2 * 86400;
  site.signed = true;
  await portal.refresh(0);
  await portal.refresh(0);
  assert.deepEqual([portal.view().state, told.length], ['ok', 2]);

  await portal.forget();
  assert.deepEqual([portal.view().state, portal.on(), existsSync(join(dir, 'portal'))], ['none', false, false]);
});
