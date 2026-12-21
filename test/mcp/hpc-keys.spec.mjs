// The copies of keys and certificates, and the window a file is chosen in.
//
// Run: node --test test/mcp/hpc-keys.spec.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { keyKeeper } from '../../src/mcp/hpc-keys.mjs';
import { pickFile } from '../../src/mcp/pick-file.mjs';

const base = mkdtempSync(join(tmpdir(), 'acm-keys-'));
after(() => rmSync(base, { recursive: true, force: true }));
const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nmade up for a test\n-----END OPENSSH PRIVATE KEY-----\n';
const CERT = (n) => `ssh-ed25519-cert-v01@openssh.com AAAA${n} test\n`;

test('a key and its certificate are copied, followed while the originals are there, and kept when they go', async () => {
  const keys = keyKeeper({ dir: join(base, 'hpc') });
  const from = join(base, '下 载');
  mkdirSync(from);
  const key = join(from, 'my key');
  writeFileSync(key, KEY);
  await assert.rejects(keys.save('student', { key_file: key, cert_file: '' }), { code: 'CERT_NOT_FOUND' });
  writeFileSync(`${key}-cert.pub`, KEY);
  await assert.rejects(keys.save('student', { key_file: key, cert_file: '' }), { code: 'NOT_A_CERTIFICATE' });
  writeFileSync(`${key}-cert.pub`, CERT(1));
  await assert.rejects(keys.save('student', { key_file: `${key}-cert.pub`, cert_file: '' }), { code: 'NOT_A_KEY' });
  for (const path of ['my key', join(from, 'none')]) await assert.rejects(keys.save('student', { key_file: path, cert_file: '' }), { code: 'KEY_NOT_FOUND' });
  assert.ok(!existsSync(keys.root), 'nothing is kept of what was refused');

  const kept = await keys.save('student', { key_file: key, cert_file: '' });
  assert.deepEqual(kept.source, { key_file: key, cert_file: `${key}-cert.pub` });
  assert.deepEqual(readdirSync(join(keys.root, 'student')).sort(), ['id_sjtu', 'id_sjtu-cert.pub']);
  assert.deepEqual([readFileSync(kept.key_file, 'utf8'), readFileSync(kept.cert_file, 'utf8')], [KEY, CERT(1)]);
  if (process.platform === 'win32') {
    const may = execFileSync('icacls.exe', [kept.key_file], { encoding: 'utf8' });
    assert.equal(may.match(/:\(/g).length, 1, `one account alone may open it: ${may}`);
  }
  // Renewed where it came from: taken over. Something else there, or nothing: not.
  writeFileSync(`${key}-cert.pub`, CERT(2));
  keys.refresh(kept);
  assert.equal(readFileSync(kept.cert_file, 'utf8'), CERT(2));
  writeFileSync(`${key}-cert.pub`, 'half a downl');
  keys.refresh(kept);
  for (const name of readdirSync(from)) unlinkSync(join(from, name));
  rmdirSync(from);
  keys.refresh(kept);
  assert.equal(readFileSync(kept.cert_file, 'utf8'), CERT(2));
  // The account is saved again, its originals gone since.
  assert.deepEqual(await keys.save('student', { ...kept.source }, kept.source), kept);
  keys.drop('student');
  assert.ok(!existsSync(join(keys.root, 'student')));
});

test('a file is chosen in a window of this computer: its whole path, or nothing when it is closed', async () => {
  const path = 'C:\\密钥 夹\\id_ed25519';
  const window = (code) => ({ ...process.env, ACM_PICK_COMMAND: JSON.stringify([process.execPath, '-e', code]) });
  const env = window(`setTimeout(() => console.log('PICKED=' + (process.env.ACM_PICK_TITLE === '私钥文件' ? '${Buffer.from(path).toString('base64')}' : 'bm8=')), 200)`);
  const first = pickFile({ title: '私钥文件', env });
  assert.throws(() => pickFile({ env }), { code: 'BUSY' });
  assert.equal(await first, path);
  assert.equal(await pickFile({ env: window("console.log('PICKED=')") }), null);
  await assert.rejects(pickFile({ env: window('process.exit(3)') }), /exit 3/);
});
