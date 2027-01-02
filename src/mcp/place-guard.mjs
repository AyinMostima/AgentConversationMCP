// The gate before a tool runs: hook.mjs hands over what the client is about to do, and gets back
// what to print. It asks nobody: the gateway leaves the rules and the register in
// <data>/places/rules.json, and while the service is not running the two rules that hurt most
// (a drive's root, what is protected) go on from that copy, or from the built-in ones when there
// is none. Whatever goes wrong in here lets the call through: a fault of AGORA stops nobody.
//
// What was refused, or would have been, is one line in <data>/logs/places.jsonl: the rule, the
// path and the program, never the command.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, opendirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstMissing, inDriveRoot, localKey, parentOf, shown, within } from './place-paths.mjs';
import { compiled, policyOf } from './place-policy.mjs';
import { answersFor, decide, effectsOf, judge, placesAt } from './place-rules.mjs';
import { leave, lineOf } from './place-trace.mjs';

/** The service writes the rules every minute; a copy older than this is that of a stopped one. */
export const STALE_MS = 200_000;
const LOG_BYTES = 2 * 1024 * 1024;

const native = (key) => (key.length === 2 ? `${key}/` : key);
/** The disk as the rules ask about it, each answer once. */
export function diskOf() {
  const kept = new Map();
  const once = (name, key, ask) => {
    const at = `${name}|${key}`;
    if (!kept.has(at)) { let found; try { found = ask(native(key)); } catch { found = undefined; } kept.set(at, found); }
    return kept.get(at);
  };
  const exists = (key) => once('exists', key, (path) => existsSync(path)) === true;
  return {
    exists,
    isDir: (key) => once('dir', key, (path) => statSync(path).isDirectory()) === true,
    // A folder below `key` whose name passes `test`, looked for a few levels deep and not for long.
    holds: (key, test) => {
      const until = Date.now() + 60;
      let left = 1500;
      for (let level = 0, folders = [key]; level < 4 && folders.length > 0; level += 1) {
        const below = [];
        for (const folder of folders) {
          let opened;
          try { opened = opendirSync(native(folder)); } catch { continue; }
          try {
            for (let entry = opened.readSync(); entry !== null; entry = opened.readSync()) {
              if ((left -= 1) < 0 || Date.now() > until) return undefined;
              if (!entry.isDirectory()) continue;
              const at = `${folder}/${entry.name.toLowerCase()}`;
              if (test(entry.name.toLowerCase(), at)) return at;
              if (!['node_modules', '.git', '__pycache__'].includes(entry.name)) below.push(at);
            }
          } finally { opened.closeSync(); }
        }
        folders = below;
      }
      return undefined;
    },
    // Where a key really lies: through junctions, links and short names. What is not there yet
    // is placed below the nearest folder that is.
    real: (key) => {
      if (!/^[a-z]:/.test(key) || /[*?]/.test(key.split('/').slice(0, -1).join('/'))) return key;
      let there = key;
      const rest = [];
      while (!exists(there) && /\//.test(there)) { rest.unshift(there.slice(there.lastIndexOf('/') + 1)); there = parentOf(there); if (/^[a-z]:$/.test(there)) break; }
      const real = once('real', there, (path) => realpathSync.native(path));
      const found = real === undefined ? undefined : localKey(real).key;
      return found === undefined ? key : [found, ...rest].join('/');
    },
  };
}

/** Which file or folder stands at a path, whatever it is called: undefined when none does. */
export function fileAt(path) {
  try { const { dev, ino } = statSync(path, { bigint: true }); return `${dev}:${ino}`; } catch { return undefined; }
}
/** Of what was let go by name what is still the same: something new under the old name was not meant. */
export const stillOpen = (opened = []) => opened.filter((each) => each.file === undefined || [undefined, each.file].includes(fileAt(each.key)));

/** The rules as the gateway left them: {at, policy, places, off}; with built-in ones when they cannot be read. */
export function rulesOf(dataDir, { home = homedir(), temp = tmpdir() } = {}) {
  try {
    const kept = JSON.parse(readFileSync(join(dataDir, 'places', 'rules.json'), 'utf8'));
    if (Array.isArray(kept.policy?.protected) && kept.policy.protected.length > 0 && Array.isArray(kept.places)) {
      if (kept.policy.opened?.length > 0) kept.policy.opened = stillOpen(kept.policy.opened);
      return kept;
    }
  } catch { /* none yet, or damaged */ }
  return { at: 0, policy: compiled(policyOf(null), { home, temp }), places: [], built_in: true };
}

/** What a client calls the tool, its words and the folder, out of a pre-tool hook's input. */
export function callOf(client, input) {
  if (client === 'antigravity') return { tool: input.toolCall?.name, input: input.toolCall?.args ?? {}, cwd: input.toolCall?.args?.Cwd ?? input.cwd ?? input.workspacePaths?.[0], id: input.toolCall?.id ?? String(input.stepIdx ?? '') };
  const words = input.tool_input ?? input.toolInput ?? {};
  let args = words;
  if (typeof words === 'string') { try { args = JSON.parse(words); } catch { args = { command: words }; } }
  return { tool: input.tool_name ?? input.toolName, input: args, cwd: input.cwd ?? input.workspaceRoot, id: input.tool_use_id ?? input.toolUseId ?? '' };
}

/** A client's own way to say: refused because ...; go on, but know this; go on. */
export function answer(client, { act, text = '', input, call }) {
  if (client === 'antigravity') {
    if (act === 'deny') return JSON.stringify({ decision: 'deny', reason: text });
    return input === undefined ? '{}' : JSON.stringify({ decision: 'allow', overwrite: input });
  }
  if (act === 'deny') {
    return JSON.stringify(client === 'grok-build' ? { decision: 'deny', reason: text } : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text } });
  }
  if (input !== undefined) return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...call.input, ...input } } });
  return text === '' ? '' : JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } });
}

