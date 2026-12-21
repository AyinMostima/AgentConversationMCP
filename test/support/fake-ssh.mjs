import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.FAKE_SSH_DIR;
if (!dir) {
  process.exit(2);
}

const input = await new Promise((resolve) => {
  let value = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    value += chunk;
  });
  process.stdin.on('end', () => resolve(value));
});

const argv = process.argv.slice(2);
appendFileSync(join(dir, 'calls.log'), `${JSON.stringify({ argv, stdin: input })}\n`);

function controlValue(name, fallback) {
  const path = join(dir, name);
  if (!existsSync(path)) {
    return fallback;
  }
  const value = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
  return Number.isFinite(value) ? value : fallback;
}

function outputValue(name, fallback) {
  const path = join(dir, name);
  return existsSync(path) ? readFileSync(path, 'utf8') : fallback;
}

let text = '';
let code = 0;
if (/CONF=PRESENT/.test(input)) {
  // Whether a Drive credential is on the instance (before a snapshot).
  text = outputValue('conf.out', 'CONF=NONE\n');
  code = 0;
} else if (/nvidia-smi/.test(input)) {
  text = outputValue('nvidia.out', '0\n');
  code = controlValue('nvidia.exit', 0);
} else if (/drive-mount\.sh|DRIVE_MOUNT=NO_FUSE|rclone mount/.test(input)) {
  text = outputValue('mount.out', 'DRIVE_MOUNT=FUSE\n');
  code = controlValue('mount.exit', 0);
} else if (/drive-unmount\.sh|DRIVE_DRAINED|vfs\/stats/.test(input)) {
  text = outputValue('unmount.out', 'DRIVE_DRAINED=YES\n');
  code = controlValue('unmount.exit', 0);
  await new Promise((done) => { setTimeout(done, controlValue('unmount.wait', 0)); });
} else {
  text = outputValue('default.out', '');
  code = controlValue('default.exit', 0);
}

process.stdout.write(text);
process.exitCode = code;
