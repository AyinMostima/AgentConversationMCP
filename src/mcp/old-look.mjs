#!/usr/bin/env node
// Old conversations of the AI programs on this computer, and caches that are made again: which
// there are, whose they are, when they were last used; and their removal, one by one, once the
// operator gave the order (old.mjs).
//
//   node old-look.mjs --look --config FILE --out FILE     makes the list
//   node old-look.mjs --clear --order FILE --out FILE     carries an order out, a line of result for each
//
// A program of its own: a hundred thousand small files read or removed inside the service would
// hold up every session. What a conversation says is not read: only the marks its program leaves
// on it, by which the tasks that were started by another program are told from the operator's own:
//
//   Claude       projects/<project>/<session>/subagents/agent-*        a sub-agent's
//                projects/<project>/<session>.jsonl                    "entrypoint" sdk-...: a task; else one's own
//   Codex        sessions/**/rollout-*.jsonl[.zst], archived_sessions  "source" exec or a sub-agent: a task
//   Antigravity  conversations/<id>.db, brain/<id>/.system_generated   from the command line, or below another: a task
//   Grok         sessions/<folder>/<session>/                          "session_kind" headless: a task
//
// What cannot be told is counted and never offered. What stays in any case: memory, skills,
// settings, sign-ins, and the pictures and documents a conversation of Antigravity made.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, chmodSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { within } from './place-paths.mjs';
import { GROUPS } from './place-policy.mjs';

const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const IS_ID = new RegExp(`^${ID}$`, 'i');
const AGY = ['antigravity', 'antigravity-cli', 'antigravity-ide'];
const EDITORS = ['.vscode', '.cursor', '.antigravity', '.antigravity-ide'];
/** Put on a name before it is deleted: Windows refuses that while a file is open. */
export const ASIDE = '.acm-clean-';
const slashed = (path) => path.replaceAll('\\', '/');
const low = (path) => slashed(path).toLowerCase();

const list = (dir) => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const json = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
const time = (text) => { const at = typeof text === 'number' ? text : Date.parse(String(text ?? '').replace(/^(\d{4}-\d\d-\d\d) /, '$1T').replace(/(\.\d{3})\d+/, '$1')); return Number.isFinite(at) ? at : 0; };
const title = (text) => (typeof text === 'string' && text.trim() !== '' ? text.replace(/\s+/g, ' ').trim().slice(0, 60) : undefined);

/** What Claude itself keeps beside the record of a conversation. Pictures and documents that came in with a tool stay. */
const BESIDE = [/^custom-title\.json$/, /^precompact\.json$/, /^tool-results\/[^/]+\.(txt|json)$/];

/** What a path holds: {bytes, files, last}. A link counts as itself and is not entered. */
export function measured(paths, skip = () => false, each = () => undefined) {
  const sum = { bytes: 0, files: 0, last: 0 };
  const walk = (path, below) => {
    let seen;
    try { seen = lstatSync(path); } catch { return; }
    if (seen.isDirectory()) { for (const entry of readdirSync(path)) walk(join(path, entry), `${below}/${entry}`); return; }
    each(below, seen);
    if (!skip(path)) sum.bytes += seen.size;
    sum.files += 1;
    if (seen.mtimeMs > sum.last) sum.last = seen.mtimeMs;
  };
  paths.forEach((path, at) => walk(path, String(at)));
  return { ...sum, last: Math.round(sum.last) };
}
/** Whether something lies there: only "no such file" is a no, and one that cannot be looked at just now is there. */
export const lies = (path) => { try { lstatSync(path); return true; } catch (error) { return error.code !== 'ENOENT' && error.code !== 'ENOTDIR'; } };
const ten = (text) => createHash('sha1').update(text).digest('hex').slice(0, 10);
const signOf = (below, seen) => ten(`${low(below)}\n${seen.size}\n${seen.mtimeMs}\n${seen.ino}`);
/** All of them in sixteen signs, for the list: which files it was, and not only how many and how large. */
const signed = (had) => createHash('sha1').update(had).digest('hex').slice(0, 16);
/** The same, with ten signs for each file (`had`): its place, size, time and number on the disk. Another file under the name of one that went is not the same. */
export function marked(paths) {
  const had = [];
  const sum = measured(paths, undefined, (below, seen) => had.push(signOf(below, seen)));
  return { ...sum, had: had.sort().join('') };
}
const tens = (had) => new Set((had ?? '').match(/.{10}/g) ?? [])
/** The beginning of a record: enough for the marks in it. */
function head(file, bytes) {
  let handle;
  try {
    handle = openSync(file, 'r');
    const box = Buffer.alloc(bytes);
    const got = box.subarray(0, readSync(handle, box, 0, bytes, 0));
    if (!file.endsWith('.zst')) return got.toString('utf8');
    // A stream cut in the middle still gives what came before.
    return zstdDecompressSync(got, { finishFlush: 0, maxOutputLength: 64 * 1024 * 1024 }).toString('utf8');
  } catch { return ''; } finally { if (handle !== undefined) closeSync(handle); }
}
async function rows(file, query) {
  if (!existsSync(file)) return [];
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare(query).all();
  } catch { return undefined; } finally { try { db?.close(); } catch { /* was not open */ } }
}

