// Stand-in for the sign-in tools of this computer (colab-cli history, connect-once.ps1
// auth-flow, colab_vm_auth.sh), for test/mcp/colab-auth.spec.mjs. Driven by files in
// FAKE_AUTH_DIR:
//   history-<runtime>.jsonl   what `history <runtime>` prints
//   drive-result              the RESULT= code a Drive sign-in ends with (default SUCCESS)
//   vm-result                 the lines a VM authorization prints (default a success)
//   delay-ms                  how long each sign-in takes (default 300)
// Every sign-in appends "start|end <kind> <what> <time>" to runs.log, and a Drive sign-in
// also the link it was handed to links.log, so that the spec sees order and content.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.FAKE_AUTH_DIR;
const read = (name, otherwise) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : otherwise);
const log = (line) => appendFileSync(join(dir, 'runs.log'), `${line} ${Date.now()}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const [kind, first, second] = process.argv.slice(2);
const delay = Number(read('delay-ms', '300'));

if (kind === 'history') {
  process.stdout.write(read(`history-${first}.jsonl`, ''));
} else if (kind === 'drive') {
  log(`start drive ${first}`);
  appendFileSync(join(dir, 'links.log'), `${readFileSync(first, 'utf8').trim()}\n`);
  await sleep(delay);
  console.log('STEP=open_provided_url');
  console.log(`RESULT=${read('drive-result', 'SUCCESS').trim()}`);
  log('end drive');
} else if (kind === 'vm') {
  log(`start vm ${first}${second ? ` ${second}` : ''}`);
  await sleep(delay);
  console.log(read('vm-result', 'DRIVE_API_OK files=3\nVM_AUTH=SUCCESS').trim());
  log('end vm');
} else {
  process.exitCode = 2;
}
