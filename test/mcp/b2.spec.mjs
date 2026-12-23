// Backblaze B2: the key goes in once, is checked, and never comes out; machines get keys of
// their own that may not delete, and those go again. B2's API is a stand-in here.
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { folderSizes, judgeReceipt, judgeSums, parseSums, startB2, storePath, sumsScript } from '../../src/mcp/b2.mjs';

const KEY_ID = '0045a9d0028b9c0000000001';
const KEY = 'K004abcdefghijklmnopqrstuvwxyz0123';

function fakeB2({ capabilities = ['listBuckets', 'listFiles', 'readFiles', 'writeFiles', 'writeKeys', 'deleteKeys', 'deleteFiles'] } = {}) {
  const seen = [];
  const keys = new Map();
  const call = async (url, { method, headers, body }) => {
    const name = new URL(url).pathname.split('/').pop();
    const json = body ? JSON.parse(body) : {};
    seen.push({ name, method, json, auth: headers.authorization });
    if (name === 'b2_authorize_account') {
      const ok = headers.authorization === `Basic ${Buffer.from(`${KEY_ID}:${KEY}`).toString('base64')}`;
      if (!ok) return { status: 401, text: JSON.stringify({ code: 'unauthorized', message: 'bad key' }) };
      return { status: 200, text: JSON.stringify({ accountId: 'acc1', authorizationToken: 'tok1', apiInfo: { storageApi: { apiUrl: 'https://api004.example.test', s3ApiUrl: 'https://s3.us-west-004.backblazeb2.com', allowed: { capabilities } } } }) };
    }
    if (headers.authorization !== 'tok1') return { status: 401, text: JSON.stringify({ code: 'bad_auth_token' }) };
    if (name === 'b2_list_buckets') {
      return { status: 200, text: JSON.stringify({ buckets: json.bucketName === 'labdata' ? [{ bucketId: 'f4a9b', bucketName: 'labdata', bucketType: 'allPrivate', defaultServerSideEncryption: { isClientAuthorizedToRead: true, value: { mode: 'SSE-B2', algorithm: 'AES256' } }, lifecycleRules: [{ fileNamePrefix: '', daysFromHidingToDeleting: 1, daysFromUploadingToHiding: null }], fileLockConfiguration: { value: { isFileLockEnabled: false } }, revision: 2 }] : [] }) };
    }
    if (name === 'b2_create_key') {
      const id = `lent${keys.size + 1}`;
      keys.set(id, json);
      return { status: 200, text: JSON.stringify({ applicationKeyId: id, applicationKey: `secret-${id}`, expirationTimestamp: Date.now() + json.validDurationInSeconds * 1000 }) };
    }
    if (name === 'b2_delete_key') {
      keys.delete(json.applicationKeyId);
      return { status: 200, text: '{}' };
    }
    return { status: 400, text: JSON.stringify({ code: 'bad_request' }) };
  };
  return { call, seen, keys };
}

const fresh = () => mkdtempSync(join(tmpdir(), 'acm-b2-'));
const env = { ...process.env, ACM_B2_API: 'https://api.example.test', ACM_WAKE_PROXY: 'off' };

test('paths in the bucket are those below MyDrive, and never leave it', () => {
  assert.equal(storePath('/content/drive/MyDrive/WORK_DRIVE/runs/x/'), 'WORK_DRIVE/runs/x');
  assert.equal(storePath('MyDrive/a/b'), 'a/b');
  assert.throws(() => storePath('a/../b'), { code: 'INVALID_ARGUMENT' });
  // "MyDrive" is that folder's name only as a whole, and read twice the path is the same: no key for another folder than was shown.
  assert.equal(storePath('MyDriveArchive/data'), 'MyDriveArchive/data');
  assert.equal(storePath('MyDrive/MyDrive/private'), 'private');
  assert.equal(storePath(storePath('MyDrive/MyDrive/private')), storePath('MyDrive/MyDrive/private'));
  assert.equal(storePath('content/drive/MyDriveX/a'), 'content/drive/MyDriveX/a');
  // No line break (a shell would read another path) and no endless name.
  assert.throws(() => storePath('a/b\nc'), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => storePath('a/'.repeat(400)), { code: 'INVALID_ARGUMENT' });
});

