// Finds Colab Playground (https://github.com/scarletkc/colab-playground) on this
// computer and asks its running copy how it is doing.
//
// The app is one program file with no installer, so it is wherever the user put
// it. It is looked for, in this order: where COLAB_PLAYGROUND_EXE says, where the
// running copy runs from, where it was found last time, and a few usual places.
// Whether it runs, and what it lets programs do, is asked of the app itself
// through its own command line (`ctl`), which never starts it and changes nothing
// without `--yes`. Nothing here reads the app's files: the one that tells `ctl`
// how to reach the running copy is a secret of the app's.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DOWNLOAD_PAGE = 'https://github.com/scarletkc/colab-playground/releases/latest';
export const SETTINGS_PATH = 'Settings > Command line';

const windows = process.platform === 'win32';
const PROGRAM = windows ? 'colab-playground.exe' : 'colab-playground';

/** Where the last place it was found is kept: in the user's folder, not in one an application may keep to itself. */
export const stateFile = (env = process.env) => join(env.USERPROFILE ?? env.HOME ?? homedir(), '.colab-playground-connector', 'state.json');

function remembered(env) {
  try {
    const exe = JSON.parse(readFileSync(stateFile(env), 'utf8')).exe;
    return typeof exe === 'string' && exe !== '' ? exe : undefined;
  } catch {
    return undefined;
  }
}

function remember(env, exe) {
  try {
    if (remembered(env) !== exe) {
      mkdirSync(dirname(stateFile(env)), { recursive: true });
      writeFileSync(stateFile(env), `${JSON.stringify({ exe, found_at: new Date().toISOString() }, null, 2)}\n`);
    }
  } catch {
    // Remembering saves a search next time; nothing depends on it.
  }
}

/**
 * The program file of the copy that runs now, or undefined. The app's own `ctl` and `mcp`
 * helpers are the same program with an argument, so only a copy without one counts.
 */
export function runningExe() {
  if (!windows) {
    return undefined;
  }
  try {
    const script =
      "Get-CimInstance Win32_Process -Filter \"Name LIKE 'colab-playground%'\" | " +
      "Where-Object { $_.ExecutablePath -and $_.CommandLine -notmatch '\\s(ctl|mcp)(\\s|$)' } | " +
      'Select-Object -First 1 -ExpandProperty ExecutablePath';
    const found = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
    return found !== '' && existsSync(found) ? found : undefined;
  } catch {
    return undefined;
  }
}

/** The usual places a downloaded copy ends up in. */
function usualPlaces(env) {
  const home = env.USERPROFILE ?? env.HOME ?? homedir();
  const download = windows ? 'colab-playground-x86_64-pc-windows-msvc.exe' : PROGRAM;
  return [
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'colab-playground', PROGRAM), join(env.LOCALAPPDATA, 'colab-playground', PROGRAM)] : []),
    ...(env.ProgramFiles ? [join(env.ProgramFiles, 'Colab Playground', PROGRAM), join(env.ProgramFiles, 'colab-playground', PROGRAM)] : []),
    join(home, 'colab-playground', PROGRAM),
    join(home, 'Desktop', download),
    join(home, 'Downloads', download),
    join(home, 'Desktop', PROGRAM),
    join(home, 'Downloads', PROGRAM),
    ...(windows ? [] : ['/usr/local/bin/colab-playground', '/Applications/Colab Playground.app/Contents/MacOS/colab-playground']),
  ];
}

/**
 * Where the program is: {exe, found_by}, or {exe: undefined}. `found_by` is 'setting',
 * 'remembered', 'running' or 'search'. `running` is a function so that a test can stand in for it.
 */
export function findExe({ env = process.env, running = runningExe } = {}) {
  const named = (env.COLAB_PLAYGROUND_EXE ?? '').trim();
  if (named !== '') {
    // What the user named is taken as it is: a wrong path is reported, not searched around.
    return existsSync(named) ? { exe: named, found_by: 'setting' } : { exe: undefined, found_by: undefined, missing_setting: named };
  }
  const last = remembered(env);
  if (last !== undefined && existsSync(last)) {
    return { exe: last, found_by: 'remembered' };
  }
  const live = running();
  if (live !== undefined) {
    remember(env, live);
    return { exe: live, found_by: 'running' };
  }
  const found = usualPlaces(env).find((candidate) => existsSync(candidate));
  if (found !== undefined) {
    remember(env, found);
    return { exe: found, found_by: 'search' };
  }
  return { exe: undefined, found_by: undefined };
}