// ----------------------------------------------------------------- the programs, one by one
function claude({ home }, add, unclear) {
  const root = join(home, '.claude', 'projects');
  for (const project of list(root)) {
    if (!project.isDirectory()) continue;
    const dir = join(root, project.name);
    for (const entry of list(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && IS_ID.test(entry.name)) {
        // A sub-agent's record and the small files that go with it have one name.
        const agents = new Map();
        const walk = (at, depth) => { for (const each of list(at)) { const here = join(at, each.name); if (each.isDirectory() && depth > 0) walk(here, depth - 1); else if (each.isFile() && /^agent-[^/]+\.(jsonl|json)$/.test(each.name)) { const stem = join(at, each.name.replace(/\.(jsonl|meta\.json|prefix\.json|json)$/, '')); agents.set(stem, [...(agents.get(stem) ?? []), here]); } } };
        walk(join(path, 'subagents'), 3);
        // Left of a conversation whose record is gone: counted, and nobody's to remove from here.
        const rest = existsSync(`${path}.jsonl`) ? [] : list(path).filter((each) => !['subagents', 'custom-title.json'].includes(each.name)).map((each) => join(path, each.name));
        if (rest.length > 0) unclear('claude-talks', rest);
        for (const [stem, paths] of agents) if (paths.some((each) => each.endsWith('.jsonl'))) add('claude-tasks', { id: basename(stem), path: `${stem}.jsonl`, paths, of: entry.name, cwd: project.name });
        continue;
      }
      const id = entry.name.replace(/\.jsonl$/, '');
      if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !IS_ID.test(id)) continue;
      const text = head(path, 128 * 1024);
      const from = /"entrypoint":"([^"]*)"/.exec(text)?.[1];
      const beside = join(dir, id);
      const near = [...list(beside), ...list(join(beside, 'tool-results')).map((each) => ({ name: `tool-results/${each.name}`, isFile: () => each.isFile() }))].filter((each) => each.isFile() && BESIDE.some((one) => one.test(each.name)));
      const paths = [path, ...near.map((each) => join(beside, each.name))];
      const named = json(join(beside, 'custom-title.json'));
      // Without a mark it is one's own: those go by name only.
      add(from?.startsWith('sdk-') ? 'claude-tasks' : 'claude-talks', { id, path, paths, ...(existsSync(beside) ? { watch: [beside] } : {}), cwd: /"cwd":"((?:[^"\\]|\\.)*)"/.exec(text)?.[1]?.replaceAll('\\\\', '\\') ?? project.name, title: title(named?.customTitle ?? named?.title) }, (each) => low(each).includes(`/${id}/subagents/`));
    }
  }
}

/** Every folder Codex keeps its records in on this computer: its own and those of Cockpit's instances. */
export function codexHomes(home) {
  const found = [join(home, '.codex'), ...list(join(home, '.cockpit_tools', 'instances', 'codex')).filter((entry) => entry.isDirectory()).map((entry) => join(home, '.cockpit_tools', 'instances', 'codex', entry.name))];
  const seen = new Set();
  return found.filter((each) => { let real; try { real = low(realpathSync.native(join(each, 'sessions'))); } catch { return false; } if (seen.has(real)) return false; seen.add(real); return true; });
}
async function codex({ home }, add, unclear) {
  for (const base of codexHomes(home)) {
    const index = new Map();
    for (const name of list(base).map((entry) => entry.name).filter((each) => /^state_\d+\.sqlite$/.test(each))) {
      for (const row of (await rows(join(base, name), 'select * from threads')) ?? []) index.set(row.id, row);
    }
    const files = [];
    const walk = (dir, depth) => { for (const entry of list(dir)) { if (entry.isDirectory() && depth > 0) walk(join(dir, entry.name), depth - 1); else if (entry.isFile() && /^rollout-.*\.jsonl(\.zst)?$/.test(entry.name)) files.push(join(dir, entry.name)); } };
    walk(join(base, 'sessions'), 3);
    walk(join(base, 'archived_sessions'), 0);
    for (const path of files) {
      const id = new RegExp(`(${ID})\\.jsonl(\\.zst)?$`, 'i').exec(path)?.[1];
      const row = index.get(id);
      let source = row?.source;
      let of;
      if (id !== undefined && (source === undefined || source === 'unknown')) {
        const text = head(path, 64 * 1024).split('\n')[0];
        of = /"parent_thread_id":\s*"([^"]+)"/.exec(text)?.[1];
        source = /"source":\s*\{\s*"subagent"/.test(text) ? '{"subagent"' : /"source":\s*"([^"]*)"/.exec(text)?.[1];
      }
      const group = source === 'exec' || source?.startsWith('{"subagent"') ? 'codex-tasks' : ['vscode', 'cli', 'appServer', 'app_server'].includes(source) ? 'codex-talks' : undefined;
      if (group === undefined) { unclear('codex-talks', [path]); continue; }
      add(group, { id, path, paths: [path], of: of ?? /"parent_thread_id":\s*"([^"]+)"/.exec(row?.source ?? '')?.[1], cwd: row?.cwd?.replace(/^\\\\\?\\/, ''), ...(group === 'codex-talks' ? { title: title(row?.name || row?.title) } : {}), used: Number(row?.updated_at_ms ?? 0) || Number(row?.updated_at ?? 0) * 1000, ...(row === undefined ? {} : { known: true }), ...(row?.is_pinned === 1 ? { pin: true } : {}) });
    }
  }
}

