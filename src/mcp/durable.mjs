// Files that hold what the service must not forget, written so that a computer going down in the
// middle leaves the old content or the new one: a rename can reach the disk before the bytes do, and
// the file then holds nothing but zeros.
import { closeSync, copyFileSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';

const EARLIER_MS = 5 * 60_000;
const ageOf = (path) => {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return Infinity;
  }
};

/** `earlier`: a copy a few minutes old is kept beside it (<path>.last), for readSaved. Not for secrets. */
export function writeSaved(path, text, { mode, earlier = false } = {}) {
  const part = `${path}.part`;
  const file = openSync(part, 'w', mode);
  try {
    writeFileSync(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  if (earlier && ageOf(`${path}.last`) > EARLIER_MS) {
    try {
      // Only what can be read is worth keeping.
      JSON.parse(readFileSync(path, 'utf8'));
      copyFileSync(path, `${path}.last.part`);
      renameSync(`${path}.last.part`, `${path}.last`);
    } catch { /* none yet, or damaged: the copy that is there stays */ }
  }
  renameSync(part, path);
}

/** What was saved, or the copy kept beside it when the file is damaged; `fallback` when there is neither. */
export function readSaved(path, fallback, say = () => undefined) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
    return JSON.parse(text);
  } catch (error) {
    if (text === undefined && error.code === 'ENOENT') return fallback;
    const why = String(error.message).replace(/[\u0000-\u001f]+/g, ' ').slice(0, 120);
    try {
      const kept = JSON.parse(readFileSync(`${path}.last`, 'utf8'));
      say(`[WARN] ${path} is damaged (${why}): the copy kept beside it is used, a few minutes older`);
      return kept;
    } catch {
      say(`[WARN] ${path} could not be read, and there is no copy of it: ${why}`);
      return fallback;
    }
  }
}
