// Stands where ssh would: bash on a supercomputer host, over a login that is open in Tabby.
//   node tabby-pipe.mjs <bridge.json> <host> <user>
// Standard input and output are those of the shell there. Why it could not be had goes to
// standard error in the words hpc-shell.mjs knows.
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';

const [file, host, user] = process.argv.slice(2);
const fail = (line) => {
  process.stderr.write(`${line}\n`, () => process.exit(255));
};
let bridge;
try {
  bridge = JSON.parse(readFileSync(file, 'utf8'));
} catch {
  fail('tabby: not set up');
}
if (bridge) {
  const socket = connect({ path: bridge.pipe, allowHalfOpen: true });
  let open = false;
  let head = Buffer.alloc(0);
  socket.on('connect', () => socket.write(`${JSON.stringify({ token: bridge.token, op: 'shell', host, user })}\n`));
  socket.on('error', (error) => fail(open ? `tabby: connection lost (${error.code})` : `tabby: not running (${error.code})`));
  socket.on('data', (chunk) => {
    if (open) {
      if (!process.stdout.write(chunk)) {
        socket.pause();
        process.stdout.once('drain', () => socket.resume());
      }
      return;
    }
    head = Buffer.concat([head, chunk]);
    const at = head.indexOf(10);
    if (at < 0) return;
    const told = JSON.parse(head.subarray(0, at).toString('utf8'));
    if (!told.ok) {
      fail(`tabby: ${told.code === 'NO_SESSION' ? 'no session: ' : 'refused: '}${told.error}`);
      return;
    }
    open = true;
    if (head.length > at + 1) process.stdout.write(head.subarray(at + 1));
    process.stdin.pipe(socket);
  });
  socket.on('end', () => process.exit(0));
  socket.on('close', () => process.exit(open ? 0 : 255));
}
