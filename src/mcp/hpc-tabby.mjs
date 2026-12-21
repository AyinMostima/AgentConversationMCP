// Tabby beside AGORA: the plugin that lends its open logins (connectors/tabby-agora) is put into
// Tabby's plugin folder here, with a pipe name and a token of this installation.
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'connectors', 'tabby-agora');
const PARTS = ['package.json', 'index.js'];
export const PIPE_CLIENT = join(dirname(fileURLToPath(import.meta.url)), 'tabby-pipe.mjs');

export function tabbyLink({ dir, hosts, env = process.env }) {
  const file = join(dir, 'tabby.json');
  const config = env.TABBY_CONFIG_DIRECTORY || (process.platform === 'win32' ? join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'tabby') : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'tabby') : join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'tabby'));
  const plugin = join(config, 'plugins', 'node_modules', 'tabby-agora');
  const read = (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  };
  function bridge() {
    const kept = read(file);
    if (kept !== undefined) return JSON.parse(kept);
    const id = randomBytes(6).toString('hex');
    const value = { pipe: process.platform === 'win32' ? `\\\\.\\pipe\\agora-tabby-${id}` : join(dir, `tabby-${id}.sock`), token: randomBytes(32).toString('hex'), hosts };
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    return value;
  }
  const installed = () => read(join(plugin, 'bridge.json')) !== undefined;
  const current = () => installed() && PARTS.every((name) => read(join(plugin, name)) === read(join(SOURCE, name))) && JSON.parse(read(join(plugin, 'bridge.json'))).token === bridge().token;

  /** One question to the plugin; undefined when Tabby does not answer. */
  function ask(question, timeoutMs = 4000) {
    if (read(file) === undefined) return Promise.resolve(undefined);
    const { pipe, token } = bridge();
    return new Promise((resolve) => {
      let text = '';
      const socket = connect(pipe);
      const done = (value) => {
        clearTimeout(timer);
        socket.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => done(undefined), timeoutMs);
      socket.on('connect', () => socket.write(`${JSON.stringify({ token, ...question })}\n`));
      socket.on('error', () => done(undefined));
      socket.on('data', (chunk) => {
        text += chunk;
        if (text.includes('\n')) {
          try {
            done(JSON.parse(text));
          } catch {
            done(undefined);
          }
        }
      });
      socket.on('close', () => done(undefined));
    });
  }

  return {
    file,
    /** What the plugin was given; undefined while it is not installed. */
    bridge: () => (installed() ? bridge() : undefined),
    async state() {
      const told = await ask({ op: 'state' });
      return { found: existsSync(config), installed: installed(), current: current(), answers: told?.ok === true, sessions: told?.sessions ?? [], profiles: told?.profiles ?? [] };
    },
    open: (host, user) => ask({ op: 'open', host, user }, 8000),
    /** Puts the plugin there. Tabby loads it when it is started the next time. */
    install() {
      if (!existsSync(config)) throw Object.assign(new Error('Tabby was not found on this computer (tabby.sh)'), { code: 'TABBY_NOT_FOUND' });
      mkdirSync(plugin, { recursive: true });
      for (const name of PARTS) copyFileSync(join(SOURCE, name), join(plugin, name));
      writeFileSync(join(plugin, 'bridge.json.part'), JSON.stringify(bridge()), { mode: 0o600 });
      renameSync(join(plugin, 'bridge.json.part'), join(plugin, 'bridge.json'));
    },
    remove() {
      rmSync(plugin, { recursive: true, force: true });
      rmSync(file, { force: true });
    },
  };
}
