#!/usr/bin/env node
// Colab Playground connector: an MCP server (stdio) that lets an agent find, open
// and operate the Colab Playground desktop app the user has open.
//
// The app offers its own tools (`colab-playground mcp`), but those never start
// the app and say nothing when it is not installed. This connector adds the two
// things around them and passes the app's own tools through unchanged:
//
//   playground_status   is it installed, does it run, what does it let programs do
//   playground_open     start it, or bring its window to the front
//   ...                 every tool of the app's own MCP server (list_runtimes,
//                       start_runtime, run_code, ...), asked of the running app,
//                       so the window shows what happens
//
// What programs may do is decided in the app, by the user (Settings > Command
// line): the connector cannot turn that on, and tells the agent to ask.
//
//   node connectors/colab-playground/server.mjs
//
// Environment:
//   COLAB_PLAYGROUND_EXE            the program file, when it is kept where it is not found
//   COLAB_PLAYGROUND_REQUIRE_NAME   "off" lets start_runtime run without a session name
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { pathToFileURL } from 'node:url';
import { SETTINGS_PATH, ctl, findExe, probe, runningExe } from './locate.mjs';
import { launch, open } from './open.mjs';

export const VERSION = '0.1.0';

export const INSTRUCTIONS = [
  'Colab Playground is a desktop app on the user\'s computer for managing Google Colab accounts, CPU/GPU/TPU runtimes under cost limits, port forwarding, and code execution. These tools act on the user\'s open app window so activity stays visible.',
  'Start with playground_status. If the app is closed, call playground_open. When control or changes are disabled, only the user can enable them under Settings > Command line in the app; ask the user directly.',
  'Mutating tools accept yes: omitting it returns a dry-run preview without making changes. Review the preview, then call again with yes true and track the returned operation via get_operation.',
  'Active runtimes consume compute units continuously while running or idle. Assign every runtime a descriptive name and stop runtimes once work finishes.',
].join(' ');

const OWN_TOOLS = [
  {
    name: 'playground_status',
    description: 'Read-only status check reporting whether Colab Playground is installed and running, current command-line permissions (control for reads, changes for mutations), and next_step instructions. Never launches the app.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Colab Playground: status', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'playground_open',
    description: 'Launch Colab Playground on the host computer (forwarding configured HTTP proxy settings) or focus its open window, then wait until it responds. Returns the same fields as playground_status plus opened, was_running, and started_with_proxy for newly launched instances. Starts no runtime.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Colab Playground: open', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const refused = (code, message) => ({ ...text({ ok: false, error: { code, message } }), isError: true });

/** What to tell an agent after the app refused, by the app's own code. */
const HINTS = {
  not_running: 'Colab Playground is not running: call playground_open, then try again.',
  control_off: `Control from the command line is off in the app. Only the user can turn it on (${SETTINGS_PATH}: "Allow control from the command line"). Ask the user; do not try to change it yourself.`,
  changes_off: `Changes from the command line are off in the app. Only the user can allow them (${SETTINGS_PATH}: "Also allow changes"). Ask the user; do not try to change it yourself.`,
  unsupported_version: 'The app was updated while it ran. Ask the user to restart Colab Playground (or call playground_open after it was quit).',
  wrong_backend: 'The app was updated while it ran. Ask the user to restart Colab Playground.',
};

/**
 * The connector as an MCP server that is not yet connected to a transport.
 * `deps` lets a test stand in for the program: findExe, probe, open, and `connect(exe)`,
 * which resolves to a client of the app's own MCP server.
 */
export function createConnector({ env = process.env, deps = {} } = {}) {
  const requireName = String(env.COLAB_PLAYGROUND_REQUIRE_NAME ?? '').toLowerCase() !== 'off';
  const find = deps.findExe ?? (() => findExe({ env, running: runningExe }));
  const look = deps.probe ?? (() => probe({ env, running: runningExe, ask: ctl }));
  const start = deps.open ?? (() => open({ env, running: runningExe, ask: ctl, start: launch }));
  const connect = deps.connect ?? (async (exe) => {
    const client = new Client({ name: 'colab-playground-connector', version: VERSION });
    await client.connect(new StdioClientTransport({ command: exe, args: ['mcp'], env: { ...env }, stderr: 'ignore' }));
    return client;
  });

  const server = new Server({ name: 'colab-playground-connector', version: VERSION }, { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS });
  let upstream; // {exe, client, tools} of the app's own MCP server, once it could be started
  let pending;

  /**
   * The app's own MCP server, started when the program is there: {exe, client, tools}. When
   * the program is not found it is {missing: true}, and when its tool server could not be
   * started or asked, {failed: why}; neither is kept, so the next call tries again.
   */
  async function app() {
    if (upstream !== undefined) {
      return upstream;
    }
    pending ??= (async () => {
      const { exe } = find();
      if (exe === undefined) {
        return { missing: true };
      }
      const client = await connect(exe);
      const drop = () => {
        if (upstream?.client === client) {
          upstream = undefined;
        }
      };
      client.onclose = drop;
      client.onerror = () => undefined;
      const listed = await client.listTools();
      upstream = { exe, client, tools: listed.tools.filter((tool) => !OWN_TOOLS.some((own) => own.name === tool.name)) };
      return upstream;
    })().catch((failure) => ({ failed: String(failure?.message ?? failure).slice(0, 200) })).finally(() => {
      pending = undefined;
    });
    return pending;
  }

  /** After the program was found for the first time, the client is told that there are more tools now. */
  async function announceIfNew(hadTools) {
    if (!hadTools && (await app()).tools !== undefined) {
      await server.sendToolListChanged().catch(() => undefined);
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...OWN_TOOLS, ...((await app()).tools ?? [])] }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    if (name === 'playground_status' || name === 'playground_open') {
      const hadTools = upstream !== undefined;
      const report = await (name === 'playground_status' ? look() : start());
      await announceIfNew(hadTools);
      return text(report);
    }
    const target = await app();
    if (target.missing) {
      return refused('not_installed', 'Colab Playground was not found on this computer, so its tools are not available. Call playground_status for what to do.');
    }
    if (target.failed !== undefined) {
      return refused('no_answer', `Colab Playground's own tool server could not be started (${target.failed}). Call playground_status.`);
    }
    if (!target.tools.some((tool) => tool.name === name)) {
      return refused('unknown_tool', `Colab Playground has no tool named ${name}.`);
    }
    if (name === 'start_runtime' && requireName && (typeof args.name !== 'string' || args.name.trim() === '' || /^(unknown|unnamed|untitled)$/i.test(args.name.trim()))) {
      return refused('name_required', 'Give the runtime a name that says what it is for (name), also for a preview: runtimes without a meaningful name are not started here.');
    }
    let result;
    try {
      result = await target.client.callTool({ name, arguments: args });
    } catch (failure) {
      upstream = undefined;
      return refused('no_answer', `Colab Playground's own tool server did not answer (${String(failure?.message ?? failure).slice(0, 200)}). Call playground_status.`);
    }
    const hint = result.isError ? HINTS[result.structuredContent?.error?.code] : undefined;
    return hint === undefined ? result : { ...result, content: [...(result.content ?? []), { type: 'text', text: hint }] };
  });

  return {
    server,
    async close() {
      await upstream?.client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const connector = createConnector();
  await connector.server.connect(new StdioServerTransport());
  const end = () => connector.close().finally(() => process.exit(0));
  process.stdin.on('close', end);
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
}
