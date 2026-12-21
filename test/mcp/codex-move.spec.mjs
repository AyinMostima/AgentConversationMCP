// Test for moving a Codex session to another account (src/mcp/codex-move.mjs): when it
// goes on as itself, when a handoff session takes over, what that session is handed
// (bounded), the record of moves, and the dispatcher following a move. Fake account
// folders and a fake codex only; no real account is touched.
//
// Run: node --test test/mcp/codex-move.spec.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  MOVE_LIMITS,
  followMove,
  handoffPrompt,
  homeProvider,
  inferKind,
  moveMode,
  planMove,
  readMoves,
  readRollout,
  reviewLogsIn,
  startMove,
} from '../../src/mcp/codex-move.mjs';
import { startDispatcher } from '../../src/mcp/dispatch.mjs';

// Use ACM_TEST_TMPDIR when configured, otherwise the OS temporary directory.
const root = process.env.ACM_TEST_TMPDIR || tmpdir();
mkdirSync(root, { recursive: true });
const base = mkdtempSync(join(root, 'codex-move-'));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const RELAY = '[model_providers.codex_local_access]\nname = "relay"\nbase_url = "https://relay.example/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n';
const SUBSCRIPTION = '[model_providers.openai_http]\nname = "OpenAI HTTP only"\nbase_url = "https://chatgpt.example/backend-api/codex"\nwire_api = "responses"\nrequires_openai_auth = true\n';

function account(name, provider, sections) {
  const home = join(base, 'instances', name);
  mkdirSync(join(home, 'sessions'), { recursive: true });
  writeFileSync(join(home, 'config.toml'), `model = "gpt-test"\nmodel_provider = "${provider}"\n\n[features]\nx = true\n\n${sections}`);
  // A credential file the move must never need.
  writeFileSync(join(home, 'auth.json'), '{"OPENAI_API_KEY":"must-not-be-read"}');
  return home;
}

const line = (type, payload) => JSON.stringify({ timestamp: '2026-12-20T06:49:43.851Z', type, payload });
const user = (text) => line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });

