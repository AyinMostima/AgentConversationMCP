// The running Colab Playground app as an object a program can ask: the app's own tool
// server (`colab-playground mcp`), started when the program file is there and kept for
// the next question. Used by the connector's MCP server and by anything else on this
// computer that operates the app (the conversation service does, for its sessions).
//
// Nothing here starts a runtime or changes a setting by itself: every change is one of
// the app's own tools, asked for by the caller, and the app decides whether programs may.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SETTINGS_PATH, commandOf, ctl, findExe, probe, runningExe } from './locate.mjs';
import { launch, open } from './open.mjs';

/** What to tell an agent after the app refused, by the app's own code. */
export const HINTS = {
  not_running: 'Colab Playground is not running: call playground_open, then try again.',
  control_off: `Control from the command line is off in the app. Only the user can turn it on (${SETTINGS_PATH}: "Allow control from the command line"). Ask the user; do not try to change it yourself.`,
  changes_off: `Changes from the command line are off in the app. Only the user can allow them (${SETTINGS_PATH}: "Also allow changes"). Ask the user; do not try to change it yourself.`,
  unsupported_version: 'The app was updated while it ran. Ask the user to restart Colab Playground (or call playground_open after it was quit).',
  wrong_backend: 'The app was updated while it ran. Ask the user to restart Colab Playground.',
};

/**
 * The app's own tool server, started on first use: `get()` resolves to {exe, client, tools},
 * to {missing: true} when the program is not found, or to {failed: why} when its tool server
 * could not be started or asked; neither of the last two is kept, so the next call tries
 * again. `deps` lets a test stand in for the program: findExe, and `connect(exe)`, which
 * resolves to a client of the app's own MCP server. `skip` names tools that are not passed on.
 */
export function createUpstream({ env = process.env, deps = {}, skip = [], name = 'colab-playground-connector', version = '0.1.0' } = {}) {
  const find = deps.findExe ?? (() => findExe({ env, running: runningExe }));
  const connect = deps.connect ?? (async (exe) => {
    const client = new Client({ name, version });
    const [command, args] = commandOf(exe);
    await client.connect(new StdioClientTransport({ command, args: [...args, 'mcp'], env: { ...env }, stderr: 'ignore' }));
    return client;
  });
  let upstream;
  let pending;

  async function get() {
    if (upstream !== undefined) {
      return upstream;
    }
    pending ??= (async () => {
      const { exe } = find();
      if (exe === undefined) {
        return { missing: true };
      }
      const client = await connect(exe);
      client.onclose = () => {
        if (upstream?.client === client) {
          upstream = undefined;
        }
      };
      client.onerror = () => undefined;
      const listed = await client.listTools();
      upstream = { exe, client, tools: listed.tools.filter((tool) => !skip.includes(tool.name)) };
      return upstream;
    })().catch((failure) => ({ failed: String(failure?.message ?? failure).slice(0, 200) })).finally(() => {
      pending = undefined;
    });
    return pending;
  }

  return {
    get,
    /** Whether the tool server is up now, without starting it. */
    known: () => upstream !== undefined,
    drop() {
      upstream = undefined;
    },
    async close() {
      await upstream?.client.close().catch(() => undefined);
      upstream = undefined;
    },
  };
}

/**
 * The app for a program that wants plain answers instead of MCP results:
 *
 *   status()            how it stands (see probe): installed, running, control, changes, next_step
 *   open()              start it or bring its window to the front
 *   tools()             the names of the app's own tools, [] while it cannot be asked
 *   call(name, args)    one of the app's own tools: {ok: true, data} or
 *                       {ok: false, error: {code, message}, hint?}
 */
export function createApp({ env = process.env, deps = {} } = {}) {
  const upstream = createUpstream({ env, deps, name: 'colab-playground-app' });
  const look = deps.probe ?? (() => probe({ env, running: runningExe, ask: ctl }));
  const start = deps.open ?? (() => open({ env, running: runningExe, ask: ctl, start: launch }));
  const refused = (code, message) => ({ ok: false, error: { code, message }, ...(HINTS[code] === undefined ? {} : { hint: HINTS[code] }) });

  return {
    status: () => look(),
    open: () => start(),
    async tools() {
      return ((await upstream.get()).tools ?? []).map((tool) => tool.name);
    },
    async call(name, args = {}) {
      const target = await upstream.get();
      if (target.missing) {
        return refused('not_installed', 'Colab Playground was not found on this computer.');
      }
      if (target.failed !== undefined) {
        return refused('no_answer', `Colab Playground's own tool server could not be started (${target.failed}).`);
      }
      if (!target.tools.some((tool) => tool.name === name)) {
        return refused('unknown_tool', `Colab Playground has no tool named ${name}.`);
      }
      let result;
      try {
        result = await target.client.callTool({ name, arguments: args });
      } catch (failure) {
        upstream.drop();
        return refused('no_answer', `Colab Playground's own tool server did not answer (${String(failure?.message ?? failure).slice(0, 200)}).`);
      }
      // The app answers {ok, backend, data | error}, as structured content and as one line of text.
      let answer = result.structuredContent;
      if (answer === undefined || answer === null) {
        try {
          answer = JSON.parse(result.content?.find((part) => part.type === 'text')?.text ?? '');
        } catch {
          answer = undefined;
        }
      }
      if (answer?.ok === true && !result.isError) {
        return { ok: true, data: answer.data ?? {} };
      }
      const code = String(answer?.error?.code ?? 'no_answer').slice(0, 60);
      return refused(code, String(answer?.error?.message ?? 'the app gave no usable answer').slice(0, 400));
    },
    close: () => upstream.close(),
  };
}