/** What was typed into Antigravity's command line by hand: the conversations it names, and when. */
function typed(home) {
  const found = { known: true, ids: new Set(), times: [] };
  let text = '';
  try { text = readFileSync(join(home, '.gemini', 'antigravity-cli', 'history.jsonl'), 'utf8'); } catch { found.known = false; }
  for (const line of text.split('\n')) { try { const each = JSON.parse(line); if (each.conversationId) found.ids.add(each.conversationId); if (time(each.timestamp) > 0) found.times.push(time(each.timestamp)); } catch { /* half a line */ } }
  // A list that holds nothing that can be read says no more than none.
  found.known &&= found.ids.size + found.times.length > 0;
  return found;
}
/**
 * Work that was handed to Antigravity, or the operator's own conversation, or undefined when it does
 * not say. Work is what another conversation began, and in the command line what was asked once, in
 * the call that began it, and never written to again by hand.
 */
export function agyGroup(part, id, row, byHand) {
  if (row === undefined) return part === 'antigravity-ide' ? 'agy-talks' : undefined;
  if (Number(row.nesting_depth) > 0 || Number(row.non_top_level) > 0 || [row.parent_conversation_id, row.spawner_conversation_id].some((each) => typeof each === 'string' && each !== '')) return 'agy-tasks';
  if (part !== 'antigravity-cli') return 'agy-talks';
  const at = time(row.last_user_input_time);
  const once = Number(row.last_user_input_step_index ?? 0) === -1;
  // Without that list nobody knows which were typed by hand: then all of them count as the operator's own.
  return once && byHand.known && !byHand.ids.has(id) && !byHand.times.some((each) => Math.abs(each - at) < 10 * 60_000) ? 'agy-tasks' : 'agy-talks';
}

async function agy({ home }, add, unclear) {
  const index = new Map();
  const byHand = typed(home);
  for (const part of AGY) {
    const found = await rows(join(home, '.gemini', part, 'conversation_summaries.db'), 'select * from conversation_summaries');
    for (const row of found ?? []) if (row.app_data_dir === part || !index.has(`${part} ${row.conversation_id}`)) index.set(`${row.app_data_dir || part} ${row.conversation_id}`, row);
  }
  for (const part of AGY) {
    const base = join(home, '.gemini', part);
    const parts = new Map();
    const put = (id, path) => { if (IS_ID.test(id)) parts.set(id, [...(parts.get(id) ?? []), path]); };
    for (const folder of ['conversations', 'implicit']) for (const entry of list(join(base, folder))) if (entry.isFile() && /^.{36}\.(db|db-wal|db-shm|pb)$/.test(entry.name)) put(entry.name.slice(0, 36), join(base, folder, entry.name));
    // Of its folder only what the program wrote down for itself: what it made for the operator stays.
    for (const entry of list(join(base, 'brain'))) if (entry.isDirectory() && existsSync(join(base, 'brain', entry.name, '.system_generated'))) put(entry.name, join(base, 'brain', entry.name, '.system_generated'));
    for (const [id, paths] of parts) {
      const row = index.get(`${part} ${id}`);
      // The database first: while it is open nothing else of it goes.
      paths.sort((left, right) => (/\.db$/.test(right) ? 1 : 0) - (/\.db$/.test(left) ? 1 : 0));
      const group = agyGroup(part, id, row, byHand);
      if (group === undefined) { unclear('agy-talks', paths); continue; }
      add(group, { id, path: paths[0], paths, ...(group === 'agy-talks' ? { title: title(row?.title || row?.preview) } : {}), of: row?.parent_conversation_id || row?.spawner_conversation_id || undefined, used: time(row?.last_modified_time), ...(row === undefined ? {} : { known: true }), ...(Number(row?.pinned) === 1 ? { pin: true } : {}) });
    }
  }
}

