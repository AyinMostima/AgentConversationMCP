// The service writes into one log for as long as there is one: when it is large at a start, a new
// one is begun, and the one before is kept beside it.
import { renameSync, statSync } from 'node:fs';

const MOST = 4 * 1024 * 1024;

/** Called before the log is opened. What still writes into it goes on in the one that was put aside. */
export function turnLog(path, most = MOST) {
  try { if (statSync(path).size > most) renameSync(path, `${path}.1`); } catch { /* none yet, or held: it is gone on with */ }
  return path;
}
