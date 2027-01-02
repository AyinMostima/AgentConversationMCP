#!/usr/bin/env node
// Stands in for `acm-core survey` and `acm-core programs` in the demo: drives and programs that
// do not exist, so that the page shows something to look at and nothing of this computer.
// Folders are really counted, by the real program (ACM_CORE_EXE), when they belong to the demo.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const GB = 1024 ** 3;
const answer = (value) => { process.stdout.write(`${JSON.stringify(value)}\n`); process.exit(0); };
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

if (args[0] === 'survey' && args.includes('--drives')) {
  answer([['C:', 0, 859, 96, 'System'], ['D:', 0, 1000, 310, 'Work'], ['F:', 1, 2000, 380, 'Data'], ['H:', 1, 1800, 1240, '']].map(([drive, disk, total, free, label]) => ({ drive, disk, total: total * GB, free: free * GB, label })));
}
if (args[0] === 'survey') {
  const exe = process.env.ACM_CORE_EXE;
  process.stdout.write(execFileSync(exe, args, { encoding: 'utf8', windowsHide: true }));
  process.exit(0);
}

// What was ended in the demo stays so until it is begun anew.
const file = join(process.env.ACM_DEMO_DIR ?? '.', 'programs-gone.json');
const gone = new Set(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []);
const order = value('--end') ?? value('--ease');
if (order !== undefined) {
  if (gone.has(order)) answer({ error: { code: 'NOT_THERE', message: 'this program is not running any more' } });
  await new Promise((done) => { setTimeout(done, 700); });
  if (args.includes('--end') && !args.includes('--gentle')) { gone.add(order); writeFileSync(file, JSON.stringify([...gone])); }
  answer(args.includes('--gentle') ? { asked: 1, left: [] } : { done: 2, left: [] });
}
const now = Date.now();
const day = Math.floor(now / 86_400_000) * 86_400_000;
const wave = (speed, from, to) => from + ((Math.sin(now / speed) + 1) / 2) * (to - from);
const ai = (session, app = 'claude', more = {}) => ({ app, role: app === 'codex' ? 'job' : 'session', session, pid: 100, self: false, ...more });
const over = (session) => ai(session, 'claude', { role: 'gone', pid: 0 });
const programs = [];
const add = (pid, name, { does, cwd, cpu = 0, gpu = 0, memory = 0.1, gpu_memory = 0, hours = 3, still = false, ...more }) => {
  const start = day - hours * 3_600_000 + pid;
  programs.push({ pid, start, parent: 0, name, ...(does === undefined ? {} : { does }), ...(cwd === undefined ? {} : { cwd }), cpu: Math.round(cpu * 10) / 10, cpu_ms: still ? 8200 : Math.round((now - start) * 0.02), memory: Math.round(memory * GB), moved: still ? 4_000_000 : now - start, gpu: Math.round(gpu * 10) / 10, gpu_memory: Math.round(gpu_memory * GB), ...more });
};
add(100, 'claude.exe', { ai: ai('demo-claude-1', 'claude', { self: true }), memory: 0.6, cpu: 1 });
add(210, 'bash.exe', { parent: 100, ai: ai('demo-claude-1'), memory: 0.01 });
add(211, 'python.exe', { parent: 210, does: 'fit_model.py', cwd: 'D:\\work\\sensors\\clean-v3', cpu: wave(9000, 41, 58), memory: 6.2, ai: ai('demo-claude-1') });
add(220, 'pwsh.exe', { parent: 100, ai: ai('demo-codex-1', 'codex'), memory: 0.08 });
add(221, 'python.exe', { parent: 220, does: 'render_tiles.py', cwd: 'D:\\work\\report\\figures', cpu: wave(7000, 4, 9), gpu: wave(5000, 62, 88), gpu_memory: 7.4, memory: 2.1, ai: ai('demo-codex-1', 'codex') });
add(230, 'bash.exe', { parent: 100, ai: ai('demo-claude-1'), memory: 0.01 });
add(231, 'node.exe', { parent: 230, does: 'build_report.mjs', cwd: 'D:\\work\\report', cpu: wave(6000, 1, 5), memory: 0.4, ai: ai('demo-claude-1') });
add(240, 'node.exe', { parent: 100, does: 'index.js', cwd: 'D:\\work', memory: 0.12, still: true, ai: ai('demo-claude-1') });
add(250, 'python.exe', { does: 'old_sweep.py', cwd: 'D:\\work\\sensors\\clean-v2', memory: 3.4, hours: 30, still: true, ai: over('demo-over-1') });
add(260, 'node.exe', { does: 'preview.mjs', cwd: 'D:\\work\\report', memory: 0.3, hours: 52, still: true, listens: [5173], ai: over('demo-over-2') });
add(270, 'python.exe', { does: '-m http.server', cwd: 'D:\\work\\report\\figures', memory: 0.05, hours: 41, still: true, listens: [8899], ai: over('demo-over-2') });
add(900, 'explorer.exe', { cpu: 1.2, memory: 0.3, window: true });
add(910, 'browser.exe', { cpu: wave(8000, 3, 7), gpu: 4, memory: 3.9, window: true });
add(920, 'player.exe', { cpu: 2.1, gpu: 9, gpu_memory: 0.6, memory: 0.5, window: true });
add(930, 'indexer.exe', { cpu: 1.6, memory: 0.2, service: true });
const left = programs.filter((each) => !gone.has(`${each.pid}:${each.start}`) && !gone.has(`${each.parent}:${programs.find((up) => up.pid === each.parent)?.start}`));
const sum = (name) => left.reduce((total, each) => total + each[name], 0);
answer({ at: new Date(now).toISOString(), ms: 1000, cores: 16, cpu: Math.min(99, Math.round((sum('cpu') + 11) * 10) / 10), memory: { total: 64 * GB, free: Math.round(64 * GB - sum('memory') - 21 * GB) }, gpu: { percent: Math.min(100, Math.round(sum('gpu') * 10) / 10), used: sum('gpu_memory'), total: 24 * GB },
  // What AGORA takes itself: the service with what it started, and one small program per conversation.
  own: { service: { processes: 3, cpu: Math.round(wave(11000, 0.6, 1.4) * 10) / 10, memory: Math.round(0.42 * GB) }, bridges: { processes: 4, cpu: 0.1, memory: Math.round(0.19 * GB) } }, programs: left });
