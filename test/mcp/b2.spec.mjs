// Backblaze B2: the key goes in once, is checked, and never comes out; machines get keys of
// their own that may not delete, and those go again. B2's API is a stand-in here.
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { folderSizes, judgeReceipt, judgeSums, parseSums, startB2, storePath, sumsScript } from '../../src/mcp/b2.mjs';

const KEY_ID = '0045a9d0028b9c0000000001';
const KEY = 'K004abcdefghijklmnopqrstuvwxyz0123';

function fakeB2({ capabilities = ['listBuckets', 'listFiles', 'readFiles', 'writeFiles', 'writeKeys', 'deleteKeys', 'deleteFiles'] } = {}) {
  const seen = [];
  const keys = new Map();
  const started = [];
  const cancelled = [];
  // What b2_list_file_names gives; without `list` it knows no such call.
  const files = {};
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
    // As the real one does: a field a call does not know is refused, and the account is such a field for most of them.
    const wants = name === 'b2_list_buckets' || name === 'b2_create_key';
    if (wants !== (json.accountId === 'acc1')) return { status: 400, text: JSON.stringify({ code: 'bad_request', message: wants ? 'required field accountId is missing' : 'unknown field: accountId' }) };
    if (name === 'b2_list_buckets') {
      return { status: 200, text: JSON.stringify({ buckets: /^(labdata|otherone)$/.test(json.bucketName) ? [{ bucketId: json.bucketName === 'labdata' ? 'f4a9b' : 'f4a9c', bucketName: json.bucketName, bucketType: 'allPrivate', defaultServerSideEncryption: { isClientAuthorizedToRead: true, value: { mode: 'SSE-B2', algorithm: 'AES256' } }, lifecycleRules: [{ fileNamePrefix: '', daysFromHidingToDeleting: 1, daysFromUploadingToHiding: null }], fileLockConfiguration: { value: { isFileLockEnabled: false } }, revision: 2 }] : [] }) };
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
    if (name === 'b2_list_unfinished_large_files') {
      const from = json.startFileId === undefined ? 0 : started.findIndex((each) => each.fileId === json.startFileId);
      const part = started.filter((each) => each.fileName.startsWith(json.namePrefix)).slice(from, from + 2);
      const next = started.filter((each) => each.fileName.startsWith(json.namePrefix))[from + 2];
      return { status: 200, text: JSON.stringify({ files: part, nextFileId: next?.fileId ?? null }) };
    }
    if (name === 'b2_list_file_names' && files.list !== undefined) {
      const all = files.list().filter((each) => each.fileName.startsWith(json.prefix)).sort((left, right) => (left.fileName < right.fileName ? -1 : 1));
      const from = json.startFileName === undefined ? 0 : all.findIndex((each) => each.fileName >= json.startFileName);
      const size = Math.min(files.page ?? 2, json.maxFileCount);
      return { status: 200, text: JSON.stringify({ files: all.slice(from, from + size), nextFileName: all[from + size]?.fileName ?? null }) };
    }
    if (name === 'b2_cancel_large_file') {
      cancelled.push(json.fileId);
      return { status: 200, text: '{}' };
    }
    return { status: 400, text: JSON.stringify({ code: 'bad_request' }) };
  };
  return { call, seen, keys, started, cancelled, files };
}

