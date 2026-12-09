// Stands in for the Colab Playground program in tests: the same three ways of being run
// (`ctl <command>`, `mcp`, and without arguments to "open the app"), answering in the
// shapes the real program answers in, over a state file the test writes and reads.
//
//   FAKE_COLAB_DIR   folder with state.json (how things stand) and calls.log (what was asked)
//
// state.json: {running, control, changes, active, accounts: [{id, email, balance, rate}],
//              runtimes: [...], available: {<account id>: [hardware, ...]}, operations: {}}
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.FAKE_COLAB_DIR;
const stateFile = join(dir, 'state.json');
const read = () => {
  // The test writes the file while this reads it: a half-written one is read again.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return JSON.parse(readFileSync(stateFile, 'utf8'));
    } catch (error) {
      if (attempt > 20) {
        throw error;
      }
    }
  }
};
const write = (state) => {
  const part = `${stateFile}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify(state, null, 1));
  renameSync(part, stateFile);
};
const log = (line) => appendFileSync(join(dir, 'calls.log'), `${line}\n`);
const now = () => Math.floor(Date.now() / 1000);
const ok = (data) => ({ ok: true, backend: 'fake', data: { now: now(), ...data } });
const no = (code, message) => ({ ok: false, backend: 'fake', error: { code, message } });

function gate(state, change) {
  if (!state.running) {
    return no('not_running', 'no copy runs');
  }
  if (!state.control) {
    return no('control_off', 'control from the command line is off');
  }
  if (change && !state.changes) {
    return no('changes_off', 'changes from the command line are off');
  }
  return undefined;
}

const mode = process.argv[2];
if (mode === undefined) {
  // "Opening the app": it runs from now on.
  log('open');
  write({ ...read(), running: true });
  process.exit(0);
}

if (mode === 'ctl') {
  const state = read();
  const command = process.argv[3];
  const answer = gate(state, command !== 'status') ?? (command === 'status' ? ok({ version: '9.9.9' }) : ok({ preview: {} }));
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exit(answer.ok ? 0 : 1);
}

const accountOf = (state, named) => state.accounts.find((entry) => entry.id === named || entry.email.toLowerCase() === String(named).toLowerCase());
const runtimeView = (state, runtime) => ({
  id: { account: runtime.account, endpoint: runtime.endpoint, name: runtime.name ?? null },
  label: runtime.label ?? runtime.name ?? runtime.hardware,
  account_email: accountOf(state, runtime.account)?.email ?? null,
  on_active_account: runtime.account === state.active,
  managed: runtime.managed === true,
  accelerator: runtime.hardware === 'CPU' ? 'NONE' : runtime.hardware,
  hardware: runtime.hardware,
  high_mem: false,
  region: 'test-region1',
  started_at: runtime.started_at ?? now() - 60,
  estimated_rate_cu_per_hour: null,
  auto_stop_at: runtime.auto_stop_at ?? null,
  stopping: false,
  warnings: [],
  tunnels: runtime.tunnels ?? [],
});
const find = (state, named, account) => state.runtimes.filter((runtime) => (runtime.name === named || runtime.label === named || runtime.endpoint === named) && (account === undefined || accountOf(state, account)?.id === runtime.account));

const TOOLS = ['get_status', 'list_accounts', 'list_runtimes', 'get_usage', 'get_operation', 'refresh', 'start_runtime', 'stop_runtime', 'switch_account', 'set_auto_stop', 'extend_auto_stop', 'run_code', 'forward_port', 'close_forward', 'cancel_operation'];
const READS = new Set(['get_status', 'list_accounts', 'list_runtimes', 'get_usage', 'get_operation']);

function answer(name, args) {
  const state = read();
  const change = !READS.has(name);
  const refused = gate(state, change);
  if (refused !== undefined) {
    return refused;
  }
  if (change) {
    log(`${name} ${JSON.stringify(args)}`);
  }
  const begin = (kind, outcome) => {
    const id = `op-${(state.next_op = (state.next_op ?? 0) + 1)}`;
    state.operations = { ...state.operations, [id]: { id, kind, state: 'running', cancelling: false, started_at: now(), ended_at: null, account: state.active, error: null, outcome } };
    write(state);
    return ok({ operation: { ...state.operations[id], outcome: undefined } });
  };
  switch (name) {
    case 'get_status':
      return ok({ version: '9.9.9', accounts: { state: 'ready', saved: state.accounts.length, active: { id: state.active, email: accountOf(state, state.active)?.email } }, runtimes: { state: 'ready', running: state.runtimes.length }, usage: { state: 'ready', balance_cu: state.accounts.reduce((sum, entry) => sum + entry.balance, 0), rate_cu_per_hour: state.accounts.reduce((sum, entry) => sum + entry.rate, 0) } });
    case 'list_accounts':
      return ok({ state: 'ready', accounts: state.accounts.map((entry) => ({ id: entry.id, email: entry.email, usage: { balance_cu: entry.balance, rate_cu_per_hour: entry.rate } })), active: state.active, active_email: accountOf(state, state.active)?.email });
    case 'list_runtimes':
      return ok({ state: 'ready', listed_at: now(), runtimes: state.runtimes.map((runtime) => runtimeView(state, runtime)), unlisted_accounts: [], ended: [] });
    case 'get_usage':
      return ok({
        state: 'ready',
        total: { balance_cu: state.accounts.reduce((sum, entry) => sum + entry.balance, 0), rate_cu_per_hour: state.accounts.reduce((sum, entry) => sum + entry.rate, 0), runtimes: state.runtimes.length, known_accounts: state.accounts.length, unknown_accounts: 0, stale: false },
        accounts: state.accounts.map((entry) => ({ account: entry.id, email: entry.email, active: entry.id === state.active, snapshot: { balance_cu: entry.balance, rate_cu_per_hour: entry.rate, assignments: state.runtimes.filter((runtime) => runtime.account === entry.id).length }, stale: false, error: null, history: Array.from({ length: 50 }, (_, index) => ({ at: now() - (50 - index) * 300, balance_cu: entry.balance + (50 - index) })) })),
      });
    case 'get_operation': {
      const operation = state.operations?.[args.id];
      if (operation === undefined) {
        return no('unknown_operation', `this run of the app has no operation "${args.id}"`);
      }
      if (operation.state === 'running') {
        // A change ends at the first look at it.
        if (operation.kind === 'start') {
          const { hardware, name: session } = operation.outcome;
          if ((state.available?.[operation.account] ?? []).includes(hardware)) {
            state.runtimes.push({ account: operation.account, endpoint: `ep-${hardware.toLowerCase()}-${session}`, name: session, hardware, managed: true, started_at: now(), auto_stop_at: now() + (state.auto_stop_seconds ?? 600) });
            operation.state = 'succeeded';
          } else {
            operation.state = 'failed';
            operation.error = { code: 'hardware_unavailable', message: `Colab has no ${hardware} for this account now` };
          }
        } else {
          operation.state = 'succeeded';
        }
        operation.ended_at = now();
        write(state);
      }
      return ok({ operation: { ...operation, outcome: undefined } });
    }
    case 'refresh':
      return args.yes === true ? begin('refresh') : ok({ preview: { guard_round: false } });
    case 'start_runtime': {
      const hardware = args.hardware ?? 'T4';
      if (typeof args.name === 'string' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(args.name)) {
        return no('invalid_name', 'the session name is 1 to 63 letters, digits, ".", "_" or "-"');
      }
      if (args.yes !== true) {
        return ok({ preview: { account: { id: state.active, email: accountOf(state, state.active)?.email }, name: args.name ?? 'made-up', accelerator: hardware, estimated_rate_cu_per_hour: 1.07, policy: { max_runtime: 54000 } } });
      }
      return begin('start', { hardware, name: args.name ?? 'made-up' });
    }
    case 'stop_runtime': {
      const found = find(state, args.runtime, args.account);
      if (found.length !== 1) {
        return no(found.length === 0 ? 'unknown_runtime' : 'ambiguous_runtime', `no single runtime goes by ${args.runtime}`);
      }
      if (args.yes !== true) {
        return ok({ preview: { runtime: runtimeView(state, found[0]) } });
      }
      state.runtimes = state.runtimes.filter((runtime) => runtime !== found[0]);
      return begin('stop');
    }
    case 'switch_account': {
      const target = accountOf(state, args.account);
      if (target === undefined) {
        return no('unknown_account', `no saved account ${args.account}`);
      }
      if (args.yes !== true) {
        return ok({ preview: { closes: [] } });
      }
      state.active = target.id;
      write(state);
      return ok({ active: target.id });
    }
    case 'extend_auto_stop':
    case 'set_auto_stop': {
      const found = find(state, args.runtime, args.account);
      if (found.length !== 1) {
        return no('unknown_runtime', `no single runtime goes by ${args.runtime}`);
      }
      if (name === 'extend_auto_stop' && found[0].auto_stop_at === undefined) {
        return no('no_auto_stop', 'the runtime has no auto-stop to move');
      }
      if (args.yes !== true) {
        return ok({ preview: {} });
      }
      found[0].auto_stop_at = (found[0].auto_stop_at ?? now()) + 7200;
      return begin(name === 'extend_auto_stop' ? 'extend' : 'set_auto_stop');
    }
    case 'run_code': {
      const found = find(state, args.runtime, args.account);
      if (found.length !== 1) {
        return no('unknown_runtime', `no single runtime goes by ${args.runtime}`);
      }
      if (found[0].account !== state.active) {
        return no('not_active_account', 'code runs on a runtime of the active account');
      }
      return args.yes === true ? begin('code') : ok({ preview: {} });
    }
    case 'forward_port':
    case 'close_forward':
    case 'cancel_operation':
      return args.yes === true ? ok({ done: true }) : ok({ preview: {} });
    default:
      return no('unknown_tool', name);
  }
}

const [{ Server }, { StdioServerTransport }, { CallToolRequestSchema, ListToolsRequestSchema }] = await Promise.all([
  import('@modelcontextprotocol/sdk/server/index.js'),
  import('@modelcontextprotocol/sdk/server/stdio.js'),
  import('@modelcontextprotocol/sdk/types.js'),
]);
const server = new Server({ name: 'fake-colab-playground', version: '9.9.9' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const result = answer(request.params.name, request.params.arguments ?? {});
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, ...(result.ok ? {} : { isError: true }) };
});
await server.connect(new StdioServerTransport());
process.stdin.on('close', () => process.exit(0));
