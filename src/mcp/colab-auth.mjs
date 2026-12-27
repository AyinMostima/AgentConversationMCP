// Google sign-ins for Colab runtimes, carried out on this computer for the sessions, one at a
// time (the approval clicks go to the one Chrome of this machine). Two kinds that do not
// stand in for each other:
//
//   drive   the sign-in a `colab drivemount` asks for: its link is read from the colab-cli
//           history of that runtime (never handed in by a session), opened in Chrome, and the
//           account is picked and approved there. The session then presses Enter in its
//           waiting drivemount. Where no drivemount waits, Drive is mounted here in one step:
//           asked for on the runtime, approved, and mounted at /content/drive.
//   vm      lets programs on the runtime call the Drive API (google.auth.default()); once per
//           new VM, no link and no code to type in. "check" only tests the API, "show" only
//           says what would be approved.
//
// Both invoke configured host sign-in helpers, customized via ACM_COLAB_AUTH_COMMANDS
// (a JSON object {history, drive, mount, vm} of argument lists with {runtime}, {url_file}, and
// {mode} placeholders), ACM_COLAB_DRIVE_AUTH_SCRIPT, or ACM_COLAB_VM_AUTH_SCRIPT. Only
// result codes leave this module: no link, no account name, and no token is passed on.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUTH_KINDS = ['drive', 'vm'];
export const AUTH_MODES = ['auth', 'check', 'show'];
// A drivemount gives up about ten minutes after it asked; a link older than this is not tried.
export const LINK_FRESH_MS = 9 * 60_000;
// How far back a drivemount is looked for when the session does not say when it started it.
export const LINK_LOOKBACK_MS = 10 * 60_000;
const HISTORY_LINES = 400;
const RUNTIME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export const validRuntime = (name) => typeof name === 'string' && RUNTIME.test(name);

/** The commands of this machine, or null for a kind that is not set up here. */
export function authCommands(env = process.env) {
  let given = {};
  if (env.ACM_COLAB_AUTH_COMMANDS) {
    try {
      given = JSON.parse(env.ACM_COLAB_AUTH_COMMANDS);
    } catch {
      given = {};
    }
  }
  const list = (value) => (Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === 'string') ? value : null);
  const distro = env.ACM_COLAB_WSL_DISTRO || 'Ubuntu';
  const home = env.USERPROFILE || env.HOME || '';
  const repoParent = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const flow = env.ACM_COLAB_DRIVE_AUTH_SCRIPT || join(home, '.mio', 'connect-once.ps1');
  const vmScript = env.ACM_COLAB_VM_AUTH_SCRIPT || join(repoParent, 'colab-cli', 'tools', 'colab_vm_auth.sh');
  const inWsl = (path) => path.replace(/^([A-Za-z]):[\\/]/, (_, drive) => `/mnt/${drive.toLowerCase()}/`).replaceAll('\\', '/');
  const onWindows = process.platform === 'win32';
  return {
    // The runtime goes in as $0 of the shell, never into the script text.
    history: list(given.history) ?? (onWindows ? ['wsl.exe', '-d', distro, '-e', 'bash', '-c', `tail -n ${HISTORY_LINES} ~/.config/colab-cli/history/"$0".jsonl`, '{runtime}'] : null),
    drive: list(given.drive) ?? (onWindows && existsSync(flow) ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', flow, 'auth-flow', '{url_file}'] : null),
    // Not beside commands of one's own: those say themselves whether they can.
    mount: list(given.mount) ?? (onWindows && Object.keys(given).length === 0 && existsSync(vmScript) ? ['wsl.exe', '-d', distro, '-e', 'bash', inWsl(vmScript), '{runtime}', '--mount'] : null),
    vm: list(given.vm) ?? (onWindows && existsSync(vmScript) ? ['wsl.exe', '-d', distro, '-e', 'bash', inWsl(vmScript), '{runtime}', '{mode}'] : null),
  };
}

/** The argument list with its placeholders filled in; {mode} is left out for a plain authorization. */
export function filled(command, values) {
  const out = [];
  for (const part of command) {
    if (part === '{mode}') {
      if (values.mode && values.mode !== 'auth') {
        out.push(`--${values.mode}`);
      }
      continue;
    }
    out.push(part.replaceAll('{runtime}', values.runtime ?? '').replaceAll('{url_file}', values.url_file ?? '').replaceAll('{mode}', values.mode ?? ''));
  }
  return out;
}