test('parts of uploads that were broken off go by their numbers, below one folder and past an age; nothing else is asked for', async () => {
  const fake = fakeB2();
  const b2 = startB2({ dataDir: fresh(), env, call: fake.call });
  await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
  const old = Date.now() - 3 * 3_600_000;
  fake.started.push({ fileId: 'f1', fileName: 'TOP/90_ARCHIVE/backup/p/a_1/x.bin', uploadTimestamp: old }, { fileId: 'f2', fileName: 'TOP/90_ARCHIVE/backup/p/a_1/y.bin', uploadTimestamp: Date.now() }, { fileId: 'f3', fileName: 'TOP/90_ARCHIVE/backup/p/a_1/z.bin', uploadTimestamp: old }, { fileId: 'f4', fileName: 'TOP/90_ARCHIVE/backup/p/a_10/x.bin', uploadTimestamp: old });
  assert.equal(await b2.cancelUnfinished('TOP/90_ARCHIVE/backup/p/a_1', 3_600_000), 2);
  assert.deepEqual(fake.cancelled, ['f1', 'f3']);
  // An age that is no number would take what is being sent just now.
  for (const age of ['1h', undefined, NaN, -1]) await assert.rejects(b2.cancelUnfinished('TOP/90_ARCHIVE/backup/p/a_1', age), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(fake.cancelled, ['f1', 'f3']);
});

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

test('the files of a folder are asked of B2 itself, page by page; what it cannot tell for certain is asked of rclone', async () => {
  const dataDir = fresh();
  const stand = join(dataDir, 'stand.cjs');
  writeFileSync(stand, `require('fs').appendFileSync(process.env.STAND_LOG, process.argv.slice(1).join(' ') + '\\n'); console.log(JSON.stringify([{ Path: 'slow.txt', Size: 1, ModTime: '2027-01-01T00:00:00.000000000Z', IsDir: false, Hashes: {} }])); process.exit(0);`);
  const started = join(dataDir, 'started.log');
  writeFileSync(started, '');
  // How often it was started for this folder; signing in counts the bucket by itself.
  const slow = () => readFileSync(started, 'utf8').split('\n').filter((line) => line.includes('/runs/a')).length;
  const fake = fakeB2();
  const b2 = startB2({ dataDir, env: { ...env, STAND_LOG: started, NODE_OPTIONS: `--require ${stand.replaceAll('\\', '/')}` }, call: fake.call, rcloneExe: async () => process.execPath });
  try {
    await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    const file = (fileName, more = {}) => ({ fileName, action: 'upload', contentLength: 5, contentSha1: 'A'.repeat(40), uploadTimestamp: 1_767_225_600_000, fileInfo: {}, ...more });
    const ask = () => b2.list('runs/a', { recursive: true, only_files: true, max: 100 });
    fake.files.list = () => [file('runs/a/1'), file('runs/a/sub/2', { contentSha1: 'none', fileInfo: { large_file_sha1: 'b'.repeat(40), src_last_modified_millis: '1767225601500' } }), file('runs/a/sub/3', { contentSha1: `unverified:${'c'.repeat(40)}` }), file('runs/a/4', { contentSha1: 'none' }), file('runs/ab/no')];
    const got = await ask();
    assert.deepEqual(got.items.map((each) => [each.path, each.size, each.sha1]), [['1', 5, 'a'.repeat(40)], ['4', 5, null], ['sub/2', 5, 'b'.repeat(40)], ['sub/3', 5, null]], 'what the sender said and B2 did not check is no check value');
    assert.equal(got.items[2].at, '2026-01-01T00:00:01.500Z');
    assert.deepEqual([got.count, got.more, slow()], [4, undefined, 0]);
    assert.equal((await b2.list('runs/a', { recursive: true, only_files: true, max: 3 })).more, 1);
    // None at all, a name that rclone writes in another way, an answer that is none: rclone says it.
    let turn = 0;
    for (const list of [() => [], () => [file('runs/a/x\\y')], () => [file('runs/a/dir/')], () => [file('runs/a//x')], undefined]) {
      fake.files.list = list;
      turn += 1;
      assert.deepEqual((await ask()).items.map((each) => each.path), ['slow.txt']);
      assert.equal(slow(), turn);
    }
    // With the folders, as it is shown to a reader: always rclone's.
    fake.files.list = () => [file('runs/a/1')];
    await b2.list('runs/a', { recursive: true, max: 10 });
    assert.equal(slow(), turn + 1);
  } finally {
    b2.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('what goes is what was looked at: another bucket that was set meanwhile, or a file of that name that came since', async () => {
  const dataDir = fresh();
  const stand = join(dataDir, 'stand.cjs');
  const started = join(dataDir, 'started.log');
  writeFileSync(started, '');
  writeFileSync(stand, `require('fs').appendFileSync(process.env.STAND_LOG, process.argv.slice(1).join(' ') + '\\n'); console.log(JSON.stringify({ count: 1, bytes: 5 })); process.exit(0);`);
  const fake = fakeB2();
  const held = {};
  const file = (fileName) => ({ fileName, action: 'upload', contentLength: 5, contentSha1: 'a'.repeat(40), uploadTimestamp: 1_767_225_600_000, fileInfo: {} });
  // A second bucket, and an answer that can be made to wait.
  const call = async (url, given) => {
    const name = new URL(url).pathname.split('/').pop();
    const asked = given.body ? JSON.parse(given.body) : {};
    if (name === 'b2_list_buckets') {
      const answer = asked.bucketName === 'otherdata' ? { status: 200, text: JSON.stringify({ buckets: [{ bucketId: 'other1', bucketName: 'otherdata', bucketType: 'allPrivate' }] }) } : await fake.call(url, given);
      if (held.at !== undefined && asked.bucketName === 'labdata') { const { at, come } = held; held.at = undefined; come(); await at; }
      return answer;
    }
    if (name === 'b2_authorize_account' && held.sign !== undefined) { const { sign, signs } = held; held.sign = undefined; signs(); await sign; }
    if (name === 'b2_list_file_names') held.listed = asked.bucketId;
    return fake.call(url, given);
  };
  const b2 = startB2({ dataDir, env: { ...env, STAND_LOG: started, NODE_OPTIONS: `--require ${stand.replaceAll('\\', '/')}` }, call, rcloneExe: async () => process.execPath });
  const purged = () => readFileSync(started, 'utf8').split('\n').filter((line) => line.includes('purge')).length;
  try {
    await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    fake.files.list = () => [file('runs/a/x')];
    // A check of the first bucket is still under way when the second is set: its answer is not written over that one.
    let go; held.at = new Promise((done) => { go = done; });
    const came = new Promise((done) => { held.come = done; });
    const late = assert.rejects(b2.check(), { code: 'CHANGED' });
    await came;
    await b2.save({ bucket: 'otherdata' });
    go();
    await late;
    await b2.list('runs/a', { recursive: true, only_files: true });
    assert.equal(held.listed, 'other1');
    // Nor one that began before another bucket was tried for a moment, and taken back.
    held.sign = new Promise((done) => { go = done; });
    const signed = new Promise((done) => { held.signs = done; });
    const old = assert.rejects(b2.check(), { code: 'CHANGED' });
    await signed;
    await assert.rejects(b2.save({ bucket: 'nosuchbucket' }));
    go();
    await old;
    await b2.list('runs/a', { recursive: true, only_files: true });
    assert.deepEqual([held.listed, b2.bucket()], ['other1', 'otherdata']);
    // Another one is not set while a folder of it is being looked at to go.
    b2.beforeRemoving(async () => ({ count: 1, note: 'Compared.', same: async () => { await assert.rejects(b2.save({ bucket: 'labdata' }), { code: 'IN_USE' }); return false; } }));
    await assert.rejects(b2.removeWaste('runs/a', { yes: true, files: 1 }), (error) => error.code === 'CHANGED' && error.unsent === true && /the folder changed/.test(error.message));
    // Whether it is to go at all is asked as the very last thing, when everything else is ready.
    b2.beforeRemoving(async () => ({ count: 1, note: 'Compared.', same: async () => true }));
    await assert.rejects(b2.removeWaste('runs/a', { yes: true, files: 1, sure: () => { throw new Error('kept after all'); } }), (error) => error.unsent === true && /kept after all/.test(error.message));
    assert.equal(purged(), 0);
    assert.equal(purged(), 0);
    // After it went: nothing below it any more, but a file of its name.
    b2.beforeRemoving(async () => ({ count: 1, note: 'Compared.', same: async () => { fake.files.list = () => [file('runs/a')]; return true; } }));
    await assert.rejects(b2.removeWaste('runs/a', { yes: true, files: 1 }), { code: 'B2_FAILED' });
    fake.files.list = () => [file('runs/a/x')];
    b2.beforeRemoving(async () => ({ count: 1, note: 'Compared.', same: async () => { fake.files.list = () => [file('runs/ab')]; return true; } }));
    assert.equal((await b2.removeWaste('runs/a', { yes: true, files: 1 })).removed.files, 1);
    assert.equal(purged(), 2);
  } finally {
    b2.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('single files of a list go with their old versions, each asked about right before; names that only begin alike stay', async () => {
  const dataDir = fresh();
  const fake = fakeB2();
  const at = 1_767_225_600_000;
  const version = (fileName, fileId, action = 'upload', contentLength = 5) => ({ fileName, fileId, action, contentLength, uploadTimestamp: at });
  // Newest first within a name, as the real one lists them.
  let held = [version('runs/a/m.pt', 'm3'), version('runs/a/m.pt', 'm2', 'hide', 0), version('runs/a/m.pt', 'm1'), version('runs/a/m.pt.json', 'j1'), version('runs/a/grown.pt', 'g1', 'upload', 9), version('runs/a/hidden', 'h2', 'hide', 0), version('runs/a/hidden', 'h1'), version('runs/a/dir/x', 'x1'), version('runs/a/stuck', 's1'), version('runs/lent/y', 'y1'), version('runs/a/set', 'v1')];
  const gone = [];
  let busy = 'm1';
  const call = async (url, given) => {
    const name = new URL(url).pathname.split('/').pop();
    const asked = given.body ? JSON.parse(given.body) : {};
    if (name === 'b2_list_file_versions') {
      const all = held.filter((each) => each.fileName.startsWith(asked.prefix)).sort((left, right) => (left.fileName < right.fileName ? -1 : left.fileName > right.fileName ? 1 : 0));
      const from = asked.startFileId === undefined ? all.findIndex((each) => each.fileName >= asked.startFileName) : all.findIndex((each) => each.fileId === asked.startFileId);
      const next = from === -1 ? undefined : all[from + 2];
      return { status: 200, text: JSON.stringify({ files: from === -1 ? [] : all.slice(from, from + 2), nextFileName: next?.fileName ?? null, nextFileId: next?.fileId ?? null }) };
    }
    if (name === 'b2_delete_file_version') {
      // Busy the first time: what is asked before is asked again when it is sent again.
      if (asked.fileId === busy) { busy = undefined; return { status: 429, text: JSON.stringify({ code: 'too_many_requests' }) }; }
      if (asked.fileId === 's1') return { status: 400, text: JSON.stringify({ code: 'file_not_present', message: 'no such version' }) };
      assert.ok(held.some((each) => each.fileId === asked.fileId && each.fileName === asked.fileName));
      held = held.filter((each) => each.fileId !== asked.fileId); gone.push(asked.fileId);
      return { status: 200, text: '{}' };
    }
    return fake.call(url, given);
  };
  const said = [];
  const b2 = startB2({ dataDir, env, call, say: (line) => said.push(line) });
  await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
  await b2.lend({ purpose: 'x', hours: 1, prefix: 'runs/lent' });
  const looked = [];
  const told = [];
  const sure = [];
  const ends = await b2.removeFiles(['runs/a/m.pt', 'runs/a/grown.pt', 'runs/a/hidden', 'runs/a/dir', 'runs/a/stuck', 'runs/lent/y', 'runs/a/set', 'runs/x'], {
    by: 'w-a', note: 'list rel_1',
    fits: (path, is) => { looked.push([path, is.bytes, is.at]); return is.bytes === 5 ? undefined : { code: 'size', why: 'another size' }; },
    sure: async (path) => { sure.push(path); if (path === 'runs/a/set') throw Object.assign(new Error('it was set to stay'), { stays: { code: 'marked', why: 'set to stay' } }); },
    ended: (end) => told.push(end.path),
  });
  assert.deepEqual(told.toSorted(), ends.map((each) => each.path).toSorted(), 'each is said as it ends');
  assert.deepEqual(Object.fromEntries(ends.map((each) => [each.path, each.removed === true ? 'removed' : each.code])), { 'runs/a/m.pt': 'removed', 'runs/a/grown.pt': 'size', 'runs/a/hidden': 'no_file', 'runs/a/dir': 'no_file', 'runs/a/stuck': 'failed', 'runs/lent/y': 'busy', 'runs/a/set': 'marked', 'runs/x': 'shallow' });
  assert.deepEqual(gone, ['m1', 'm2', 'm3'], 'the newest goes last');
  assert.equal(sure.filter((path) => path === 'runs/a/m.pt').length, 2, 'asked each time the first is sent, and not in the middle of a file');
  assert.deepEqual(held.map((each) => each.fileId).sort(), ['g1', 'h1', 'h2', 'j1', 's1', 'v1', 'x1', 'y1']);
  assert.deepEqual(looked.find(([path]) => path === 'runs/a/m.pt'), ['runs/a/m.pt', 5, new Date(at).toISOString()]);
  assert.equal(said.filter((line) => /w-a removed 1 file\(s\) in runs\/a \(5 bytes\), list rel_1/.test(line)).length, 1, said.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'b2', 'removed.json'), 'utf8')).map(({ path, files, bytes, some }) => ({ path, files, bytes, some })), [{ path: 'runs/a', files: 1, bytes: 5, some: true }]);
  // One that is told to stop while B2 is busy is not sent again.
  held.push(version('runs/b/1', 'b1'), version('runs/b/2', 'b2'), version('runs/b/3', 'b3'));
  busy = 'b1';
  let stop = false;
  const [stopped] = await b2.removeFiles(['runs/b/1'], { fits: () => undefined, sure: () => { if (stop) throw Object.assign(new Error('stopped'), { stays: { code: 'later', why: 'stopped' } }); stop = true; } });
  assert.deepEqual([stopped.code, gone.length], ['later', 3]);
  // Where an end cannot be written down no other file is begun, and the error is given when those under way are over.
  const under = [];
  await assert.rejects(b2.removeFiles(['runs/b/1', 'runs/b/2', 'runs/b/3'], { fits: () => undefined, sure: async (path) => { if (path !== 'runs/b/1') await new Promise((go) => { setTimeout(go, 60); }); under.push(path); }, ended: ({ removed }) => { if (removed) throw new Error('the disk is full'); } }), /the disk is full/);
  assert.deepEqual([gone.slice(3), under.length], [['b1'], 3]);
  // What the bucket has at a path, and a key for one file, which only reads.
  fake.files.list = () => [{ fileName: 'runs/a/x.csv' }, { fileName: 'runs/a/x.csv.bak' }, { fileName: 'runs/a/d/1' }, { fileName: 'runs/a/two' }, { fileName: 'runs/a/two/1' }];
  assert.deepEqual(await Promise.all(['runs/a/x.csv', 'runs/a/d', 'runs/a/two', 'runs/a/x', 'runs/a/none'].map((path) => b2.shape(path))), ['file', 'folder', 'both', undefined, undefined]);
  await b2.lend({ purpose: 'one', prefix: 'runs/a/x.csv', file: true, readOnly: true });
  await b2.lend({ purpose: 'all', prefix: 'runs/a/x.csv', readOnly: true });
  assert.deepEqual([...fake.keys.values()].slice(-2).map((each) => each.namePrefix), ['runs/a/x.csv', 'runs/a/x.csv/']);
  await assert.rejects(b2.lend({ purpose: 'one', prefix: 'runs/a/x.csv', file: true }), /may only read/);
  assert.deepEqual([b2.removedSince('runs/a/m.pt', '2000-01-01')], [undefined], 'what went by a list does not count');
});

test('a removal that takes long says how far it is, and ordered again is the same one', async () => {
  const dataDir = fresh();
  const stand = join(dataDir, 'stand.cjs');
  const started = join(dataDir, 'started.log');
  writeFileSync(started, '');
  // It is over when the file is there.
  writeFileSync(stand, `const fs = require('fs'); fs.appendFileSync(process.env.STAND_LOG, process.argv.slice(1).join(' ') + '\\n');
if (/purge/.test(process.argv[1])) { while (!fs.existsSync(process.env.STAND_LOG + '.go')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); process.exit(0); }
console.error('directory not found'); process.exit(3);`);
  const fake = fakeB2();
  const file = (fileName) => ({ fileName, action: 'upload', contentLength: 5, contentSha1: 'a'.repeat(40), uploadTimestamp: 1_767_225_600_000, fileInfo: {} });
  let there = ['runs/a/1', 'runs/a/2', 'runs/a/3'];
  fake.files.list = () => there.map(file);
  let window_ = 'w-a';
  const callCore = async () => ({ ok: true, result: { session_id: 'ses_a', window: window_ } });
  const b2 = startB2({ dataDir, env: { ...env, ACM_B2_ANSWER_MS: '300', STAND_LOG: started, NODE_OPTIONS: `--require ${stand.replaceAll('\\', '/')}` }, call: fake.call, callCore, rcloneExe: async () => process.execPath });
  const remove = (args) => b2.handle('t', 'b2_call', { op: 'remove', args });
  const purges = () => readFileSync(started, 'utf8').split('\n').filter((line) => line.includes('purge'));
  try {
    await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    b2.beforeRemoving(async () => ({ count: 3, note: 'Compared.', same: async () => true }));
    // An order without a look at the folder is none.
    assert.equal((await remove({ path: 'runs/a', yes: true, files: 3 })).error.code, 'LOOK_FIRST');
    assert.equal((await remove({ path: 'runs/a' })).result.preview.files, 3);
    const first = await remove({ path: 'runs/a', yes: true, files: 3 });
    assert.match(first.result.removing.state, /^runs\/a is being removed since \d\d:\d\d UTC by w-a: 3 of 3 files are left$/, JSON.stringify(first));
    there = ['runs/a/3'];
    for (const again of [{ path: 'runs/a', yes: true, files: 3 }, { path: 'MyDrive/runs/a' }]) assert.match((await remove(again)).result.removing.state, /1 of 3 files are left/);
    // Around it and in it nothing else is removed meanwhile.
    for (const path of ['runs/a/3/x', 'runs/a/3']) assert.deepEqual(await remove({ path }).then((answer) => [answer.error.code, /is being removed since/.test(answer.error.message)]), ['IN_USE', true]);
    there = [];
    writeFileSync(`${started}.go`, '');
    let last;
    for (let turn = 0; turn < 100; turn += 1) { last = await remove({ path: 'runs/a' }); if (last.ok === false) break; await new Promise((done) => { setTimeout(done, 50); }); }
    assert.deepEqual([last.error.code, /any more: w-a removed 3 files there at/.test(last.error.message)], ['NOT_ON_B2', true], JSON.stringify(last));
    assert.equal(purges().length, 1);
    assert.match(purges()[0], /--transfers 16/);
    // Something new lies there by now, as many files as before: the same call is the question how it went, and no order.
    there = ['runs/a/n1', 'runs/a/n2', 'runs/a/n3'];
    // However often it is asked, and after a restart of the service.
    for (let turn = 0; turn < 3; turn += 1) {
      const how = await remove({ path: 'runs/a', yes: true, files: 3 });
      assert.deepEqual([how.result.removed.files, /nothing more was removed for this call/.test(how.result.note), purges().length], [3, true, 1], JSON.stringify(how));
    }
    assert.match(readFileSync(join(dataDir, 'b2', 'ended.json'), 'utf8'), /labdata\/runs\/a/);
    // As many files as were seen, and others: what goes is what was looked at, file by file.
    const printed = (print) => b2.beforeRemoving(async () => ({ count: 3, print, note: 'Compared.', same: async () => true }));
    printed('one'); await remove({ path: 'runs/a' });
    printed('two');
    const other = await remove({ path: 'runs/a', yes: true, files: 3 });
    assert.deepEqual([other.error.code, /not what was looked at/.test(other.error.message), purges().length], ['CHANGED', true, 1]);
    b2.beforeRemoving(async () => ({ count: 3, note: 'Compared.', same: async () => true }));
    // Another window did not look either, and in another bucket nobody has: the same call begins nothing there.
    window_ = 'w-b';
    assert.match((await remove({ path: 'runs/a', yes: true, files: 3 })).result.note, /by w-a .* ended/);
    window_ = 'w-a';
    await b2.save({ bucket: 'otherone' });
    assert.equal((await remove({ path: 'runs/a', yes: true, files: 3 })).error.code, 'LOOK_FIRST');
    // Nor does a look that began in one bucket and ended in the other count for either.
    let on; let begins; const wait = new Promise((done) => { on = done; }); const begun = new Promise((done) => { begins = done; });
    b2.beforeRemoving(async () => { begins(); await wait; return { count: 3, note: 'Compared.', same: async () => true }; });
    const across = remove({ path: 'runs/a' });
    await begun;
    await b2.save({ bucket: 'labdata' });
    on();
    assert.equal((await across).error.code, 'CHANGED');
    b2.beforeRemoving(async () => ({ count: 3, note: 'Compared.', same: async () => true }));
    assert.match((await remove({ path: 'runs/a', yes: true, files: 3 })).result.note, /nothing more was removed/);
    assert.equal(purges().length, 1);
    // One that fails after it was said to go on is told the same way; a look at the folder begins anew.
    rmSync(`${started}.go`);
    assert.equal((await remove({ path: 'runs/a' })).result.earlier.removed, 3);
    assert.equal((await remove({ path: 'runs/a' })).result.earlier, undefined);
    const second = await remove({ path: 'runs/a', yes: true, files: 3 });
    assert.ok(second.result.removing !== undefined, JSON.stringify(second));
    // Another bucket, or another key, is not set under it.
    await assert.rejects(b2.save({ bucket: 'otherone' }), { code: 'IN_USE' });
    writeFileSync(`${started}.go`, '');
    for (let turn = 0; turn < 100; turn += 1) { last = await remove({ path: 'runs/a' }); if (last.result?.removing === undefined) break; await new Promise((done) => { setTimeout(done, 50); }); }
    assert.deepEqual([/3 files were removed, 3 are still there|0 of 3 files were removed/.test(last.result?.earlier?.failed), purges().length], [true, 2], JSON.stringify(last));
  } finally {
    writeFileSync(`${started}.go`, '');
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
  let window_ = 'w-a';
  const callCore = async (token, tool, args) => { asked.push(args); return { ok: true, result: { session_id: 'ses_a', window: window_ } }; };
  const b2 = startB2({ dataDir, env: { ...env, STAND_BUCKET: bucket, NODE_OPTIONS: `--require ${stand.replaceAll('\\', '/')}` }, call: fake.call, callCore, rcloneExe: async () => process.execPath });
  const put = (rel, text) => { mkdirSync(join(bucket, rel, '..'), { recursive: true }); writeFileSync(join(bucket, rel), text); };
  const remove = (args) => b2.handle('t', 'b2_call', { op: 'remove', args });
  // What is asked before each removal (place-cloud.mjs), as the gateway wires it.
  const found = (at) => { const all = readdirSync(join(bucket, at), { recursive: true }).map((name) => statSync(join(bucket, at, name))).filter((each) => each.isFile()); return { files: all.length, bytes: all.reduce((sum, each) => sum + each.size, 0), same: async () => true, note: 'Compared.' }; };
  let answer = found;
  try {
    await b2.save({ key_id: KEY_ID, key: KEY, bucket: 'labdata' });
    put('_agora_test/old/a.bin', 'aaaa');
    put('_agora_test/old/sub/b.bin', 'bb');
    put('WORK/final/paper.csv', 'x');
    // Nobody to ask whether it may go: nothing goes, at the console neither.
    for (const go of [remove, async (body) => b2.console({ method: 'POST', path: '/connectors/b2/waste', body }).then((result) => ({ result }), (error) => ({ error }))]) assert.equal((await go({ path: '_agora_test/old' })).error.code, 'NOT_READY');
    await assert.rejects(b2.console({ method: 'POST', path: '/connectors/b2/waste', body: { path: '_agora_test/old', yes: true, files: 2 } }), { code: 'NOT_READY' });
    assert.ok(existsSync(join(bucket, '_agora_test/old/a.bin')));
    b2.beforeRemoving(async (at, asks) => answer(at, asks));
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
    // An order follows a look at it, as a session does.
    const order = async (args) => { await remove({ path: args.path }); return remove(args); };
    // With yes it wants the number it showed: a folder that grew meanwhile is not what was looked at.
    assert.equal((await order({ path: '_agora_test/old', yes: true })).error.code, 'CHANGED');
    put('_agora_test/old/c.bin', 'c');
    assert.equal((await order({ path: '_agora_test/old', yes: true, files: 2 })).error.code, 'CHANGED');
    assert.ok(existsSync(join(bucket, '_agora_test/old/c.bin')));
    // Work that holds a key for the folder, above it or below it, is writing or reading there.
    await remove({ path: '_agora_test/old' });
    const key = await b2.lend({ purpose: 'colab-run-1', hours: 2, prefix: '_agora_test/old/sub' });
    assert.equal((await remove({ path: '_agora_test/old', yes: true, files: 3 })).error.code, 'IN_USE');
    await b2.giveBack(key.id);
    // What still waits here to be copied to Drive is not waste.
    b2.others(async (path) => (path === 'WORK/final' ? [{ waits_for_drive: { id: 'h1' } }] : []));
    assert.equal((await remove({ path: 'WORK/final' })).error.code, 'ONLY_COPY');
    assert.ok(existsSync(join(bucket, 'WORK/final/paper.csv')));
    // What was compared has to be what goes: one that came in meanwhile, or that was not listed, stops it.
    for (const other of [(at) => ({ ...found(at), same: async () => false }), (at) => ({ ...found(at), same: undefined })]) {
      answer = other;
      assert.equal((await order({ path: '_agora_test/old', yes: true, files: 3 })).error.code, 'CHANGED');
      assert.ok(existsSync(join(bucket, '_agora_test/old/a.bin')));
    }
    // One came in between the counting and the reading: it was in no preview.
    answer = (at) => ({ ...found(at), count: 4 });
    assert.equal((await order({ path: '_agora_test/old', yes: true, files: 3 })).error.code, 'CHANGED');
    // Who the operator is says the entrance and never a name.
    const rights = []; answer = (_, asks) => { rights.push(asks.operator); throw Object.assign(new Error('no'), { code: 'STAYS', status: 409 }); };
    window_ = 'operator'; await order({ path: '_agora_test/old', yes: true, files: 3 }); window_ = 'w-a';
    await b2.console({ method: 'POST', path: '/connectors/b2/waste', body: { path: '_agora_test/old', yes: true, files: 3 } }).catch(() => undefined);
    assert.deepEqual(rights, [false, true]);
    // A refusal is a refusal at the console as well, and what only the bucket holds is said before.
    answer = () => { throw Object.assign(new Error('it is kept'), { code: 'STAYS', status: 409 }); };
    await assert.rejects(b2.console({ method: 'POST', path: '/connectors/b2/waste', body: { path: '_agora_test/old', yes: true, files: 3 } }), { code: 'STAYS' });
    answer = (at) => ({ ...found(at), only_copy: 2, note: '2 of 3 are not on Drive.' });
    const only = (await b2.console({ method: 'POST', path: '/connectors/b2/waste', body: { path: '_agora_test/old' } })).preview;
    assert.deepEqual([only.only_copy, /2 of 3 are not on Drive\. .*files 3, and only_copy 2$/.test(only.note)], [2, true], only.note);
    answer = found;
    assert.ok(existsSync(join(bucket, '_agora_test/old/a.bin')));
    // Decided: gone, asked of the core as a change, written down with who and why.
    const done = await order({ path: '_agora_test/old', yes: true, files: 3, note: 'left by a test' });
    assert.deepEqual(done.result.removed, { path: 'labdata/_agora_test/old', files: 3, bytes: 7 });
    assert.match(done.result.record, /code_version \{kind: "remove", target: "b2:labdata\/_agora_test\/old"/);
    assert.equal(asked.at(-1).changes, true);
    assert.equal(existsSync(join(bucket, '_agora_test/old')), false);
    const written = JSON.parse(readFileSync(join(dataDir, 'b2', 'removed.json'), 'utf8'));
    assert.deepEqual(written.map((one) => [one.path, one.by, one.files, one.bytes, one.note, one.same_on]), [['_agora_test/old', 'w-a', 3, 7, 'left by a test', 'drive']], 'with what proved that it may go');
    // A removal that leaves files behind says so, and is written down as it went.
    put('_agora_test/stuck/stays', 's');
    const stuck = await order({ path: '_agora_test/stuck', yes: true, files: 1 });
    assert.equal(stuck.error.code, 'B2_FAILED');
    assert.match(stuck.error.message, /0 of 1 files were removed, 1 are still there/);
    assert.equal(JSON.parse(readFileSync(join(dataDir, 'b2', 'removed.json'), 'utf8')).at(-1).left, 1);
    // The console shows what was removed lately, newest first.
    const lately = (await b2.console({ method: 'GET', path: '/connectors/b2' })).removed;
    assert.deepEqual(lately.map((one) => [one.path, one.files, one.left]), [['_agora_test/stuck', 1, 1], ['_agora_test/old', 3, undefined]]);
    // Counted by B2 itself when it answers; what is there after is no surprise to it either.
    fake.files.list = () => readdirSync(bucket, { recursive: true }).map((name) => name.replaceAll('\\', '/')).filter((name) => statSync(join(bucket, name)).isFile()).map((fileName) => ({ fileName, action: 'upload', contentLength: statSync(join(bucket, fileName)).size, contentSha1: 'none', uploadTimestamp: 1, fileInfo: {} }));
    put('_agora_test/quick/a', 'aa'); put('_agora_test/quick/b/c', 'ccc'); put('_agora_test/quick/b/d', 'd');
    assert.deepEqual((await b2.removeWaste('_agora_test/quick', { yes: true, files: 3, looked: async () => true })).removed, { path: 'labdata/_agora_test/quick', files: 3, bytes: 6 });
    assert.ok(!existsSync(join(bucket, '_agora_test/quick')));
    put('_agora_test/half/stays', 's');
    await assert.rejects(b2.removeWaste('_agora_test/half', { yes: true, files: 1, looked: async () => true }), { code: 'B2_FAILED' });
    delete fake.files.list;
    // A folder written beside the top by mistake: not by this call, but with a plan of the register, which asked how low it lies.
    put('stray_run/run.log', 'x');
    assert.match((await remove({ path: 'stray_run', yes: true, files: 1 })).error.message, /goes by place plan/);
    await assert.rejects(b2.removeWaste('', { yes: true, files: 1, looked: async () => true }), { code: 'INVALID_ARGUMENT', unsent: true });
    await assert.rejects(b2.removeWaste('stray_run', { yes: true, files: 1, looked: async () => false }), { code: 'CHANGED', unsent: true });
    assert.equal((await b2.removeWaste('stray_run', { yes: true, files: 1, looked: async () => true })).removed.files, 1); assert.ok(!existsSync(join(bucket, 'stray_run')));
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
