// Stands in for ssh to the supercomputer: a bash in WSL Ubuntu with its own home folder and the
// Slurm commands of slurm.py. FAKE_HPC_DIR holds the log of logins and, when a test wants the
// login refused, `refuse` with what ssh would print.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.FAKE_HPC_DIR;
const argv = process.argv.slice(2);
appendFileSync(join(dir, 'logins.log'), `${JSON.stringify(argv)}\n`);
if (existsSync(join(dir, 'refuse'))) {
  process.stderr.write(readFileSync(join(dir, 'refuse'), 'utf8'));
  process.exit(255);
}
const there = process.env.FAKE_HPC_ROOT;
const child = spawn('wsl', ['-d', 'Ubuntu', '-e', 'env', `HOME=${there}/home`, `PATH=${there}/bin:/usr/bin:/bin`, ...(process.env.FAKE_HPC_CERT ? [`SSL_CERT_FILE=${process.env.FAKE_HPC_CERT}`] : []), 'bash', '--norc'], { stdio: 'inherit', windowsHide: true });
child.on('close', (code) => process.exit(code ?? 255));
