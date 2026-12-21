// A Tabby plugin: AGORA works on the supercomputer through the logins that are open in Tabby.
//
// It listens on a pipe of this computer. A caller shows the token of bridge.json (written by
// AGORA beside this file) and names a host and a user; only the hosts listed there are served.
// What it gets is a new channel of the SSH session that is open in a tab: no password, code or
// key is read or handed out, and with the tab closed there is nothing to use.
// The other way round, a password the operator saved in AGORA is filled in here: Tabby is about to
// log in to one of those hosts, the plugin asks AGORA for it, and nothing of it is kept.
//
//   {"token","op":"state"}                      -> {"ok":true,"sessions":[{host,user,title}],"profiles":[...]}
//   {"token","op":"shell","host","user"?}       -> {"ok":true}, then the bytes of `bash -l` there
//   {"token","op":"open","host","user"?}        -> a tab with that connection: the user logs in there
'use strict';
const { connect, createServer } = require('net');
const { readFileSync, unlinkSync } = require('fs');
const { join } = require('path');
const { timingSafeEqual } = require('crypto');

const MAX_PENDING = 8 * 1024 * 1024;
const VERSION = 2;

function readBridge(dir) {
  const bridge = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8'));
  if (!bridge.pipe || String(bridge.token || '').length < 32 || !Array.isArray(bridge.hosts)) throw new Error('bridge.json is not complete');
  return bridge;
}
const same = (a, b) => {
  const [x, y] = [Buffer.from(String(a)), Buffer.from(String(b))];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The SSH sessions open in tabs, split ones included. */
function sessionsOf(app) {
  const found = [];
  const look = (tab) => {
    if (!tab) return;
    if (typeof tab.getAllTabs === 'function') tab.getAllTabs().forEach(look);
    const session = tab.sshSession;
    // `open` ends with the session; openSessionChannel exists only after the login.
    if (session && session.open && session.ssh && typeof session.ssh.openSessionChannel === 'function') {
      const options = (session.profile && session.profile.options) || {};
      if (!found.some((one) => one.session === session)) found.push({ session, host: String(options.host || ''), user: String(session.authUsername || options.user || ''), title: String(tab.title || '') });
    }
  };
  (app.tabs || []).forEach(look);
  return found;
}

async function pipeShell(session, socket, rest) {
  const channel = await session.ssh.activateChannel(await session.ssh.openSessionChannel());
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    for (const one of subscriptions) one.unsubscribe();
    socket.destroy();
    Promise.resolve(channel.close()).catch(() => undefined);
  };
  const subscriptions = [
    channel.data$.subscribe({ next: (data) => socket.write(Buffer.from(data)), error: end }),
    channel.eof$.subscribe(() => socket.end()),
    channel.closed$.subscribe(end),
  ];
  socket.on('close', end);
  try {
    await channel.requestExec('bash -l');
  } catch (error) {
    // The caller still says why on the socket; the channel goes at once.
    over = true;
    for (const one of subscriptions) one.unsubscribe();
    Promise.resolve(channel.close()).catch(() => undefined);
    throw error;
  }
  socket.write('{"ok":true}\n');
  // In order, and no faster than the connection takes it.
  let chain = Promise.resolve();
  let pending = 0;
  const send = (data) => {
    pending += data.length;
    if (pending > MAX_PENDING) socket.pause();
    chain = chain.then(async () => {
      for (let at = 0; at < data.length; at += 30000) await channel.write(new Uint8Array(data.subarray(at, at + 30000)));
      pending -= data.length;
      if (pending < MAX_PENDING / 2) socket.resume();
    }).catch(end);
  };
  if (rest.length > 0) send(rest);
  socket.on('data', send);
  socket.on('end', () => { chain = chain.then(() => channel.eof()).catch(end); });
}

