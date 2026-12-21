// Desktop programs beside this service that it works with: Colab Playground (Google Colab
// accounts and runtimes) and Cockpit Tools (several accounts of one application). When
// the service is started, each one that is installed and does not run is started too,
// unless the operator switched that off for it (settings autostart_colab,
// autostart_cockpit; on by default). A program that is not installed is left alone, and
// one that runs already is not touched: its window is not brought to the front.
//
//   ACM_COCKPIT_APP   Cockpit Tools' program file, when it is kept where it is not found
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, win32 } from 'node:path';

const windows = process.platform === 'win32';
const COCKPIT_PROGRAM = windows ? 'cockpit-tools.exe' : 'cockpit-tools';

// One question to Windows: the program file of the copy that runs, and the folder its
// installer registered (the list "Installed apps" shows).
const LOOK = String.raw`[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$running = (Get-Process cockpit-tools -ErrorAction SilentlyContinue | Select-Object -First 1).Path
$installed = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Cockpit Tools*' } | Select-Object -First 1).InstallLocation
ConvertTo-Json -Compress @{ running = [string]$running; installed = [string]$installed }`;

/** Where Cockpit Tools is, as the system says: {running, installed}, each a program file or undefined. */
export function cockpitLook() {
  if (!windows) {
    return Promise.resolve({});
  }
  return new Promise((done) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LOOK], { timeout: 15_000, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      try {
        const found = error ? {} : JSON.parse(String(stdout).trim());
        const folder = String(found.installed ?? '').replace(/^"|"$/g, '').trim();
        done({
          running: found.running ? String(found.running) : undefined,
          installed: folder === '' ? undefined : join(folder, COCKPIT_PROGRAM),
        });
      } catch {
        done({});
      }
    });
  });
}

function usualPlaces(env) {
  if (windows) {
    return [
      ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'Cockpit Tools', COCKPIT_PROGRAM), join(env.LOCALAPPDATA, 'Cockpit Tools', COCKPIT_PROGRAM)] : []),
      ...(env.ProgramFiles ? [join(env.ProgramFiles, 'Cockpit Tools', COCKPIT_PROGRAM)] : []),
    ];
  }
  return ['/Applications/Cockpit Tools.app/Contents/MacOS/cockpit-tools', '/usr/bin/cockpit-tools', join(env.HOME ?? homedir(), '.local', 'bin', 'cockpit-tools')];
}

/**
 * Cockpit Tools on this computer: {installed, exe, running}. It is found where
 * ACM_COCKPIT_APP says; else where the running copy runs from, where its installer
 * registered it, where it was found last time (kept in the service's data folder), or in
 * a usual place.
 */
export async function cockpitState({ env = process.env, dataDir, look = cockpitLook } = {}) {
  const named = (env.ACM_COCKPIT_APP ?? '').trim();
  const seen = await look();
  const running = seen.running !== undefined && existsSync(seen.running) ? seen.running : undefined;
  if (named !== '') {
    // A named file that is not there is not installed here, whatever else runs on the machine.
    return { installed: existsSync(named), exe: existsSync(named) ? named : null, running: existsSync(named) && running !== undefined };
  }
  const stateFile = dataDir === undefined ? undefined : join(dataDir, 'companions.json');
  let remembered;
  try {
    remembered = stateFile === undefined ? undefined : JSON.parse(readFileSync(stateFile, 'utf8')).cockpit;
  } catch {
    remembered = undefined;
  }
  const found = [running, seen.installed, remembered, ...usualPlaces(env)].find((candidate) => typeof candidate === 'string' && candidate !== '' && existsSync(candidate));
  if (found !== undefined && found !== remembered && stateFile !== undefined) {
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, `${JSON.stringify({ cockpit: found }, null, 1)}\n`);
    } catch {
      // Remembering saves a search next time; nothing depends on it.
    }
  }
  return { installed: found !== undefined, exe: found ?? null, running: running !== undefined };
}

/** Starts a program apart from this process; on Windows the shell is asked to, so that it runs as the user starts it. */
export async function launchProgram(exe) {
  const child = windows ? spawn('explorer.exe', [win32.normalize(exe)], { detached: true, stdio: 'ignore' }) : spawn(exe, [], { detached: true, stdio: 'ignore' });
  // A failed spawn can report its error after spawn() returns.
  await once(child, 'spawn');
  child.unref();
}

/**
 * The connector of Colab Playground, or undefined where it is not part of the installation:
 * {probe(), open()}.
 */
async function colabConnector() {
  try {
    const [locate, opener] = await Promise.all([import('../../connectors/colab-playground/locate.mjs'), import('../../connectors/colab-playground/open.mjs')]);
    return { probe: () => locate.probe(), open: () => opener.open() };
  } catch {
    return undefined;
  }
}

/**
 * How the programs beside the service stand: {colab: {installed, running}, cockpit:
 * {installed, running}}. `deps` stands in for the programs in a test: {colab: {probe, open},
 * cockpit: {state, launch}}.
 */
export async function companionsState({ env = process.env, dataDir, deps = {} } = {}) {
  const colab = deps.colab ?? (await colabConnector());
  const [colabStatus, cockpit] = await Promise.all([
    colab === undefined ? Promise.resolve({ installed: false, running: false }) : colab.probe().catch(() => ({ installed: false, running: null })),
    (deps.cockpit?.state ?? (() => cockpitState({ env, dataDir })))().catch(() => ({ installed: false, running: false })),
  ]);
  return {
    colab: { installed: colabStatus.installed === true, running: colabStatus.running === true },
    cockpit: { installed: cockpit.installed === true, running: cockpit.running === true },
  };
}

/**
 * Starts the programs that are installed, do not run, and are not switched off in
 * `settings` ({autostart_colab, autostart_cockpit}; a missing one counts as on). Resolves to
 * the names of those it started.
 */
export async function startCompanions({ settings = {}, env = process.env, dataDir, say = () => undefined, deps = {} } = {}) {
  const started = [];
  if (settings.autostart_colab !== false) {
    const colab = deps.colab ?? (await colabConnector());
    try {
      const status = colab === undefined ? { installed: false } : await colab.probe();
      // Only a copy that is known not to run is started: one that could not be asked may be running.
      if (status.installed === true && status.running === false) {
        const after = await colab.open();
        started.push('colab');
        say(`Colab Playground was started with the service${after?.running === true ? '' : ' (it has not answered yet)'}`);
      }
    } catch (error) {
      say(`Colab Playground could not be started with the service: ${String(error.message ?? error).slice(0, 160)}`);
    }
  }
  if (settings.autostart_cockpit !== false) {
    try {
      const cockpit = await (deps.cockpit?.state ?? (() => cockpitState({ env, dataDir })))();
      if (cockpit.installed === true && cockpit.running === false && cockpit.exe) {
        await (deps.cockpit?.launch ?? launchProgram)(cockpit.exe);
        started.push('cockpit');
        say('Cockpit Tools was started with the service');
      }
    } catch (error) {
      say(`Cockpit Tools could not be started with the service: ${String(error.message ?? error).slice(0, 160)}`);
    }
  }
  return started;
}