test('a key that may not make keys is refused and nothing of it is kept', async () => {
  const dataDir = fresh();
  const fake = fakeB2({ capabilities: ['listBuckets', 'listFiles', 'readFiles', 'writeFiles'] });
  const b2 = startB2({ dataDir, env, call: fake.call });
  try {
    await assert.rejects(b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' }), (error) => error.code === 'KEY_TOO_NARROW' && error.details.missing.includes('writeKeys'));
    assert.equal(b2.view().state, 'not_set_up');
    assert.deepEqual(readdirSync(join(dataDir, 'b2')).filter((name) => name.startsWith('key')), []);
  } finally {
    b2.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the key is checked, kept encrypted, and shown only masked', async () => {
  const dataDir = fresh();
  const fake = fakeB2();
  const b2 = startB2({ dataDir, env, call: fake.call });
  try {
    await assert.rejects(b2.save({ key_id: KEY_ID, key: KEY, bucket: 'nosuchbucket' }), { code: 'NO_BUCKET' });
    const view = await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    assert.equal(view.state, 'ok');
    assert.equal(view.bucket, 'labdata');
    assert.equal(view.key_id, '0045a9…0001');
    assert.deepEqual([view.bucket_info.type, view.bucket_info.encryption, view.bucket_info.object_lock], ['allPrivate', 'AES256', false]);
    assert.match(view.rule, /goes to the bucket first/);
    // Nowhere in clear: not in what is shown, not in the files.
    assert.ok(!JSON.stringify(view).includes(KEY));
    for (const name of readdirSync(join(dataDir, 'b2'))) assert.ok(!readFileSync(join(dataDir, 'b2', name), 'utf8').includes(KEY), name);
    // A second save without the key keeps the one there.
    assert.equal((await b2.save({ key_id: KEY_ID, bucket: 'labdata' })).state, 'ok');
  } finally {
    b2.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a machine gets a key of its own: this bucket, no deleting, for hours, and it goes again', async () => {
  const dataDir = fresh();
  const fake = fakeB2();
  const b2 = startB2({ dataDir, env, call: fake.call });
  try {
    await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    const one = await b2.lend({ purpose: 'hpc-run 1', by: 'tester', hours: 30, prefix: 'WORK_DRIVE/runs/a', name: 'B2STORE' });
    const asked = fake.keys.get(one.id);
    assert.deepEqual(asked.capabilities, ['listBuckets', 'listFiles', 'readFiles', 'writeFiles']);
    assert.deepEqual(asked.bucketIds, ['f4a9b']);
    assert.equal(asked.namePrefix, 'WORK_DRIVE/runs/a/', 'runs/a, and not runs/ab');
    for (const all of [undefined, '', 'MyDrive', '/content/drive/MyDrive/']) await assert.rejects(b2.lend({ purpose: 'all', hours: 1, prefix: all }), /never for all of it/);
    assert.equal(fake.keys.size, 1);
    assert.equal(asked.validDurationInSeconds, 30 * 3600);
    assert.match(asked.keyName, /^agora-hpc-run-1-[0-9a-f]{6}$/);
    assert.deepEqual(one.lines.slice(0, 3), ['[B2STORE]', 'type = b2', `account = ${one.id}`]);
    assert.equal(one.remote, 'B2STORE:labdata');
    // Listed for the console without its secret.
    const listed = b2.view().lent_keys;
    assert.equal(listed.length, 1);
    assert.ok(!JSON.stringify(listed).includes('secret-'));
    // Taken back: gone at B2 and here.
    assert.equal(await b2.giveBack(one.id), true);
    assert.equal(fake.keys.size, 0);
    assert.equal(b2.view().lent_keys.length, 0);
    // Removing the operator's key takes back all that were lent.
    // Given back at the same moment, each takes its own line away.
    const [x, y, z] = [await b2.lend({ purpose: 'x', hours: 1, prefix: 'p/x' }), await b2.lend({ purpose: 'y', hours: 1, prefix: 'p/y' }), await b2.lend({ purpose: 'z', hours: 1, prefix: 'p/z' })];
    await Promise.all([b2.giveBack(x.id), b2.giveBack(y.id)]);
    assert.deepEqual(b2.view().lent_keys.map((one) => one.purpose), ['z']);
    assert.deepEqual([...fake.keys.keys()], [z.id]);
    await b2.lend({ purpose: 'a', hours: 1, prefix: 'p/a' });
    await b2.lend({ purpose: 'b', hours: 1, prefix: 'p/b' });
    assert.equal((await b2.remove()).state, 'not_set_up');
    assert.equal(fake.keys.size, 0);
  } finally {
    b2.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('b2_call shows the bucket to any session, never a key', async () => {
  const dataDir = fresh();
  const fake = fakeB2();
  const callCore = async () => ({ ok: true, result: { session_id: 'ses_a' } });
  const b2 = startB2({ dataDir, env, call: fake.call, callCore });
  try {
    const before = await b2.handle('t', 'b2_call', { op: 'status' });
    assert.equal(before.result.state, 'not_set_up');
    await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    await b2.lend({ purpose: 'x', hours: 1, prefix: 'runs/x' });
    const after = await b2.handle('t', 'b2_call', { op: 'status' });
    assert.equal(after.result.lent_keys, 1);
    assert.ok(!JSON.stringify(after).includes('secret-') && !JSON.stringify(after).includes(KEY));
    assert.equal((await b2.handle('t', 'b2_call', { op: 'nope' })).error.code, 'INVALID_ARGUMENT');
    // stores: every place data is kept, in a few lines, once the service has put the layers together.
    assert.equal((await b2.handle('t', 'b2_call', { op: 'stores' })).error.code, 'NOT_SET_UP');
    b2.storesWith(async () => ({ rule: 'B2 first', drive: { uploads: 'capped' } }));
    assert.deepEqual((await b2.handle('t', 'b2_call', { op: 'stores' })).result, { rule: 'B2 first', drive: { uploads: 'capped' } });
  } finally {
    b2.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('what a machine lists is compared with the bucket: every file, its size, its SHA-1 where B2 keeps one, its time where it keeps none', () => {
  const text = `SIZE 4 a.txt\nTIME 1797000000.5120000000 a.txt\nSIZE 9 sub/b c.bin\nTIME 1797000001.0000000000 sub/b c.bin\nSIZE 7000 big.bin\nTIME 1797000002.9000000000 big.bin\n${'a'.repeat(40)}  ./a.txt\n${'b'.repeat(40)}  ./sub/b c.bin\n${'c'.repeat(40)}  ./big.bin\nSUMS_OK\n`;
  const made = parseSums(text);
  assert.deepEqual([...made.keys()], ['a.txt', 'sub/b c.bin', 'big.bin']);
  assert.deepEqual(made.get('sub/b c.bin'), { size: 9, time: 1797000001, sha1: 'b'.repeat(40) });
  assert.equal(parseSums(text.replace('SUMS_OK\n', '')), undefined, 'a list that did not end is no list');
  const when = (seconds) => new Date(seconds * 1000).toISOString();
  const items = [{ path: 'a.txt', size: 4, sha1: 'a'.repeat(40) }, { path: 'sub/b c.bin', size: 9, sha1: 'b'.repeat(40) }, { path: 'big.bin', size: 7000, sha1: null, at: when(1797000002.9) }, { path: 'sub', dir: true }];
  assert.deepEqual(judgeSums('labdata/x', made, items), { on_b2: 'labdata/x', files: 3, bytes: 7013, results: 3, by_sha1: 2, by_size_only: 1, verified: true, checked_by: 'b2' });
  // Another size, another SHA-1, or not there: not verified, and said which.
  const short_ = judgeSums('labdata/x', made, [items[0], { ...items[1], sha1: 'f'.repeat(40) }, { ...items[2], size: 6999 }]);
  assert.equal(short_.verified, false);
  assert.match(short_.why, /^2 of 3 files are not in the bucket as made: sub\/b c\.bin \(SHA-1\), big\.bin \(size\)$/);
  assert.match(judgeSums('labdata/x', made, [items[0]]).why, /sub\/b c\.bin \(missing\)/);
  // No SHA-1 in the bucket and the same size, but from another day: an older file, not this one.
  const older = judgeSums('labdata/x', made, [items[0], items[1], { ...items[2], at: when(1796000000) }]);
  assert.deepEqual([older.verified, older.by_size_only], [false, 0]);
  assert.match(older.why, /big\.bin \(no SHA-1 there, and another time: an older file of the same size\)/);
  // The run's own log alone is no result.
  const log = parseSums(`SIZE 12 run.log\n${'d'.repeat(40)}  ./run.log\nSIZE 0 empty.txt\n${'e'.repeat(40)}  ./empty.txt\nSUMS_OK\n`);
  const only = judgeSums('labdata/x', log, [{ path: 'run.log', size: 12, sha1: 'd'.repeat(40) }, { path: 'empty.txt', size: 0, sha1: 'e'.repeat(40) }]);
  assert.deepEqual([only.verified, only.results, only.why], [false, 0, 'the run wrote nothing of its own (its log only)']);
  assert.match(sumsScript("/a/it's", { gentle: true }), /^cd '\/a\/it'\\''s' && find \. .* -printf 'SIZE %s %P\\nTIME %T@ %P\\n' .* nice -n 19 ionice -c3 sha1sum && echo SUMS_OK$/);
  // A receipt names what the run says it made: all of it must be in the bucket.
  assert.deepEqual(judgeReceipt(JSON.stringify({ files: [{ path: 'a.txt', sha256: 'x' }, { path: './sub/b c.bin' }] }), items), { ok: true, text: 'ok (2 of 2 files it names are in the bucket)' });
  assert.deepEqual(judgeReceipt(JSON.stringify({ outputs: { 'a.txt': 'x', 'gone.nc': 'y' } }), items), { ok: false, text: 'bad (1 of 2 files it names are in the bucket)' });
  assert.deepEqual(judgeReceipt('{', items), { ok: false, text: 'unreadable' });
  // A file the receipt names that is empty: there when it is empty where it was made, and not when only the bucket's is.
  const withEmpty = [{ path: 'a.csv', size: 3 }, { path: 'time.txt', size: 0 }];
  const named = JSON.stringify({ files: { 'a.csv': 'c'.repeat(64), 'time.txt': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' } });
  assert.deepEqual(judgeReceipt(named, withEmpty, new Map([['a.csv', { size: 3 }], ['time.txt', { size: 0 }]])), { ok: true, text: 'ok (2 of 2 files it names are in the bucket)' });
  assert.deepEqual(judgeReceipt(named, withEmpty, new Map([['a.csv', { sha1: 'x' }], ['time.txt', { sha1: 'da39a3ee5e6b4b0d3255bfef95601890afd80709' }]])).ok, true);
  assert.deepEqual(judgeReceipt(named, withEmpty, new Map([['a.csv', { size: 3 }], ['time.txt', { size: 9 }]])), { ok: false, text: 'bad (1 of 2 files it names are in the bucket)' });
  assert.deepEqual(judgeReceipt(named, withEmpty).ok, false);
  assert.equal(judgeReceipt('{"files": []}', items).ok, false);
  // One that names no files (a status, some figures) has nothing to compare: its keys are no file names.
  const none = { ok: true, text: 'names no files (nothing of it to compare)' };
  assert.deepEqual(judgeReceipt(JSON.stringify({ status: 'PASS', run_id: 'r1', commit: 'abc', n_files: 8, elapsed_s: 12.5 }), items), none);
  assert.deepEqual(judgeReceipt(JSON.stringify({ status: 'PASS', results: { loss: 0.1, note: 'fine' } }), items), none);
  assert.deepEqual(judgeReceipt('"done"', items), none);
  assert.deepEqual(judgeReceipt('[1, 2]', items), none);
  // The receipt itself as a map of path to checksum, or a list of names.
  assert.equal(judgeReceipt(JSON.stringify({ 'a.txt': 'a'.repeat(64), 'sub/b c.bin': { sha256: 'b'.repeat(64), size: 3 } }), items).text, 'ok (2 of 2 files it names are in the bucket)');
  assert.equal(judgeReceipt(JSON.stringify({ 'a.txt': 'a'.repeat(64), 'gone.nc': 'sha256:' + 'c'.repeat(64) }), items).text, 'bad (1 of 2 files it names are in the bucket)');
  assert.equal(judgeReceipt(JSON.stringify(['a.txt', 'gone.nc']), items).text, 'bad (1 of 2 files it names are in the bucket)');
});

test('a key for reading only, the self-test of lending, and b2_call where and to_drive', async () => {
  const dataDir = fresh();
  const fake = fakeB2();
  const callCore = async (token, tool, args) => ({ ok: true, result: { session_id: 'ses_a', window: 'w-a', asked: args } });
  const b2 = startB2({ dataDir, env, call: fake.call, callCore, rcloneExe: async () => undefined });
  try {
    const view = await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    // Without rclone here the way a machine takes cannot be tried: said, and the key that was lent for it is gone.
    assert.deepEqual([view.state, view.lend_check.state], ['ok', 'failed']);
    assert.match(view.lend_check.why, /rclone is not installed/);
    assert.equal(fake.keys.size, 0);
    const reader = await b2.lend({ purpose: 'to-drive', hours: 2, prefix: 'proj_a/final', readOnly: true });
    assert.deepEqual(fake.keys.get(reader.id).capabilities, ['listBuckets', 'listFiles', 'readFiles']);
    await b2.giveBack(reader.id);
    // to_drive: asked of whoever serves the way to Drive, with who asked; it changes something, and is asked as such.
    assert.equal((await b2.handle('t', 'b2_call', { op: 'to_drive', args: { path: 'proj_a/final' } })).error.code, 'NOT_SET_UP');
    assert.equal((await b2.handle('t', 'b2_call', { op: 'where', args: {} })).error.code, 'INVALID_ARGUMENT');
    assert.match(b2.view().rule, /always kept in both, B2 and Drive/);
  } finally {
    b2.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('waste leaves the bucket when a session decides so: shown first, then with the number of files it saw, never a top folder, work under way or what waits for Drive, and written down', async () => {
  const dataDir = fresh();
  const bucket = mkdtempSync(join(tmpdir(), 'acm-b2-bucket-'));
  // A stand-in for rclone: node itself, made to answer size and purge from a folder before it looks for a script.
  const stand = join(dataDir, 'rclone-stand.cjs');
  writeFileSync(stand, `const fs = require('fs'); const path = require('path');
const verb = path.basename(process.argv[1]); const at = process.argv[2];
const dir = path.join(process.env.STAND_BUCKET, at.replace(/^AGORAB2:[^/]*\\/?/, ''));
const all = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(path.join(d, e.name)) : [path.join(d, e.name)]));
if (!fs.existsSync(dir)) { console.error('directory not found'); process.exit(3); }
if (verb === 'size') { const files = all(dir); console.log(JSON.stringify({ count: files.length, bytes: files.reduce((n, one) => n + fs.statSync(one).size, 0) })); process.exit(0); }
if (verb === 'purge') { fs.appendFileSync(path.join(process.env.STAND_BUCKET, '..', 'purged-' + path.basename(process.env.STAND_BUCKET)), at + '\\n'); if (!fs.existsSync(path.join(dir, 'stays'))) fs.rmSync(dir, { recursive: true }); process.exit(0); }
process.exit(9);
`);
  const fake = fakeB2();
  const asked = [];
  const callCore = async (token, tool, args) => { asked.push(args); return { ok: true, result: { session_id: 'ses_a', window: 'w-a' } }; };
  const b2 = startB2({ dataDir, env: { ...env, STAND_BUCKET: bucket, NODE_OPTIONS: `--require ${stand.replaceAll('\\', '/')}` }, call: fake.call, callCore, rcloneExe: async () => process.execPath });
  const put = (rel, text) => { mkdirSync(join(bucket, rel, '..'), { recursive: true }); writeFileSync(join(bucket, rel), text); };
  const remove = (args) => b2.handle('t', 'b2_call', { op: 'remove', args });
  try {
    await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    put('_agora_test/old/a.bin', 'aaaa');
    put('_agora_test/old/sub/b.bin', 'bb');
    put('WORK/final/paper.csv', 'x');
    // Never the bucket or a folder at its top; nothing that is not there.
    assert.equal((await remove({ path: '_agora_test', yes: true, files: 2 })).error.code, 'INVALID_ARGUMENT');
    assert.equal((await remove({ path: '', yes: true })).error.code, 'INVALID_ARGUMENT');
    assert.equal((await remove({ path: '_agora_test/none' })).error.code, 'NOT_ON_B2');
    // Shown first: nothing goes, and it is not asked of the core as a change.
    const first = await remove({ path: '_agora_test/old' });
    assert.equal(first.ok, true, JSON.stringify(first.error));
    const shown = first.result.preview;
    assert.deepEqual([shown.path, shown.files, shown.bytes], ['labdata/_agora_test/old', 2, 6]);
    assert.match(shown.note, /cannot be undone.*yes true and files 2/);
    assert.equal(asked.at(-1).changes, false);
    assert.ok(existsSync(join(bucket, '_agora_test/old/a.bin')));
    // With yes it wants the number it showed: a folder that grew meanwhile is not what was looked at.
    assert.equal((await remove({ path: '_agora_test/old', yes: true })).error.code, 'CHANGED');
    put('_agora_test/old/c.bin', 'c');
    assert.equal((await remove({ path: '_agora_test/old', yes: true, files: 2 })).error.code, 'CHANGED');
    assert.ok(existsSync(join(bucket, '_agora_test/old/c.bin')));
    // Work that holds a key for the folder, above it or below it, is writing or reading there.
    const key = await b2.lend({ purpose: 'colab-run-1', hours: 2, prefix: '_agora_test/old/sub' });
    assert.equal((await remove({ path: '_agora_test/old', yes: true, files: 3 })).error.code, 'IN_USE');
    await b2.giveBack(key.id);
    // What still waits here to be copied to Drive is not waste.
    b2.others(async (path) => (path === 'WORK/final' ? [{ waits_for_drive: { id: 'h1' } }] : []));
    assert.equal((await remove({ path: 'WORK/final', yes: true, files: 1 })).error.code, 'ONLY_COPY');
    assert.ok(existsSync(join(bucket, 'WORK/final/paper.csv')));
    // Decided: gone, asked of the core as a change, written down with who and why.
    const done = await remove({ path: '_agora_test/old', yes: true, files: 3, note: 'left by a test' });
    assert.deepEqual(done.result.removed, { path: 'labdata/_agora_test/old', files: 3, bytes: 7 });
    assert.match(done.result.record, /code_version \{kind: "remove", target: "b2:labdata\/_agora_test\/old"/);
    assert.equal(asked.at(-1).changes, true);
    assert.equal(existsSync(join(bucket, '_agora_test/old')), false);
    const written = JSON.parse(readFileSync(join(dataDir, 'b2', 'removed.json'), 'utf8'));
    assert.deepEqual(written.map((one) => [one.path, one.by, one.files, one.bytes, one.note]), [['_agora_test/old', 'w-a', 3, 7, 'left by a test']]);
    // A removal that leaves files behind says so, and is written down as it went.
    put('_agora_test/stuck/stays', 's');
    const stuck = await remove({ path: '_agora_test/stuck', yes: true, files: 1 });
    assert.equal(stuck.error.code, 'B2_FAILED');
    assert.match(stuck.error.message, /0 of 1 files were removed, 1 are still there/);
    assert.equal(JSON.parse(readFileSync(join(dataDir, 'b2', 'removed.json'), 'utf8')).at(-1).left, 1);
    // The console shows what was removed lately, newest first.
    const lately = (await b2.console({ method: 'GET', path: '/connectors/b2' })).removed;
    assert.deepEqual(lately.map((one) => [one.path, one.files, one.left]), [['_agora_test/stuck', 1, 1], ['_agora_test/old', 3, undefined]]);
  } finally {
    b2.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(bucket, { recursive: true, force: true });
    rmSync(join(bucket, '..', `purged-${basename(bucket)}`), { force: true });
  }
});

test('the bucket is counted from one listing: the whole, the top folders, and the folders below them to the third level', () => {
  const sizes = folderSizes();
  for (const line of ['10\ta.txt', '100\tWORK/10_RAW/era5/2020/x.nc', '50\tWORK/10_RAW/era5/y.nc', '30\tWORK/10_RAW/z.csv', '7\tWORK/40_RUNS/r1/out.bin\r', '1\tother/f', 'not a line', '\tno-size', '5\t']) sizes.add(line);
  const made = sizes.done();
  assert.deepEqual([made.total, made.loose], [{ count: 6, bytes: 198 }, { count: 1, bytes: 10 }]);
  assert.deepEqual(made.folders, [{ name: 'WORK', count: 4, bytes: 187 }, { name: 'other', count: 1, bytes: 1 }]);
  assert.deepEqual(made.tree, [{ path: 'WORK/10_RAW', count: 3, bytes: 180 }, { path: 'WORK/40_RUNS', count: 1, bytes: 7 }, { path: 'WORK/10_RAW/era5', count: 2, bytes: 150 }, { path: 'WORK/40_RUNS/r1', count: 1, bytes: 7 }]);
  // Nothing in it: no folder, no loose files.
  assert.deepEqual(folderSizes().done(), { total: { count: 0, bytes: 0 }, folders: [], tree: [] });
});

test('the figures: how the bucket grew, what went in by day, platform and session, and what is under way; only when asked for', async () => {
  const dataDir = fresh();
  const fake = fakeB2();
  const callCore = async () => ({ ok: true, result: { session_id: 'ses_a' } });
  const at = (hours) => new Date(Date.now() - hours * 3600_000).toISOString();
  mkdirSync(join(dataDir, 'b2'), { recursive: true });
  writeFileSync(join(dataDir, 'b2', 'usage.json'), JSON.stringify({ at: at(0.5), total: { count: 40, bytes: 5e12 }, folders: [{ name: 'WORK', count: 40, bytes: 5e12 }], tree: [{ path: 'WORK/10_RAW', count: 30, bytes: 4e12 }, { path: 'WORK/10_RAW/era5', count: 20, bytes: 3e12 }, { path: 'WORK/40_RUNS', count: 10, bytes: 1e12 }] }));
  // Four days of counts, a terabyte a day.
  writeFileSync(join(dataDir, 'b2', 'history.json'), JSON.stringify([96, 72, 48, 24, 0.5].map((hours) => ({ at: at(hours), bytes: 5e12 - (hours - 0.5) / 24 * 1e12, count: 40 }))));
  writeFileSync(join(dataDir, 'b2', 'uploads.json'), JSON.stringify([
    { at: at(24 * 40), source: 'thunder:old:/w', path: 'a/old', by: 'w1', files: 1, bytes: 9e9, seconds: 9, state: 'verified' },
    { at: at(24 * 3), source: 'thunder:box:/w', path: 'a/1', by: 'w1', files: 10, bytes: 4e9, seconds: 40, state: 'verified' },
    { at: at(30), source: 'colab:rt:/w', path: 'a/2', by: 'w2', files: 5, bytes: 1e9, seconds: 10, state: 'verified' },
    { at: at(2), source: 'pi@student:/w', path: 'a/3', by: 'w1', files: 2, bytes: 5e8, seconds: 10, through: 'vps (relay)', state: 'verified' },
    { at: at(1), source: 'thunder:box:/w', path: 'a/4', by: 'w2', state: 'not verified', error: '1 of 3 files are not in the bucket as made' },
  ]));
  const b2 = startB2({ dataDir, env, call: fake.call, callCore });
  try {
    await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    b2.flowWith(() => ({ syncing: [{ run_id: 'exec-1', target: 'thunder:box', path: 'a/5' }], drive_cap: { state: 'capped' } }));
    const plain = (await b2.handle('t', 'b2_call', { op: 'status' })).result;
    assert.deepEqual([plain.stats, plain.schedule, plain.history], [undefined, undefined, undefined], 'not sent unless asked for');
    const { result } = await b2.handle('t', 'b2_call', { op: 'status', args: { stats: true } });
    assert.equal(result.history, undefined, 'the curve is the console\'s');
    // The folders below the top ones come with the figures only, the largest first.
    assert.deepEqual([plain.usage.folders.length, plain.usage.tree, plain.usage.below], [1, undefined, undefined]);
    assert.deepEqual([result.usage.tree, result.usage.below.map((one) => one.path)], [undefined, ['WORK/10_RAW', 'WORK/10_RAW/era5', 'WORK/40_RUNS']]);
    const { stats, schedule } = result;
    assert.deepEqual(stats.day, { uploads: 2, bytes: 5e8, files: 2, failed: 1 });
    assert.deepEqual(stats.week, { uploads: 4, bytes: 5.5e9, files: 17, failed: 1 });
    assert.equal(stats.daily.length, 14);
    assert.equal(stats.daily.reduce((sum, one) => sum + one.uploads, 0), 4, 'the upload of 40 days ago is in no day of the fourteen');
    assert.deepEqual(stats.by_platform.map((one) => [one.name, one.uploads, one.bytes, one.failed]), [['thunder', 2, 4e9, 1], ['colab', 1, 1e9, 0], ['pi', 1, 5e8, 0]]);
    assert.deepEqual(stats.by_session.map((one) => [one.name, one.uploads]), [['w1', 2], ['w2', 2]]);
    assert.equal(stats.bytes_per_second, Math.round(5.5e9 / 60));
    assert.ok(Math.abs(stats.growth_bytes_per_day - 1e12) < 1e9, String(stats.growth_bytes_per_day));
    assert.ok(Math.abs(stats.in_30_days.bytes - 35e12) < 1e11 && Math.abs(stats.in_30_days.storage_usd_month - 35 * 6.95) < 1, JSON.stringify(stats.in_30_days));
    assert.equal(schedule.counting, false);
    assert.equal(Date.parse(schedule.next_count_at) - Date.parse(schedule.counted_at), 3600_000);
    assert.deepEqual([schedule.keys.lent, schedule.syncing[0].run_id, schedule.drive_cap.state], [0, 'exec-1', 'capped']);
    // The console gets all of it, the curve too.
    const page = await b2.console({ method: 'GET', path: '/connectors/b2' });
    assert.equal(page.history.length, 5);
    assert.ok(page.stats && page.schedule);
    // What the other layers say failing does not take the panel with it.
    b2.flowWith(() => { throw new Error('gone'); });
    assert.equal((await b2.handle('t', 'b2_call', { op: 'status', args: { stats: true } })).result.schedule.syncing, undefined);
  } finally {
    b2.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a busy bucket is asked again: for a key, and for a receipt that did not come; one that never comes is said to be unread', async () => {
  const dataDir = fresh();
  const bucket = mkdtempSync(join(tmpdir(), 'acm-b2-bucket-'));
  // A stand-in for rclone that lists a folder with SHA-1 and gives a file, but fails or gives nothing while "drop" says so.
  const stand = join(dataDir, 'rclone-stand.cjs');
  writeFileSync(stand, `const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const verb = path.basename(process.argv[1]); const at = process.argv[2];
const dir = path.join(process.env.STAND_BUCKET, at.replace(/^AGORAB2:[^/]*\\/?/, ''));
const all = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(path.join(d, e.name)) : [path.join(d, e.name)]));
if (verb === 'lsjson') { console.log(JSON.stringify(all(dir).map((one) => ({ Path: path.relative(dir, one).replaceAll(path.sep, '/'), IsDir: false, Size: fs.statSync(one).size, ModTime: fs.statSync(one).mtime.toISOString(), Hashes: { sha1: crypto.createHash('sha1').update(fs.readFileSync(one)).digest('hex') } })))); process.exit(0); }
if (verb === 'cat') {
  const drop = path.join(process.env.STAND_BUCKET, '..', 'drop-' + path.basename(process.env.STAND_BUCKET));
  const [left, how] = fs.existsSync(drop) ? fs.readFileSync(drop, 'utf8').split(' ') : ['0', ''];
  if (Number(left) > 0) { fs.writeFileSync(drop, (Number(left) - 1) + ' ' + how); if (how === 'fail') { console.error('429 too many requests'); process.exit(5); } if (how === 'part') process.stdout.write('{"files": {"r.t'); process.exit(0); }
  process.stdout.write(fs.readFileSync(dir)); process.exit(0);
}
process.exit(9);
`);
  const fake = fakeB2();
  let refuse = 0;
  const call = async (url, options) => {
    if (url.endsWith('/b2_create_key') && refuse > 0) {
      refuse -= 1;
      return { status: 429, text: JSON.stringify({ code: 'too_many_requests', message: 'Your account has made too many requests; try again later.' }) };
    }
    return fake.call(url, options);
  };
  const b2 = startB2({ dataDir, env: { ...env, ACM_B2_BUSY_WAIT_MS: '2', STAND_BUCKET: bucket, NODE_OPTIONS: `--require ${stand.replaceAll('\\', '/')}` }, call, rcloneExe: async () => process.execPath });
  const drop = (text) => writeFileSync(join(bucket, '..', `drop-${basename(bucket)}`), text);
  try {
    await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    // Refused three times for being busy, the key is made at the fourth asking; refused every time, it fails with B2's words.
    refuse = 3;
    const lent = await b2.lend({ purpose: 'hpc-run busy', by: 'tester', hours: 2, prefix: 'WORK/runs/a', name: 'B2STORE' });
    assert.match(lent.id, /^lent\d+$/);
    assert.equal(refuse, 0);
    refuse = 99;
    await assert.rejects(b2.lend({ purpose: 'hpc-run busy 2', by: 'tester', hours: 2, prefix: 'WORK/runs/a', name: 'B2STORE' }), /b2_create_key: 429 Your account has made too many requests/);
    assert.equal(refuse, 94, 'asked five times, then given up');
    refuse = 0;

    const sha1 = (text) => createHash('sha1').update(text).digest('hex');
    const receipt = JSON.stringify({ files: { 'r.txt': 'a'.repeat(64) } });
    mkdirSync(join(bucket, 'WORK', 'runs', 'a'), { recursive: true });
    writeFileSync(join(bucket, 'WORK', 'runs', 'a', 'r.txt'), 'r\n');
    writeFileSync(join(bucket, 'WORK', 'runs', 'a', 'RECEIPT.json'), receipt);
    const made = new Map([['r.txt', { size: 2, sha1: sha1('r\n') }], ['RECEIPT.json', { size: receipt.length, sha1: sha1(receipt) }]]);
    // The read fails twice, or gives a part and then nothing: read again, and the receipt holds.
    for (const how of ['2 fail', '2 part', '1 empty']) {
      drop(how);
      const seen = await b2.verify('WORK/runs/a', made);
      assert.deepEqual([seen.verified, seen.receipt], [true, 'ok (1 of 1 files it names are in the bucket)'], `${how}: ${JSON.stringify(seen)}`);
    }
    // It never comes: not verified, and said as what it is, a receipt that was not read. Its files are in the bucket as made.
    for (const [how, said] of [['9 fail', 'is there and could not be read'], ['9 empty', 'is there and came empty when read'], ['9 part', 'is there and is no JSON as it was read (15 bytes)']]) {
      drop(how);
      const seen = await b2.verify('WORK/runs/a', made);
      assert.deepEqual([seen.verified, seen.receipt, seen.why, seen.by_sha1], [false, said, `the receipt of the run does not hold: ${said}`, 2], JSON.stringify(seen));
    }
    // A receipt that is read and is no JSON is still told apart from one that names files that are not there.
    drop('0 x');
    writeFileSync(join(bucket, 'WORK', 'runs', 'a', 'RECEIPT.json'), '{"files": {"gone.txt": "' + 'b'.repeat(64) + '"}}');
    const wrong = await b2.verify('WORK/runs/a', new Map([['r.txt', made.get('r.txt')], ['RECEIPT.json', { size: 85, sha1: sha1('{"files": {"gone.txt": "' + 'b'.repeat(64) + '"}}') }]]));
    assert.deepEqual([wrong.verified, wrong.receipt], [false, 'bad (0 of 1 files it names are in the bucket)']);
  } finally {
    b2.stop?.();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(bucket, { recursive: true, force: true });
  }
});
