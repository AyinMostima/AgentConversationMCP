// The shared GitHub token: saved once, checked against GitHub, never handed back, and passed
// to git only through the environment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubRepo, githubToken } from '../../src/mcp/github-token.mjs';

const root = mkdtempSync(join(tmpdir(), 'acm-github-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

const TOKEN = 'github_pat_TEST0000example';
// A fake GitHub: the token reads core, not other; /user names the account.
const fakeGithub = (asked = []) => async (url, { headers }) => {
  asked.push(url);
  if (headers.authorization !== `Bearer ${TOKEN}`) {
    return { status: 401, text: '{}', headers: {} };
  }
  if (url.endsWith('/user')) {
    return { status: 200, text: JSON.stringify({ login: 'someone' }), headers: { 'github-authentication-token-expiration': '2027-03-01 00:00:00 UTC' } };
  }
  if (url.endsWith('/repos/oldowner/core')) {
    return { status: 301, text: '{}', headers: {}, location: 'https://api.github.com/repositories/42' };
  }
  if (url.endsWith('/repos/owner/core') || url.endsWith('/repositories/42')) {
    return { status: 200, text: JSON.stringify({ private: true, permissions: { pull: true, push: true } }), headers: {} };
  }
  return { status: 404, text: '{}', headers: {} };
};
const make = (extra = {}) => githubToken({
  dataDir: mkdtempSync(join(root, 'data-')),
  env: { ACM_WAKE_PROXY: 'off' },
  call: fakeGithub(),
  now: () => Date.parse('2026-12-19T00:00:00Z'),
  sources: () => [{ name: 'core', url: 'https://github.com/owner/core.git' }, { name: 'other', url: 'https://github.com/owner/other' }, { name: 'elsewhere', url: 'https://gitlab.com/a/b.git' }, { name: 'moved', url: 'https://github.com/oldowner/core.git' }],
  ...extra,
});

test('github.com addresses give owner/repo; other hosts none', () => {
  assert.equal(githubRepo('https://github.com/example-org/demo-repo.git'), 'example-org/demo-repo');
  assert.equal(githubRepo('https://gitlab.com/a/b.git'), undefined);
});

test('a saved token is checked: account shortened, expiry, which sources it reads; never sent back', async () => {
  const token = make();
  assert.deepEqual(token.state(), { state: 'missing' });
  assert.deepEqual(token.gitEnv(), {});
  const state = await token.save(` ${TOKEN} `);
  assert.equal(state.state, 'ok');
  assert.equal(state.account, 'som...');
  assert.equal(state.kind, 'fine-grained');
  assert.equal(state.expires_at, '2027-03-01T00:00:00.000Z');
  // A moved repository is followed to its new address.
  assert.deepEqual(state.repos, [{ source: 'core', readable: true, private: true, writable: true }, { source: 'other', readable: false }, { source: 'moved', readable: true, private: true, writable: true }]);
  assert.ok(!JSON.stringify(state).includes(TOKEN));
  assert.equal(token.value(), TOKEN);
});

test('a replacement gets its own check while an older check is pending', async () => {
  const replies = [];
  const token = make({ sources: () => [], call: () => new Promise((resolve) => replies.push(resolve)) });
  const first = token.save(TOKEN);
  const second = token.save('ghp_wrong');
  assert.equal(replies.length, 2);
  replies[0]({ status: 200, text: '{}' });
  await new Promise((done) => setImmediate(done));
  const pending = token.check();
  assert.equal(replies.length, 2);
  replies[1]({ status: 401, text: '{}' });
  await pending;
  assert.equal((await second).state, 'invalid');
  assert.equal((await first).state, 'invalid');
  assert.deepEqual(token.gitEnv(), {});
});

test('git gets the token as a header for github.com only, through the environment', async () => {
  const token = make();
  await token.save(TOKEN);
  const env = token.gitEnv({ GIT_CONFIG_COUNT: '2' });
  assert.equal(env.GIT_CONFIG_COUNT, '3');
  assert.equal(env.GIT_CONFIG_KEY_2, 'http.https://github.com/.extraheader');
  assert.equal(Buffer.from(env.GIT_CONFIG_VALUE_2.replace('AUTHORIZATION: basic ', ''), 'base64').toString(), `x-access-token:${TOKEN}`);
});

test('a classic token reports its scopes', async () => {
  const classic = 'ghp_TEST0000example';
  const token = make({ call: async (url) => (url.endsWith('/user')
    ? { status: 200, text: JSON.stringify({ login: 'someone' }), headers: { 'x-oauth-scopes': 'repo, workflow, read:org' } }
    : { status: 200, text: JSON.stringify({ private: true, permissions: { push: true } }), headers: {} }) });
  const state = await token.save(classic);
  assert.deepEqual([state.kind, state.scopes], ['classic', ['repo', 'workflow', 'read:org']]);
  assert.equal(state.expires_at, undefined);
});

test('an invalid token is reported and not used; removal forgets it', async () => {
  const token = make();
  const state = await token.save('ghp_wrong');
  assert.deepEqual([state.state, state.detail], ['invalid', 'HTTP 401']);
  assert.deepEqual(token.gitEnv(), {});
  await assert.rejects(token.save('two words'), (error) => error.code === 'INVALID_ARGUMENT');
  assert.deepEqual(token.remove(), { state: 'missing' });
  assert.equal(token.value(), undefined);
});

test('the token is kept outside the program folder and the state file holds no secret', async () => {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const token = make({ dataDir });
  await token.save(TOKEN);
  assert.equal(readFileSync(join(dataDir, 'github', 'token'), 'utf8'), TOKEN);
  assert.ok(!readFileSync(join(dataDir, 'github', 'state.json'), 'utf8').includes(TOKEN));
});

test('expiring soon is flagged; GitHub out of reach is told apart from a bad token', async () => {
  const soon = make({ now: () => Date.parse('2027-02-26T00:00:00Z') });
  assert.equal((await soon.save(TOKEN)).expiring, true);
  const away = make({ call: async () => { throw Object.assign(new Error('down'), { code: 'ECONNRESET' }); } });
  const state = await away.save(TOKEN);
  assert.deepEqual([state.state, state.detail], ['unreachable', 'ECONNRESET']);
  assert.ok(Object.keys(away.gitEnv()).length > 0);
});
