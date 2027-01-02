// AGORA's own client for Backblaze B2 (scripts/exec/agora-b2.py), which Colab runtimes use in place of
// rclone: run here by this computer's python against a stand-in for B2's API.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('../../scripts/exec/agora-b2.py', import.meta.url));
const python = ['python3', 'python'].find((name) => spawnSync(name, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)'], { windowsHide: true }).status === 0);
const skip = python === undefined ? 'no python on this computer' : false;
const sha1 = (data) => createHash('sha1').update(data).digest('hex');

// The bucket "labdata": name -> { data, info, at }; keys: id -> { secret, prefix, write }.
const store = new Map();
const keys = new Map([['rw', { secret: 'rw-secret', prefix: 'WORK/runs/', write: true }], ['ro', { secret: 'ro-secret', prefix: 'WORK/raw/', write: false }]]);
const tokens = new Map();
const seen = [];
const large = new Map();
let meanwhile;
let fail = [];
let server;
let base;
let dir;

function answer(response, status, body, headers = {}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  response.writeHead(status, { 'content-length': data.length, ...headers });
  response.end(data);
}

async function handle(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const url = new URL(request.url, base);
  const name = url.pathname.split('/').pop();
  seen.push({ name: url.pathname.startsWith('/file/') ? 'download' : name, auth: request.headers.authorization });
  const planned = fail.findIndex((one) => one.name === seen.at(-1).name);
  if (planned >= 0) {
    const [one] = fail.splice(planned, 1);
    if (one.expire) tokens.clear();
    else return answer(response, one.status, { code: one.code ?? 'service_unavailable', message: 'planned' }, one.status === 503 ? { 'retry-after': '0.05' } : {});
  }
  if (name === 'b2_authorize_account') {
    const [id, secret] = Buffer.from(String(request.headers.authorization).replace('Basic ', ''), 'base64').toString().split(':');
    const key = keys.get(id);
    if (key?.secret !== secret) return answer(response, 401, { code: 'unauthorized', message: 'bad key' });
    const token = `tok-${id}-${tokens.size + 1}-${seen.length}`;
    tokens.set(token, key);
    return answer(response, 200, { accountId: 'acc1', authorizationToken: token, apiInfo: { storageApi: { apiUrl: base, downloadUrl: base, allowed: { buckets: [{ id: 'bkt1', name: 'labdata' }], namePrefix: key.prefix } } } });
  }
  const key = tokens.get(request.headers.authorization);
  if (key === undefined) return answer(response, 401, { code: 'expired_auth_token', message: 'sign in again' });
  const allowed = (file) => String(file).startsWith(key.prefix);
  if (url.pathname.startsWith('/file/labdata/')) {
    const file = decodeURIComponent(url.pathname.slice('/file/labdata/'.length));
    if (!allowed(file)) return answer(response, 401, { code: 'unauthorized', message: 'not below the folder of this key' });
    const one = store.get(file);
    return one ? answer(response, 200, one.data, { 'x-bz-content-sha1': one.sha1 }) : answer(response, 404, { code: 'not_found', message: file });
  }
  if (name === 'b2_upload_file' || name === 'b2_upload_part') {
    if (!key.write) return answer(response, 401, { code: 'unauthorized', message: 'this key may only read' });
    if (sha1(body) !== request.headers['x-bz-content-sha1'] || body.length !== Number(request.headers['content-length'])) return answer(response, 400, { code: 'bad_request', message: 'checksum' });
    if (name === 'b2_upload_part') {
      large.get(url.searchParams.get('file')).parts[Number(request.headers['x-bz-part-number']) - 1] = body;
      return answer(response, 200, {});
    }
    const file = decodeURIComponent(request.headers['x-bz-file-name']);
    if (!allowed(file)) return answer(response, 401, { code: 'unauthorized', message: 'not below the folder of this key' });
    store.set(file, { data: body, sha1: sha1(body), info: { src_last_modified_millis: request.headers['x-bz-info-src_last_modified_millis'] }, at: Date.now() });
    return answer(response, 200, { fileName: file });
  }
  const asked = body.length ? JSON.parse(body) : {};
  if (name === 'b2_list_file_names') {
    if (!allowed(asked.prefix)) return answer(response, 401, { code: 'unauthorized', message: 'not below the folder of this key' });
    const names = [...store.keys()].filter((file) => file.startsWith(asked.prefix) && (!asked.startFileName || file >= asked.startFileName)).sort();
    const files = [];
    for (const file of names) {
      const rest = file.slice(asked.prefix.length);
      const cut = asked.delimiter ? rest.indexOf(asked.delimiter) : -1;
      const shown = cut >= 0 ? `${asked.prefix}${rest.slice(0, cut + 1)}` : file;
      if (files.at(-1)?.fileName === shown) continue;
      const one = store.get(file);
      files.push(cut >= 0 ? { fileName: shown, action: 'folder' } : { fileName: file, action: 'upload', contentLength: one.data.length, contentSha1: one.large ? 'none' : one.sha1, fileInfo: one.info, uploadTimestamp: one.at });
    }
    const page = 2; // small pages, so that the next page is asked for
    return answer(response, 200, { files: files.slice(0, page), nextFileName: files.length > page ? files[page].fileName : null });
  }
  if (!key.write) return answer(response, 401, { code: 'unauthorized', message: 'this key may only read' });
  if (name === 'b2_get_upload_url') return answer(response, 200, { uploadUrl: `${base}/up/b2_upload_file`, authorizationToken: request.headers.authorization });
  if (name === 'b2_start_large_file') meanwhile?.();
  if (name === 'b2_start_large_file') {
    const id = `big${large.size + 1}`;
    large.set(id, { name: asked.fileName, info: asked.fileInfo, parts: [] });
    return answer(response, 200, { fileId: id });
  }
  if (name === 'b2_get_upload_part_url') return answer(response, 200, { uploadUrl: `${base}/up/b2_upload_part?file=${asked.fileId}`, authorizationToken: request.headers.authorization });
  if (name === 'b2_finish_large_file') {
    const one = large.get(asked.fileId);
    if (one.parts.length !== asked.partSha1Array.length || one.parts.some((part, index) => sha1(part) !== asked.partSha1Array[index])) return answer(response, 400, { code: 'bad_request', message: 'parts' });
    const data = Buffer.concat(one.parts);
    store.set(one.name, { data, sha1: sha1(data), large: true, info: one.info, at: Date.now() });
    one.finished = true;
    return answer(response, 200, {});
  }
  if (name === 'b2_cancel_large_file') {
    large.get(asked.fileId).cancelled = true;
    return answer(response, 200, {});
  }
  return answer(response, 400, { code: 'bad_request', message: name });
}

const conf = () => join(dir, 'b2.conf');
function run(...args) {
  return new Promise((done) => {
    execFile(python, ['-I', tool, ...args], { env: { ...process.env, AGORA_B2_API: base, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }, windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
      done({ code: error ? (typeof error.code === 'number' ? error.code : 99) : 0, out: stdout.toString(), err: stderr.toString() });
    });
  });
}

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), 'acm-agora-b2-'));
  server = createServer((request, response) => handle(request, response).catch((error) => answer(response, 500, { code: 'internal', message: error.message })));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(conf(), ['[AGORAB2]', 'type = b2', 'account = rw', 'key = rw-secret', 'hard_delete = false', '', '[B2IN]', 'type = b2', 'account = ro', 'key = ro-secret', 'hard_delete = false', ''].join('\n'));
});
after(() => {
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('a folder of results goes up, by SHA-1 and with its times; what is there already is left; what changed goes again', { skip }, async () => {
  const results = join(dir, 'results');
  mkdirSync(join(results, 'sub', 'deep'), { recursive: true });
  writeFileSync(join(results, 'a.txt'), 'first\n');
  writeFileSync(join(results, 'sub', 'r.bin'), Buffer.alloc(70_000, 7));
  writeFileSync(join(results, 'sub', 'deep', '表 1 (final).csv'), 'x,y\n1,2\n');
  writeFileSync(join(results, 'empty.txt'), '');
  writeFileSync(join(results, 'token.agora-secret'), 'not for the bucket');
  utimesSync(join(results, 'a.txt'), new Date('2026-12-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'));
  const flags = ['--config', conf(), '--transfers', '4', '--checkers', '16', '--b2-chunk-size', '64M', '--retries', '5', '--low-level-retries', '20', '--exclude', '*.agora-secret'];
  const first = await run('copy', results, 'AGORAB2:labdata/WORK/runs/one', ...flags);
  assert.equal(first.code, 0, first.err);
  assert.match(first.err, /copy: 4 copied, 0 already there, 0 failed/);
  assert.deepEqual([...store.keys()].sort(), ['WORK/runs/one/a.txt', 'WORK/runs/one/empty.txt', 'WORK/runs/one/sub/deep/表 1 (final).csv', 'WORK/runs/one/sub/r.bin']);
  assert.equal(store.get('WORK/runs/one/sub/r.bin').sha1, sha1(Buffer.alloc(70_000, 7)));
  assert.equal(store.get('WORK/runs/one/a.txt').info.src_last_modified_millis, String(Date.parse('2026-12-01T00:00:00Z')));
  // Again: nothing is sent. Then one file changes and one is new.
  const uploads = () => seen.filter((one) => one.name === 'b2_upload_file').length;
  const sent = uploads();
  const again = await run('copy', results, 'AGORAB2:labdata/WORK/runs/one', ...flags);
  assert.match(again.err, /copy: 0 copied, 4 already there, 0 failed/);
  assert.equal(uploads(), sent);
  writeFileSync(join(results, 'a.txt'), 'second, longer\n');
  writeFileSync(join(results, 'new.txt'), 'n\n');
  const third = await run('copy', results, 'AGORAB2:labdata/WORK/runs/one', ...flags);
  assert.match(third.err, /copy: 2 copied, 3 already there, 0 failed/);
  assert.equal(store.get('WORK/runs/one/a.txt').data.toString(), 'second, longer\n');
  // One file under a name of its own (the list of SHA-1 that lies beside the results).
  const list = await run('copyto', join(results, 'a.txt'), 'AGORAB2:labdata/WORK/runs/one/.agora-manifest-x.sha1', '--config', conf(), '--retries', '5');
  assert.equal(list.code, 0, list.err);
  assert.equal(store.get('WORK/runs/one/.agora-manifest-x.sha1').data.toString(), 'second, longer\n');
});

test('a large file goes up in parts, with the SHA-1 of the whole kept beside it; one that fails is not left begun', { skip }, async () => {
  const results = join(dir, 'large');
  mkdirSync(results);
  const data = Buffer.from(Array.from({ length: 250_000 }, (_, index) => index % 251));
  writeFileSync(join(results, 'big.bin'), data);
  const sized = ['--config', conf(), '--b2-upload-cutoff', '100k', '--b2-chunk-size', '64k'];
  const up = await run('copy', results, 'AGORAB2:labdata/WORK/runs/large', ...sized);
  assert.equal(up.code, 0, up.err);
  const there = store.get('WORK/runs/large/big.bin');
  assert.equal(there.sha1, sha1(data));
  assert.deepEqual([there.large, there.info.large_file_sha1], [true, sha1(data)]);
  assert.equal(seen.filter((one) => one.name === 'b2_upload_part').length, 4);
  // Seen as the same afterwards, by size and time, though B2 lists no SHA-1 for it.
  assert.match((await run('copy', results, 'AGORAB2:labdata/WORK/runs/large', ...sized)).err, /0 copied, 1 already there/);
  // A part that B2 refuses: the file is said to have failed, and what was begun is cancelled.
  writeFileSync(join(results, 'other.bin'), data.subarray(0, 150_000));
  fail = [{ name: 'b2_upload_part', status: 403, code: 'cap_exceeded' }];
  const refused = await run('copy', results, 'AGORAB2:labdata/WORK/runs/large', ...sized);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /ERROR : upload WORK\/runs\/large\/other\.bin, part \d of 3: 403 cap_exceeded/);
  assert.equal([...large.values()].at(-1).cancelled, true);
  assert.ok(!store.has('WORK/runs/large/other.bin'));
  // Written to once its SHA-1 was taken, and as long as before: it is not there under the SHA-1 of what it was.
  meanwhile = () => { meanwhile = undefined; writeFileSync(join(results, 'other.bin'), Buffer.alloc(150_000, 7)); };
  const changed = await run('copy', results, 'AGORAB2:labdata/WORK/runs/large', ...sized);
  assert.equal(changed.code, 1);
  assert.match(changed.err, /other\.bin.*: the file was changed while it went up/);
  assert.deepEqual([[...large.values()].at(-1).cancelled, store.has('WORK/runs/large/other.bin')], [true, false]);
  // Nor when the other content has the length and the time of the first.
  meanwhile = () => { meanwhile = undefined; const at = join(results, 'other.bin'); const was = statSync(at); writeFileSync(at, Buffer.alloc(150_000, 8)); utimesSync(at, was.atime, was.mtime); };
  assert.match((await run('copy', results, 'AGORAB2:labdata/WORK/runs/large', ...sized)).err, /other\.bin.*: the file was changed while it went up/);
  assert.deepEqual([[...large.values()].at(-1).cancelled, store.has('WORK/runs/large/other.bin')], [true, false]);
});

test('a busy server is asked again and an old token renewed; a refusal is said at once', { skip }, async () => {
  const results = join(dir, 'retry');
  mkdirSync(results);
  writeFileSync(join(results, 'r.txt'), 'r\n');
  fail = [{ name: 'b2_upload_file', status: 503 }, { name: 'b2_list_file_names', expire: true }];
  const signIns = () => seen.filter((one) => one.name === 'b2_authorize_account').length;
  const before = signIns();
  const done = await run('copy', results, 'AGORAB2:labdata/WORK/runs/retry', '--config', conf());
  assert.equal(done.code, 0, done.err);
  assert.equal(store.get('WORK/runs/retry/r.txt').data.toString(), 'r\n');
  assert.equal(signIns() - before, 2, 'signed in, and once more when the token was no longer taken');
  // A key that may only read does not write, and one for another folder does not reach this one: no retries.
  const calls = seen.length;
  const readOnly = await run('copy', results, 'B2IN:labdata/WORK/raw/in', '--config', conf());
  assert.equal(readOnly.code, 1);
  assert.match(readOnly.err, /401 unauthorized this key may only read/);
  assert.ok(seen.length - calls <= 4, 'not tried over and over');
  const outside = await run('lsf', 'B2IN:labdata/WORK/runs/one', '--config', conf());
  assert.equal(outside.code, 1);
  assert.match(outside.err, /not below the folder of this key/);
  // No key, no remote, a wrong secret.
  assert.match((await run('lsf', 'NOPE:labdata/WORK/raw', '--config', conf())).err, /no remote NOPE/);
  writeFileSync(join(dir, 'bad.conf'), '[B2IN]\ntype = b2\naccount = ro\nkey = wrong\n');
  const bad = await run('lsf', 'B2IN:labdata/WORK/raw', '--config', join(dir, 'bad.conf'));
  assert.deepEqual([bad.code, /401 unauthorized bad key/.test(bad.err)], [1, true], bad.err);
  assert.ok(!bad.err.includes('wrong'), 'the secret is not printed');
});

test('what a job reads comes down with a key that may only read: a folder, one file, names, and never a mount', { skip }, async () => {
  const put = (name, text, info = {}) => store.set(name, { data: Buffer.from(text), sha1: sha1(Buffer.from(text)), info, at: Date.parse('2026-11-30T00:00:00Z') });
  put('WORK/raw/set/in.csv', '1,2\n', { src_last_modified_millis: String(Date.parse('2026-11-01T00:00:00Z')) });
  put('WORK/raw/set/tiles/t1.tif', 'tile one');
  put('WORK/raw/set/tiles/t2.tif', 'tile two');
  put('WORK/raw/set/tiles/deep/t3.tif', 'tile three');
  put('WORK/raw/set/../escape.txt', 'no');
  const names = await run('--config', conf(), 'lsf', 'B2IN:labdata/WORK/raw/set');
  assert.deepEqual(names.out.trim().split(/\r?\n/), ['../', 'in.csv', 'tiles/'], names.err);
  const all = await run('lsf', 'B2IN:labdata/WORK/raw/set/tiles', '-R', '--config', conf());
  assert.deepEqual(all.out.trim().split(/\r?\n/), ['deep/t3.tif', 't1.tif', 't2.tif']);
  const to = join(dir, 'in');
  const down = await run('--config', conf(), 'copy', 'B2IN:labdata/WORK/raw/set', to);
  assert.equal(down.code, 1, 'the name that would leave the folder is refused, the others come');
  assert.match(down.err, /escape\.txt: not a name a file here can have/);
  assert.match(down.err, /copy: 4 copied, 0 already there, 1 failed/);
  assert.equal(readFileSync(join(to, 'in.csv'), 'utf8'), '1,2\n');
  assert.equal(readFileSync(join(to, 'tiles', 'deep', 't3.tif'), 'utf8'), 'tile three');
  assert.ok(!existsSync(join(dir, 'escape.txt')));
  assert.equal(Math.round(statSync(join(to, 'in.csv')).mtimeMs), Date.parse('2026-11-01T00:00:00Z'), 'with the time its source was written');
  store.delete('WORK/raw/set/../escape.txt');
  // Again: nothing is fetched twice.
  const fetched = () => seen.filter((one) => one.name === 'download').length;
  const had = fetched();
  assert.match((await run('--config', conf(), 'copy', 'B2IN:labdata/WORK/raw/set', to)).err, /copy: 0 copied, 4 already there, 0 failed/);
  assert.equal(fetched(), had);
  // One file: into a folder, to a name, to standard output. What came damaged is not kept.
  assert.equal((await run('--config', conf(), 'copy', 'B2IN:labdata/WORK/raw/set/in.csv', join(dir, 'one'))).code, 0);
  assert.equal(readFileSync(join(dir, 'one', 'in.csv'), 'utf8'), '1,2\n');
  assert.equal((await run('--config', conf(), 'copyto', 'B2IN:labdata/WORK/raw/set/tiles/t1.tif', join(dir, 'named.tif'))).code, 0);
  assert.equal(readFileSync(join(dir, 'named.tif'), 'utf8'), 'tile one');
  assert.equal((await run('--config', conf(), 'cat', 'B2IN:labdata/WORK/raw/set/tiles/t2.tif')).out, 'tile two');
  store.get('WORK/raw/set/tiles/t2.tif').sha1 = sha1('something else');
  const damaged = await run('--config', conf(), 'copyto', 'B2IN:labdata/WORK/raw/set/tiles/t2.tif', join(dir, 'damaged.tif'), '--low-level-retries', '2');
  assert.equal(damaged.code, 1);
  assert.match(damaged.err, /what came has another SHA-1/);
  assert.ok(!existsSync(join(dir, 'damaged.tif')));
  // Asked to mount: said why not, and what to do.
  const mount = await run('--config', conf(), 'mount', 'B2IN:labdata/WORK/raw/set', '/mnt/in', '--daemon', '--read-only');
  assert.equal(mount.code, 2);
  assert.match(mount.err, /there is no mount here .*b2_in copy/);
});
