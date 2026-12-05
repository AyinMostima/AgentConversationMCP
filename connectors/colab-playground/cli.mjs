#!/usr/bin/env node
// Colab Playground connector, for people and scripts: one line of JSON per command.
//
//   node connectors/colab-playground/cli.mjs status   is it installed, running, and what it allows
//   node connectors/colab-playground/cli.mjs open     start it or bring its window to the front
//
// Exit code 0 when the question could be answered (also when the answer is "not
// installed"), 2 for a wrong command line.
import { probe } from './locate.mjs';
import { open } from './open.mjs';

const [command, ...rest] = process.argv.slice(2);
if (rest.length > 0 || !['status', 'open'].includes(command)) {
  process.stderr.write('usage: cli.mjs status | open\n');
  process.exit(2);
}
const report = command === 'status' ? await probe() : await open();
process.stdout.write(`${JSON.stringify(report)}\n`);