/** Runs one command; its output is kept to its last maxBytes. `kill()` ends it early. */
export function runCommand(argv, { timeoutMs, maxBytes = 64 * 1024, env = process.env } = {}) {
  let child;
  let timedOut = false;
  const done = new Promise((resolve) => {
    let out = '';
    const keep = (chunk) => {
      out = (out + chunk.toString('utf8').replaceAll('\0', '')).slice(-maxBytes);
    };
    try {
      child = spawn(argv[0], argv.slice(1), { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, out: String(error.message), timedOut: false });
      return;
    }
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (error) => resolve({ code: -1, out: `${out}\n${error.message}`, timedOut }));
    child.on('close', (code) => resolve({ code: code ?? -1, out, timedOut }));
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child?.kill();
  }, timeoutMs);
  timer.unref?.();
  return { done: done.finally(() => clearTimeout(timer)), kill: () => child?.kill() };
}

/**
 * The sign-in link the newest drivemount of a runtime waits on, from its colab-cli history:
 * only one asked for at or after `sinceMs` and not yet followed by a sign-in that went
 * through. `{uri, at}`, or `{reason}` when there is none to try.
 */
export function pendingDriveLink(historyText, sinceMs, now = Date.now()) {
  let asked;
  let doneAt = 0;
  for (const line of String(historyText ?? '').split('\n')) {
    if (!line.includes('drive_auth')) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Date.parse(entry.timestamp ?? '');
    if (!Number.isFinite(at)) {
      continue;
    }
    if (entry.event_type === 'drive_auth_needed' && typeof entry.uri === 'string' && at >= sinceMs) {
      asked = { uri: entry.uri, at };
    } else if (entry.event_type === 'drive_auth_success') {
      doneAt = Math.max(doneAt, at);
    }
  }
  if (asked === undefined) {
    return { reason: 'none' };
  }
  if (doneAt >= asked.at) {
    return { reason: 'done' };
  }
  if (!/^https:\/\/accounts\.google\.com\/[^\s]*$/.test(asked.uri)) {
    return { reason: 'foreign' };
  }
  if (now - asked.at > LINK_FRESH_MS) {
    return { reason: 'stale', at: asked.at };
  }
  return asked;
}

/** The result code of a Drive sign-in: its last RESULT= line, or null when it printed none. */
export function driveResult(out) {
  const codes = [...String(out ?? '').matchAll(/^RESULT=([A-Z_][A-Z_0-9]*)[ \t]*$/gm)];
  return codes.length > 0 ? codes.at(-1)[1] : null;
}

const hidden = (text) => String(text ?? '').replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[account]').replace(/https?:\/\/\S+/g, '[link]');

/** How a VM authorization went: its last VM_AUTH= line, whether the Drive API answered, what "show" said. */
export function vmResult(out) {
  const text = String(out ?? '');
  const last = [...text.matchAll(/^VM_AUTH=(\S+)(?: (.*))?$/gm)].at(-1);
  const shown = [...text.matchAll(/^\[vm-auth\] (.*)$/gm)].map((match) => hidden(match[1]).slice(0, 300));
  return {
    code: last ? last[1] : null,
    why: last?.[2] ? hidden(last[2]).slice(0, 120) : undefined,
    api: /^(?:\[vm-auth\] )?DRIVE_API_OK(?:\s|$)/m.test(text),
    reauth: /NEED_REAUTH_(PHONE|PASSWORD)/.exec(text)?.[1]?.toLowerCase(),
    shown: shown.slice(-3),
  };
}

/** What a Drive result code means for the session that asked, and what it does next. */
export function driveAdvice(code) {
  switch (code) {
    case 'WRONG_ACCOUNT':
      return 'Chrome offered no account that may be used for it; the user has to sign that account in to Chrome.';
    case 'EXPIRED_OR_ERROR':
    case 'BAD_URL_FILE':
      return 'The link was expired or wrong: run colab drivemount again, then colab_auth again.';
    case 'TAB_GONE':
    case 'TAB_NOT_FOUND':
    case 'TIMEOUT_OVERALL':
    case 'TIMEOUT_PAGE_CHANGE':
    case 'BUTTON':
    case 'GRANT_NOT_FOUND':
    case 'INSPECT_UNPARSED':
      return 'Chrome did not get through the pages; other Google sign-in tabs open in Chrome can be in the way. Try once more with a fresh drivemount; if it fails again, ask the user.';
    default:
      return 'Try once more with a fresh drivemount; if it fails again, ask the user.';
  }
}
