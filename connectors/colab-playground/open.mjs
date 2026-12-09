// Starts Colab Playground, or brings its window to the front when it is already
// running (launching the executable again focuses the open window), and waits
// until it answers.
//
// When a proxy is configured, the app is started with an HTTP proxy because its
// HTTP client needs one to reach Google in proxied environments:
//
//   COLAB_PLAYGROUND_PROXY   explicit proxy (http://host:port), or "off" for none
//   environment variables    HTTPS_PROXY / HTTP_PROXY / ALL_PROXY (case-insensitive)
//   Windows system proxy     read from HKCU Internet Settings when enabled
//
// All proxy URLs are normalized to http:// (including ALL_PROXY) because the
// app's HTTP client does not support SOCKS schemes such as socks5h://.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { commandOf, ctl, probe, runningExe, stateFile } from './locate.mjs';

/** Normalize any proxy address (including socks5h:// or bare host:port) to http://host:port. */
function asHttpProxy(raw) {
  return `http://${raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')}`;
}

/** The Windows system proxy as http://host:port, or undefined when disabled. */
export function systemProxy() {
  if (process.platform !== 'win32') {
    return undefined;
  }
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const read = (name) => execFileSync('reg', ['query', key, '/v', name], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (!/ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(read('ProxyEnable'))) {
      return undefined;
    }
    const value = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(read('ProxyServer'))?.[1] ?? '';
    // Either one address for everything, or "http=...;https=...": prefer https.
    const chosen = value.includes('=') ? (/(?:^|;)https=([^;]+)/i.exec(value)?.[1] ?? /(?:^|;)http=([^;]+)/i.exec(value)?.[1]) : value;
    return chosen ? asHttpProxy(chosen) : undefined;
  } catch {
    return undefined;
  }
}

/** Resolve the HTTP proxy to pass when launching the app, or undefined for direct connection. */
export async function proxyFor(env = process.env, { system = systemProxy } = {}) {
  const named = (env.COLAB_PLAYGROUND_PROXY ?? '').trim();
  if (named !== '') {
    return /^(off|none|direct)$/i.test(named) ? undefined : asHttpProxy(named);
  }
  const fromEnv = [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy]
    .find((value) => typeof value === 'string' && value.trim() !== '')
    ?.trim();
  if (fromEnv !== undefined) {
    return asHttpProxy(fromEnv);
  }
  return system();
}

/** A script that sets the proxy for the app alone and starts it without a console window. */
export function launcherScript(exe, proxy) {
  const quoted = (text) => `"${String(text).replaceAll('"', '""')}"`;
  const lines = ["' Written by the Colab Playground connector: starts the app through an HTTP proxy.", 'Option Explicit', 'Dim shell, env', 'Set shell = CreateObject("WScript.Shell")', 'Set env = shell.Environment("Process")'];
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    lines.push(`env(${quoted(name)}) = ${quoted(proxy)}`);
  }
  for (const name of ['NO_PROXY', 'no_proxy']) {
    lines.push(`env(${quoted(name)}) = "localhost,127.0.0.1,::1"`);
  }
  lines.push(`shell.CurrentDirectory = ${quoted(win32.dirname(exe))}`, `shell.Run ${quoted(`"${exe}"`)}, 1, False`);
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Starts the program apart from this process. On Windows the shell is asked to start it:
 * a connector that runs inside a packaged application (the Claude and Codex desktop apps
 * are) would otherwise start it inside that application's own view of the user's folders,
 * where the app would keep a second set of settings nobody else sees. The shell passes no
 * environment on, so with a proxy it is handed a small script that sets it for the app.
 */
export function launch(exe, proxy, env = process.env) {
  // A copy that is a script (a stand-in in a test) is run by the runtime that runs scripts.
  const [command, leading] = commandOf(exe);
  if (leading.length > 0) {
    const through = proxy === undefined ? {} : { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy };
    const script = spawn(command, leading, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...env, ...through } });
    script.on('error', () => undefined);
    script.unref();
    return;
  }
  let target = process.platform === 'win32' ? win32.normalize(exe) : exe;
  let options = { detached: true, stdio: 'ignore' };
  if (process.platform === 'win32' && proxy !== undefined) {
    const script = join(dirname(stateFile(env)), 'launch.vbs');
    mkdirSync(dirname(script), { recursive: true });
    // UTF-16 with a mark, so that a path with other than ASCII letters survives.
    writeFileSync(script, `\ufeff${launcherScript(target, proxy)}`, 'utf16le');
    target = script;
  } else if (proxy !== undefined) {
    options = { ...options, env: { ...env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy } };
  }
  const child = process.platform === 'win32' ? spawn('explorer.exe', [target], options) : spawn(target, [], options);
  child.on('error', () => undefined);
  child.unref();
}

/**
 * Opens the app and resolves to how things stand afterwards, with `opened` (it was asked
 * to start or to come to the front), `was_running`, and `started_with_proxy`: the proxy a
 * copy that was not running was started with (null for none; a copy that ran already keeps
 * whatever it was started with). Waits up to `waitMs` for a started copy to answer.
 */
export async function open({ env = process.env, running = runningExe, ask = ctl, start = launch, proxy = () => proxyFor(env), waitMs = 30000, stepMs = 1000 } = {}) {
  const before = await probe({ env, running, ask });
  if (!before.installed) {
    return { ...before, opened: false, was_running: false };
  }
  const through = before.running === true ? undefined : await proxy();
  start(before.exe, through, env);
  let after = before;
  if (before.running !== true) {
    const until = Date.now() + waitMs;
    do {
      await new Promise((done) => setTimeout(done, stepMs));
      after = await probe({ env, running, ask });
    } while (after.running !== true && Date.now() < until);
    if (after.running !== true) {
      after = { ...after, next_step: `It was started but has not answered within ${Math.round(waitMs / 1000)} seconds. Windows may be asking the user whether to run it (it is not code-signed); ask the user to look at the screen, then call playground_status.` };
    }
  }
  return { ...after, opened: true, was_running: before.running === true, ...(before.running === true ? {} : { started_with_proxy: through ?? null }) };
}
