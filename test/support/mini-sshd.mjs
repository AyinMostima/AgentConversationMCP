// A small SSH server for tests: enough of the protocol (curve25519, ed25519, aes128-ctr,
// hmac-sha2-256) that the real ssh logs in with a password and gets a shell. On 127.0.0.1 only.
//   miniSshd({ password, approve, shell(command), sftp?, publicKeys? }) -> { port, hostKey, seen, plain, close }
// `publicKeys` are the ed25519 keys it knows, as in an .pub file.
// `approve` is awaited after a right password; `plain` offers "password" in place of the questions;
// `asks` is the question for the password, `then` one asked after it. `answers` are all that was answered.
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { createServer } from 'node:net';

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const str = (value) => { const b = Buffer.from(value); return Buffer.concat([u32(b.length), b]); };
const mpint = (b) => { let at = 0; while (at < b.length && b[at] === 0) at += 1; const rest = b.subarray(at); return str(rest[0] & 0x80 ? Buffer.concat([Buffer.alloc(1), rest]) : rest); };
const raw = (key) => key.export({ type: 'spki', format: 'der' }).subarray(-32);
const reader = (b, at = 0) => ({ byte: () => b[at++], u32: () => { at += 4; return b.readUInt32BE(at - 4); }, str() { const n = this.u32(); at += n; return b.subarray(at - n, at); } });

