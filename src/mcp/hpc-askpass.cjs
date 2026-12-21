// What ssh runs to be told a password (SSH_ASKPASS). ssh starts node with its question as the only
// argument; this file comes in before it (NODE_OPTIONS --require) and ends the process, so that the
// question, which the other side words, is never run or passed to a shell.
'use strict';
const { spawnSync } = require('child_process');
const { connect } = require('net');

if (process.env.AGORA_ASK_PROMPT === undefined) {
  const { NODE_OPTIONS, ...env } = process.env;
  // A process of its own, waited for: a required file cannot itself wait for an answer.
  const asked = spawnSync(process.execPath, [__filename], { env: { ...env, AGORA_ASK_PROMPT: process.argv.slice(1).join(' ').slice(-500) }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 40000 });
  if (asked.status === 0) process.stdout.write(asked.stdout);
  process.exit(asked.status === 0 ? 0 : 1);
}
const socket = connect(process.env.AGORA_ASK_PIPE);
let text = '';
socket.on('connect', () => socket.write(`${JSON.stringify({ token: process.env.AGORA_ASK_TOKEN, prompt: process.env.AGORA_ASK_PROMPT })}\n`));
socket.on('data', (chunk) => { text += chunk; });
socket.on('error', () => process.exit(1));
socket.on('end', () => {
  const told = JSON.parse(text || '{}');
  if (!told.ok) process.exit(1);
  process.stdout.write(`${told.value}\n`, () => process.exit(0));
});
