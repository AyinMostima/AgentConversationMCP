#!/usr/bin/env node
// Takes over, once, what was written down before the register existed. Both lists are only read.
//
//   --keep FILE     a keep list (paper,item_type,local_path,b2_path,drive_path,hpc_path,...): what it
//                   names is protected, here and in the cloud
//   --ledger FILE   worktrees (path,name,branch,head,commits_ahead_of_main,status): each becomes a
//                   place "from before" of --owner, so nothing about it is refused, dated or removed
//   --owner NAME    the window the ledger's folders belong to;  --under PATH  only rows below it
//   --yes           writes; without it the result is only shown
//   --data-dir DIR --core-port N   another instance
//
// Running it again changes nothing that is there: a list renewed since brings only what is new.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_POLICY, policyOf } from '../src/mcp/place-policy.mjs';
import { cloudPathFault } from '../src/mcp/place-rules.mjs';
import { locationKey, within } from '../src/mcp/place-paths.mjs';

/** The window of that name in what the service says of itself: each application's hooks list its windows. */
export function windowNamed(state, name) {
  for (const hooks of state.client_hooks ?? []) for (const window of hooks.windows ?? []) if (window.name === name) return { session_id: hooks.session_id, window_id: window.window_id, name };
  return undefined;
}

/** Rows of a CSV as objects by its first line; quotes, commas and line ends inside quotes included. */
export function csv(text) {
  const rows = [[]];
  let cell = '';
  let quoted = false;
  const body = text.replace(/^\uFEFF/, '');
  for (let at = 0; at < body.length; at += 1) {
    const sign = body[at];
    if (quoted) { if (sign !== '"') cell += sign; else if (body[at + 1] === '"') { cell += '"'; at += 1; } else quoted = false; }
    else if (sign === '"') quoted = true;
    else if (sign === ',') { rows.at(-1).push(cell); cell = ''; }
    else if (sign === '\n') { rows.at(-1).push(cell.replace(/\r$/, '')); cell = ''; rows.push([]); }
    else cell += sign;
  }
  if (cell !== '') rows.at(-1).push(cell.replace(/\r$/, ''));
  const [head = [], ...rest] = rows.filter((row) => row.length > 0);
  return rest.map((row) => Object.fromEntries(head.map((name, index) => [name.trim(), row[index] ?? ''])));
}

// Finished things change only as a declared new version; what they were made from may be edited, not removed.
// Written on every day still: kept from removal, not from editing.
const UNDER_WAY = /\bin progress\b|\bnot (yet )?submitted\b|\bcurrent version\b/i;
const FINAL = ['final_package', 'final_workdir', 'final_result', 'source_data', 'zenodo'];
/** What a keep list protects: {add: [{path, level, note}], missing, unread}. The topmost of nested ones stands for all below it at the same level. */
export function protections(rows, { exists = existsSync, tops = DEFAULT_POLICY.cloud_tops, projects = DEFAULT_POLICY.projects, bucket } = {}) {
  const roots = projects.map((each) => locationKey(each.path).key);
  const b2Bucket = bucket ?? tops.find((each) => /^b2:[^/]+/.test(each))?.slice(3).split('/')[0] ?? '';
  const b2Prefix = b2Bucket ? `b2:${b2Bucket}/` : 'b2:';
  const bucketTrim = b2Bucket ? new RegExp(`^${b2Bucket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/`) : null;
  // A whole project or repository is worked in every day: it stays, and its tmp folders still go.
  const whole = (path, key) => roots.includes(key) || (/^[a-z]:/.test(key) && exists(join(path, '.git')));
  const found = new Map();
  const missing = [];
  const unread = [];
  const put = (path, row) => {
    const at = locationKey(path, { home: homedir() });
    if (at.key === undefined) { unread.push(path); return; }
    const level = whole(path, at.key) ? 'tree' : FINAL.includes(row.item_type) && !UNDER_WAY.test(row.notes ?? '') ? 'final' : 'keep';
    const held = found.get(at.key);
    if (held === undefined || (held.level === 'keep' && level === 'final')) found.set(at.key, { path, level, note: `${row.paper} ${row.item_type}`.slice(0, 120) });
  };
  for (const row of rows) {
    const local = row.local_path?.trim() ?? '';
    if (/^[A-Za-z]:[\\/]/.test(local)) { if (exists(local)) put(local, row); else missing.push(local); } else if (local !== '' && !/^(none|unknown)\b/i.test(local)) unread.push(local);
    for (const [name, prefix] of [['b2_path', b2Prefix], ['drive_path', 'drive:']]) for (const given of (row[name] ?? '').split(/\s*;\s+|\s+\+\s+/)) {
      // "path (folder id ...)": the note is not part of it.
      let at = given.replace(/\s+\((?:folder id.*|[^()]*\)?\s*)$/, '').trim().replace(/^(b2:|drive:)?/, '');
      if (name === 'b2_path' && bucketTrim !== null) at = at.replace(bucketTrim, '');
      at = at.replace(/\/+$/, '');
      if (at === '' || /^(none|unknown|identical)\b/i.test(at)) continue;
      // One folder, written as one: lists, notes and single names say nothing certain.
      if (!/^[\w .()+=@&,\-\u4e00-\u9fff]+(\/[\w .()+=@&,\-\u4e00-\u9fff]+)+$/.test(at) || at.split('/').length < 3 || cloudPathFault(`${prefix}${at}`, tops) !== undefined) { unread.push(`${name}: ${at.slice(0, 160)}`); continue; }
      put(`${prefix}${at}`, row);
    }
  }
  const keys = [...found.keys()].sort((left, right) => left.length - right.length);
  const top = [];
  for (const key of keys) {
    const level = found.get(key).level;
    if (!top.some((above) => within(key, above) && (found.get(above).level === level || (found.get(above).level === 'final' && level !== 'tree')))) top.push(key);
  }
  return { add: top.map((key) => found.get(key)), missing, unread };
}