function grok({ home }, add, unclear) {
  const root = join(home, '.grok', 'sessions');
  for (const folder of list(root)) {
    if (!folder.isDirectory()) continue;
    for (const entry of list(join(root, folder.name))) {
      if (!entry.isDirectory() || !IS_ID.test(entry.name)) continue;
      const path = join(root, folder.name, entry.name);
      const about = json(join(path, 'summary.json'));
      if (about === undefined) { unclear('grok-talks', [path]); continue; }
      const task = about.session_kind === 'headless' || (about.parent_session_id !== undefined && about.parent_session_id !== null);
      add(task ? 'grok-tasks' : 'grok-talks', { id: entry.name, path, paths: [path], cwd: about.info?.cwd, ...(typeof about.parent_session_id === 'string' ? { of: about.parent_session_id } : {}), ...(task ? {} : { title: title(about.session_summary) }), used: time(about.updated_at) });
    }
  }
}

/** Caches that their programs fill again by themselves: [what, path below the user's folder]. */
export function cachePlaces(home) {
  const near = join(home, 'AppData', 'Local');
  return [
    ['NVIDIA', join(near, 'NVIDIA', 'DXCache')], ['NVIDIA', join(near, 'NVIDIA', 'GLCache')], ['DirectX', join(near, 'D3DSCache')], ['npm', join(near, 'npm-cache', '_cacache')], ['pip', join(near, 'pip', 'cache')],
    ['JianyingPro', join(near, 'JianyingPro', 'User Data', 'Cache')],
    ...list(join(near, 'JetBrains')).filter((entry) => entry.isDirectory()).flatMap((entry) => ['index', 'caches', 'log', 'python_stubs'].map((name) => [entry.name, join(near, 'JetBrains', entry.name, name)])),
  ].filter(([, path]) => existsSync(path));
}
// As it is written, or put aside by its program: by a number, a date, packed. Not what merely has such a word in its name.
const LOG = /\.(log|jsonl|txt)(\.(\d{1,3}|\d{4}-?\d\d-?\d\d([T_.-]?\d\d[-.]?\d\d([-.]?\d\d)?)?|old))?(\.(gz|zip))?$/i;
/** Where the programs write down what they did: [whose, folder, which files in it, by their path below it]. What else lies there is no log. */
export function logPlaces(home) {
  const near = join(home, 'AppData', 'Local');
  const far = join(home, 'AppData', 'Roaming');
  return [
    ['Claude', join(near, 'claude-cli-nodejs', 'Cache'), /(^|\/)mcp-logs-[^/]+\/[^/]+\.(jsonl|txt)$/i], ['Claude', join(home, '.claude', 'telemetry'), /^[^/]+\.json$/i], ['Claude', join(home, '.claude', 'debug'), /^[^/]+\.(txt|log)$/i],
    ['Claude', join(far, 'Claude', 'logs'), LOG], ['Codex', join(home, '.codex', 'log'), LOG], ['Grok', join(home, '.grok', 'logs'), LOG],
    ['Antigravity', join(home, '.gemini', 'antigravity-cli', 'log'), LOG], ['Antigravity', join(far, 'Antigravity', 'logs'), LOG],
    ['Cockpit Tools', join(home, '.cockpit_tools', 'logs'), LOG], ['Cockpit Tools', join(home, '.antigravity_tools', 'logs'), LOG],
    ['npm', join(near, 'npm-cache', '_logs'), LOG], ['Windows', join(near, 'CrashDumps'), /^[^/]+\.dmp$/i],
  ].filter(([, path]) => existsSync(path));
}
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
/** One file as it was listed: ten signs, of thousands of them. Another name, size or time is another file, and so is one put in its place with the same of all three: the disk has another number for it, and another time of change. */
const printOf = (dir, [path, bytes, last, mark]) => ten(`${low(path).slice(low(dir).length)}\n${bytes}\n${last}\n${mark}`);
const markOf = (seen) => `${seen.ino} ${seen.ctimeMs}`;
/** The logs in one of these folders, day by day: {day: [[path, bytes, last, mark]]}. No link is followed. */
function logsIn(dir, which) {
  const days = new Map();
  const walk = (at, below) => {
    for (const entry of list(at)) {
      const name = below === '' ? entry.name : `${below}/${entry.name}`;
      if (entry.isDirectory()) { walk(join(at, entry.name), name); continue; }
      if (!entry.isFile() || !which.test(name)) continue;
      let seen;
      try { seen = lstatSync(join(at, entry.name)); } catch { continue; }
      const day = dayOf(seen.mtimeMs);
      if (!days.has(day)) days.set(day, []);
      days.get(day).push([join(at, entry.name), seen.size, Math.round(seen.mtimeMs), markOf(seen)]);
    }
  };
  walk(dir, '');
  return days;
}
/** Versions of an editor's extensions its own list does not have any more. */
function extensions(home) {
  return EDITORS.flatMap((editor) => {
    const dir = join(home, editor, 'extensions');
    const listed = json(join(dir, 'extensions.json'));
    // Without a list that can be read nothing is known of any of them.
    if (!Array.isArray(listed) || listed.length === 0) return [];
    const used = new Set(listed.flatMap((each) => [each?.relativeLocation, each?.location?.path, each?.location?.fsPath]).filter((each) => typeof each === 'string').map((each) => basename(slashed(each)).toLowerCase()));
    if (used.size === 0) return [];
    return list(dir).filter((entry) => entry.isDirectory() && !used.has(entry.name.toLowerCase()) && (/^[\w-]+\.[\w.-]+-\d+\.\d+/.test(entry.name) || new RegExp(`^\\.${ID}$`, 'i').test(entry.name))).map((entry) => [editor.slice(1), join(dir, entry.name)]);
  });
}

