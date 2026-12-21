// Asks the person at this computer for a file, in the system's own window. A page in a browser
// never learns where a chosen file lies; the service can ask for it and is told the full path.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

// The owner window is there so that the dialog comes to the front: a service has none of its own.
const SCRIPT = String.raw`
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; Width = 1; Height = 1; StartPosition = 'CenterScreen' }
$owner.Show(); $owner.Show(); $owner.Activate()
$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = $env:ACM_PICK_TITLE
$dialog.Filter = $env:ACM_PICK_FILTER
$dialog.InitialDirectory = $env:ACM_PICK_FOLDER
if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { 'PICKED=' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.FileName)) } else { 'PICKED=' }
$owner.Dispose()`;
const WAIT_MS = 5 * 60_000;

let open;

/**
 * The full path of the file that was chosen, or null when the window was closed. `at` is the file
 * chosen before: the window opens in its folder. One window at a time.
 */
export function pickFile({ title = '', filter = '*.*|*.*', at = '', env = process.env } = {}) {
  if (open) throw Object.assign(new Error('a window to choose a file is open already on this computer'), { code: 'BUSY' });
  const own = env.ACM_PICK_COMMAND ? JSON.parse(env.ACM_PICK_COMMAND) : undefined;
  if (own === undefined && process.platform !== 'win32') throw Object.assign(new Error('files are chosen in a window on Windows only: enter the path'), { code: 'NOT_SUPPORTED' });
  const [program, ...args] = own ?? ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')];
  // Where nothing better is known, Windows opens the folder that was used last.
  const ssh = join(env.USERPROFILE ?? homedir(), '.ssh');
  const folder = isAbsolute(at) && existsSync(dirname(at)) ? dirname(at) : existsSync(ssh) && readdirSync(ssh).some((name) => name.startsWith('id_')) ? ssh : '';
  open = new Promise((done, fail) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: WAIT_MS, env: { ...env, ACM_PICK_TITLE: title, ACM_PICK_FILTER: filter, ACM_PICK_FOLDER: folder } });
    let told = '';
    child.stdout.on('data', (data) => { told += data; });
    child.on('error', fail);
    child.on('close', (code, signal) => {
      const found = /^PICKED=([A-Za-z0-9+/=]*)\s*$/m.exec(told);
      if (found) done(found[1] === '' ? null : Buffer.from(found[1], 'base64').toString('utf8'));
      else if (signal) done(null);
      else fail(new Error(`the window to choose a file could not be opened (exit ${code})`));
    });
  }).finally(() => { open = undefined; });
  return open;
}