function serve({ app, profiles, bridge, log = () => undefined }) {
  const allowed = (host) => bridge.hosts.includes(host);
  const answer = async (ask, socket, rest) => {
    if (!same(ask.token, bridge.token)) throw new Error('not allowed');
    const open = sessionsOf(app).filter((one) => allowed(one.host));
    if (ask.op === 'state') {
      const known = (await profiles.getProfiles()).filter((one) => one.type === 'ssh' && allowed(one.options && one.options.host));
      socket.end(`${JSON.stringify({ ok: true, version: VERSION, sessions: open.map(({ host, user, title }) => ({ host, user, title })), profiles: known.map((one) => ({ name: one.name, host: one.options.host, user: one.options.user || '' })) })}\n`);
      return;
    }
    const host = String(ask.host || '');
    const user = String(ask.user || '');
    if (!allowed(host)) throw new Error('that host is not served');
    if (ask.op === 'shell') {
      const found = open.find((one) => one.host === host && (user === '' || one.user === user));
      if (!found) throw Object.assign(new Error(`no login to ${host}${user ? ` as ${user}` : ''} is open in Tabby`), { code: 'NO_SESSION' });
      await pipeShell(found.session, socket, rest);
      return;
    }
    if (ask.op === 'open') {
      const list = (await profiles.getProfiles()).filter((one) => one.type === 'ssh' && one.options && one.options.host === host);
      const own = list.find((one) => one.options.user === user) || list.find((one) => !one.options.user) || list[0];
      // With the user filled in, the tab asks for the password or the code alone.
      const profile = own ? { ...own, options: { ...own.options, ...(user ? { user } : {}) } } : { id: `ssh:agora:${host}`, type: 'ssh', name: `AGORA ${host}`, options: { host, port: 22, user, auth: 'keyboardInteractive' } };
      await profiles.openNewTabForProfile(profile);
      socket.end('{"ok":true}\n');
      return;
    }
    throw new Error('unknown op');
  };
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy());
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => socket.destroy(), 10000);
    const first = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const at = head.indexOf(10);
      if (at < 0) {
        if (head.length > 8192) socket.destroy();
        return;
      }
      clearTimeout(timer);
      socket.removeListener('data', first);
      socket.pause();
      let ask;
      try {
        ask = JSON.parse(head.subarray(0, at).toString('utf8'));
      } catch {
        socket.destroy();
        return;
      }
      answer(ask, socket, head.subarray(at + 1)).then(() => socket.resume(), (error) => {
        socket.end(`${JSON.stringify({ ok: false, code: error.code || 'REFUSED', error: String(error.message || error).slice(0, 300) })}\n`);
        socket.resume();
      });
    };
    socket.on('data', first);
    socket.on('close', () => clearTimeout(timer));
  });
  // A second window of Tabby finds the pipe taken: it tries again, in case the first one goes.
  server.on('error', (error) => {
    log(`AGORA: ${error.message}`);
    setTimeout(listen, 15000);
  });
  const listen = () => {
    if (process.platform !== 'win32') try { unlinkSync(bridge.pipe); } catch { /* not there */ }
    server.listen(bridge.pipe);
  };
  listen();
  return server;
}

/** The password AGORA has for that login, or null: not saved, refused before, or AGORA is not running. */
function askAgora(bridge, host, user) {
  return new Promise((resolve) => {
    const socket = connect(`${bridge.pipe}-ask`);
    let text = '';
    const timer = setTimeout(() => socket.destroy(), 5000);
    socket.on('connect', () => socket.write(`${JSON.stringify({ token: bridge.token, host, user })}\n`));
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(timer);
      try {
        const told = JSON.parse(text);
        resolve(told.ok ? told.value : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** Tabby's own store of passwords, asked as ever; for those hosts AGORA is asked first. */
function fillIn(storage, bridge) {
  const own = storage.prototype.loadPassword;
  storage.prototype.loadPassword = async function loadPassword(profile, username) {
    const options = (profile && profile.options) || {};
    const user = username || options.user;
    const told = user && bridge.hosts.includes(options.host) ? await askAgora(bridge, options.host, user) : null;
    return told === null ? own.call(this, profile, username) : told;
  };
}

exports.serve = serve;
exports.fillIn = fillIn;
exports.sessionsOf = sessionsOf;

// Outside Tabby (tests) there is no Angular to declare a module with.
let core;
let tabby;
try {
  core = require('@angular/core');
  tabby = require('tabby-core');
} catch { /* not in Tabby */ }
if (core && tabby) {
  class AgoraModule {
    constructor(app, profiles) {
      try {
        const bridge = readBridge(__dirname);
        serve({ app, profiles, bridge, log: (line) => console.log(line) });
        const { PasswordStorageService } = require('tabby-ssh');
        if (PasswordStorageService) fillIn(PasswordStorageService, bridge);
      } catch (error) {
        console.error('AGORA plugin:', error.message);
      }
    }
  }
  AgoraModule.parameters = [[tabby.AppService], [tabby.ProfilesService]];
  exports.default = core.NgModule({})(AgoraModule) || AgoraModule;
}
