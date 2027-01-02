// A connection inside this computer that takes longer than Node waits for it is tried the other way.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import net from 'node:net';
import { it } from 'node:test';

it('asks again under the other name of this computer after a time-out, and only then', { skip: process.platform !== 'win32' }, async () => {
  const server = createServer((request, response) => response.end(request.headers.host));
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  const { port } = server.address();
  const hosts = [];
  const real = net.connect;
  // As on a full computer: the usual name times out.
  net.connect = function connect(...args) {
    if (Number(args[0]?.port) === port) hosts.push(args[0].host ?? args[0].hostname);
    if (Number(args[0]?.port) === port && (args[0].host ?? args[0].hostname) === '127.0.0.1') { const socket = new net.Socket(); setTimeout(() => socket.destroy(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })), 20); return socket; }
    return real.apply(this, args);
  };
  try {
    const { busy } = await import('../../src/mcp/loopback.mjs');
    assert.equal(busy(), false);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), `127.0.0.1:${port}`);
    assert.deepEqual(hosts, ['127.0.0.1', '::ffff:127.0.0.1']);
    assert.equal(busy(), true);
    await assert.rejects(fetch('http://127.0.0.1:35991/'), (error) => error.cause.code === 'ECONNREFUSED');
  } finally { net.connect = real; server.closeAllConnections(); server.close(); }
});
