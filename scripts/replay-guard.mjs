#!/usr/bin/env node
// Runs the rules of the register of places over tool calls this computer really made, as its
// clients recorded them, and counts what they would say. Nothing is executed, and no command is
// printed: the output is counts. --review FILE writes, for a person who checks for wrong
// refusals, one line per finding (rule, program, path, reason); take it away afterwards.
//
//   node scripts/replay-guard.mjs [--calls 3000] [--days 30] [--seed 1] [--review FILE] [--sample FILE] [--imported FILE]
//
// --sample FILE keeps the calls that were picked, to run the same ones again after a change to
// the rules. It holds commands as they were given: take it away afterwards as well.
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { diskOf } from '../src/mcp/place-guard.mjs';
import { compiled, policyOf } from '../src/mcp/place-policy.mjs';
import { effectsOf, judge } from '../src/mcp/place-rules.mjs';
import { localKey } from '../src/mcp/place-paths.mjs';

const option = (name, fallback) => { const at = process.argv.indexOf(name); return at === -1 ? fallback : process.argv[at + 1]; };
const wanted = Number(option('--calls', 3000));
const since = Date.now() - Number(option('--days', 30)) * 86_400_000;
const review = option('--review');
const kept = option('--sample');
// What scripts/place-import.mjs would protect, as a JSON list of {path, level}: judged as it would be in service.
const imported = option('--imported');
const MOST_BYTES = 120 * 1024 * 1024;
let state = Number(option('--seed', 1)) || 1;
const random = () => { state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0; return state / 2 ** 32; };

function files(root, test, out = []) {
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files(path, test, out);
    else if (test(entry.name)) { try { const seen = statSync(path); if (seen.mtimeMs >= since && seen.size <= MOST_BYTES) out.push(path); } catch { /* gone */ } }
  }
  return out;
}
const TOOLS = new Set(['Bash', 'PowerShell', 'Monitor', 'Write', 'Edit', 'NotebookEdit', 'Agent', 'Task', 'exec_command', 'shell_command', 'shell', 'apply_patch', 'spawn_agent']);
function* calls(path, client) {
  let cwd;
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    if (line.length < 20 || line.length > 2_000_000) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (client === 'claude') {
      cwd = record.cwd ?? cwd;
      for (const part of Array.isArray(record.message?.content) ? record.message.content : []) if (part?.type === 'tool_use' && TOOLS.has(part.name)) yield { client, tool: part.name, input: part.input, cwd };
    } else {
      const item = record.payload ?? {};
      cwd = item.cwd ?? cwd;
      if (item.type === 'function_call' && TOOLS.has(item.name)) {
        let input;
        try { input = JSON.parse(item.arguments); } catch { continue; }
        if (Array.isArray(input.command)) input = { ...input, command: input.command.at(-1) };
        yield { client, tool: item.name === 'spawn_agent' ? item.name : 'Bash', input: item.name === 'spawn_agent' ? input : { command: input.cmd ?? input.command, cwd: input.workdir }, cwd };
      } else if (item.type === 'custom_tool_call' && item.name === 'apply_patch') yield { client, tool: 'apply_patch', input: { command: item.input }, cwd };
    }
  }
}

const home = homedir();
const policy = compiled(policyOf(imported === undefined ? null : { imported: JSON.parse(readFileSync(imported, 'utf8')) }), { home, temp: tmpdir(), sessionTemp: [join(tmpdir(), 'claude')] });
const seen = new Map();
const look = (key, ask) => { const name = `${ask.name}${key}`; if (!seen.has(name)) { try { seen.set(name, ask(key.length === 2 ? `${key}/` : key)); } catch { seen.set(name, false); } } return seen.get(name); };
const disk = { exists: (key) => look(key, existsSync), isDir: (key) => look(key, function dir(path) { return statSync(path).isDirectory(); }), holds: diskOf().holds };
const env = { TEMP: tmpdir(), TMP: tmpdir(), LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA, USERPROFILE: home };

/** The calls to look at, in an order of their own: a bounded share from each conversation, so that one long one does not fill the sample. */
function picked() {
  if (kept !== undefined && existsSync(kept)) return readFileSync(kept, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const sources = [
    ...files(join(home, '.claude', 'projects'), (name) => name.endsWith('.jsonl')).map((path) => ['claude', path]),
    ...files(join(home, '.codex', 'sessions'), (name) => /^rollout-.*\.jsonl$/.test(name)).map((path) => ['codex', path]),
  ];
  for (let at = sources.length - 1; at > 0; at -= 1) { const other = Math.floor(random() * (at + 1)); [sources[at], sources[other]] = [sources[other], sources[at]]; }
  const share = Math.max(10, Math.ceil(wanted / Math.max(1, sources.length)) * 3);
  const out = [];
  for (const [client, path] of sources) {
    if (out.length >= wanted) break;
    const all = [...calls(path, client)];
    out.push(...(all.length <= share ? all : Array.from({ length: share }, () => all[Math.floor(random() * all.length)])));
  }
  if (kept !== undefined) writeFileSync(kept, out.map((call) => JSON.stringify(call)).join('\n'));
  return out;
}
const counts = { calls: 0, shells: 0, files: 0, spawns: 0, failed: 0, by_client: {}, sure: {}, unsure: {}, calls_with_a_sure_finding: 0 };
if (review !== undefined) writeFileSync(review, '');
const sample = picked();
const began = process.hrtime.bigint();
for (const [index, call] of sample.entries()) {
    counts.calls += 1;
    counts.by_client[call.client] = (counts.by_client[call.client] ?? 0) + 1;
    if (/^(Bash|PowerShell|Monitor)$/.test(call.tool)) counts.shells += 1; else if (/agent|task/i.test(call.tool)) counts.spawns += 1; else counts.files += 1;
    let findings;
    try {
      const effects = effectsOf(call, { home, temp: tmpdir(), env, disk });
      findings = judge(effects, { policy, places: [], caller: {}, cwd: call.cwd === undefined ? undefined : localKey(call.cwd, { home }).key, disk, now: Date.now() });
    } catch (error) {
      counts.failed += 1;
      if (review !== undefined) appendFileSync(review, `FAILED\t${error.stack.split('\n').slice(0, 3).join(' ')}\n`);
      continue;
    }
    if (findings.some((finding) => finding.sure)) counts.calls_with_a_sure_finding += 1;
    for (const finding of findings) {
      const into = finding.sure ? counts.sure : counts.unsure;
      into[finding.rule] = (into[finding.rule] ?? 0) + 1;
      if (review !== undefined) appendFileSync(review, `${index}\t${finding.sure ? 'SURE' : 'maybe'}\t${finding.rule}\t${call.client}\t${call.tool}\t${finding.key ?? ''}\t${finding.reason.slice(0, 260)}\n`);
    }
}
counts.ms_per_call = Number((Number(process.hrtime.bigint() - began) / 1e6 / Math.max(1, counts.calls)).toFixed(2));
console.log(JSON.stringify(counts, null, 2));
