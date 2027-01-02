// The cloud part of the register against the B2 layer as it really is, not a double of it: a
// backup goes up, is read back, and one that came out different is taken away again. rclone and
// B2's own API are stand-ins, the bucket is a folder.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { startB2 } from '../../src/mcp/b2.mjs';
import { startCloud } from '../../src/mcp/place-cloud.mjs';
import { compiled, policyOf } from '../../src/mcp/place-policy.mjs';

const base = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-place-b2-'));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
const source = (name) => readFileSync(new URL(`../../src/mcp/${name}`, import.meta.url), 'utf8');
const call = async (url, { headers, body }) => {
  const name = new URL(url).pathname.split('/').pop();
  if (name === 'b2_authorize_account') return { status: 200, text: JSON.stringify({ accountId: 'a', authorizationToken: 't', apiInfo: { storageApi: { apiUrl: 'https://api.example.test', s3ApiUrl: 'https://s3.us-west-004.backblazeb2.com', allowed: { capabilities: ['listBuckets', 'listFiles', 'readFiles', 'writeFiles', 'writeKeys', 'deleteKeys', 'deleteFiles'] } } } }) };
  if (name === 'b2_list_buckets') return { status: 200, text: JSON.stringify({ buckets: [{ bucketId: 'b', bucketName: JSON.parse(body).bucketName ?? 'lab', bucketType: 'allPrivate' }] }) };
  return { status: 400, text: JSON.stringify({ code: 'bad_request', message: String(headers.authorization).slice(0, 0) }) };
};
// node itself, made to answer as rclone from a folder before it looks for a script.
const stand = join(base, 'rclone-stand.cjs');
writeFileSync(stand, `const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const verb = path.basename(process.argv[1]); const args = process.argv.slice(2).filter((one) => !one.startsWith('--'));
if (['copy', 'lsjson', 'size', 'purge'].includes(verb)) {
  const at = (one) => path.join(process.env.STAND_BUCKET, one.replace(/^AGORAB2:[^/]*\\/?/, ''));
  const all = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(path.join(d, e.name)) : [path.join(d, e.name)]));
  if (verb === 'copy') { const to = at(args[1]); fs.mkdirSync(to, { recursive: true }); fs.cpSync(args[0], fs.statSync(args[0]).isFile() ? path.join(to, path.basename(args[0])) : to, { recursive: true }); if (fs.existsSync(path.join(process.env.STAND_BUCKET, 'damage'))) fs.writeFileSync(all(to)[0], 'broken'); process.exit(0); }
  const dir = at(args[0]);
  if (!fs.existsSync(dir)) { console.error('directory not found'); process.exit(3); }
  if (verb === 'size') { const files = all(dir); console.log(JSON.stringify({ count: files.length, bytes: files.reduce((n, one) => n + fs.statSync(one).size, 0) })); process.exit(0); }
  if (verb === 'purge') { fs.rmSync(dir, { recursive: true }); process.exit(0); }
  console.log(JSON.stringify(all(dir).map((one) => ({ Path: path.relative(dir, one).replaceAll(path.sep, '/'), IsDir: false, Size: fs.statSync(one).size, ModTime: fs.statSync(one).mtime.toISOString(), Hashes: { sha1: crypto.createHash('sha1').update(fs.readFileSync(one)).digest('hex') } })))); process.exit(0);
}
`);

test('what the cloud part calls of the other layers is there', () => {
  const used = (of) => [...new Set([...source('place-cloud.mjs').matchAll(of)].map((each) => each[1]))];
  const b2 = startB2({ dataDir: join(base, 'none'), env: {}, call, callCore: async () => ({ ok: true }), rcloneExe: async () => undefined });
  try {
    const names = used(/\bb2\??\.(\w+)\(/g);
    assert.ok(names.includes('local') && names.includes('removeWaste') && names.length >= 5, names.join());
    for (const name of names) assert.equal(typeof b2[name], 'function', `b2.${name}`);
  } finally { b2.stop(); }
  const exported = source('exec.mjs').slice(source('exec.mjs').lastIndexOf('\n  return {\n'));
  for (const name of used(/\bexec\(\)\??\.(\w+)/g)) assert.match(exported, new RegExp(`^    ${name}[:(,]`, 'm'), `exec.${name}`);
  for (const name of used(/\bexec\(\)\??\.drive\??\.(\w+)/g)) assert.match(exported, new RegExp(`^      ${name}:`, 'm'), `exec.drive.${name}`);
});

test('a backup goes to B2, is read back, and one that came out different is taken away again', async () => {
  const bucket = join(base, 'bucket'); mkdirSync(bucket);
  const text = join(base, 'paper'); mkdirSync(join(text, 'fig'), { recursive: true });
  writeFileSync(join(text, 'main.md'), 'the text'); writeFileSync(join(text, 'fig', 'one.svg'), '<svg/>');
  const b2 = startB2({ dataDir: join(base, 'data'), env: { ...process.env, ACM_WAKE_PROXY: 'off', ACM_B2_API: 'https://api.example.test', STAND_BUCKET: bucket, NODE_OPTIONS: `--require ${stand.replaceAll('\\', '/')}` }, call, callCore: async () => ({ ok: true, result: {} }), rcloneExe: async () => process.execPath });
  try {
    await b2.save({ key_id: '0045a9d0028b9c0000000001', key: 'K004abcdefghijklmnopqrstuvwxyz0123', bucket: 'labdata' });
    const policy = compiled(policyOf({ cloud_tops: ['b2:labdata/WORK_DRIVE', 'drive:WORK_DRIVE'] }), { home: 'C:\\Users\\nobody', temp: 'C:\\temp' });
    const cloud = startCloud({ dataDir: join(base, 'data'), b2, places: () => ({ rules: () => policy }), sha1Of: async (path) => createHash('sha1').update(readFileSync(path)).digest('hex') });
    const what = { source: text, name: 'paper', project: 'PaperX', files: [{ path: 'main.md', bytes: 8 }, { path: 'fig/one.svg', bytes: 6 }] };
    const kept = await cloud.keep(what);
    assert.match(kept.location, /^b2:labdata\/WORK_DRIVE\/90_ARCHIVE\/backup\/PaperX\/paper_/);
    assert.match(kept.checked, /^2 file\(s\) read back from B2/);
    const made = join(bucket, 'WORK_DRIVE', '90_ARCHIVE', 'backup', 'PaperX');
    assert.equal(readFileSync(join(made, readdirSync(made)[0], 'fig', 'one.svg'), 'utf8'), '<svg/>');
    writeFileSync(join(bucket, 'damage'), '');
    await assert.rejects(cloud.keep(what), { code: 'NOT_THE_SAME' });
    assert.equal(readdirSync(made).length, 1, 'the good one stays, the other is gone');
    assert.ok(existsSync(join(made, readdirSync(made)[0], 'main.md')));
  } finally { b2.stop(); }
});