/**
 * How the program is run: itself, or, for a copy that is a script (a stand-in in a test),
 * the runtime that runs scripts with it as the first argument. [command, leading arguments].
 */
export function commandOf(exe) {
  return /\.(mjs|cjs|js)$/i.test(exe) ? [process.execPath, [exe]] : [exe, []];
}

/**
 * One question to the running app through its own `ctl`. Resolves to what it printed
 * ({ok, backend, data | error}), or to {ok: false, error: {code: 'no_answer'}} when the
 * program printed nothing that can be read.
 */
export function ctl(exe, args, { timeoutMs = 20000, env = process.env } = {}) {
  return new Promise((done) => {
    const [command, leading] = commandOf(exe);
    execFile(command, [...leading, 'ctl', ...args], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env, maxBuffer: 8 * 1024 * 1024 }, (failure, stdout) => {
      // The answer is one line of JSON, whatever the exit code says.
      const line = String(stdout ?? '').trim().split(/\r?\n/).filter((entry) => entry.trim().startsWith('{')).at(-1);
      try {
        done(JSON.parse(line));
      } catch {
        done({ ok: false, error: { code: 'no_answer', message: failure ? String(failure.message).slice(0, 300) : 'the program printed no answer' } });
      }
    });
  });
}

/**
 * How things stand: is it there, does it run, and what does it let programs do.
 *
 *   installed  the program file was found (exe, found_by)
 *   running    true, false, or null when that could not be told
 *   control    'on' | 'off' | null   the app's "Allow control from the command line"
 *   changes    'on' | 'off' | null   its "Also allow changes"
 *   next_step  what has to happen before the tools work, in words for an agent
 */
export async function probe({ env = process.env, running = runningExe, ask = ctl } = {}) {
  const where = findExe({ env, running });
  const status = { installed: where.exe !== undefined, exe: where.exe ?? null, found_by: where.found_by ?? null, running: null, control: null, changes: null, version: null, backend: null, next_step: '' };
  if (where.exe === undefined) {
    status.running = false;
    status.next_step = where.missing_setting !== undefined
      ? `COLAB_PLAYGROUND_EXE names ${where.missing_setting}, which does not exist. Ask the user to correct it.`
      : `Colab Playground was not found on this computer. The user installs it: one program file from ${DOWNLOAD_PAGE}, no installer. Once it has been started once, it is found by itself; a copy kept in an unusual place can be named with COLAB_PLAYGROUND_EXE.`;
    return status;
  }
  const answer = await ask(where.exe, ['status'], { env });
  status.backend = answer.backend ?? null;
  const code = answer.ok ? undefined : answer.error?.code;
  if (answer.ok) {
    status.running = true;
    status.control = 'on';
    status.version = answer.data?.version ?? null;
    // A change without --yes only says what it would do, or that changes are off.
    const preview = await ask(where.exe, ['refresh'], { env });
    status.changes = preview.ok ? 'on' : preview.error?.code === 'changes_off' ? 'off' : null;
    status.next_step = status.changes === 'off'
      ? `Reading works. Changes (start, stop, extend, forward, run code, switch account) are off: only the user can allow them, in the app under ${SETTINGS_PATH}, "Also allow changes". Ask the user; do not try to change that setting yourself.`
      : status.changes === null
        ? `Reading works. Whether changes are allowed could not be told yet (${preview.error?.code ?? 'no answer'}): the app may still be loading. Ask again in a moment.`
        : 'Ready.';
  } else if (code === 'not_running') {
    status.running = false;
    status.next_step = 'Installed but not running. Call playground_open to start it.';
  } else if (code === 'control_off') {
    status.running = true;
    status.control = 'off';
    status.next_step = `It runs, but control from the command line is off, so nothing can be read or done yet. Only the user can turn it on, in the app under ${SETTINGS_PATH}: "Allow control from the command line", and "Also allow changes" for starting and stopping runtimes. Ask the user; do not try to change that setting yourself.`;
  } else if (code === 'quitting') {
    status.running = true;
    status.next_step = 'The app is closing or restarting into an update. Ask again in a moment.';
  } else {
    status.next_step = `The app did not give a usable answer (${code ?? 'unknown'}${answer.error?.message ? `: ${answer.error.message}` : ''}). If it was updated while it ran, restarting it helps.`;
  }
  return status;
}
