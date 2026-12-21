// The private keys and certificates the operator chose for accounts of the supercomputer. Each is
// copied into AGORA's folder (<data>/hpc/keys/<account>), which only the operator's Windows
// account can open, and logins use that copy. Where it came from is remembered: while the
// original is there, a change to it, such as a renewed certificate, is taken over.
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const refusal = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const PRIVATE = /PRIVATE KEY/;
const MAX_BYTES = 64 * 1024;

const read = (path) => {
  try {
    const bytes = readFileSync(path);
    return bytes.length > 0 && bytes.length <= MAX_BYTES ? bytes : undefined;
  } catch {
    return undefined;
  }
};
const isKey = (bytes) => bytes !== undefined && PRIVATE.test(bytes.toString('utf8', 0, 200));
const isCert = (bytes) => bytes !== undefined && /^[\w.@-]+-cert-v01@openssh\.com\s/.test(bytes.toString('utf8', 0, 200));

export function keyKeeper({ dir, env = process.env }) {
  const root = join(dir, 'keys');
  const copies = (id) => ({ folder: join(root, id), key_file: join(root, id, 'id_sjtu'), cert_file: join(root, id, 'id_sjtu-cert.pub') });
  const write = (path, bytes) => {
    writeFileSync(`${path}.part`, bytes, { mode: 0o600 });
    renameSync(`${path}.part`, path);
  };
  /** Nobody but this Windows account: ssh refuses a key that others can read. */
  async function lock(folder) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') return chmodSync(folder, 0o700);
    const name = userInfo().username;
    const who = env.USERDOMAIN ? `${env.USERDOMAIN}\\${name}` : name;
    await promisify(execFile)('icacls.exe', [folder, '/inheritance:r', '/grant:r', `${who}:(OI)(CI)F`], { windowsHide: true, timeout: 20_000 })
      .catch((error) => { throw refusal('KEY_NOT_KEPT', `the folder for the key could not be closed to others: ${String(error.stderr || error.message).trim().slice(0, 200)}`, 500); });
  }
  return {
    root,
    /** Takes the files over. `old` is what was remembered: a source that is gone since is no loss. */
    async save(id, { key_file, cert_file }, old) {
      const own = copies(id);
      const from = (path, was, copy) => read(path) ?? (path === was ? read(copy) : undefined);
      if (!isAbsolute(key_file)) throw refusal('KEY_NOT_FOUND', 'key_file is the full path of the private key on this computer');
      const key = from(key_file, old?.key_file, own.key_file);
      if (key === undefined) throw refusal('KEY_NOT_FOUND', 'key_file is the full path of the private key on this computer');
      if (!isKey(key)) throw refusal('NOT_A_KEY', 'that file is not a private key');
      const certPath = cert_file || `${key_file}-cert.pub`;
      const cert = isAbsolute(certPath) ? from(certPath, old?.cert_file, own.cert_file) : undefined;
      if (cert === undefined) throw refusal('CERT_NOT_FOUND', cert_file ? 'cert_file is the full path of the certificate (...-cert.pub)' : 'the platform takes keys only with the certificate it signed: request one at my.hpc.sjtu.edu.cn and choose it here, or put it beside the key as <key>-cert.pub');
      if (!isCert(cert)) throw refusal('NOT_A_CERTIFICATE', 'that file is not a certificate the platform signed (...-cert.pub)');
      await lock(own.folder);
      write(own.key_file, key);
      write(own.cert_file, cert);
      return { key_file: own.key_file, cert_file: own.cert_file, source: { key_file, cert_file: certPath } };
    },
    /** Takes over what changed where the files came from. */
    refresh(account) {
      if (account.source === undefined) return;
      for (const [name, fits] of [['key_file', isKey], ['cert_file', isCert]]) {
        const now = read(account.source[name]);
        if (!fits(now) || account[name] === undefined || read(account[name])?.equals(now)) continue;
        try {
          write(account[name], now);
        } catch {
          // Held by another program at this moment: the next look takes it over.
        }
      }
    },
    drop(id) {
      const { folder } = copies(id);
      if (!existsSync(folder)) return;
      // One by one: rmSync leaves files behind, without a word, where a path has Chinese in it.
      for (const name of readdirSync(folder)) unlinkSync(join(folder, name));
      rmdirSync(folder);
    },
  };
}
