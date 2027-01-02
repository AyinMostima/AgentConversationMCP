// Cockpit Tools' own MCP server ("cockpit-cli mcp", from Cockpit 1.7.0 on), asked over
// standard input and output. One process answers a whole round of questions, where the
// command line needs one process for each. It is started for a round and ended after it:
// a process that stayed would keep Cockpit from replacing its program file when it updates.
//
// Only what is named in READS is ever asked here. The server can also switch accounts,
// change groups and start tests that use up quota: none of that is this service's to do.
import { spawn } from 'node:child_process';

const START_MS = 8_000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const READS = new Set(['check_connection', 'list_accounts', 'get_account_quota', 'refresh_account_quota', 'get_codex_default_status']);

/**
 * Starts the server of `command` ([program, ...arguments]). Resolves to {ask(tool, args,
 * timeoutMs), close()}, or to undefined when there is none: an older Cockpit, or one that
 * does not answer. ask() resolves to the tool's structured answer and rejects with an error
 * whose `code` is the server's.
 */
export async function openCockpitMcp(command, { startMs = START_MS } = {}) {
  let child;
  try {
    child = spawn(command[0], [...command.slice(1), 'mcp'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    return undefined;
  }
  const waiting = new Map();
  let ended = false;
  let rest = '';
  let last = 0;
  const end = (why) => {
    ended = true;
    for (const { fail } of waiting.values()) {
      fail(new Error(why));
    }
    waiting.clear();
    child.kill();
  };
  child.on('error', (error) => end(error.message));
  child.on('close', () => end('the MCP server of Cockpit Tools ended'));
  child.stdin.on('error', () => undefined);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    rest += chunk;
    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      const line = rest.slice(0, at);
      rest = rest.slice(at + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message?.method === undefined) {
        waiting.get(message?.id)?.done(message);
      }
    }
    if (rest.length > MAX_LINE_BYTES) {
      end('the MCP server of Cockpit Tools sent too much');
    }
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params, timeoutMs) =>
    new Promise((done, fail) => {
      if (ended) {
        fail(new Error('the MCP server of Cockpit Tools ended'));
        return;
      }
      const id = (last += 1);
      const settle = (how) => (value) => {
        clearTimeout(timer);
        waiting.delete(id);
        how(value);
      };
      const timer = setTimeout(() => waiting.get(id)?.fail(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      waiting.set(id, { done: settle(done), fail: settle(fail) });
      send({ id, method, params });
    });
  try {
    const hello = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agora', version: '1' } }, startMs);
    if (hello.result?.capabilities?.tools === undefined) {
      throw new Error('no tools');
    }
    send({ method: 'notifications/initialized' });
  } catch {
    end('not started');
    return undefined;
  }
  return {
    async ask(tool, args = {}, timeoutMs = 15_000) {
      if (!READS.has(tool)) {
        throw new Error(`${tool} is not asked from here`);
      }
      const { result, error } = await request('tools/call', { name: tool, arguments: args }, timeoutMs);
      const answer = result?.structuredContent;
      if (error !== undefined || result?.isError === true || answer === null || typeof answer !== 'object') {
        throw Object.assign(new Error(String(answer?.message ?? error?.message ?? 'no usable answer').slice(0, 200)), { code: answer?.code ?? 'mcp_error' });
      }
      return answer;
    },
    close: () => end('closed'),
  };
}
