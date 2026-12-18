// Test for ending a command-line process from the console (src/mcp/stop-process.mjs): only a
// listed task or terminal, only while it is the same process, and with what it started.
//
// Run: node --test test/mcp/stop-process.spec.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';
import { endTree, pickProcess } from '../../src/mcp/stop-process.mjs';

const listed = [
  { pid: 101, role: 'job', app: 'codex', started_at: '2026-12-17T14:17:55.000Z' },
  { pid: 102, role: 'session', app: 'codex', started_at: '2026-12-17T10:00:00.000Z' },
  { pid: 103, role: 'terminal', app: 'claude', started_at: null },
];
const code = (fn) => {
  try {
    fn();
    return 'none';
  } catch (error) {
    return error.code;
  }
};

describe('ending a command-line process', () => {
  it('ends only a listed task or terminal that is still the same process', () => {
    assert.equal(pickProcess(listed, 101, '2026-12-17T14:17:55.000Z').app, 'codex');
    assert.equal(pickProcess(listed, 103, null).role, 'terminal');
    assert.equal(code(() => pickProcess(listed, 999, null)), 'UNKNOWN_PROCESS');
    // The id went to another process since the page was read.
    assert.equal(code(() => pickProcess(listed, 101, '2026-12-17T15:00:00.000Z')), 'PROCESS_CHANGED');
    // A conversation of a desktop app is closed there.
    assert.equal(code(() => pickProcess(listed, 102, '2026-12-17T10:00:00.000Z')), 'NOT_STOPPABLE');
  });

  it('ends a process together with what it started', async () => {
    // A parent that starts a child and waits; both have to go.
    const parent = spawn(process.execPath, ['-e', "require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
    await new Promise((done) => setTimeout(done, 800));
    const gone = new Promise((done) => parent.on('exit', done));
    await endTree(parent.pid);
    await gone;
    assert.throws(() => process.kill(parent.pid, 0));
    // Ending one that is gone already is no error.
    await endTree(parent.pid);
  });
});
