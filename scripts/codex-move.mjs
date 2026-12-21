#!/usr/bin/env node
// Moves a Codex command-line session whose account can no longer be used (an
// API key answering 429, quota or balance used up, account removed) to the
// account running_load names, so the work goes on. See src/mcp/codex-move.mjs.
//
//   node scripts/codex-move.mjs <thread id> [--to POOL] [--kind author|review]
//        [--task-file FILE] [--review-log PATH]... [--from-home DIR] [--yes] [--json]
//   node scripts/codex-move.mjs --list
//
// Without --yes it only says what it would do (resume as itself, or a handoff
// session) and writes the prompt it would hand over. With --yes it starts Codex
// under the new account, detached, and records the move: the old session is then
// marked moved out and later messages for it go to the new one.
//
// Options: --data-dir DIR (default %USERPROFILE%\.acm), --core-port N (default 8766).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveDataDir } from '../src/mcp/paths.mjs';
import { MoveError, newThreadOf, planMove, readMoves, startMove } from '../src/mcp/codex-move.mjs';
import { proxyEnv } from '../src/mcp/dispatch.mjs';

const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;
  const [, value] = argv.splice(index, 2);
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
};
const many = (name) => {
  const values = [];
  for (let value = option(name); value !== undefined; value = option(name)) values.push(value);
  return values;
};
const flag = (name) => argv.includes(name) && argv.splice(argv.indexOf(name), 1).length === 1;

const dataDir = resolveDataDir(option('--data-dir'));
const coreUrl = `http://127.0.0.1:${option('--core-port', '8766')}`;
const to = option('--to');
const kind = option('--kind');
const taskFile = option('--task-file');
const fromHome = option('--from-home');
const reviewLogs = many('--review-log');
const yes = flag('--yes');
const asJson = flag('--json');
const list = flag('--list');
const [thread] = argv;

const print = (value) => console.log(asJson ? JSON.stringify(value) : value);

async function codexLoad() {
  const token = readFileSync(join(dataDir, 'admin-token.txt'), 'utf8').trim();
  const answer = await fetch(`${coreUrl}/api/v1/running`, { headers: { 'x-acm-admin-token': token }, signal: AbortSignal.timeout(20_000) }).then((response) => response.json());
  if (!answer.ok) throw new MoveError('CORE_FAILED', `the service did not say the running load: ${answer.error?.message ?? 'no answer'}`);
  return { load: (answer.result?.load?.applications ?? []).find((app) => app.app === 'codex'), processes: answer.result?.processes ?? [] };
}

try {
  if (list) {
    const { threads } = readMoves(dataDir);
    const rows = Object.entries(threads).map(([id, move]) => ({ thread: id, status: move.status, mode: move.mode, kind: move.kind, at: move.at, from: move.from_pool, to: move.to_pool, new_thread: newThreadOf(move) ?? null, cwd: move.cwd }));
    print(asJson ? rows : rows.map((row) => `${row.at}  ${row.thread} ${row.status} ${row.mode}/${row.kind}  ${row.from} -> ${row.to}  ${row.new_thread ?? '(no thread yet)'}  ${row.cwd}`).join('\n') || 'no moves');
    process.exit(0);
  }
  if (kind !== undefined && !['author', 'review'].includes(kind)) throw new MoveError('INVALID_ARGUMENT', '--kind is author or review');
  if (kind !== 'review' && reviewLogs.length > 0) throw new MoveError('INVALID_ARGUMENT', '--review-log goes with --kind review');
  const task = taskFile === undefined ? undefined : readFileSync(taskFile, 'utf8');
  const { load, processes } = await codexLoad();
  const plan = await planMove({ thread, load, processes, to, kind, task, reviewLogs, dataDir, fromHome });
  const summary = { thread, mode: plan.mode, reason: plan.reason, kind: plan.kind, cwd: plan.cwd, from: plan.from.pool, to: plan.to.pool, rounds: plan.rounds, review_logs: plan.review_logs, prompt_bytes: plan.prompt_bytes, prompt_file: plan.prompt_file };
  if (!yes) {
    mkdirSync(dirname(plan.prompt_file), { recursive: true });
    writeFileSync(plan.prompt_file, plan.prompt);
    print(asJson ? { preview: true, ...summary } : `${Object.entries(summary).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`).join('\n')}\n\nNothing started. Read the prompt above, then repeat with --yes.`);
    process.exit(0);
  }
  const moved = await startMove(plan, { dataDir, extraEnv: proxyEnv() });
  print(asJson ? moved : `${moved.status === 'moved_out' ? 'moved' : 'NOT moved'}: ${thread} -> account ${moved.to_pool} (${moved.mode}, ${moved.kind})\nnew thread: ${moved.new_thread ?? '(not said yet; see the log)'}\nlog: ${moved.log}${moved.detail ? `\n${moved.detail}` : ''}`);
  process.exit(moved.status === 'moved_out' ? 0 : 1);
} catch (error) {
  const code = error instanceof MoveError ? error.code : 'FAILED';
  console.error(asJson ? JSON.stringify({ error: { code, message: error.message } }) : `[${code}] ${error.message}`);
  process.exit(2);
}
