// A line that drops connections while they are being set up breaks a sign-in: one lost script and the
// page's security check is missing. A browser given this proxy does not notice: what it sends first is
// kept until the other side has answered, and sent again over a new connection when that one is
// dropped. Only encrypted bytes pass through; it listens on this computer alone.
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { proxyFor } from './wake.mjs';

const MAX_FIRST = 256 * 1024;

/** One connection to `host`, through the proxy of this computer or without. */
function dial(host, port, proxy, ms) {
  return new Promise((done, fail) => {
    if (proxy === undefined) {
      const socket = connect({ host, port });
      const timer = setTimeout(() => socket.destroy(new Error('timeout')), ms);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeListener('error', lost);
        done(socket);
      });
      const lost = (error) => {
        clearTimeout(timer);
        fail(error);
      };
      socket.once('error', lost);
      return;
    }
    const name = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
    const headers = { host: name };
    if (proxy.username !== '') headers['proxy-authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`;
    const tunnel = request({ host: proxy.hostname, port: Number(proxy.port || 80), method: 'CONNECT', path: name, headers });
    tunnel.setTimeout(ms, () => tunnel.destroy(new Error('timeout')));
    tunnel.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`the proxy answered ${response.statusCode}`));
        return;
      }
      socket.setTimeout(0);
      if (head.length > 0) socket.unshift(head);
      done(socket);
    });
    tunnel.once('error', fail);
    tunnel.end();
  });
}

/** `routes`: what is tried one after the other; by default the proxy of this computer, and now and then without it. */
export async function steadyProxy({ env = process.env, answerMs = 5000, routes } = {}) {
  const open = new Set();
  let lost = [];
  const hold = (socket) => {
    open.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => open.delete(socket));
  };
  async function serve(client, host, port, head) {
    let first = [head];
    let size = head.length;
    let up;
    let settled = false;
    const collect = (chunk) => {
      size += chunk.length;
      first.push(chunk);
      if (size > MAX_FIRST) client.pause();
      if (up !== undefined && !up.destroyed) up.write(chunk);
    };
    client.on('data', collect);
    const proxy = proxyFor(`https://${host.includes(':') ? `[${host}]` : host}:${port}`, env);
    const ways = routes ?? (proxy === undefined ? [undefined, undefined, undefined, undefined] : [proxy, proxy, undefined, proxy, proxy, proxy, undefined, proxy, proxy]);
    for (let n = 0; n < ways.length && !client.destroyed; n += 1) {
      if (n > 0) await new Promise((go) => setTimeout(go, Math.min(500, 100 * n)));
      // Without the proxy a blocked host never answers, and an open one does at once.
      const socket = await dial(host, port, ways[n], ways[n] === undefined && proxy !== undefined ? Math.min(answerMs, 1500) : answerMs).catch(() => undefined);
      if (socket === undefined) continue;
      hold(socket);
      if (client.destroyed) {
        socket.destroy();
        return;
      }
      up = socket;
      for (const chunk of first) socket.write(chunk);
      // The time runs from when there was something to answer: a browser may open a connection ahead.
      const answer = await new Promise((go) => {
        let timer;
        const arm = () => {
          timer ??= setTimeout(() => go(undefined), answerMs);
        };
        if (size > 0) arm();
        client.on('data', arm);
        const end = (value) => {
          clearTimeout(timer);
          timer = true;
          client.removeListener('data', arm);
          client.removeListener('close', gone);
          go(value);
        };
        const gone = () => end(undefined);
        socket.once('data', (chunk) => {
          // What follows waits until it has somewhere to go.
          socket.pause();
          end(chunk);
        });
        socket.once('close', () => end(undefined));
        client.once('close', gone);
      });
      if (answer === undefined) {
        up = undefined;
        socket.destroy();
        continue;
      }
      settled = true;
      client.removeListener('data', collect);
      first = [];
      client.write(answer);
      socket.pipe(client);
      client.pipe(socket);
      // Ended in good order, what is still on its way to the browser is let through; broken off, it is broken off there too.
      socket.once('close', () => {
        if (!socket.readableEnded) client.destroy();
      });
      client.once('close', () => socket.destroy());
      client.resume();
      return;
    }
    if (!settled && !client.destroyed) {
      lost.push([host, Date.now()]);
      lost = lost.slice(-200);
    }
    client.destroy();
  }
  const server = createServer((_, response) => {
    response.writeHead(501);
    response.end();
  });
  server.on('connect', (asked, client, head) => {
    hold(client);
    const at = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(asked.url ?? '');
    if (at === null) {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    client.write('HTTP/1.1 200 Connection established\r\n\r\n');
    void serve(client, at[1], Number(at[2]), head).catch(() => client.destroy());
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  return {
    /** For Chrome: what is encrypted goes this way, and nothing else. */
    flag: `--proxy-server=https=127.0.0.1:${server.address().port}`,
    port: server.address().port,
    /** The hosts that could not be reached since then, however often it was tried. */
    lost: (since = 0) => [...new Set(lost.filter(([, at]) => at >= since).map(([host]) => host))],
    async close() {
      const closed = new Promise((done) => server.close(done));
      for (const socket of open) socket.destroy();
      await closed;
    },
  };
}
