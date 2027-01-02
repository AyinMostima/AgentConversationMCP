// Connections inside this computer, when it is so busy that one takes longer than 0.3 seconds.
// Node gives one to 127.0.0.1 a single try of that length on Windows, and fails with ETIMEDOUT
// though the other side is there: on a full computer every part of AGORA then takes the others
// for stopped. The same address written as ::ffff:127.0.0.1 gets the usual time. It is used only
// after such a failure, for a minute: for a service that really is not there the usual way says
// so at once, the other one only after two seconds.
//
// Importing this is enough; fetch() of this process goes on as before otherwise.
import net from 'node:net';

const HERE = '127.0.0.1';
const MAPPED = '::ffff:127.0.0.1';
const MINUTE = 60_000;
let busyUntil = 0;

const hostOf = (input) => { try { return new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname; } catch { return undefined; } };
export const busy = () => Date.now() < busyUntil;

if (process.platform === 'win32' && globalThis[Symbol.for('agora.loopback')] === undefined) {
  globalThis[Symbol.for('agora.loopback')] = true;
  const connect = net.connect;
  net.connect = function connectHere(...args) {
    const [options] = args;
    if (busy() && options !== null && typeof options === 'object' && (options.host ?? options.hostname) === HERE) args[0] = { ...options, host: MAPPED, hostname: MAPPED };
    return connect.apply(this, args);
  };
  const plain = globalThis.fetch;
  globalThis.fetch = async function fetch(input, init) {
    try { return await plain(input, init); } catch (error) {
      if (error?.cause?.code !== 'ETIMEDOUT' || hostOf(input) !== HERE || init?.signal?.aborted) throw error;
      busyUntil = Date.now() + MINUTE;
      return plain(input, init);
    }
  };
}
