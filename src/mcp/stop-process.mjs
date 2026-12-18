// The operator ends a command-line process of an AI application from the console: a task
// (a worker without a window) or a terminal, together with everything it started. Only a
// process the control service lists right now is ended, and only when it is still the same
// one (same id, same start time): an id that was given to another program since is left
// alone. A conversation of a desktop application is not ended here; it is closed in its app.
import { execFile } from 'node:child_process';

export const STOPPABLE_ROLES = new Set(['job', 'terminal']);

class Refusal extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Which listed process is meant, or why none may be ended. */
export function pickProcess(processes, pid, startedAt) {
  const found = (Array.isArray(processes) ? processes : []).find((entry) => entry?.pid === pid);
  if (found === undefined) {
    throw new Refusal('UNKNOWN_PROCESS', `process ${pid} is not among the command-line processes of AI applications (it may have ended already)`, 404);
  }
  if ((found.started_at ?? null) !== (startedAt ?? null)) {
    throw new Refusal('PROCESS_CHANGED', `process id ${pid} now belongs to another process than the one shown; refresh and look again`, 409);
  }
  if (!STOPPABLE_ROLES.has(found.role)) {
    throw new Refusal('NOT_STOPPABLE', 'a conversation of a desktop application is closed in that application, not here', 400);
  }
  return found;
}

/** Ends a process and everything it started. */
export function endTree(pid, { platform = process.platform, run = execFile } = {}) {
  return new Promise((resolve, reject) => {
    if (platform !== 'win32') {
      try {
        process.kill(pid, 'SIGTERM');
        resolve();
      } catch (error) {
        reject(error);
      }
      return;
    }
    run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 20_000 }, (error, stdout, stderr) => {
      // 128: it was gone by then, which is what was asked for.
      if (error && error.code !== 128) {
        reject(new Error(String(stderr || error.message).trim().slice(0, 200)));
        return;
      }
      resolve();
    });
  });
}

/** Looks the process up in what the control service lists, checks it is the one meant, and ends it. */
export async function stopProcess({ coreUrl, adminToken, pid, startedAt, end = endTree }) {
  if (!Number.isInteger(pid) || pid <= 4) {
    throw new Refusal('INVALID_ARGUMENT', 'pid must be the id of a listed process', 400);
  }
  const answer = await fetch(`${coreUrl}/api/v1/running`, { headers: { 'x-acm-admin-token': adminToken() }, signal: AbortSignal.timeout(15_000) }).then((response) => response.json());
  if (!answer.ok) {
    throw new Refusal(answer.error?.code ?? 'CORE_FAILED', String(answer.error?.message ?? 'the control service did not answer').slice(0, 200), 502);
  }
  const found = pickProcess(answer.result?.processes, pid, startedAt);
  await end(pid);
  return { pid, app: found.app, role: found.role, pool: found.pool ?? null, ended: true };
}
