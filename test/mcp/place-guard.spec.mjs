// The gate as the clients run it: one process a call, the client's own input on stdin, its own way
// to refuse on stdout. Nothing that is named here is run: a hook only reads what would be.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { compiled, policyOf } from '../../src/mcp/place-policy.mjs';
import { started, unfinished } from '../../src/mcp/place-guard.mjs';
import { repoRoot } from '../support/service.mjs';

const base = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-guard-'));
after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const drive = base.slice(0, 2);
const NEW = `${drive}/acm_guard_spec_${process.pid}`;
const KEYS = join(homedir(), '.ssh', 'id_rsa');
// The work area of these tests is their own folder.
// The folders of this test may lie in the computer's own temporary folder, where the rules say less: here that one is elsewhere.
const SYSTEM_TEMP = join(base, 'system-temp');
const policy = (given = {}) => compiled(policyOf({ work_roots: [base], ...given }), { home: homedir(), temp: SYSTEM_TEMP });

/** A data folder whose rules were left by a service at `at`; none when `at` is undefined. */
function data(name, at, { places = [], rules = {}, text } = {}) {
  const dir = join(base, name);
  mkdirSync(join(dir, 'places'), { recursive: true });
  if (text !== undefined) writeFileSync(join(dir, 'places', 'rules.json'), text);
  else if (at !== undefined) writeFileSync(join(dir, 'places', 'rules.json'), JSON.stringify({ at, policy: policy({ rules }), places }));
  return dir;
}
// Grok Build says who it is in the environment: it also runs what is set up for Claude.
const HOST = { 'grok-build': { GROK_HOOK_EVENT: 'pre_tool_use' } };
function hook(client, input, dataDir, event = 'guard') {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(repoRoot, 'src', 'mcp', 'hook.mjs'), '--client', client, '--event', event, '--data-dir', dataDir, '--core-port', '9', '--mcp-port', '9', '--no-autostart'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...HOST[client], TEMP: SYSTEM_TEMP, TMP: SYSTEM_TEMP, TMPDIR: SYSTEM_TEMP } });
    let out = ''; let err = '';
    child.stdout.on('data', (part) => { out += part; }); child.stderr.on('data', (part) => { err += part; });
    child.on('close', (code) => done({ code, out, err, said: out.trim() === '' ? undefined : JSON.parse(out) }));
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}
const CLIENTS = {
  claude: { input: (command) => ({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: base }), refused: (said) => said?.hookSpecificOutput?.permissionDecision === 'deny', reason: (said) => said.hookSpecificOutput.permissionDecisionReason },
  codex: { input: (command) => ({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: base }), refused: (said) => said?.hookSpecificOutput?.permissionDecision === 'deny', reason: (said) => said.hookSpecificOutput.permissionDecisionReason },
  'grok-build': { input: (command) => ({ sessionId: 's1', hookEventName: 'pre_tool_use', toolName: 'run_terminal_command', toolInput: { command }, cwd: base }), refused: (said) => said?.decision === 'deny', reason: (said) => said.reason },
  antigravity: { input: (command) => ({ conversationId: 's1', toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: base } } }), refused: (said) => said?.decision === 'deny', reason: (said) => said.reason },
};

test('every client is refused in its own way, and let go on in its own way', async () => {
  const dir = data('live', Date.now());
  await Promise.all(Object.entries(CLIENTS).map(async ([client, { input, refused, reason }]) => {
    const no = await hook(client, input(`mkdir "${NEW}"`), dir);
    assert.equal(no.code, 0, `${client}: ${no.err}`);
    assert.ok(refused(no.said), `${client}: ${no.out}`);
    assert.match(reason(no.said), /^AGORA refused this: .*place open/s, client);
    const yes = await hook(client, input('git status && ls'), dir);
    assert.ok(yes.code === 0 && !refused(yes.said), `${client}: ${yes.out}`);
  }));
  assert.ok(!existsSync(NEW));
  // What was refused is written down by rule and path; the command is not.
  const log = readFileSync(join(dir, 'logs', 'places.jsonl'), 'utf8');
  assert.match(log, /"rule":"root"/);
  assert.ok(!log.includes('mkdir') && !log.includes('git status'), log);
});

test('with the service stopped, or its copy of the rules gone or damaged, roots and protected paths stay closed and the rest goes on', async () => {
  const strict = { area: 'deny', 'bulk-delete': 'deny', launch: 'deny' };
  const { input, refused } = CLIENTS.claude;
  const dirs = [data('stale', Date.now() - 3_600_000, { rules: strict }), data('none'), data('damaged', 0, { text: '{"at": 17, "pol' }), data('empty', 0, { text: '{}' })];
  await Promise.all(dirs.flatMap((dir) => [
    hook('claude', input(`mkdir "${NEW}"`), dir).then((no) => assert.ok(refused(no.said), `${dir} root: ${no.out}`)),
    hook('claude', input(`rm -f "${KEYS.replaceAll('\\', '/')}"`), dir).then((no) => assert.ok(refused(no.said), `${dir} keys: ${no.out}`)),
    hook('claude', input(`rm -rf "${base.replaceAll('\\', '/')}/some/folder"`), dir).then((yes) => assert.ok(yes.code === 0 && !refused(yes.said), `${dir} other: ${yes.out}`)),
    hook('claude', input('codex exec -C . "do it"'), dir).then((yes) => assert.ok(yes.code === 0 && !refused(yes.said), `${dir} launch: ${yes.out}`)),
  ]));
});