/** Conversations that are open now, as their programs say: a set of ids. */
export function openNow(home) {
  const open = new Set();
  const found = json(join(home, '.grok', 'active_sessions.json'));
  for (const each of Array.isArray(found) ? found : []) if (each?.session_id) open.add(each.session_id);
  for (const entry of list(join(home, '.claude', 'sessions'))) { const id = entry.name.endsWith('.json') ? json(join(home, '.claude', 'sessions', entry.name))?.sessionId : undefined; if (id) open.add(id); }
  return open;
}

/**
 * Asks the programs of one conversation, right before it goes: a word why it stays, or undefined.
 * Their lists are read again for each: pinned since, used since, open now, or not to be read any
 * more though they had it when the list was made (`known`). Work of a conversation that was used
 * within a day stays with it: Codex and Antigravity do not say what they have open.
 * `keptFile`: what the operator marked to stay, read again when it changed.
 */
export async function asker(home, { keptFile } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  const opened = new Map();
  const found = (file, table, key, id) => {
    if (id === undefined || !existsSync(file)) return undefined;
    try {
      if (!opened.has(file)) { const db = new DatabaseSync(file, { readOnly: true }); opened.set(file, { db, one: db.prepare(`select * from ${table} where ${key} = ?`) }); }
      return opened.get(file).one.get(id);
    } catch (error) { return { fault: error.message }; }
  };
  const codexRows = (path, id) => { const base = path.replace(/[\\/](sessions|archived_sessions)[\\/].*$/, ''); return list(base).filter((each) => /^state_\d+\.sqlite$/.test(each.name)).map((each) => found(join(base, each.name), 'threads', 'id', id)); };
  const agyRows = (id) => AGY.map((part) => found(join(home, '.gemini', part, 'conversation_summaries.db'), 'conversation_summaries', 'conversation_id', id));
  let kept = new Set();
  let read = -1;
  return {
    why(item, before) {
      if (keptFile !== undefined && existsSync(keptFile)) {
        const at = statSync(keptFile).mtimeMs;
        if (at !== read) { const marks = json(keptFile); if (!Array.isArray(marks)) return 'what is to be kept cannot be read'; kept = new Set(marks); read = at; }
        if (kept.has(item.path)) return 'to be kept';
      }
      const open = openNow(home);
      if (open.has(item.id) || open.has(item.of)) return 'open now';
      const { client, kind } = GROUPS[item.g] ?? {};
      if (kind === 'caches' || !['codex', 'antigravity'].includes(client)) return undefined;
      const rowsOf = (id) => (client === 'codex' ? codexRows(item.path, id) : agyRows(id)).filter((each) => each !== undefined);
      const own = rowsOf(item.id);
      const above = rowsOf(item.of);
      if ([...own, ...above].some((each) => each.fault !== undefined)) return 'its program’s own list cannot be read now';
      if ([...own, ...above].some((each) => Number(each.is_pinned ?? each.pinned) === 1)) return 'pinned';
      if (item.known === true && own.length === 0) return 'its program’s own list cannot be read now';
      const last = (each) => Math.max(Number(each.updated_at_ms ?? 0), Number(each.updated_at ?? 0) * 1000, time(each.last_modified_time));
      if (own.some((each) => last(each) > before)) return 'used again';
      if (above.some((each) => last(each) > Date.now() - 86_400_000)) return 'its conversation is in use';
      return undefined;
    },
    close() { for (const { db } of opened.values()) { try { db.close(); } catch { /* was closed */ } } },
  };
}

