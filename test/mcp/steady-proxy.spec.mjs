import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect, createServer as createTcp } from 'node:net';
import { after, before, test } from 'node:test';
import { steadyProxy } from '../../src/mcp/steady-proxy.mjs';

// The far side answers what it is sent; the proxy before it drops connections as a bad line does.
const seen = [];
let far;
let bad;
let drops = 0;
let steady;
const listen = (server) => new Promise((go) => server.listen(0, '127.0.0.1', () => go(server.address().port)));

/** What a browser does: asks for the tunnel, sends its first bytes, and reads until the other side ends. */
function through(port, host, words) {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    let text = '';
    let told = false;
    socket.on('data', (chunk) => {
      text += chunk;
      if (!told && text.includes('\r\n\r\n')) {
        told = true;
        text = text.slice(text.indexOf('\r\n\r\n') + 4);
        socket.write(words);
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => done(text));
    socket.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  });
}

before(async () => {
  far = createTcp((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', (chunk) => {
      seen.push(chunk.toString());
      // More than one piece, so that none may be lost on the way from the first to the rest.
      socket.write(`answer to ${chunk};`);
      socket.end('x'.repeat(300_000));
    });
  });
  const farPort = await listen(far);
  bad = createServer();
  bad.on('connect', (_, client) => {
    client.on('error', () => undefined);
    client.write('HTTP/1.1 200 OK\r\n\r\n');
    if (drops > 0) {
      drops -= 1;
      client.once('data', () => client.destroy());
      return;
    }
    const up = connect({ host: '127.0.0.1', port: farPort });
    up.on('error', () => undefined);
    client.pipe(up).pipe(client);
  });
  const proxy = new URL(`http://127.0.0.1:${await listen(bad)}`);
  steady = await steadyProxy({ routes: [proxy, proxy, proxy], answerMs: 2000 });
});
after(async () => {
  await steady.close();
  far.close();
  bad.close();
});

test('a connection dropped before the first answer is made again, unnoticed and whole', async () => {
  drops = 2;
  const text = await through(steady.port, 'site.test:443', 'hello');
  assert.deepEqual([text.slice(0, 16), text.length, seen, drops], ['answer to hello;', 300_016, ['hello'], 0]);
  assert.deepEqual(steady.lost(), []);
});

test('a host that stays away is given up and named', async () => {
  drops = 99;
  const since = Date.now();
  assert.equal(await through(steady.port, 'away.test:443', 'hello'), '');
  drops = 0;
  assert.deepEqual([steady.lost(since), steady.lost(Date.now() + 1000)], [['away.test'], []]);
});
