// Test for the Colab Playground connector's installer: one entry named
// colab-playground in each client's own settings, next to whatever is there, and
// nothing else touched.
//
// Run: node --test test/connectors/colab-playground-install.spec.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const installer = join(repoRoot, 'connectors', 'colab-playground', 'install.mjs');
const base = mkdtempSync(join(tmpdir(), `colab-install-${randomBytes(4).toString('hex')}-`));
const home = join(base, 'home');
const FILE_CLIENTS = ['codex', 'antigravity', 'grok-build', 'cursor'];

async function install(...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [installer, '--home', home, ...args]);
  return stdout;
}

after(async () => {
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('Colab Playground connector installer', { concurrency: false }, () => {
  const codexBefore = ['model = "some-model"', '', '[mcp_servers.acm]', "command = 'node.exe'", "args = ['stdio.mjs', '--client', 'codex']", ''].join('\n');
  const otherServer = { command: 'npx', args: ['some-mcp'] };

  it('skips a client that was never run here', async () => {
    mkdirSync(home, { recursive: true });
    const out = await install(...FILE_CLIENTS);
    assert.equal((out.match(/\[SKIP\]/g) ?? []).length, 4);
    assert.deepEqual(readdirSync(home), []);
  });

  it('adds one entry to each client and keeps everything else', async () => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    mkdirSync(join(home, '.grok'), { recursive: true });
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), codexBefore);
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: otherServer } }, null, 2));
    const out = await install(...FILE_CLIENTS);
    assert.equal((out.match(/\[OK\]/g) ?? []).length, 4, out);

    const codex = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
    assert.ok(codex.startsWith(codexBefore.trimEnd()), 'what was there is kept, the acm entry included');
    assert.match(codex, /\[mcp_servers\.colab-playground\]\ncommand = '[^']+'\nargs = \[\n {2}'[^']*connectors[\\/]colab-playground[\\/]server\.mjs',\n\]/);
    assert.match(readFileSync(join(home, '.grok', 'config.toml'), 'utf8'), /^\[mcp_servers\.colab-playground\]/);
    for (const file of [join(home, '.gemini', 'config', 'mcp_config.json'), join(home, '.cursor', 'mcp.json')]) {
      const entry = JSON.parse(readFileSync(file, 'utf8')).mcpServers['colab-playground'];
      assert.equal(entry.command, process.execPath);
      assert.deepEqual(entry.args, [join(repoRoot, 'connectors', 'colab-playground', 'server.mjs')]);
      // No client's name and no credential: copied into another application's settings it is still right.
      assert.ok(!/--client|token|secret/i.test(JSON.stringify(entry)));
    }
    assert.deepEqual(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.other, otherServer);
    // The file that was changed has a backup; the ones that were created have none.
    assert.equal(readdirSync(join(home, '.codex')).filter((name) => name.includes('.bak-colab-')).length, 1);
    assert.equal(readdirSync(join(home, '.grok')).filter((name) => name.includes('.bak-colab-')).length, 0);
  });

  it('starts as a working MCP server from the installed entry', async () => {
    const entry = JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers['colab-playground'];
    // In a user folder where the app is not installed and none is looked for elsewhere.
    const env = { SystemRoot: process.env.SystemRoot ?? '', PATH: process.env.PATH ?? '', USERPROFILE: join(base, 'nobody'), HOME: join(base, 'nobody'), COLAB_PLAYGROUND_EXE: join(base, 'nobody', 'colab-playground.exe') };
    const agent = new Client({ name: 'installed-entry', version: '0' });
    await agent.connect(new StdioClientTransport({ command: entry.command, args: entry.args, env, stderr: 'ignore' }));
    try {
      assert.deepEqual((await agent.listTools()).tools.map((tool) => tool.name), ['playground_status', 'playground_open']);
      const status = (await agent.callTool({ name: 'playground_status', arguments: {} })).structuredContent;
      assert.deepEqual([status.installed, status.running], [false, false]);
      assert.match(status.next_step, /COLAB_PLAYGROUND_EXE names .* which does not exist/);
    } finally {
      await agent.close();
    }
  });

  it('changes nothing when run again, and removes only its own entry', async () => {
    assert.equal(((await install(...FILE_CLIENTS)).match(/unchanged/g) ?? []).length, 4);
    await install('--remove', ...FILE_CLIENTS);
    assert.equal(readFileSync(join(home, '.codex', 'config.toml'), 'utf8').trimEnd(), codexBefore.trimEnd());
    assert.deepEqual(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers, { other: otherServer });
    assert.deepEqual(JSON.parse(readFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers, {});
    assert.ok(existsSync(join(home, '.grok', 'config.toml')));
    assert.ok(!readFileSync(join(home, '.grok', 'config.toml'), 'utf8').includes('colab-playground'));
  });

  it('refuses a client it does not know', async () => {
    await assert.rejects(install('notepad'), (failure) => failure.code === 2 && /unknown client/.test(failure.stderr));
  });
});