const said = (findings, act) => findings.filter((finding) => finding.act === act).map((finding) => `${finding.reason}. ${finding.hint}`).join('\n');

/** The place a caller works in: the one it was given, the one its folder lies in, or its newest. */
export function placeFor(rules, caller, cwd) {
  const open = rules.places.filter((place) => place.state === 'open' && !place.transition);
  if (caller.place !== undefined) { const given = open.find((place) => place.id === caller.place); if (given !== undefined) return given; }
  const mine = open.filter((place) => answersFor(place, caller, rules.places) && !['final', 'task', 'env', 'backup'].includes(place.kind) && /^[a-z]:/.test(place.key));
  const here = cwd === undefined ? undefined : placesAt(cwd, mine)[0];
  // Folders handed on to workers lie in one of these: they are not the caller's own to work in.
  return here ?? mine.filter((place) => !mine.some((above) => above.id === place.parent)).sort((left, right) => String(right.touched ?? '').localeCompare(String(left.touched ?? '')))[0];
}

/** What a sub-agent is told of the folder it works in. `own`: a folder name of its own below the place. */
export const briefing = (place, folder) => `\n\n[AGORA] Folder for this task: ${place.path === undefined ? shown(folder) : `${place.path}${shown(folder).slice(shown(place.key).length)}`} (place ${place.id}). Put every new file, copy, cache and test output there, create it when you need it, and set TEMP/TMP/TMPDIR below it. Make no folder in a drive's root or a project's root. Final results go where the task says.`;

/** Ask the gateway to register a sub-agent's folder: it looks into this box on its rounds. */
function ask(dataDir, name, request) {
  const box = join(dataDir, 'places', 'inbox');
  mkdirSync(box, { recursive: true });
  const part = join(box, `${name}.part`);
  writeFileSync(part, JSON.stringify(request));
  renameSync(part, join(box, `${name}.json`));
}

/**
 * Looks at one tool call. `input` is the hook's own, parsed. Returns {out, note}: what to print and
 * a word for the log. Never throws.
 */
