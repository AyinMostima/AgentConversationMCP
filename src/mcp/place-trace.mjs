// One line for each tool call that writes, removes, moves or builds: the session, the folders, what
// was done in them and by which program; never the command. The hook leaves it in
// <data>/places/writes.jsonl before the tool runs, and the service adds the lines up
// (place-ledger.mjs). Loaded with every call: nothing heavy is imported here.
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { firstMissing, parentOf } from './place-paths.mjs';

/** While the service is away the lines wait, up to this many bytes. */
const WAITING_BYTES = 32 * 1024 * 1024;

/** What one call does, as a line; undefined when it writes nothing and builds nothing. */
export function lineOf({ now, client, caller, input = {}, tool, cwd, effects, runs = [], disk }) {
  const folders = new Map();
  const made = new Set();
  const via = new Set();
  const add = (key, at) => {
    const folder = key.replace(/\/[^/]*[*?].*$/, '');
    if (folder.length > 400) return;
    const row = folders.get(folder) ?? [0, 0, 0, 0];
    row[at] += 1;
    folders.set(folder, row);
  };
  for (const effect of effects) {
    const { kind, key } = effect;
    if (key === undefined || effect.unsure || effect.guess) continue;
    if (kind === 'write' || kind === 'upload') add(effect.inside || kind === 'upload' ? key : parentOf(key), 0);
    else if (kind === 'make') add(key, 1);
    else if (kind === 'delete') add(effect.tree ? key : parentOf(key), 2);
    else if (kind === 'move') add(parentOf(key), 3);
    else continue;
    if (effect.via !== undefined) via.add(String(effect.via).slice(0, 60));
    if (kind !== 'make' && kind !== 'write') continue;
    const missing = /^[a-z]:/.test(key) ? firstMissing(key, disk.exists) : undefined;
    if (missing !== undefined && (missing !== key || effect.dir)) made.add(missing);
  }
  for (const run of runs) if (run.cwd !== undefined) { const row = folders.get(run.cwd) ?? [0, 0, 0, 0]; row[4] = (row[4] ?? 0) + 1; folders.set(run.cwd, row); via.add(run.name); }
  if (folders.size === 0) return undefined;
  const agent = input.agent_id ?? input.agentId;
  return {
    at: new Date(now).toISOString(), c: client, ...(caller.session === undefined ? {} : { s: caller.session }), ...(caller.place === undefined ? {} : { p: caller.place }),
    ...(agent === undefined ? {} : { a: String(agent).slice(0, 40), g: String(input.agent_type ?? '').slice(0, 60) }), t: tool, ...(cwd === undefined ? {} : { d: cwd }),
    f: [...folders].slice(0, 16), ...(made.size > 0 ? { n: [...made].slice(0, 16) } : {}), v: [...via].slice(0, 8),
  };
}

/** Leaves the line for the service. A fault here is nobody's trouble. */
export function leave(dataDir, line) {
  if (line === undefined) return;
  try {
    const file = join(dataDir, 'places', 'writes.jsonl');
    try { if (statSync(file).size > WAITING_BYTES) return; } catch { mkdirSync(join(dataDir, 'places'), { recursive: true }); }
    appendFileSync(file, `${JSON.stringify(line)}\n`);
  } catch { /* not kept */ }
}
