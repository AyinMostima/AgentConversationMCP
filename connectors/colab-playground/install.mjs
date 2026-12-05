#!/usr/bin/env node
// Adds the Colab Playground connector, as the MCP server "colab-playground", to
// the user-level configuration of the desktop clients:
//
//   claude       %USERPROFILE%\.claude.json, written by Claude's own command line
//   codex        %USERPROFILE%\.codex\config.toml
//   antigravity  %USERPROFILE%\.gemini\config\mcp_config.json
//   grok-build   %USERPROFILE%\.grok\config.toml
//   cursor       %USERPROFILE%\.cursor\mcp.json
//
//   node connectors/colab-playground/install.mjs [clients...]            default: all five
//   node connectors/colab-playground/install.mjs --remove [clients...]
//
// Options: --home DIR (default: the user's home directory)
//
// Only the entry named colab-playground is added, replaced or removed. A file is
// backed up next to itself (.bak-colab-<time>) before its content changes. The
// entry names no client and carries no credential, so a tool that copies it into
// another application's settings does no harm.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = 'colab-playground';
const argv = process.argv.slice(2);
const homeAt = argv.indexOf('--home');
const customHome = homeAt === -1 ? undefined : argv.splice(homeAt, 2)[1];
if (homeAt !== -1 && customHome === undefined) {
  console.error('[ERROR] --home needs a value');
  process.exit(2);
}
const home = resolve(customHome ?? homedir());
const remove = argv.includes('--remove');
const CLIENTS = ['claude', 'codex', 'antigravity', 'grok-build', 'cursor'];
const named = argv.filter((value) => value !== '--remove');
const unknown = named.filter((value) => !CLIENTS.includes(value));
if (unknown.length > 0) {
  console.error(`[ERROR] unknown client or option: ${unknown.join(', ')}. Clients: ${CLIENTS.join(', ')}`);
  process.exit(2);
}
const targets = named.length > 0 ? named : CLIENTS;

const node = process.execPath;
const server = join(dirname(fileURLToPath(import.meta.url)), 'server.mjs');
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');

/** Writes `text` to `file` when it differs, keeping the previous content in a backup. */
function save(file, text) {
  const before = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  if (before === text) {
    return 'unchanged';
  }
  if (before !== undefined) {
    copyFileSync(file, `${file}.bak-colab-${stamp}`);
  }
  writeFileSync(file, text);
  return before === undefined ? 'created' : `updated, backup ${file}.bak-colab-${stamp}`;
}

/** A TOML settings file with a table per server (Codex, Grok Build): ours is replaced or taken out, the rest stays as it is. */
function tomlEntry(folder, application) {
  if (!existsSync(folder)) {
    return `skipped, ${folder} does not exist (${application} has not been run on this account)`;
  }
  const file = join(folder, 'config.toml');
  const original = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = [];
  let skipping = false;
  for (const line of original.split(/\r?\n/)) {
    const header = /^\s*\[\[?([^\]]+)\]\]?\s*(#.*)?$/.exec(line);
    if (header !== null) {
      const table = header[1].trim();
      skipping = table === `mcp_servers.${NAME}` || table.startsWith(`mcp_servers.${NAME}.`);
    }
    if (!skipping) {
      lines.push(line);
    }
  }
  while (lines.length > 0 && lines.at(-1).trim() === '') {
    lines.pop();
  }
  if (!remove) {
    // Literal strings ('...') keep Windows backslashes as they are.
    lines.push(...(lines.length > 0 ? [''] : []), `[mcp_servers.${NAME}]`, `command = '${node}'`, 'args = [', `  '${server}',`, ']');
  }
  return `${file} ${save(file, `${lines.join(eol)}${eol}`)}`;
}

/** A JSON settings file with the servers under mcpServers (Antigravity, Cursor). */
function jsonEntry(folder, name, application) {
  if (!existsSync(folder)) {
    return `skipped, ${folder} does not exist (${application} has not been run on this account)`;
  }
  const file = join(folder, name);
  const original = existsSync(file) ? readFileSync(file, 'utf8').replace(/^﻿/, '') : '';
  // A file that is not valid JSON is left alone: JSON.parse throws and the run reports it.
  const config = original.trim() === '' ? {} : JSON.parse(original);
  const servers = typeof config.mcpServers === 'object' && config.mcpServers !== null ? config.mcpServers : {};
  delete servers[NAME];
  if (!remove) {
    servers[NAME] = { command: node, args: [server] };
  }
  return `${file} ${save(file, `${JSON.stringify({ ...config, mcpServers: servers }, null, 2)}\n`)}`;
}

function claude() {
  // Claude keeps user-level servers in a file it rewrites itself, so its own command line makes the change.
  const cli = [join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), join(home, '.local', 'bin', 'claude.exe')].find((candidate) => existsSync(candidate));
  if (cli === undefined) {
    return `skipped, Claude's command line was not found; add it by hand with:\n    claude mcp add ${NAME} --scope user -- "${node}" "${server}"`;
  }
  const run = (args) => execFileSync(cli, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: customHome === undefined ? process.env : { ...process.env, USERPROFILE: home, HOME: home } });
  if (new RegExp(`^${NAME}:`, 'm').test(run(['mcp', 'list']))) {
    run(['mcp', 'remove', NAME, '--scope', 'user']);
  }
  if (remove) {
    return `${join(home, '.claude.json')} entry removed`;
  }
  run(['mcp', 'add', NAME, '--scope', 'user', '--', node, server]);
  return `${join(home, '.claude.json')} updated through "claude mcp add --scope user"`;
}

const steps = {
  claude,
  codex: () => tomlEntry(join(home, '.codex'), 'Codex'),
  antigravity: () => jsonEntry(join(home, '.gemini', 'config'), 'mcp_config.json', 'Antigravity'),
  'grok-build': () => tomlEntry(process.env.GROK_HOME && process.env.GROK_HOME !== '' && customHome === undefined ? process.env.GROK_HOME : join(home, '.grok'), 'Grok Build'),
  cursor: () => jsonEntry(join(home, '.cursor'), 'mcp.json', 'Cursor'),
};
let failed = false;
for (const client of targets) {
  try {
    const outcome = steps[client]();
    console.log(`${outcome.startsWith('skipped') ? '[SKIP]' : '[OK]'} ${client}: ${outcome}`);
  } catch (error) {
    failed = true;
    console.error(`[ERROR] ${client}: ${String(error.stderr ?? '').trim() || error.message}`);
  }
}
if (!remove && !failed) {
  console.log('\nRestart each client completely: the tools named playground_* and the app\'s own are there afterwards.');
}
process.exit(failed ? 1 : 0);