export function guard({ client, input, dataDir, env = process.env, now = Date.now(), home = homedir(), temp = tmpdir(), disk = diskOf() }) {
  const pass = (note = '') => ({ out: answer(client, { act: 'allow' }), note });
  try {
    const call = callOf(client, input);
    if (typeof call.tool !== 'string') return pass('no tool named');
    const rules = rulesOf(dataDir, { home, temp });
    const session = input.session_id ?? input.sessionId ?? input.conversationId ?? input.conversation_id;
    const caller = { session: typeof session === 'string' ? session : undefined, place: /^plc_\w+$/.test(env.AGORA_PLACE ?? '') ? env.AGORA_PLACE : undefined };
    const alive = now - Number(rules.at) < STALE_MS && !(rules.off ?? []).includes(caller.session);
    const runs = [];
    const effects = effectsOf({ client, tool: call.tool, input: call.input, cwd: call.cwd }, { home, temp, env, disk, runs });
    const cwd = typeof call.cwd === 'string' ? localKey(call.cwd, { home, posix: true }).key : undefined;
    // What goes on is written down: who, where, with what. It stops nobody and is asked of nobody.
    const keep = () => leave(dataDir, lineOf({ now, client, caller, input, tool: call.tool, cwd, effects, runs, disk }));
    if (effects.length === 0) { keep(); return pass(); }
    const ctx = { policy: rules.policy, places: rules.places, caller, cwd, disk, now };
    const verdict = decide(judge(effects, ctx), { policy: rules.policy, alive });
    const line = (finding, act) => ({ at: new Date(now).toISOString(), client, session: caller.session, ...(caller.place === undefined ? {} : { place: caller.place }), ...(input.agent_id === undefined ? {} : { sub: true }), cwd, tool: call.tool, rule: finding.rule, act, sure: finding.sure, key: finding.key?.slice(0, 400), ...(alive ? {} : { service: 'down' }) });
    const lines = verdict.findings.filter((finding) => finding.act !== 'allow').map((finding) => line(finding, finding.act));
    // A sub-agent without a folder is given one, where its caller has a place.
    const lost = verdict.findings.find((finding) => finding.rule === 'subagent' && (finding.act === 'warn' || finding.act === 'deny'));
    if (lost !== undefined && verdict.act !== 'deny' || (lost !== undefined && verdict.findings.every((finding) => finding.act !== 'deny' || finding.rule === 'subagent'))) {
      const place = placeFor(rules, caller, cwd);
      const field = ['prompt', 'Prompt', 'message', 'task'].find((name) => typeof call.input[name] === 'string');
      if (place !== undefined && field !== undefined && client !== 'codex') {
        const name = `s${createHash('sha256').update(`${caller.session}|${call.id}|${now}`).digest('hex').slice(0, 6)}`;
        const folder = `${place.key}/sub/${name}`;
        ask(dataDir, name, { parent: place.id, key: folder, name, purpose: String(call.input.description ?? call.input.Role ?? 'sub-agent').slice(0, 120), client, session: caller.session, at: new Date(now).toISOString() });
        log(dataDir, [...lines.filter((each) => each.rule !== 'subagent'), { ...line(lost, 'given'), key: folder }]);
        return { out: answer(client, { act: 'allow', input: { [field]: `${call.input[field]}${briefing(place, folder)}` }, call }), note: 'gave a folder' };
      }
      // Codex hands its sub-agents' task over sealed: they are told when they start (see started()).
      if (place !== undefined && client === 'codex') { log(dataDir, lines.filter((each) => each.rule !== 'subagent')); return pass('told at its start'); }
    }
    // Who makes something where the rounds look, so that they can say whose it is.
    for (const effect of effects) {
      if ((effect.kind !== 'make' && effect.kind !== 'write') || effect.key === undefined) continue;
      const missing = firstMissing(effect.key, disk.exists);
      if (missing === undefined || lines.some((each) => each.key === missing)) continue;
      const above = parentOf(missing);
      if (inDriveRoot(missing) || rules.policy.projects.some((each) => each.key === above) || rules.policy.work_roots.some((root) => within(missing, root) && missing.split('/').length <= root.split('/').length + 2)) lines.push({ ...line({ rule: 'made', sure: true, key: missing }, 'allow') });
    }
    log(dataDir, lines);
    if (verdict.act !== 'deny') keep();
    if (verdict.act === 'deny') return { out: answer(client, { act: 'deny', text: `AGORA refused this: ${said(verdict.findings, 'deny')}` }), note: `refused (${verdict.findings.filter((finding) => finding.act === 'deny').map((finding) => finding.rule).join(', ')})` };
    if (verdict.act === 'warn') return { out: answer(client, { act: 'allow', text: `AGORA: ${said(verdict.findings, 'warn')}` }), note: `warned (${verdict.findings.filter((finding) => finding.act === 'warn').map((finding) => finding.rule).join(', ')})` };
    const whose = alive && !rules.policy.record_only && rules.policy.tell_whose !== false ? someoneElses(rules, caller, effects, dataDir) : '';
    return whose === '' ? pass(lines.length > 0 ? 'noted' : '') : { out: answer(client, { act: 'allow', text: whose }), note: 'told whose folder it is' };
  } catch (error) {
    return pass(`let through: ${String(error?.message).slice(0, 120)}`);
  }
}