function rollout(home, thread, { provider, cwd, commit, rounds, sandbox = 'danger-full-access', report = 'STATUS: READY_FOR_REVIEW', old = true }) {
  const dir = join(home, 'sessions', '2026', '12', '19');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-12-19T22-49-43-${thread}.jsonl`);
  const body = [
    line('session_meta', { id: thread, cwd, model_provider: provider, account_scoped: true, source: 'exec', git: { commit_hash: commit, branch: 'b' } }),
    user('# AGENTS.md instructions for the worktree'),
    user('<environment_context>\n  <cwd>x</cwd>\n</environment_context>'),
    line('turn_context', { model: 'gpt-test-model', effort: 'xhigh', approval_policy: 'never', sandbox_policy: { type: sandbox } }),
    line('event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'gpt-test-model', model_provider_id: provider, reasoning_effort: 'xhigh' } }),
    line('response_item', { type: 'reasoning', encrypted_content: 'opaque-to-other-providers' }),
  ];
  for (const text of rounds) {
    body.push(user(text), line('event_msg', { type: 'task_complete', last_agent_message: report }));
  }
  writeFileSync(file, `${body.join('\n')}\n`);
  if (old) {
    const then = new Date(Date.now() - 10 * 60_000);
    utimesSync(file, then, then);
  }
  return file;
}

function worktree(name) {
  const dir = join(base, 'wt', name);
  mkdirSync(dir, { recursive: true });
  const git = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base');
  const start = git('rev-parse', 'HEAD').stdout.trim();
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'fix: first part done');
  writeFileSync(join(dir, 'draft.py'), 'x = 1\n');
  return { dir, start };
}

// A fake codex: writes what it was started with, says its thread, and ends (exit code from FAKE_EXIT).
const fake = join(base, 'fake-codex.mjs');
writeFileSync(
  fake,
  `import { appendFileSync, readFileSync } from 'node:fs';
let input = '';
try { input = readFileSync(0, 'utf8'); } catch {}
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), home: process.env.CODEX_HOME ?? null, cwd: process.cwd(), input }) + '\\n');
if (process.env.FAKE_EXIT === '1') { console.error('ERROR: 429 Too Many Requests'); process.exit(1); }
console.log(JSON.stringify({ type: 'thread.started', thread_id: '0199bbbb-0000-1111-2222-333333333333' }));
`,
);
const fakeEnv = (log, extra = {}) => ({ ...process.env, ACM_CODEX_ENTRY: fake, FAKE_LOG: log, ...extra });
const started = (log) => readFileSync(log, 'utf8').trim().split('\n').map((entry) => JSON.parse(entry));

const relay = account('cli-relay', 'codex_local_access', RELAY);
const relayTwin = account('cli-relay2', 'codex_local_access', RELAY);
const sub = account('cli-sub', 'openai_http', SUBSCRIPTION);
const sub2 = account('cli-sub2', 'openai_http', SUBSCRIPTION);
const load = (extra = {}) => ({
  start_under: 'cli-sub',
  start_order: ['cli-sub', 'cli-sub2', 'cli-full', 'cli-relay2'],
  pools: [
    { pool: 'cli-relay', home: relay, account_key: 'acct01', room: 0, out_of_balance: true },
    { pool: 'cli-relay2', home: relayTwin, account_key: 'acct01', room: 0, out_of_balance: true },
    { pool: 'cli-sub', home: sub, account_key: 'acct02', room: 5 },
    { pool: 'cli-sub2', home: sub2, account_key: 'acct03', room: 3 },
    { pool: 'cli-full', home: sub2, account_key: 'acct04', room: 0 },
    ...(extra.pools ?? []),
  ],
  ...extra,
});

describe('moving a Codex session to another account', { concurrency: false }, () => {
  it('reads a session record: rounds without Codex\'s own context, a resumed request once, the provider and settings', async () => {
    const file = rollout(relay, '01a20000-0000-0000-0000-000000000001', { provider: 'codex_local_access', cwd: base, commit: 'abc1234', rounds: ['# Card A', 'Round two: fix X', 'Round two: fix X'] });
    const session = await readRollout(file);
    assert.deepEqual(session.rounds, ['# Card A', 'Round two: fix X']);
    assert.equal(session.meta.model_provider, 'codex_local_access');
    assert.equal(session.meta.commit, 'abc1234');
    assert.deepEqual(session.settings, { model: 'gpt-test-model', effort: 'xhigh', approval: 'never', sandbox: 'danger-full-access', provider: 'codex_local_access' });
    assert.equal(session.report, 'STATUS: READY_FOR_REVIEW');
  });

  it('goes on as itself only where both accounts use the same provider at the same address', () => {
    assert.deepEqual(homeProvider(relay), { id: 'codex_local_access', url: 'https://relay.example/v1', openai_auth: false });
    // Without a readable config nothing is assumed.
    assert.deepEqual(homeProvider(join(base, 'nowhere')), { id: 'unknown', url: 'unknown', openai_auth: false });
    // The same relay name at another address is another provider.
    const other = account('cli-relay-other', 'codex_local_access', RELAY.replace('https://relay.example/v1', 'https://relay.example/team-b'));
    assert.equal(moveMode({ meta: { model_provider: 'codex_local_access' } }, relay, other).mode, 'handoff');
    const fromRelay = { meta: { model_provider: 'codex_local_access' } };
    assert.equal(moveMode(fromRelay, relay, sub).mode, 'handoff');
    assert.match(moveMode(fromRelay, relay, sub).reason, /"codex_local_access" \(https:\/\/relay\.example\/v1\).*"openai_http"/);
    assert.equal(moveMode({ meta: { model_provider: 'openai_http' } }, sub, sub2).mode, 'resume');
    assert.equal(moveMode({ meta: {} }, sub, sub2).mode, 'handoff');
  });

  it('hands a handoff session a bounded prompt: the card, the newest rounds, this round', () => {
    const card = `# Card\n${'c'.repeat(MOVE_LIMITS.card + 5000)}`;
    const earlier = Array.from({ length: 9 }, (_, index) => `round ${index + 2} ${'r'.repeat(MOVE_LIMITS.round + 100)}`);
    const prompt = handoffPrompt({ kind: 'author', thread: 't', fromPool: 'a', toPool: 'b', cwd: 'W', card, earlier, current: 'do the last part', progress: { since: 'abcdef123456', commits: ['111 one'], changed: 2, readable: true }, cardFile: 'C:/tmp/card.md', reason: 'r' });
    assert.ok(Buffer.byteLength(prompt) <= MOVE_LIMITS.prompt);
    assert.match(prompt, /\[cut at 20000 bytes; the whole card: C:\/tmp\/card\.md\]/);
    assert.match(prompt, /3 earlier round\(s\) left out/);
    assert.ok(!prompt.includes('round 4 ') && prompt.includes('round 5 ') && prompt.includes('round 10 '));
    assert.match(prompt, /## This round\ndo the last part/);
    assert.match(prompt, /Committed since the session started \(abcdef123456\):\n111 one/);
    assert.match(prompt, /Uncommitted: 2 changed path/);
    // At every limit at once (card, six rounds, a report) this round and the end are still there.
    const full = handoffPrompt({ kind: 'author', thread: 't', fromPool: 'a', toPool: 'b', cwd: 'W', card, earlier, current: 'x'.repeat(MOVE_LIMITS.current), report: 'p'.repeat(MOVE_LIMITS.report * 2), progress: { commits: Array.from({ length: 30 }, () => 'c'.repeat(500)), readable: true }, cardFile: 'C:/tmp/card.md', reason: 'r' });
    assert.ok(Buffer.byteLength(full) <= MOVE_LIMITS.prompt, `${Buffer.byteLength(full)} bytes`);
    assert.match(full, /## This round\nx{100}/);
    assert.ok(full.endsWith('End with the final report the card asks for.'));
  });

  it('moves an API-key session to a subscription as a new session in the same worktree, records it, and refuses a second move', async () => {
    const thread = '01a20000-0000-0000-0000-000000000002';
    const { dir, start } = worktree('author');
    rollout(relay, thread, { provider: 'codex_local_access', cwd: dir, commit: start, rounds: ['# TASK-01 card', 'Fix 1: lost bounds'] });
    const dataDir = join(base, 'data-author');
    const plan = await planMove({ thread, load: load(), dataDir });
    assert.equal(plan.mode, 'handoff');
    assert.equal(plan.kind, 'author');
    assert.equal(plan.from.pool, 'cli-relay');
    assert.equal(plan.to.pool, 'cli-sub');
    assert.match(plan.prompt, /## Original card\n# TASK-01 card/);
    assert.match(plan.prompt, /## This round\nFix 1: lost bounds/);
    assert.match(plan.prompt, /fix: first part done/);
    assert.ok(!plan.prompt.includes('must-not-be-read') && !plan.prompt.includes('AGENTS.md instructions'));

    const log = join(base, 'author-start.log');
    const moved = await startMove(plan, { dataDir, env: fakeEnv(log), settleMs: 300 });
    assert.equal(moved.status, 'moved_out');
    assert.equal(moved.new_thread, '0199bbbb-0000-1111-2222-333333333333');
    const [run] = started(log);
    assert.equal(run.home, sub);
    assert.deepEqual(run.args.slice(0, 3), ['exec', '--skip-git-repo-check', '--json']);
    assert.deepEqual(run.args.slice(-3), ['-C', dir, '-']);
    assert.ok(run.args.includes('model_reasoning_effort=xhigh') && run.args.includes('sandbox_mode=danger-full-access'));
    assert.equal(run.input, plan.prompt);
    // Recorded: the old session is moved out, and where its messages go now.
    assert.equal(readMoves(dataDir).threads[thread].status, 'moved_out');
    assert.ok(readFileSync(join(dataDir, 'codex-moves.jsonl'), 'utf8').includes(thread));
    assert.deepEqual(followMove(dataDir, thread), { thread: '0199bbbb-0000-1111-2222-333333333333', home: sub, pool: 'cli-sub' });
    // Until the new session announces its thread, messages wait while the old account stays unused.
    const pendingDir = join(base, 'data-pending');
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(join(pendingDir, 'codex-moves.json'), JSON.stringify({ threads: { [thread]: { status: 'moved_out', mode: 'handoff', to_pool: 'cli-sub', to_home: sub, log: join(pendingDir, 'none.log') } } }));
    assert.deepEqual(followMove(pendingDir, thread), { pending: true });
    // A thread.started that is not an event (say, quoted in a diagnostic) does not count.
    writeFileSync(join(pendingDir, 'none.log'), 'warning: saw "thread_id":"0199dddd-0000-0000-0000-000000000000" somewhere\n');
    assert.deepEqual(followMove(pendingDir, thread), { pending: true });
    await assert.rejects(planMove({ thread, load: load(), dataDir }), { code: 'ALREADY_MOVED' });
  });

  it('has a review session go on writing the review record it had started', async () => {
    const thread = '01a20000-0000-0000-0000-000000000003';
    const { dir, start } = worktree('review');
    const record = join(base, 'out_task02_rev', 'REVIEW_TASK02.md');
    mkdirSync(join(base, 'out_task02_rev'), { recursive: true });
    writeFileSync(record, '# Review\n- finding 1\n');
    rollout(relay, thread, { provider: 'codex_local_access', cwd: dir, commit: start, sandbox: 'read-only', rounds: [`Independent review of TASK-02. Write ${record} with your verdict.`] });
    const dataDir = join(base, 'data-review');
    const plan = await planMove({ thread, load: load(), dataDir });
    assert.equal(plan.kind, 'review');
    assert.deepEqual(plan.review_logs, [record]);
    assert.match(plan.prompt, /Go on writing the existing review record: .*REVIEW_TASK02\.md\. Read it first/);
    assert.ok(!plan.prompt.includes('Committed since'));
    assert.equal(inferKind('# Build the thing', {}), 'author');
    // An author asked to fix what a review found is still an author.
    assert.equal(inferKind('# TASK-01 fix 1: apply the review findings', {}), 'author');
    assert.equal(inferKind('> header\n# TASK-03 审查', {}), 'review');
    assert.deepEqual(reviewLogsIn([`see ${record}, and C:/tmp/review_x.md`]), [record]);
  });

  it('resumes the session itself under a subscription account with the same provider, its record copied there', async () => {
    const thread = '01a20000-0000-0000-0000-000000000004';
    const { dir, start } = worktree('resume');
    const file = rollout(sub2, thread, { provider: 'openai_http', cwd: dir, commit: start, rounds: ['# Card'] });
    const dataDir = join(base, 'data-resume');
    const plan = await planMove({ thread, load: load(), dataDir });
    assert.equal(plan.mode, 'resume');
    const log = join(base, 'resume-start.log');
    const moved = await startMove(plan, { dataDir, env: fakeEnv(log), settleMs: 300 });
    assert.equal(moved.status, 'moved_out');
    assert.equal(moved.new_thread, thread);
    assert.equal(readFileSync(join(sub, file.slice(sub2.length)), 'utf8'), readFileSync(file, 'utf8'));
    const [run] = started(log);
    assert.equal(run.home, sub);
    assert.deepEqual(run.args.slice(0, 4), ['exec', 'resume', '--skip-git-repo-check', '--json']);
    assert.deepEqual(run.args.slice(-2), [thread, '-']);
    assert.match(run.input, /moved from account "cli-sub2" to "cli-sub"/);
    // It goes on as itself under cli-sub: from there it can be moved on.
    const again = await planMove({ thread, load: load(), to: 'cli-sub2', dataDir });
    assert.equal(again.from.pool, 'cli-sub');
    assert.equal(again.mode, 'resume');
  });

  it('refuses an account without room, the same account, a session that still runs, a missing one', async () => {
    const thread = '01a20000-0000-0000-0000-000000000005';
    const { dir, start } = worktree('refuse');
    rollout(relay, thread, { provider: 'codex_local_access', cwd: dir, commit: start, rounds: ['# Card'] });
    const dataDir = join(base, 'data-refuse');
    await assert.rejects(planMove({ thread, load: load(), to: 'cli-full', dataDir }), { code: 'NO_ROOM' });
    await assert.rejects(planMove({ thread, load: load(), to: 'cli-relay2', dataDir }), { code: 'SAME_ACCOUNT' });
    // Only where running_load says codex tasks go now.
    await assert.rejects(planMove({ thread, load: load(), to: 'nope', dataDir }), { code: 'NOT_IN_ORDER' });
    await assert.rejects(planMove({ thread, load: load({ start_under: null, start_order: [] }), dataDir }), { code: 'NO_ACCOUNT' });
    await assert.rejects(planMove({ thread: '01a20000-0000-0000-0000-0000000000ff', load: load(), dataDir }), { code: 'NOT_FOUND' });
    // Its codex process still at work in the worktree (as the service lists it), however quiet the record is.
    await assert.rejects(planMove({ thread, load: load(), processes: [{ app: 'codex', pool: 'cli-relay', cwd: `${dir.replace(/\\/g, '/')}/` }], dataDir }), { code: 'STILL_RUNNING' });
    assert.equal((await planMove({ thread, load: load(), processes: [{ app: 'codex', pool: 'cli-sub', cwd: dir }], dataDir })).mode, 'handoff');
    rollout(relay, '01a20000-0000-0000-0000-000000000006', { provider: 'codex_local_access', cwd: dir, commit: start, rounds: ['# Card'], old: false });
    await assert.rejects(planMove({ thread: '01a20000-0000-0000-0000-000000000006', load: load(), dataDir }), { code: 'STILL_RUNNING' });
  });

  it('leaves the session where it was when the new one fails to start, so it can be moved again', async () => {
    const thread = '01a20000-0000-0000-0000-000000000007';
    const { dir, start } = worktree('fail');
    rollout(relay, thread, { provider: 'codex_local_access', cwd: dir, commit: start, rounds: ['# Card'] });
    const dataDir = join(base, 'data-fail');
    const plan = await planMove({ thread, load: load(), dataDir });
    const moved = await startMove(plan, { dataDir, env: fakeEnv(join(base, 'fail.log'), { FAKE_EXIT: '1' }), settleMs: 300 });
    assert.equal(moved.status, 'failed');
    assert.match(moved.detail, /exit code 1/);
    assert.equal(followMove(dataDir, thread), undefined);
    assert.equal((await planMove({ thread, load: load(), to: 'cli-sub2', dataDir })).to.pool, 'cli-sub2');
  });

  it('has the dispatcher hand a message for a moved session to the one that took over', async (t) => {
    const dataDir = join(base, 'data-dispatch');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'codex-moves.json'), JSON.stringify({ threads: { '01a2aaaa-0000-0000-0000-000000000001': { status: 'moved_out', mode: 'handoff', to_pool: 'cli-sub', to_home: sub, new_thread: '0199cccc-0000-0000-0000-000000000001' } } }));
    const seen = join(base, 'dispatch-seen.log');
    const routes = { codex: [{ name: 'fake queue', long: false, step: 0, command: (job) => ({ file: process.execPath, args: [fake, job.client_session], env: { FAKE_LOG: seen } }) }] };
    const reports = [];
    let claimed = false;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      let result = {};
      if (url.endsWith('/claim')) {
        result = { jobs: claimed ? [] : [{ client: 'codex', client_session: '01a2aaaa-0000-0000-0000-000000000001', account: 'cli-relay', home: relay, delivery_id: 1, window_id: 'win_1', window: 'codex-old', text: 'next round', cwd: base }] };
        claimed = true;
      }
      if (url.endsWith('/report')) reports.push(JSON.parse(options.body));
      return { json: async () => ({ ok: true, result }) };
    });
    const stop = startDispatcher({ coreUrl: 'http://dispatcher.invalid', adminToken: () => 'test', dataDir, intervalMs: 10, routes, checkCodexQuota: false, say: () => {} });
    try {
      for (let waited = 0; reports.length === 0 && waited < 10000; waited += 50) await new Promise((done) => setTimeout(done, 50));
    } finally {
      await stop();
    }
    assert.equal(reports[0]?.ok, true);
    const [run] = started(seen);
    assert.deepEqual(run.args, ['0199cccc-0000-0000-0000-000000000001']);
    assert.equal(run.home, sub);
  });
});