/** The places a ledger of worktrees stands for, only below `under`. */
export function ledgerPlaces(rows, { under, owner }) {
  const root = locationKey(under).key;
  return rows.flatMap((row) => {
    const key = locationKey(row.path ?? '').key;
    if (key === undefined || key === root || !within(key, root)) return [];
    return [{ location: row.path.replaceAll('/', '\\'), location_key: key, kind: 'worktree', state: 'open', transition: true, project: under.split(/[\\/]/).filter(Boolean).at(-1), purpose: `${row.branch} (${row.status})`.slice(0, 300), owner, data: { ledger: { branch: row.branch, head: row.head, ahead: row.commits_ahead_of_main, status: row.status } } }];
  });
}

async function main(argv) {
  const option = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
  const dataDir = option('--data-dir', join(homedir(), '.acm'));
  const core = `http://127.0.0.1:${option('--core-port', '8766')}`;
  const write = argv.includes('--yes');
  const ask = async (method, path, body) => {
    const token = readFileSync(join(dataDir, 'admin-token.txt'), 'utf8').trim();
    const answer = await (await fetch(`${core}${path}`, { method, headers: { 'content-type': 'application/json', 'x-acm-admin-token': token }, body: body === undefined ? undefined : JSON.stringify(body) })).json();
    if (!answer.ok) throw Object.assign(new Error(`${answer.error.code}: ${answer.error.message}`), { code: answer.error.code });
    return answer.result;
  };
  const keep = option('--keep');
  const ledger = option('--ledger');
  if (keep === undefined && ledger === undefined) { console.error('[ERROR] name --keep FILE or --ledger FILE'); return 2; }
  if (keep !== undefined) {
    const storedPolicy = (await ask('POST', '/api/v1/places/policy', {}).catch(() => ({}))).policy ?? {};
    const livePolicy = policyOf(storedPolicy);
    const { add, missing, unread } = protections(csv(readFileSync(keep, 'utf8')), {
      tops: livePolicy.cloud_tops,
      projects: livePolicy.projects,
      bucket: option('--bucket', process.env.ACM_B2_BUCKET),
    });
    const level = (name) => add.filter((each) => each.level === name).length;
    console.log(`[OK] ${keep} (${statSync(keep).mtime.toISOString()}): ${add.length} paths to protect, ${level('final')} finished, ${level('keep')} kept, ${level('tree')} whole projects`);
    for (const [what, list] of [['not there', missing], ['not read', unread]]) if (list.length > 0) console.log(`     ${list.length} ${what}, for example: ${list.slice(0, 5).join(' | ')}`);
    if (write) {
      const stored = (await ask('POST', '/api/v1/places/policy', {})).policy ?? {};
      const known = new Set((stored.imported ?? []).map((each) => each.path.toLowerCase()));
      const fresh = add.filter((each) => !known.has(each.path.toLowerCase()));
      await ask('POST', '/api/v1/places/policy', { policy: { ...stored, imported: [...(stored.imported ?? []), ...fresh] } });
      console.log(`[OK] ${fresh.length} added to the protected paths`);
    } else for (const each of add.slice(0, 20)) console.log(`     ${each.level.padEnd(5)} ${each.path}`);
  }
  if (ledger !== undefined) {
    const name = option('--owner');
    const under = option('--under');
    if (name === undefined || under === undefined) { console.error('[ERROR] --ledger needs --owner and --under'); return 2; }
    const state = await ask('GET', '/api/v1/bootstrap');
    const window = windowNamed(state, name);
    if (window === undefined) { console.error(`[ERROR] no window is named ${name}`); return 1; }
    const list = ledgerPlaces(csv(readFileSync(ledger, 'utf8')), { under, owner: window });
    console.log(`[OK] ${ledger}: ${list.length} folders of ${name} below ${under}, ${list.filter((each) => existsSync(each.location)).length} of them there`);
    if (write) {
      let added = 0;
      for (const place of list.filter((each) => existsSync(each.location))) { try { await ask('POST', '/api/v1/places/add', place); added += 1; } catch (error) { if (error.code !== 'PLACE_TAKEN') throw error; } }
      console.log(`[OK] ${added} registered, "from before"`);
    }
  }
  if (!write) console.log('     Nothing was written: run it again with --yes.');
  return 0;
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(`[ERROR] ${error.message}`); process.exitCode = 1; });