/** Whose folder a session writes into for the first time, when it is another one's: said once, and nothing is held up. */
function someoneElses(rules, caller, effects, dataDir) {
  if (caller.session === undefined) return '';
  for (const { kind, key, unsure } of effects) {
    if ((kind !== 'write' && kind !== 'make') || key === undefined || unsure) continue;
    const place = placesAt(key, rules.places)[0];
    if (place === undefined || place.state !== 'open' || place.transition || place.session === undefined || answersFor(place, caller, rules.places)) continue;
    const told = join(dataDir, 'places', 'told');
    const mark = join(told, `whose-${createHash('sha256').update(`${caller.session}|${place.id}`).digest('hex').slice(0, 16)}`);
    if (existsSync(mark)) continue;
    mkdirSync(told, { recursive: true });
    writeFileSync(mark, '');
    return `AGORA, for your information: ${shown(place.key)} is ${place.id}, a working folder of ${place.owner ?? 'another window'}. Go on if that is what was agreed.`;
  }
  return '';
}

/** A sub-agent started (Claude, Codex, Grok Build tell their hooks): which folder is its own. '' when there is nothing to say. */
export function started({ input, dataDir, env = process.env, now = Date.now() }) {
  try {
    const rules = rulesOf(dataDir);
    const mode = rules.policy.rules.subagent;
    if (rules.policy.record_only || !['warn', 'deny'].includes(mode) || now - Number(rules.at) >= STALE_MS) return '';
    const caller = { session: input.session_id ?? input.sessionId, place: /^plc_\w+$/.test(env.AGORA_PLACE ?? '') ? env.AGORA_PLACE : undefined };
    const cwd = typeof input.cwd === 'string' ? localKey(input.cwd).key : undefined;
    const place = placeFor(rules, caller, cwd);
    if (place === undefined) return '';
    const name = `s${createHash('sha256').update(`${caller.session}|${input.agent_id ?? now}`).digest('hex').slice(0, 6)}`;
    const folder = `${place.key}/sub/${name}`;
    ask(dataDir, name, { parent: place.id, key: folder, name, purpose: String(input.agent_type ?? 'sub-agent').slice(0, 120), session: caller.session, at: new Date(now).toISOString() });
    return briefing(place, folder).trim();
  } catch {
    return '';
  }
}

/** Once per place, at the end of a turn: what is still open and for how long. '' when there is nothing. */
export function unfinished({ input, dataDir, now = Date.now() }) {
  try {
    const rules = rulesOf(dataDir);
    if (now - Number(rules.at) >= STALE_MS) return '';
    const session = input.session_id ?? input.sessionId ?? input.conversationId ?? input.conversation_id;
    const asked = rules.places.filter((place) => place.session === session && session !== undefined && place.ask === true);
    if (asked.length === 0) return '';
    const told = join(dataDir, 'places', 'told');
    mkdirSync(told, { recursive: true });
    const fresh = asked.filter((place) => { const mark = join(told, place.id); if (existsSync(mark)) return false; writeFileSync(mark, ''); return true; });
    if (fresh.length === 0) return '';
    return `AGORA: still open, ${fresh.slice(0, 5).map((place) => `${place.id} ${shown(place.key)}${place.bytes === undefined ? '' : ` (${(place.bytes / 1024 ** 3).toFixed(2)} GB, ${place.files} files)`}`).join('; ')}. When that work is done: place {op:"close", args:{place, keep:[…]}}. If it goes on, ignore this; it is said once.`;
  } catch {
    return '';
  }
}

export function log(dataDir, lines) {
  if (lines.length === 0) return;
  try {
    const file = join(dataDir, 'logs', 'places.jsonl');
    mkdirSync(join(dataDir, 'logs'), { recursive: true });
    let size = 0;
    try { size = statSync(file).size; } catch { /* the first line */ }
    if (size > LOG_BYTES) renameSync(file, `${file}.1`);
    appendFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  } catch { /* the log is a convenience */ }
}