test('sealed data, a repository and a finished result below what would go are seen on the disk, also with the service stopped', async () => {
  const sets = join(base, 'sets');
  for (const path of ['a/b/80_SEALED_hold/x.nc', 'plain/b/c/x.nc', 'kept/b/x.nc', 'holds/repo/.git/HEAD', 'paper/out/main.docx']) { mkdirSync(join(sets, path, '..'), { recursive: true }); writeFileSync(join(sets, path), 'x'); }
  const key = sets.replaceAll('\\', '/').toLowerCase();
  const place = (id, name, kind) => ({ id, key: `${key}/${name}`, kind, state: 'kept', owner: 'them', session: 's1' });
  const places = [place('plc_aaaaaaaaaa', 'paper/out', 'final'), place('plc_bbbbbbbbbb', 'kept/b', 'support')];
  const { input, refused, reason } = CLIENTS.claude;
  await Promise.all([['live-deep', Date.now()], ['stopped-deep', Date.now() - 3_600_000]].map(async ([name, at]) => {
    const dir = data(name, at, { places, rules: { 'bulk-delete': 'record' } });
    const ask = (command) => hook('claude', input(command), dir);
    await Promise.all([['a', /80_sealed_hold/i], ['holds', /holds the repository/], ['paper', /finished results in plc_a+/], ['paper/out/main.docx', /supersede/], ['kept', /supporting results in plc_b+/]].map(async ([folder, why]) => {
      const said = await ask(`rm -rf "${sets.replaceAll('\\', '/')}/${folder}"`);
      assert.ok(refused(said.said), `${name} ${folder}: ${said.out}${said.err}`);
      assert.match(reason(said.said), why);
    }));
    assert.ok(!refused((await ask(`rm -rf "${sets.replaceAll('\\', '/')}/plain"`)).said));
  }));
});
test('the operator’s switch makes every rule only record', async () => {
  const dir = data('off', undefined);
  writeFileSync(join(dir, 'places', 'rules.json'), JSON.stringify({ at: Date.now(), policy: policy({ record_only: true }), places: [] }));
  const { said } = await hook('claude', CLIENTS.claude.input(`mkdir "${NEW}"`), dir);
  assert.ok(!CLIENTS.claude.refused(said));
  assert.match(readFileSync(join(dir, 'logs', 'places.jsonl'), 'utf8'), /"rule":"root","act":"record"/);
});

test('whatever a client hands over, the hook ends well and lets it through', async () => {
  const dir = data('odd', Date.now());
  const odd = ['', 'not json', '[]', 'null', '{"tool_name": 7}', '{"tool_name":"Bash"}', '{"tool_name":"Bash","tool_input":{"command":null}}', `{"tool_name":"Bash","tool_input":{"command":"${'('.repeat(5000)}"}}`, '{"toolCall":{}}'];
  await Promise.all(Object.keys(CLIENTS).flatMap((client) => odd.map(async (input) => {
    const seen = await hook(client, input, dir);
    assert.ok(seen.code === 0 && !CLIENTS[client].refused(seen.said), `${client} ${input.slice(0, 60)}: ${seen.code} ${seen.out}${seen.err}`);
  })));
});

test('a sub-agent is given a folder of its own below its caller’s, in the client’s way', async () => {
  const key = base.replaceAll('\\', '/').toLowerCase();
  const places = [{ id: 'plc_0123456789', key, path: base, kind: 'work', state: 'open', session: 's1', owner: 'me' }];
  const dir = data('sub', Date.now(), { places, rules: { subagent: 'warn' } });
  const { said } = await hook('claude', { session_id: 's1', tool_name: 'Agent', tool_input: { description: 'sum', prompt: 'Write the summary script.', subagent_type: 'general-purpose' }, tool_use_id: 't1', cwd: base }, dir);
  const given = said.hookSpecificOutput.updatedInput;
  assert.equal(given.description, 'sum');
  assert.ok(given.prompt.startsWith('Write the summary script.') && /place plc_0123456789/.test(given.prompt), given.prompt);
  // Codex seals what it hands over: its sub-agent is told when it starts.
  const text = started({ input: { session_id: 's1', agent_id: 'a1', agent_type: 'worker', cwd: base }, dataDir: dir, env: {} });
  assert.match(text, /Folder for this task: .*[\\/]sub[\\/]s[0-9a-f]{6} \(place plc_0123456789\)/);
  assert.equal(started({ input: { session_id: 'stranger', agent_id: 'a2', cwd: 'C:\\' }, dataDir: dir, env: {} }), '');
});

test('what is still open is named once at the end of a turn', () => {
  const key = base.replaceAll('\\', '/').toLowerCase();
  const places = [{ id: 'plc_0123456789', key, kind: 'work', state: 'open', session: 's1', ask: true, bytes: 2 * 1024 ** 3, files: 9 }];
  const dir = data('open', Date.now(), { places });
  assert.equal(unfinished({ input: { session_id: 'other' }, dataDir: dir }), '');
  assert.match(unfinished({ input: { session_id: 's1' }, dataDir: dir }), /plc_0123456789 .* \(2\.00 GB, 9 files\).*place \{op:"close"/);
  assert.equal(unfinished({ input: { session_id: 's1' }, dataDir: dir }), '');
  assert.equal(unfinished({ input: { session_id: 's1' }, dataDir: data('open-stale', 1, { places }) }), '');
});