/** The whole list: {at, items: [{g, id, path, paths, watch?, bytes, files, last, cwd?, title?, pin?, of?}], unclear: {group: {items, bytes}}}. */
export async function look({ home, at = Date.now() }) {
  const items = [];
  const unsure = {};
  const open = openNow(home);
  const unclear = (group, paths) => { const sum = measured(paths); const one = (unsure[group] ??= { items: 0, bytes: 0 }); one.items += 1; one.bytes += sum.bytes; };
  const add = (g, { used = 0, ...item }, skip) => {
    let whole = 0;
    // What a program only keeps to be faster goes as it is found: nothing is compared there.
    const had = GROUPS[g]?.kind === 'caches' ? undefined : [];
    const sum = measured(item.paths, skip, (below, seen) => { whole += seen.size; had?.push(signOf(below, seen)); });
    if (sum.files === 0) return;
    for (const name of ['cwd', 'title', 'of']) if (item[name] === undefined) delete item[name];
    items.push({ g, ...item, bytes: sum.bytes, ...(whole === sum.bytes ? {} : { whole }), files: sum.files, seen: sum.last, ...(had === undefined ? {} : { sig: signed(had.sort().join('')) }), last: Math.max(sum.last, used, item.watch === undefined ? 0 : measured(item.watch).last), ...(open.has(item.id) || open.has(item.of) ? { open: true } : {}) });
  };
  claude({ home }, add, unclear);
  await codex({ home }, add, unclear);
  await agy({ home }, add, unclear);
  grok({ home }, add, unclear);
  for (const [what, path] of cachePlaces(home)) add('caches', { id: path, path, paths: [path], title: what });
  for (const [what, path] of extensions(home)) add('extensions', { id: path, path, paths: [path], title: what });
  // A program writes thousands of small ones: those of one day are one item.
  for (const [what, dir, which] of logPlaces(home)) {
    for (const [day, files] of logsIn(dir, which)) {
      const last = files.reduce((top, each) => Math.max(top, each[2]), 0);
      items.push({ g: 'logs', id: `${what} ${day}`, path: join(dir, `(${day})`), paths: [dir], day, title: what, bytes: files.reduce((sum, each) => sum + each[1], 0), files: files.length, seen: last, last, had: files.map((each) => printOf(dir, each)).join('') });
    }
  }
  return { at: new Date(at).toISOString(), took_ms: Date.now() - at, items, unclear: unsure };
}

