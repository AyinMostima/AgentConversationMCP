// Stands in for ssh to the operator's upload server: a bash in WSL Ubuntu with its own home folder.
// FAKE_VPS_DIR holds the log of what ssh was called with and, when a test wants the login refused,
// `refuse` with what ssh would print. -R is real: rclone there reaches a port of this computer.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.env.FAKE_VPS_DIR;
const there = process.env.FAKE_VPS_ROOT;
const argv = process.argv.slice(2);
appendFileSync(join(dir, 'vps.log'), `${JSON.stringify(argv)}\n`);
if (existsSync(join(dir, 'refuse'))) {
  process.stderr.write(readFileSync(join(dir, 'refuse'), 'utf8'));
  process.exit(255);
}
const wsl = (args, options) => spawn('wsl', ['-d', 'Ubuntu', '-e', ...args], { windowsHide: true, ...options });
const forward = argv.includes('-R') && !existsSync(join(dir, 'notunnel')) ? argv[argv.indexOf('-R') + 1].split(':') : undefined;
let tunnel;
if (forward) {
  const here = dirname(fileURLToPath(import.meta.url));
  const script = `/mnt/${here[0].toLowerCase()}${here.slice(2).replaceAll('\\', '/')}/tunnel.py`;
  tunnel = wsl(['python3', script, forward[1]], { stdio: ['pipe', 'pipe', 'inherit'] });
  const control = await new Promise((done) => {
    tunnel.stdout.once('data', (data) => done(Number(String(data))));
    tunnel.once('close', () => done(0));
  });
  // WSL cannot call this computer, so this end calls: each connection waits there for a caller.
  const stand = (up = () => undefined) => {
    const far = connect(control, '127.0.0.1', up);
    // A new port there shows here a moment later.
    far.once('error', () => setTimeout(stand, 100, up));
    far.once('data', (first) => {
      stand();
      const near = connect(Number(forward[3]), '127.0.0.1');
      near.on('error', () => far.destroy());
      near.write(first);
      far.pipe(near).pipe(far);
    });
  };
  // A port that is taken there: ssh says so and goes on.
  if (control > 0) await new Promise((done) => { stand(done); });
  else process.stderr.write('Warning: remote port forwarding failed for listen port\n');
}
const child = wsl(['env', '-i', `HOME=${there}/home`, `PATH=${there}/bin:/usr/bin:/bin`, 'LANG=C.UTF-8', ...argv.slice(argv.lastIndexOf('bash'))], { stdio: 'inherit' });
child.on('close', (code) => {
  tunnel?.kill();
  process.exit(code ?? 255);
});
