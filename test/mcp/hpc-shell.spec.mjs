// A login that is let in and then slow is not a login that waits for a confirmation.
import assert from 'node:assert/strict';
import test from 'node:test';

import { classify, shellPool } from '../../src/mcp/hpc-shell.mjs';

// Stands for ssh: says it is let in (as ssh does at LogLevel=VERBOSE) or not, and answers the first line after `ms`.
const shell = (ms, letIn) => [process.execPath, ['-e', `
${letIn ? `process.stderr.write('Authenticated to login.example ([10.0.0.1]:22) using "publickey".\\n');` : ''}
let seen = '';
process.stdin.on('data', (chunk) => {
  seen += chunk;
  const mark = /printf '\\\\n(AGORA_[0-9a-f]+) 0 \\\\n'/.exec(seen);
  if (mark) { seen = ''; setTimeout(() => process.stdout.write('\\n' + mark[1] + ' 0 \\n'), ${ms}); }
});
process.stdin.on('end', () => process.exit(0));
`]];

test('a timed-out login is told apart: let in and slow, or not answered at all', () => {
  const letIn = 'Authenticated to pilogin.example ([10.0.0.1]:22) using "publickey".\n';
  assert.equal(classify(letIn, true), 'slow');
  assert.equal(classify('', true, true), 'slow');
  assert.equal(classify('', true), 'confirm');
  assert.equal(classify(`${letIn}Connection reset by peer`, false), 'unreachable');
  assert.equal(classify('Permission denied (publickey).', true), 'denied');
});

test('once let in, a slow login node is waited for; without that sign the login ends in time', async () => {
  const waited = shellPool({ loginMs: 300, slowMs: 5000, launch: () => shell(1200, true) });
  const short = shellPool({ loginMs: 300, slowMs: 400, launch: () => shell(60_000, true) });
  const silent = shellPool({ loginMs: 300, slowMs: 5000, launch: () => shell(60_000, false) });
  try {
    // The stand-in answers the login only; that the login was waited for shows as a command that is then sent.
    const started = Date.now();
    const going = waited.run('h', 'true', { timeoutMs: 500 }).catch((error) => error);
    const ended = await going;
    assert.ok(Date.now() - started >= 1200, 'the login was given up before the shell answered');
    assert.notEqual(ended.kind, 'slow');
    assert.notEqual(ended.kind, 'confirm');
    const slow = await short.run('h', 'true').catch((error) => error);
    assert.equal(slow.kind, 'slow');
    assert.match(slow.message, /let in, and no shell started in time/);
    const none = await silent.run('h', 'true').catch((error) => error);
    assert.equal(none.kind, 'confirm');
  } finally {
    for (const pool of [waited, short, silent]) pool.stop();
  }
});