// ------------------------------------------------------------------------------- the removal
/** Whether a path is what its group holds, by its place and its name: a list that was tampered with removes nothing else. */
export function belongs(group, path, home) {
  const at = low(resolve(path));
  const base = low(resolve(home)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const test = (text) => new RegExp(`^${base}/${text}$`, 'i').test(at);
  const { client } = GROUPS[group] ?? {};
  if (client === 'claude') return test(`\\.claude/projects/[^/]+/${ID}(\\.jsonl|/custom-title\\.json|/precompact\\.json|/tool-results/[^/]+\\.(txt|json))`) || (group === 'claude-tasks' && test(`\\.claude/projects/[^/]+/${ID}/subagents/(?:[^/]+/){0,3}agent-[^/]+\\.(jsonl|json)`));
  if (client === 'codex') return test(`(\\.codex|\\.cockpit_tools/instances/codex/[^/]+)/(sessions/\\d{4}/\\d\\d/\\d\\d|archived_sessions)/rollout-[^/]+\\.jsonl(\\.zst)?`);
  if (client === 'antigravity') return test(`\\.gemini/antigravity(-cli|-ide)?/((conversations|implicit)/${ID}\\.(db|db-wal|db-shm|pb)|brain/${ID}/\\.system_generated)`);
  if (client === 'grok-build') return test(`\\.grok/sessions/[^/]+/${ID}`);
  if (group === 'caches') return cachePlaces(home).some(([, each]) => low(each) === at);
  if (group === 'extensions') return extensions(home).some(([, each]) => low(each) === at);
  if (group === 'logs') return logPlaces(home).some(([, each]) => low(each) === at);
  return false;
}
const unlink = (path) => { try { unlinkSync(path); } catch (error) { if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error; chmodSync(path, 0o666); unlinkSync(path); } };
/** Deletes what is there; a link goes as a link. With `each`, what is open stays and the rest goes. */
function remove(path, each = false) {
  let gone = 0;
  const walk = (at) => {
    let seen;
    try { seen = lstatSync(at); } catch { return true; }
    if (!seen.isDirectory()) { try { if (seen.isSymbolicLink()) { try { unlinkSync(at); } catch { rmdirSync(at); } } else unlink(at); gone += seen.size; return true; } catch (error) { if (each) return false; throw error; } }
    let empty = true;
    for (const name of readdirSync(at)) if (!walk(join(at, name))) empty = false;
    if (empty) { try { rmdirSync(at); } catch (error) { if (!each) throw error; return false; } }
    return empty;
  };
  const whole = walk(path);
  return { gone, whole };
}
/** The folders of a conversation that are empty now go as well; with anything in them they stay. */
function emptied(paths) {
  for (const path of paths) for (let at = dirname(path); new RegExp(`/${ID}(/|$)`, 'i').test(slashed(at)); at = dirname(at)) { try { rmdirSync(at); } catch { break; } }
}
const walked = new Map();
/**
 * The logs of one day, one by one: only those that were listed, as they were then. One that is written
 * in now, or was since, stays; so does one that came into the folder later, with an old date or not.
 */
function clearLogs({ paths: [dir], day, had = '' }, home, before) {
  const which = logPlaces(home).find(([, each]) => low(each) === low(resolve(dir)))[2];
  if (!walked.has(dir)) walked.set(dir, logsIn(dir, which));
  const listed = tens(had);
  const files = (walked.get(dir).get(day) ?? []).filter((each) => listed.has(printOf(dir, each)));
  const top = low(realpathSync.native(dir));
  // Looked at for each of them: a folder in between may have become a link that leads elsewhere.
  const here = (at) => low(realpathSync.native(at)) === top + low(at).slice(low(dir).length);
  let bytes = 0;
  let gone = 0;
  let held = 0;
  for (const [path, size, last, mark] of files) {
    try {
      const seen = lstatSync(path);
      if (!seen.isFile() || seen.mtimeMs > before || seen.size !== size || Math.round(seen.mtimeMs) !== last || markOf(seen) !== mark || !here(dirname(path))) { held += 1; continue; }
      unlink(path);
      bytes += seen.size;
      gone += 1;
    } catch (error) { if (error.code !== 'ENOENT') held += 1; }
  }
  // The folders that are empty by it; the place itself stays.
  for (const path of new Set(files.map((each) => dirname(each[0])))) for (let at = path; within(low(at), low(dir)) && low(at) !== low(dir); at = dirname(at)) { try { if (!here(at)) break; rmdirSync(at); } catch { break; } }
  return { state: gone > 0 ? 'removed' : 'stays', ...(held > 0 ? { why: 'in use' } : gone === 0 ? { why: 'changed since it was listed, or gone already' } : {}), bytes };
}
/**
 * Takes one away, when it is still what was listed: {state: removed | stays, why?, bytes}.
 * `ask`(item, before): what its program says of it right now (asker), a word why it stays.
 * `item.stays`: why it is not to go any more, found since the order was given.
 * `prove`(sum): all of it lies aside and was looked at there, just before the first of it is deleted.
 * `proven`: what was said so before the order was broken off. Only that is finished without another look,
 * each file of it by its signs. `left: true` in the answer: some of it still lies aside, for whatever reason:
 * the order is kept for it. `over`: the order is too old to begin with anything: what was proven is finished,
 * the rest put back. `giveBack`: it cannot be looked at now; what was put aside and not proven goes back.
 */
export function clearOne(item, options) {
  let result;
  try { result = clearing(item, options); } catch (error) { result = { state: 'stays', why: `not removed: ${error.code ?? error.message}`, bytes: 0 }; }
  if (Array.isArray(item.paths) && item.paths.some((path) => lies(`${path}${ASIDE}${options.run}`))) result.left = true;
  return result;
}
function clearing(item, { home, before, run, ask = () => undefined, resume = false, over = false, giveBack = false, prove = () => undefined, proven }) {
  const stays = (why) => ({ state: 'stays', why, bytes: 0 });
  /** What lies aside goes. What cannot be deleted just now is left there, for the next start. */
  const finished = (paths) => {
    const done = paths.map((path) => remove(aside(path), true));
    const bytes = done.reduce((sum, each) => sum + each.gone, 0);
    if (!done.every((each) => each.whole)) return { state: 'stays', why: `a part of it could not be deleted yet; it lies beside it as *${ASIDE}${run}`, bytes, left: true };
    emptied(paths);
    return { state: 'removed', bytes };
  };
  const cache = GROUPS[item.g]?.kind === 'caches';
  if (!Array.isArray(item.paths) || item.paths.length === 0 || !item.paths.every((path) => belongs(item.g, path, home))) return stays('not where such a thing lies');
  const aside = (path) => `${path}${ASIDE}${run}`;
  /** What was put aside takes its name again, but never that of something new: a rename would write over it. True when all of it did. */
  const putBack = (paths) => { let all = true; for (const path of paths) { if (lies(path)) { all = false; continue; } try { renameSync(aside(path), path); } catch { all = false; } } return all; };
  const beside = `the earlier part lies beside it as *${ASIDE}${run}`;
  const returned = (paths, why) => stays(putBack(paths) ? why : `${why}; not all of it could be put back: ${beside}`);
  // Nothing on the way is a link that leads elsewhere, and it is none itself.
  const linked = (path) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };
  const top = low(realpathSync.native(home));
  for (const path of item.paths) {
    const above = dirname(path);
    // Gone, with the folder it lay in: that is looked at below.
    if (!existsSync(above)) continue;
    if (low(realpathSync.native(above)) !== top + low(resolve(above)).slice(low(resolve(home)).length) || linked(path) || linked(aside(path))) return stays('a link leads elsewhere');
  }
  if (resume) {
    const left = item.paths.filter((path) => lies(aside(path)));
    // Its program wrote it anew under the same name meanwhile: what was put aside belongs to it, and only a person can tell how.
    if (left.some(lies)) return stays(`written anew while it was being removed; ${beside}`);
    // All of it was aside and had been looked at there: only the rest is done, unless it is to stay by now, or something came in.
    if (left.length > 0 && proven !== undefined && !item.paths.some((path) => existsSync(path))) {
      // Counted from the same part of it as then.
      const is = marked(item.paths.map(aside));
      const known = tens(proven.had);
      const why = [...tens(is.had)].some((each) => !known.has(each)) ? 'used again' : item.stays ?? ask(item, before);
      if (why !== undefined) return returned(left, is.files < proven.files ? `${why}; a part of it was gone already` : why);
      return finished(left);
    }
    // Broken off while it was put aside, one part after the other: all of it goes back, and it is looked at like any other.
    if (!putBack(left)) return stays(`it could not be put back: ${beside}`);
    if (giveBack) return stays('put back: whether it may go could not be asked when AGORA began again');
  }
  if (item.stays !== undefined) return stays(item.stays);
  if (over) return stays('the order is a day old');
  if (item.g === 'logs') {
    const why = ask(item, before);
    return why !== undefined ? stays(why) : /^\d{4}-\d\d-\d\d$/.test(item.day) ? clearLogs(item, home, before) : stays('not where such a thing lies');
  }
  const now = cache ? measured(item.paths) : marked(item.paths);
  if (now.files === 0) return stays('gone already');
  const why = ask(item, before);
  if (why !== undefined) return stays(why);
  if (item.watch !== undefined && measured(item.watch).last > before) return stays('used again');
  if (cache) { const done = item.paths.map((path) => remove(path, true)); return { state: done.some((each) => each.gone > 0) || done.every((each) => each.whole) ? 'removed' : 'stays', ...(done.every((each) => each.whole) ? {} : { why: 'in use' }), bytes: done.reduce((sum, each) => sum + each.gone, 0) }; }
  if (now.last > before) return stays('used again');
  if (now.files !== item.files || now.last !== item.seen || now.bytes !== (item.whole ?? item.bytes) || (item.sig !== undefined && signed(now.had) !== item.sig)) return stays('changed since it was listed');
  const moved = [];
  for (const path of item.paths) {
    if (!existsSync(path)) continue;
    try { renameSync(path, aside(path)); moved.push(path); } catch { return returned(moved, 'in use'); }
  }
  // Nobody has it open, and nobody finds it any more by its name. What came in meanwhile counts: then all of it goes back.
  const then = marked(item.paths.map(aside));
  if (then.had !== now.had) return returned(moved, 'used again');
  // Without a word of it on the disk nothing is deleted.
  try { prove(then); } catch (error) { return returned(moved, `what was looked at could not be written down: ${error.code ?? error.message}`); }
  return finished(moved);
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const option = (name) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
  const out = option('--out');
  if (process.argv.includes('--look')) {
    const made = await look(JSON.parse(readFileSync(option('--config'), 'utf8')));
    writeFileSync(`${out}.part`, JSON.stringify(made));
    renameSync(`${out}.part`, out);
  } else {
    const order = JSON.parse(readFileSync(option('--order'), 'utf8'));
    const done = new Set();
    const proven = new Map();
    const resume = existsSync(out);
    if (resume) for (const line of readFileSync(out, 'utf8').split('\n')) { try { const said = JSON.parse(line); if (said.proven !== undefined) proven.set(said.proven, said); else if (said.left !== true) done.add(said.path); } catch { /* half a line */ } }
    const into = openSync(out, 'a');
    if (resume) writeSync(into, '\n');
    const giveBack = process.argv.includes('--back');
    const now = giveBack ? { why: () => undefined, close() {} } : await asker(order.home, { keptFile: order.kept });
    for (const item of order.items) {
      // Working folders are in the register and go through its own checks, not through here.
      if (item.place !== undefined || done.has(item.path)) continue;
      if (giveBack && (proven.has(item.path) || !item.paths.some((path) => lies(`${path}${ASIDE}${order.run}`)))) continue;
      const result = clearOne(item, { home: order.home, before: order.before[item.g], run: order.run, ask: now.why, resume, over: order.over === true, giveBack, proven: proven.get(item.path), prove: (sum) => { writeSync(into, `${JSON.stringify({ proven: item.path, ...sum })}\n`); fsyncSync(into); } });
      writeSync(into, `${JSON.stringify({ path: item.path, ...result })}\n`);
    }
    now.close();
    closeSync(into);
  }
}