export async function miniSshd({ password, approve = async () => undefined, shell, sftp, publicKeys = [] }) {
  const host = generateKeyPairSync('ed25519');
  const hostKey = Buffer.concat([str('ssh-ed25519'), str(raw(host.publicKey))]);
  const self = { seen: [], answers: [], plain: false, then: undefined, drop: undefined, asks: 'Password: ', hostKey: `ssh-ed25519 ${hostKey.toString('base64')}`, port: 0, close: undefined };
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    const V_S = 'SSH-2.0-mini';
    let V_C; let I_C; let I_S; let session; let next;
    let input = Buffer.alloc(0);
    let length; let inSeq = 0; let outSeq = 0; let inKeys; let outKeys;
    let child; let window = 0; let peer = 0; let waiting = [];
    const send = (...parts) => {
      const payload = Buffer.concat(parts.map((one) => (typeof one === 'number' ? Buffer.from([one]) : one)));
      const block = outKeys ? 16 : 8;
      let pad = block - ((payload.length + 5) % block);
      if (pad < 4) pad += block;
      const packet = Buffer.concat([u32(payload.length + pad + 1), Buffer.from([pad]), payload, randomBytes(pad)]);
      if (!socket.destroyed) socket.write(outKeys ? Buffer.concat([outKeys.cipher.update(packet), createHmac('sha256', outKeys.mac).update(u32(outSeq)).update(packet).digest()]) : packet);
      outSeq += 1;
    };
    const flush = () => {
      while (waiting.length > 0 && window > 0) {
        const part = waiting[0].subarray(0, Math.min(16384, window));
        window -= part.length;
        waiting[0] = waiting[0].subarray(part.length);
        if (waiting[0].length === 0) waiting.shift();
        send(94, u32(peer), str(part));
      }
    };
    const refuse = () => send(51, str(`${publicKeys.length ? 'publickey,' : ''}${self.plain ? 'password' : 'keyboard-interactive'}`), 0);
    const judge = async (given) => {
      const right = given === password;
      self.seen.push({ ok: right });
      if (right) await approve();
      if (right) send(52);
      else refuse();
    };
    const on = {
      20: (p) => {
        I_C = p;
      },
      30: (p) => {
        const own = generateKeyPairSync('x25519');
        const Q_C = reader(p, 1).str();
        const Q_S = raw(own.publicKey);
        const K = mpint(diffieHellman({ privateKey: own.privateKey, publicKey: createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Q_C]), type: 'spki', format: 'der' }) }));
        const H = createHash('sha256').update(Buffer.concat([str(V_C), str(V_S), str(I_C), str(I_S), str(hostKey), str(Q_C), str(Q_S), K])).digest();
        session ??= H;
        const derive = (letter, size) => createHash('sha256').update(Buffer.concat([K, H, Buffer.from(letter), session])).digest().subarray(0, size);
        send(31, str(hostKey), str(Q_S), str(Buffer.concat([str('ssh-ed25519'), str(sign(null, H, createPrivateKey(host.privateKey.export({ type: 'pkcs8', format: 'pem' }))))])));
        send(21);
        outKeys = { cipher: createCipheriv('aes-128-ctr', derive('D', 16), derive('B', 16)), mac: derive('F', 32) };
        next = { cipher: createDecipheriv('aes-128-ctr', derive('C', 16), derive('A', 16)), mac: derive('E', 32) };
      },
      21: () => { inKeys = next; },
      5: (p) => send(6, str(reader(p, 1).str())),
      50: (p) => {
        const r = reader(p, 1);
        r.str(); r.str();
        const method = r.str().toString();
        if (method === 'publickey') {
          const signed = r.byte();
          const kind = r.str();
          const blob = r.str();
          if (!publicKeys.includes(blob.toString('base64'))) refuse();
          else if (!signed) send(60, str(kind), str(blob));
          else {
            const inner = reader(r.str());
            inner.str();
            const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), blob.subarray(-32)]), type: 'spki', format: 'der' });
            const told = p.subarray(0, p.length - 4 - 83);
            if (verify(null, Buffer.concat([str(session), told]), key, inner.str())) send(52);
            else refuse();
          }
        } else if (method === 'keyboard-interactive' && !self.plain) send(60, str(''), str('Off campus: approve this login in the app.'), str(''), u32(1), str(self.asks), 0);
        else if (method === 'password' && self.plain) { r.byte(); void judge(r.str().toString('utf8')); } else refuse();
      },
      61: (p) => {
        const r = reader(p, 1);
        const given = r.u32() === 1 ? r.str().toString('utf8') : '';
        self.answers.push(given);
        if (self.then !== undefined && self.answers.length === 1) send(60, str(''), str('Approve it in the app.'), str(''), u32(1), str(self.then), 1);
        else void judge(given);
      },
      80: (p) => { const r = reader(p, 1); r.str(); if (r.byte()) send(82); },
      90: (p) => { const r = reader(p, 1); r.str(); peer = r.u32(); window = r.u32(); send(91, u32(peer), u32(0), u32(0x7fffffff), u32(32768)); },
      93: (p) => { window += reader(p, 5).u32(); flush(); },
      94: (p) => child?.stdin.write(reader(p, 5).str()),
      96: () => child?.stdin.end(),
      97: () => socket.end(),
      98: (p) => {
        const r = reader(p, 5);
        const kind = r.str().toString();
        const reply = r.byte();
        const files = kind === 'subsystem' && sftp !== undefined;
        if (kind !== 'exec' && !files) { if (reply) send(100, u32(peer)); return; }
        child = files ? sftp() : shell(r.str().toString());
        child.stdin.on('error', () => undefined);
        child.stdout.on('data', (data) => { waiting.push(data); flush(); });
        child.on('close', (code) => { send(98, u32(peer), str('exit-status'), Buffer.from([0]), u32(code ?? 255)); send(96, u32(peer)); send(97, u32(peer)); });
        if (reply) send(99, u32(peer));
      },
    };
    const pump = () => {
      if (V_C === undefined) {
        const end = input.indexOf(10);
        if (end < 0) return;
        V_C = input.subarray(0, end).toString().trimEnd();
        input = input.subarray(end + 1);
      }
      for (;;) {
        const block = inKeys ? 16 : 8;
        const mac = inKeys ? 32 : 0;
        if (length === undefined) {
          if (input.length < block) return;
          if (inKeys) inKeys.cipher.update(input.subarray(0, block)).copy(input);
          length = input.readUInt32BE(0);
        }
        if (input.length < 4 + length + mac) return;
        if (inKeys) inKeys.cipher.update(input.subarray(block, 4 + length)).copy(input, block);
        const payload = Buffer.from(input.subarray(5, 4 + length - input[4]));
        input = Buffer.from(input.subarray(4 + length + mac));
        length = undefined;
        inSeq += 1;
        on[payload[0]]?.(payload);
      }
    };
    socket.on('error', () => undefined);
    socket.on('close', () => { sockets.delete(socket); child?.kill(); });
    socket.on('data', (data) => { input = Buffer.concat([input, data]); pump(); });
    socket.write(`${V_S}\r\n`);
    const lists = ['curve25519-sha256', 'ssh-ed25519', 'aes128-ctr', 'aes128-ctr', 'hmac-sha2-256', 'hmac-sha2-256', 'none', 'none', '', ''];
    I_S = Buffer.concat([Buffer.from([20]), randomBytes(16), ...lists.map(str), Buffer.alloc(5)]);
    send(I_S);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  self.port = server.address().port;
  // Breaks off every connection.
  self.drop = () => { for (const socket of sockets) socket.destroy(); };
  self.close = () => { for (const socket of sockets) socket.destroy(); server.close(); };
  return self;
}
