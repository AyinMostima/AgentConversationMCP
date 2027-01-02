// Which model is at work in a conversation, read from the client's own record of
// it on this machine (one JSON object per line):
//
//   claude  <~/.claude>/projects/<project>/<session id>.jsonl
//           every assistant entry names the model that wrote it;
//   codex   <CODEX_HOME or ~/.codex>/sessions/**/rollout-<time>-<thread id>.jsonl
//           every turn context names the model of that turn.
//   grok-build  <GROK_HOME or ~/.grok>/sessions/<folder>/<session id>/chat_history.jsonl
//           every assistant entry names the model that wrote it (model_id).
//
// Only the model name and the time of the entry are taken; nothing else of the
// conversation is kept, and nothing leaves this machine.
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// How much of the end of a record is read unless the caller allows more, and in
// pieces of what size.
const RECORD_TAIL_BYTES = 4 * 1024 * 1024;
const PIECE_BYTES = 1024 * 1024;
// When the folders of Codex were walked last, kept with what was found.
const WALKED = Symbol('walked');

/** What is asked for and told while a record is read from its end backwards: yields {length, position}, takes the piece. */
function* modelIn(size, maxBytes) {
  let end = size;
  let model;
  let since;
  // The beginning of the piece read before this one: the rest of a line that starts in this one.
  let carry = Buffer.alloc(0);
  for (let read = 0; end > 0 && read < maxBytes; ) {
    const length = Math.min(end, PIECE_BYTES);
    const piece = yield { length, position: end - length };
    // Unreadable half way: what was learnt so far stands, without a bound.
    if (piece === undefined) break;
    end -= length;
    read += length;
    let whole = Buffer.concat([piece, carry]);
    if (end > 0) {
      // Its first line began earlier: it waits for the piece before.
      const first = whole.indexOf(0x0a);
      if (first === -1) {
        carry = whole;
        continue;
      }
      carry = whole.subarray(0, first);
      whole = whole.subarray(first + 1);
    }
    const lines = whole.toString('utf8').split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      // Leave any spaces around the colon to the JSON parser.
      if (!lines[index].includes('"model"') && !lines[index].includes('"model_id"')) {
        continue;
      }
      let entry;
      try {
        entry = JSON.parse(lines[index]);
      } catch {
        continue;
      }
      const found = entry?.type === 'assistant' ? (entry.message?.model ?? entry.model_id) : entry?.type === 'turn_context' ? entry.payload?.model : undefined;
      if (typeof found !== 'string' || found === '' || found.startsWith('<')) {
        continue;
      }
      if (model === undefined) {
        model = found.slice(0, 250);
      }
      if (found.slice(0, 250) !== model) {
        // Another model before this point: the present one began with the entry met last.
        return since === undefined ? { model } : { model, since };
      }
      since = typeof entry.timestamp === 'string' ? entry.timestamp.slice(0, 40) : undefined;
    }
  }
  return model === undefined ? {} : { model };
}

/**
 * {model, since} for the record at `path`, read from its end backwards, at most
 * `maxBytes` of it. `since` is set only when what was read shows another model
 * before the present one: the time of the first entry of the present one.
 * Nothing is known, and nothing fails, when there is no such record: {}.
 */
export function recordedModel(path, { maxBytes = RECORD_TAIL_BYTES } = {}) {
  if (typeof path !== 'string' || path === '') {
    return {};
  }
  let file;
  try {
    file = openSync(path, 'r');
  } catch {
    return {};
  }
  try {
    const look = modelIn(fstatSync(file).size, maxBytes);
    let step = look.next();
    while (!step.done) {
      const piece = Buffer.alloc(step.value.length);
      let whole = piece;
      try { readSync(file, piece, 0, piece.length, step.value.position); } catch { whole = undefined; }
      step = look.next(whole);
    }
    return step.value;
  } catch {
    return {};
  } finally {
    closeSync(file);
  }
}

/** The same for the service, which has others to answer meanwhile: piece by piece, with a pause between. Tells `bytes` read. */
export async function recordedModelSoon(path, { maxBytes = RECORD_TAIL_BYTES } = {}) {
  if (typeof path !== 'string' || path === '') {
    return { bytes: 0 };
  }
  let file;
  let bytes = 0;
  try {
    file = await open(path, 'r');
    const look = modelIn((await file.stat()).size, maxBytes);
    let step = look.next();
    while (!step.done) {
      const piece = Buffer.alloc(step.value.length);
      let whole = piece;
      try { await file.read(piece, 0, piece.length, step.value.position); } catch { whole = undefined; }
      bytes += piece.length;
      step = look.next(whole);
      await new Promise((done) => { setTimeout(done, 5); });
    }
    return { ...step.value, bytes };
  } catch {
    return { bytes };
  } finally {
    await file?.close();
  }
}

/**
 * Where a client keeps the record of one of its conversations, or undefined.
 * `index` is a Map the caller keeps between calls: Codex files are found by
 * walking its folders once, and again only for a thread that is not in it.
 */
export function recordPath(client, clientSession, { env = process.env, index = new Map() } = {}) {
  if (typeof clientSession !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(clientSession)) {
    return undefined;
  }
  const home = env.USERPROFILE ?? env.HOME ?? homedir();
  if (client === 'claude') {
    const projects = join(env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR !== '' ? env.CLAUDE_CONFIG_DIR : join(home, '.claude'), 'projects');
    try {
      for (const entry of readdirSync(projects, { withFileTypes: true })) {
        const path = join(projects, entry.name, `${clientSession}.jsonl`);
        if (entry.isDirectory() && existsSync(path)) {
          return path;
        }
      }
    } catch {
      // No such folder: nothing is known.
    }
    return undefined;
  }
  if (client === 'grok-build') {
    const sessions = join(env.GROK_HOME && env.GROK_HOME !== '' ? env.GROK_HOME : join(home, '.grok'), 'sessions');
    try {
      // One folder per working directory, one folder per session in it.
      for (const entry of readdirSync(sessions, { withFileTypes: true })) {
        const path = join(sessions, entry.name, clientSession, 'chat_history.jsonl');
        if (entry.isDirectory() && existsSync(path)) {
          return path;
        }
      }
    } catch {
      // No such folder: nothing is known.
    }
    return undefined;
  }
  if (client === 'codex') {
    const key = `codex:${clientSession}`;
    // One that was not there a moment ago is not looked for again in all the folders for each conversation.
    if (!index.has(key) && !(Date.now() - (index.get(WALKED) ?? 0) < 5 * 60_000)) {
      index.set(WALKED, Date.now());
      const sessions = join(env.CODEX_HOME && env.CODEX_HOME !== '' ? env.CODEX_HOME : join(home, '.codex'), 'sessions');
      const walk = (directory) => {
        let entries;
        try {
          entries = readdirSync(directory, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (entry.isDirectory()) {
            walk(join(directory, entry.name));
            continue;
          }
          // rollout-2026-01-02T03-04-05-<thread id>.jsonl
          const named = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/.exec(entry.name);
          if (named !== null) {
            index.set(`codex:${named[1]}`, join(directory, entry.name));
          }
        }
      };
      walk(sessions);
    }
    return index.get(key);
  }
  return undefined;
}
