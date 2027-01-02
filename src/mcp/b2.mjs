// Backblaze B2: the store that uploads go to first. Google Drive keeps a daily upload limit of
// 750 GB; B2 has none, so results and data go to the operator's bucket, and only what is marked
// important goes to Drive as well (the paths are the same in both: bucket/X is MyDrive/X).
//
// The operator's key (it may make keys) is entered once at the console and kept encrypted by
// Windows (hpc-secrets). It never leaves this computer and is never written in clear. A machine
// that writes to the bucket (the supercomputer, a Thunder instance, a Colab runtime, the upload
// server) is lent a key of its own: this bucket only, list, read and write, no delete, valid for
// hours, removed again when the work has ended. Nothing in the bucket is removed by AGORA.
//
// B2 tells no totals: what is in the bucket is counted here, by listing it now and then.

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { passwordKeeper } from './hpc-secrets.mjs';
import { httpCall } from './thunder-setup.mjs';
import { proxyFor } from './wake.mjs';
import { readSaved, writeSaved } from './durable.mjs';
import { within } from './place-paths.mjs';

const API = 'https://api.backblazeb2.com';
// What a lent key may do: no deleting, no keys, no bucket settings.
// Who removed what, and whether Drive had the same: kept for the account of it.
const MOST_REMOVALS = 2000;
const LENT = ['listBuckets', 'listFiles', 'readFiles', 'writeFiles'];
// What the operator's key must allow for AGORA to work with it.
const NEEDED = ['listBuckets', 'listFiles', 'readFiles', 'writeFiles', 'writeKeys', 'deleteKeys'];
// Storage, per TB and 30 days (backblaze.com/cloud-storage/pricing, read 2026-12-22); egress is
// free up to three times what is stored on average in a month.
export const PRICE_TB_MONTH_USD = 6.95;
const FREE_BYTES = 10e9;
const KEY_ID = /^[0-9a-f]{12,40}$/i;
const KEY = /^[A-Za-z0-9+/=_-]{20,80}$/;
const BUCKET = /^[A-Za-z0-9-]{6,63}$/;

export class B2Error extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const read = readSaved;
const iso = () => new Date().toISOString();
const short = (text, n) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
/** A path in the bucket: the same as below MyDrive, never outside it. */
export function storePath(value) {
  const text = String(value ?? '');
  // No line breaks or other control characters: a shell and a listing would read another path.
  if (/[\u0000-\u001f\u007f]/.test(text) || Buffer.byteLength(text) > 600) throw new B2Error('INVALID_ARGUMENT', 'a path in the bucket is at most 600 bytes, without line breaks or control characters');
  const parts = text.replaceAll('\\', '/').split('/').filter((part) => part !== '');
  // "MyDrive" only as a whole folder name at the start, and every time it or its mount repeats there:
  // read twice, the path stays the same (a key is never lent for another folder than was shown).
  for (;;) {
    if (parts[0] === 'content' && parts[1] === 'drive' && parts[2] === 'MyDrive') parts.splice(0, 3);
    else if (parts[0] === 'MyDrive') parts.shift();
    else break;
  }
  if (parts.some((part) => part === '.' || part === '..')) throw new B2Error('INVALID_ARGUMENT', 'a path in the bucket has no . or .. in it');
  return parts.join('/');
}

/**
 * For a machine's shell: the size and SHA-1 of every file below `dir`, then SUMS_OK. `gentle`
 * where the node is shared with others.
 */
export function sumsScript(dir, { gentle = false } = {}) {
  const quoted = `'${String(dir).replaceAll("'", "'\\''")}'`;
  return `cd ${quoted} && find . -type f ! -name '*.agora-secret' -printf 'SIZE %s %P\\nTIME %T@ %P\\n' && find . -type f ! -name '*.agora-secret' -print0 | xargs -0 -r ${gentle ? 'nice -n 19 ionice -c3 ' : ''}sha1sum && echo SUMS_OK`;
}
/** What sumsScript printed: file -> { size, time (seconds), sha1 }, or undefined when it did not end well. */
export function parseSums(text) {
  if (!/^SUMS_OK\s*$/m.test(String(text))) return undefined;
  const made = new Map();
  for (const line of String(text).split('\n')) {
    const size = /^SIZE (\d+) (.+)$/.exec(line);
    if (size) made.set(size[2], { ...made.get(size[2]), size: Number(size[1]) });
    const time = /^TIME (\d+)(?:\.\d+)? (.+)$/.exec(line);
    if (time) made.set(time[2], { ...made.get(time[2]), time: Number(time[1]) });
    const sum = /^([0-9a-f]{40}) [ *]\.\/(.+)$/.exec(line);
    if (sum) made.set(sum[2], { ...made.get(sum[2]), sha1: sum[1] });
  }
  return made;
}

/** A file that is the run's own log or AGORA's own note is no result of the run. */
const OWN = /^(?:run(?:-\d+)?\.log|\.agora[^/]*)$/;
/**
 * What a machine has (file -> { size, time, sha1 }) against the files a bucket lists ({ path, dir,
 * size, at, sha1 }): every file there, of the same size, with the same SHA-1 where B2 keeps one,
 * and of the same time where it keeps none (an older file of the same size is not the same
 * file). Verified only when the run wrote something of its own, not its log alone.
 */
export function judgeSums(on, made, items) {
  const seen = new Map(items.filter((one) => !one.dir).map((one) => [one.path, one]));
  let bySha = 0;
  let bySize = 0;
  let bytes = 0;
  let results = 0;
  const wrong = [];
  for (const [file, mine] of made) {
    const one = seen.get(file);
    const at = one?.at === undefined ? NaN : Date.parse(one.at) / 1000;
    if (one === undefined) wrong.push(`${file} (missing)`);
    else if (mine.size === undefined || Number(one.size) !== mine.size) wrong.push(`${file} (size)`);
    else if (one.sha1 && mine.sha1) (one.sha1 === mine.sha1 ? (bySha += 1) : wrong.push(`${file} (SHA-1)`));
    else if (mine.time !== undefined && Number.isFinite(at) && Math.abs(at - mine.time) > 2) wrong.push(`${file} (no SHA-1 there, and another time: an older file of the same size)`);
    else bySize += 1;
    bytes += Number(one?.size ?? 0);
    if (Number(mine.size) > 0 && !OWN.test(file)) results += 1;
  }
  const why = wrong.length ? `${wrong.length} of ${made.size} files are not in the bucket as made: ${wrong.slice(0, 3).join(', ')}` : results === 0 ? 'the run wrote nothing of its own (its log only)' : undefined;
  return { on_b2: on, files: made.size, bytes, results, by_sha1: bySha, by_size_only: bySize, verified: why === undefined, checked_by: 'b2', ...(why ? { why } : {}) };
}
/**
 * The files a receipt names, as [path, sha256 or undefined]: the list under one of the names receipts use
 * (files, artifacts, outputs, results), or the receipt itself when it is a list of files or a map of path
 * to checksum. Undefined when it names none: a receipt that holds a status and some figures says nothing
 * to compare, and its keys are no file names. The files themselves are compared in any case.
 */
export function receiptFiles(doc) {
  const sumLike = (value) => typeof value === 'string' && /^(?:[a-z0-9]{2,8}[:=-])?[0-9a-f]{32,128}$/i.test(value.trim());
  const entryLike = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && ['sha256', 'sha1', 'md5', 'size', 'bytes'].some((key) => key in value);
  const pathLike = (key) => /[\/\\]|\.[A-Za-z0-9_]{1,12}$/.test(key);
  const fromList = (list) => {
    const pairs = list.map((file) => [typeof file === 'string' ? file : file?.path ?? file?.file ?? file?.name ?? file?.relative_path, file !== null && typeof file === 'object' ? file.sha256 : undefined]);
    return list.length === 0 || pairs.some(([path]) => typeof path === 'string') ? pairs : undefined;
  };
  const fromMap = (map, strict) => {
    const all = Object.entries(map);
    if (all.length === 0) return strict ? undefined : [];
    const sums = all.every(([, value]) => sumLike(value) || entryLike(value));
    // Under a name such as "outputs" a map of path to any text counts too; "results": {"loss": 0.1} does not.
    const loose = !strict && all.every(([, value]) => typeof value === 'string' || entryLike(value)) && all.some(([key]) => pathLike(key));
    return sums || loose ? all.map(([path, value]) => [path, typeof value === 'string' ? value : value?.sha256]) : undefined;
  };
  const named = ['files', 'artifacts', 'outputs', 'results'].map((key) => doc?.[key]).find((one) => one !== null && typeof one === 'object');
  if (named !== undefined) {
    const pairs = Array.isArray(named) ? fromList(named) : fromMap(named, false);
    if (pairs !== undefined) return pairs;
  }
  if (Array.isArray(doc)) return fromList(doc);
  return doc !== null && typeof doc === 'object' ? fromMap(doc, true) : undefined;
}
/** What is said of a receipt that names no files. */
export const RECEIPT_NAMES_NONE = 'names no files (nothing of it to compare)';
/**
 * A RECEIPT.json among the results names the files the run says it made: each must be in the
 * bucket. B2 keeps SHA-1, so the sha256 a receipt gives is not what is compared; the files
 * themselves are, by judgeSums. An empty file counts when it is empty where it was made (`made`, as
 * parseSums gives it): a run may well name a log that stayed empty. Gives { ok, text }.
 */
const EMPTY_SHA1 = 'da39a3ee5e6b4b0d3255bfef95601890afd80709';
export function judgeReceipt(text, items, made = undefined) {
  let pairs;
  try {
    pairs = receiptFiles(JSON.parse(text))?.map(([path]) => path);
  } catch {
    return { ok: false, text: 'unreadable' };
  }
  if (pairs === undefined) return { ok: true, text: RECEIPT_NAMES_NONE };
  const sizes = new Map(items.filter((one) => !one.dir).map((one) => [one.path, Number(one.size)]));
  const madeEmpty = (rel) => made?.get(rel) !== undefined && (made.get(rel).size === 0 || made.get(rel).sha1 === EMPTY_SHA1);
  const good = pairs.filter((rel) => {
    if (typeof rel !== 'string') return false;
    const at = rel.replaceAll('\\', '/').replace(/^\.\//, '');
    return sizes.get(at) > 0 || (sizes.get(at) === 0 && madeEmpty(at));
  }).length;
  const ok = pairs.length > 0 && good === pairs.length;
  return { ok, text: `${ok ? 'ok' : 'bad'} (${good} of ${pairs.length} files it names are in the bucket)` };
}

/**
 * Sizes by folder from a listing of "size<TAB>path" lines, however long: the whole, the top
 * folders, and the folders below them down to the third level (the largest; `tree`, by path).
 * `add` takes a line, `done` gives the result.
 */
export function folderSizes() {
  const total = { count: 0, bytes: 0 };
  const loose = { count: 0, bytes: 0 };
  const nodes = new Map();
  const add = (line) => {
    const tab = line.indexOf('\t');
    const size = Number(line.slice(0, tab));
    const path = line.slice(tab + 1).replace(/\r$/, '');
    if (tab < 1 || !Number.isFinite(size) || path === '') return;
    total.count += 1;
    total.bytes += size;
    const parts = path.split('/');
    if (parts.length === 1) {
      loose.count += 1;
      loose.bytes += size;
      return;
    }
    for (let depth = 1; depth <= Math.min(3, parts.length - 1); depth += 1) {
      const key = parts.slice(0, depth).join('/');
      const node = nodes.get(key) ?? { count: 0, bytes: 0 };
      node.count += 1;
      node.bytes += size;
      nodes.set(key, node);
    }
  };
  const done = () => {
    const level = (depth) => [...nodes].filter(([path]) => path.split('/').length === depth).map(([path, one]) => ({ path, ...one })).sort((a, b) => b.bytes - a.bytes);
    const second = level(2).slice(0, 80);
    const named = new Set(second.map((one) => one.path));
    const third = level(3).filter((one) => named.has(one.path.slice(0, one.path.lastIndexOf('/')))).slice(0, 240);
    return { total, folders: level(1).slice(0, 40).map(({ path, ...one }) => ({ name: path, ...one })), ...(loose.count ? { loose } : {}), tree: [...second, ...third] };
  };
  return { add, done };
}

/**
 * Runs a program to the end; resolves to {code, stdout, stderr}. Nothing secret is in its argv.
 * With `onLine` its output is handed over line by line and not kept.
 */
function runProgram(command, args, { env, timeoutMs = 120_000, maxOut = 4_000_000, onLine } = {}) {
  return new Promise((done) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(command, args, { env, windowsHide: true });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    if (onLine) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        const lines = (stdout + chunk).split('\n');
        stdout = lines.pop();
        for (const line of lines) onLine(line);
      });
      child.stdout.on('end', () => { if (stdout !== '') onLine(stdout); stdout = ''; });
    } else child.stdout.on('data', (chunk) => { stdout += chunk; if (stdout.length > maxOut) child.kill(); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-20_000); });
    child.on('error', (error) => { clearTimeout(timer); done({ code: -1, stdout, stderr: String(error.message) }); });
    child.on('close', (code) => { clearTimeout(timer); done({ code, stdout, stderr }); });
  });
}

/**
 * `rcloneExe()` gives the rclone of this computer (or undefined). `call` is replaced in tests, as
 * is ACM_B2_API (the address of B2's API).
 */
export function startB2({ dataDir, env = process.env, say = () => undefined, call = httpCall, rcloneExe = async () => env.ACM_RCLONE, callCore }) {
  const dir = join(dataDir, 'b2');
  mkdirSync(dir, { recursive: true });
  const api0 = env.ACM_B2_API ?? API;
  const secrets = passwordKeeper({ dir, env, name: 'key.json' });
  const files = { config: join(dir, 'config.json'), keys: join(dir, 'lent-keys.json'), usage: join(dir, 'usage.json'), log: join(dir, 'uploads.json'), history: join(dir, 'history.json'), removed: join(dir, 'removed.json'), ended: join(dir, 'ended.json') };
  const write = (file, value) => {
    writeSaved(file, JSON.stringify(value, null, 1), { mode: 0o600, earlier: true });
  };
  let config = read(files.config, {});
  const lent = read(files.keys, []);
  let usage = read(files.usage, undefined);
  const log = read(files.log, []);
  // The size of the bucket at each count: how it grew. One point an hour at most, the last 60 days.
  const history = read(files.history, []);
  let session;
  let stopped = false;

  const saveConfig = (next) => {
    config = next;
    write(files.config, config);
  };
  const set = () => Boolean(config.key_id && config.bucket && secrets.has('key'));

  /** A call to B2's API, through the proxy this computer uses for the internet. */
  async function http(url, { method = 'POST', headers = {}, body } = {}) {
    const proxy = proxyFor(url, env);
    const answer = await call(url, { method, headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), proxy, timeoutMs: 30_000 });
    let json;
    try {
      json = JSON.parse(answer.text || '{}');
    } catch {
      json = {};
    }
    return { status: answer.status, json };
  }
  /** Signed in with the operator's key: B2's token lasts a day, taken anew after 20 hours. */
  async function signIn(force = false) {
    if (!set()) throw new B2Error('NOT_SET_UP', 'Backblaze B2 is not set up: the operator enters its key at the console (Settings, Cloud storage)', 409);
    if (!force && session && Date.now() - session.at < 20 * 3600_000) return session;
    const key = await secrets.get('key');
    const basic = Buffer.from(`${config.key_id}:${key}`).toString('base64');
    const { status, json } = await http(`${api0}/b2api/v4/b2_authorize_account`, { method: 'GET', headers: { authorization: `Basic ${basic}` } });
    if (status !== 200) {
      session = undefined;
      throw new B2Error(status === 401 ? 'B2_REFUSED' : 'B2_UNREACHABLE', `B2 ${status === 401 ? 'refused the key' : `answered ${status}`}: ${short(json.message ?? json.code ?? '', 160)}`, status === 401 ? 409 : 502);
    }
    const storage = json.apiInfo?.storageApi ?? {};
    session = { at: Date.now(), token: json.authorizationToken, account: json.accountId, api: storage.apiUrl, s3: storage.s3ApiUrl, allowed: storage.allowed ?? {}, expires: json.applicationKeyExpirationTimestamp ?? null };
    return session;
  }
  // With many copies ending together B2 answers 429 or 503 for a moment ("too many requests; try again later"):
  // asked again, later each time, before anything is called failed. ACM_B2_BUSY_WAIT_MS shortens the waits in tests.
  const busyBase = Number(env.ACM_B2_BUSY_WAIT_MS) > 0 ? Number(env.ACM_B2_BUSY_WAIT_MS) : 1500;
  const BUSY_WAITS = [1, 2.5, 6, 12].map((times) => times * busyBase);
  const pause = (ms) => new Promise((done) => setTimeout(done, ms * (0.75 + Math.random() / 2)));
  // Only these ask for the account; some of the others refuse a field they do not know.
  const OF_ACCOUNT = new Set(['b2_list_buckets', 'b2_create_key']);
  /** `before` is asked each time the request is sent, also after a wait, and throws when it is not to be sent any more. */
  async function b2(name, body, { before } = {}) {
    let signedAgain = false;
    let busy = 0;
    for (let force = false; ;) {
      const one = await signIn(force);
      force = false;
      await before?.();
      const { status, json } = await http(`${one.api}/b2api/v4/${name}`, { headers: { authorization: one.token }, body: { ...(OF_ACCOUNT.has(name) ? { accountId: one.account } : {}), ...body } });
      if (status === 200) return json;
      // The day's token ran out: signed in again once.
      if (status === 401 && /expired|bad_auth_token/.test(json.code ?? '') && !signedAgain) {
        signedAgain = true;
        force = true;
        continue;
      }
      if ([408, 429, 500, 503].includes(status) && busy < BUSY_WAITS.length && !stopped) {
        await pause(BUSY_WAITS[busy]);
        busy += 1;
        continue;
      }
      throw new B2Error(status === 401 || status === 403 ? 'B2_REFUSED' : 'B2_FAILED', `B2 ${name}: ${status} ${short(json.message ?? json.code ?? '', 200)}`, status === 401 || status === 403 ? 409 : 502);
    }
  }

  // Counted with each change of key or bucket, also one that is taken back: what was asked before says nothing after.
  let edition = 0;
  let saving = false;
  /** What the console enters: the key and the bucket. Checked at once; what fails is not kept. */
  async function save(given) {
    if (saving) throw new B2Error('IN_USE', 'the key and the bucket are being saved already', 409);
    // A removal looks at the folder before it goes and after: all of it in one bucket.
    if (removals.size > 0) throw new B2Error('IN_USE', `${[...removals.values()][0].at} is being removed just now: another key or bucket can be set when that is over`, 409);
    saving = true;
    try { return await saved_(given); } finally { saving = false; }
  }
  async function saved_({ key_id, key, bucket }) {
    const id = String(key_id ?? config.key_id ?? '').trim();
    const name = String(bucket ?? config.bucket ?? '').trim();
    if (!KEY_ID.test(id)) throw new B2Error('INVALID_ARGUMENT', 'the Key ID is 12 to 40 letters and digits (keyID in the B2 console)');
    if (!BUCKET.test(name)) throw new B2Error('INVALID_ARGUMENT', 'the bucket name is 6 to 63 letters, digits and hyphens');
    const given = key === undefined || key === '' ? undefined : String(key).trim();
    if (given !== undefined && !KEY.test(given)) throw new B2Error('INVALID_ARGUMENT', 'the Application Key is the long string B2 showed once when the key was made');
    if (given === undefined && !secrets.has('key')) throw new B2Error('INVALID_ARGUMENT', 'the Application Key is needed');
    const before = { config, key: secrets.has('key') ? await secrets.get('key') : undefined };
    if (given !== undefined) await secrets.set('key', given);
    // What is known of another bucket says nothing of this one.
    const { bucket_id: id_, bucket_info: info_, ...rest } = config;
    saveConfig({ ...rest, ...(name === config.bucket && id_ !== undefined ? { bucket_id: id_, bucket_info: info_ } : {}), key_id: id, bucket: name, saved_at: iso() });
    edition += 1;
    session = undefined;
    try {
      await check();
    } catch (error) {
      // Not kept: the console shows why, and what was there before stays.
      if (given !== undefined) {
        if (before.key !== undefined) await secrets.set('key', before.key);
        else secrets.drop('key');
      }
      saveConfig(before.config);
      edition += 1;
      session = undefined;
      throw error;
    }
    await tryLend();
    return view();
  }
  async function check() {
    const asked = edition;
    const one = await signIn(true);
    const can = new Set(one.allowed.capabilities ?? []);
    const missing = NEEDED.filter((cap) => !can.has(cap));
    if (missing.length > 0) throw new B2Error('KEY_TOO_NARROW', `this key may not ${missing.join(', ')}: AGORA lends each machine a key of its own, so it needs a key that may make and remove keys (the master key, or one made with writeKeys and deleteKeys)`, 409, { missing });
    const listed = await b2('b2_list_buckets', { bucketName: config.bucket, bucketTypes: ['all'] });
    const bucket = (listed.buckets ?? [])[0];
    if (bucket === undefined) throw new B2Error('NO_BUCKET', `there is no bucket ${config.bucket} for this key`, 404);
    // The answer is about the bucket that was asked for: another one that was set meanwhile has another number,
    // and so may the answer when it was set for a moment only.
    if (asked !== edition) throw new B2Error('CHANGED', 'the bucket or its key was changed meanwhile: check again', 409);
    saveConfig({
      ...config,
      account_id: one.account,
      bucket_id: bucket.bucketId,
      endpoint: one.s3,
      checked: { state: 'ok', at: iso() },
      bucket_info: {
        type: bucket.bucketType,
        encryption: bucket.defaultServerSideEncryption?.value?.algorithm ?? (bucket.defaultServerSideEncryption?.mode === 'SSE-B2' ? 'AES256' : bucket.defaultServerSideEncryption?.mode ?? null),
        lifecycle: (bucket.lifecycleRules ?? []).map((rule) => ({ prefix: rule.fileNamePrefix ?? '', hide_after_days: rule.daysFromUploadingToHiding ?? null, delete_hidden_after_days: rule.daysFromHidingToDeleting ?? null })),
        object_lock: bucket.fileLockConfiguration?.value?.isFileLockEnabled === true,
        replication: Boolean(bucket.replicationConfiguration?.value),
        revision: bucket.revision,
      },
    });
    return config;
  }
  async function remove() {
    // The keys lent out go first: nothing keeps working once the operator removed the key.
    await sweep(true).catch(() => undefined);
    secrets.drop('key');
    saveConfig({});
    session = undefined;
    return view();
  }

  /**
   * The way every machine takes, tried from here: a key lent for an hour writes one small file
   * below .agora-probe and reads its SHA-1 back. How it went is kept and shown; it stops nothing.
   */
  async function tryLend() {
    let one;
    let result;
    try {
      const exe = await rcloneExe();
      if (!exe) throw new B2Error('RCLONE_MISSING', 'rclone is not installed on this computer', 409);
      one = await lend({ purpose: 'self-test', by: 'agora', hours: 1, prefix: '.agora-probe', name: 'AGORATRY' });
      const text = `agora ${iso()}\n`;
      const file = join(dir, 'probe.txt');
      writeFileSync(file, text);
      const proxy = proxyFor('https://api.backblazeb2.com', env);
      const with_ = { ...env, ...one.env, ...(proxy ? { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href, NO_PROXY: 'localhost,127.0.0.1,::1' } : {}) };
      const put = await runProgram(exe, ['copyto', file, `AGORATRY:${config.bucket}/.agora-probe/lend.txt`, '--ignore-times', '--retries', '2'], { env: with_, timeoutMs: 180_000 });
      if (put.code !== 0) throw new Error(`a lent key could not write: ${short(put.stderr, 200)}`);
      const seen = await runProgram(exe, ['lsjson', `AGORATRY:${config.bucket}/.agora-probe`, '--hash', '--hash-type', 'sha1'], { env: with_, timeoutMs: 180_000 });
      const found = seen.code === 0 ? JSON.parse(seen.stdout || '[]').find((item) => item.Path === 'lend.txt') : undefined;
      if (found?.Hashes?.sha1 !== createHash('sha1').update(text).digest('hex')) throw new Error(`a lent key could not read back what it wrote: ${short(seen.stderr, 200) || 'another SHA-1'}`);
      result = { state: 'ok', at: iso() };
    } catch (error) {
      result = { state: 'failed', at: iso(), why: short(error.message, 240), ...(error instanceof B2Error ? { code: error.code } : {}) };
    } finally {
      if (one) await giveBack(one.id).catch(() => undefined);
    }
    saveConfig({ ...config, lend_check: result });
    return result;
  }

  const saveLent = () => write(files.keys, lent);
  /**
   * A key of its own for one machine and one piece of work: this bucket, list, read and write,
   * no delete; valid for `hours` (at most 7 days), removed when the work ends (`giveBack`).
   * Gives what rclone needs, as the lines of a remote called `name`.
   */
  // `file`: `prefix` is one file. A key for the folder of that name would not reach it (a copy then finds nothing, and
  // calls that done); this one reaches what begins with its name as well, and so may only read.
  async function lend({ purpose, by, hours = 24, prefix, name = 'b2', readOnly = false, renew = false, owner, file = false }) {
    if (!set()) throw new B2Error('NOT_SET_UP', 'Backblaze B2 is not set up: the operator enters its key at the console (Settings, Cloud storage)', 409);
    if (config.bucket_id === undefined) await check();
    // `renew`: the work this key is for begins anew (a copy followed again after the service was
    // started again): the key it had before goes first, so that none stays behind.
    if (renew) for (const old of lent.filter((one) => one.purpose === String(purpose ?? 'work').slice(0, 120))) await giveBack(old.id).catch((error) => say(`[WARN] B2: an earlier key for ${old.purpose} could not be removed: ${short(error.message, 160)}`));
    const seconds = Math.round(Math.min(7 * 24, Math.max(1, Number(hours) || 24)) * 3600);
    const keyName = `agora-${String(purpose ?? 'work').replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 60)}-${randomBytes(3).toString('hex')}`.slice(0, 100);
    const folder = storePath(prefix);
    if (folder === '') throw new B2Error('INVALID_ARGUMENT', 'a key is lent for one folder of the bucket, never for all of it');
    if (file && !readOnly) throw new B2Error('INVALID_ARGUMENT', 'a key for one file may only read');
    const made = await b2('b2_create_key', { capabilities: readOnly ? LENT.filter((cap) => cap !== 'writeFiles') : LENT, keyName, validDurationInSeconds: seconds, bucketIds: [config.bucket_id], namePrefix: file ? folder : `${folder}/` });
    const entry = { id: made.applicationKeyId, name: keyName, purpose: String(purpose ?? 'work').slice(0, 120), by: String(by ?? 'agora').slice(0, 80), made_at: iso(), expires_at: new Date(Number(made.expirationTimestamp) || Date.now() + seconds * 1000).toISOString(), prefix: folder, ...(owner ? { owner: String(owner).slice(0, 20) } : {}) };
    lent.push(entry);
    saveLent();
    const lines = [`[${name}]`, 'type = b2', `account = ${made.applicationKeyId}`, `key = ${made.applicationKey}`, 'hard_delete = false', ''];
    return { id: entry.id, expires_at: entry.expires_at, bucket: config.bucket, remote: `${name}:${config.bucket}`, lines, env: { [`RCLONE_CONFIG_${name.toUpperCase()}_TYPE`]: 'b2', [`RCLONE_CONFIG_${name.toUpperCase()}_ACCOUNT`]: made.applicationKeyId, [`RCLONE_CONFIG_${name.toUpperCase()}_KEY`]: made.applicationKey, [`RCLONE_CONFIG_${name.toUpperCase()}_HARD_DELETE`]: 'false' } };
  }
  /** A lent key back: removed at B2, so it works no more. */
  async function giveBack(id) {
    const at = lent.findIndex((one) => one.id === id);
    if (at < 0) return false;
    try {
      await b2('b2_delete_key', { applicationKeyId: id });
    } catch (error) {
      // Already gone at B2 (expired and removed there): nothing more to do.
      if (!/not.?found|bad_request|400/i.test(error.message)) throw error;
    }
    const now = lent.findIndex((one) => one.id === id);
    if (now >= 0) lent.splice(now, 1);
    saveLent();
    return true;
  }
  /** Lent keys past their time removed; with `all`, every one of them. */
  async function sweep(all = false) {
    for (const one of [...lent]) {
      if (all || Date.parse(one.expires_at) <= Date.now()) await giveBack(one.id).catch((error) => say(`[WARN] B2: a lent key could not be removed: ${short(error.message, 160)}`));
    }
  }

  /** rclone here, with the operator's key in its environment only. */
  /** `args`: what it is called with, or what gives it, asked right before it starts. */
  async function local(args, timeoutMs = 10 * 60_000, maxOut = 4_000_000, onLine = undefined) {
    const exe = await rcloneExe();
    if (!exe) throw new B2Error('RCLONE_MISSING', 'rclone is not installed on this computer', 409);
    const key = await secrets.get('key');
    const proxy = proxyFor('https://api.backblazeb2.com', env);
    return runProgram(exe, typeof args === 'function' ? args() : args, {
      timeoutMs,
      maxOut,
      onLine,
      env: {
        ...env,
        RCLONE_CONFIG_AGORAB2_TYPE: 'b2', RCLONE_CONFIG_AGORAB2_ACCOUNT: config.key_id, RCLONE_CONFIG_AGORAB2_KEY: key, RCLONE_CONFIG_AGORAB2_HARD_DELETE: 'false',
        ...(proxy ? { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href, NO_PROXY: 'localhost,127.0.0.1,::1' } : {}),
      },
    });
  }
  const root = (path = '') => `AGORAB2:${config.bucket}${path ? `/${storePath(path)}` : ''}`;

  const TOO_LONG = 'the listing of the bucket is too long to read here: ask for a folder further down';
  let saidSlow = 0;
  /**
   * Every file below a folder, asked of B2 itself: a second, where starting a program for it takes several.
   * Undefined where it cannot be told for certain this way, and then that program is asked: a name it writes in
   * another way, or no answer. None at all may mean that the path is one file: who needs to know asks it too.
   */
  async function filesBelow(path) {
    const at = storePath(path);
    if (at === '' || config.bucket_id === undefined) return undefined;
    const prefix = `${at}/`;
    const items = [];
    try {
      for (let from; ;) {
        const part = await b2('b2_list_file_names', { bucketId: config.bucket_id, prefix, maxFileCount: 5000, ...(from === undefined ? {} : { startFileName: from }) });
        if (!Array.isArray(part.files)) return undefined;
        for (const one of part.files) {
          const name = String(one.fileName);
          // eslint-disable-next-line no-control-regex
          if (!name.startsWith(prefix) || one.action !== 'upload' || !Number.isFinite(one.contentLength) || /[\\\u0000-\u001f\u007f\ufffd]|\/\/|\/\.{1,2}(\/|$)|\/$/.test(name)) return undefined;
          // "unverified:" before it: whoever sent it said so, and B2 did not look. That is no check value.
          const sum = [one.contentSha1, one.fileInfo?.large_file_sha1].map((each) => String(each ?? '').toLowerCase()).find((each) => /^[0-9a-f]{40}$/.test(each));
          items.push({ path: name.slice(prefix.length), dir: false, size: one.contentLength, at: new Date(Number(one.fileInfo?.src_last_modified_millis) || one.uploadTimestamp).toISOString(), sent: new Date(one.uploadTimestamp).toISOString(), sha1: sum ?? null });
        }
        if (items.length > 600_000) throw new B2Error('B2_FAILED', TOO_LONG, 502);
        if (!part.nextFileName) return items;
        if (part.nextFileName === from) return undefined;
        from = part.nextFileName;
      }
    } catch (error) {
      if (error.message === TOO_LONG) throw error;
      if (Date.now() - saidSlow > 3_600_000) { saidSlow = Date.now(); say(`[INFO] B2: a folder is listed the slow way: ${short(error.message, 160)}`); }
      return undefined;
    }
  }

  /** What the bucket has at a path: 'file', 'folder', 'both', or undefined for nothing. Throws when B2 does not say. */
  async function shape(path) {
    const at = storePath(path);
    if (!set()) throw new B2Error('NOT_SET_UP', 'Backblaze B2 is not set up', 409);
    if (config.bucket_id === undefined) await check();
    const first = async (prefix) => (await b2('b2_list_file_names', { bucketId: config.bucket_id, prefix, maxFileCount: 1 })).files[0]?.fileName;
    const [file, below] = await Promise.all([first(at), first(`${at}/`)]);
    return file === at ? (below === undefined ? 'file' : 'both') : below === undefined ? undefined : 'folder';
  }

  /** Whether a path is one file itself; undefined when that could not be told. */
  async function isFile(at) {
    try { return (await b2('b2_list_file_names', { bucketId: config.bucket_id, prefix: at, maxFileCount: 1 })).files[0]?.fileName === at; } catch { return undefined; }
  }

  /** What lies below `path`: name, size, time, SHA-1 (B2 keeps no SHA-256). Bounded. `only_files`: without the folders, and quicker. */
  async function list(path = '', { recursive = false, only_files = false, max = 500, timeoutMs = 15 * 60_000 } = {}) {
    if (!set()) throw new B2Error('NOT_SET_UP', 'Backblaze B2 is not set up', 409);
    const quick = recursive && only_files ? await filesBelow(path) : undefined;
    if (quick?.length > 0) return { path: storePath(path), count: quick.length, items: quick.slice(0, max), ...(quick.length > max ? { more: quick.length - max } : {}) };
    const done = await local(['lsjson', root(path), '--hash', '--hash-type', 'sha1', ...(recursive ? ['-R', '--fast-list'] : ['--max-depth', '1'])], timeoutMs, recursive ? 256_000_000 : 8_000_000);
    if (done.code !== 0) throw new B2Error('B2_FAILED', `the bucket could not be listed: ${short(done.stderr, 200)}`, 502);
    let items;
    try {
      items = JSON.parse(done.stdout || '[]');
    } catch {
      throw new B2Error('B2_FAILED', TOO_LONG, 502);
    }
    return { path: storePath(path), count: items.length, items: items.slice(0, max).map((one) => ({ path: one.Path, dir: one.IsDir === true, ...(one.IsDir ? {} : { size: one.Size, at: one.ModTime, sha1: one.Hashes?.sha1 ?? null }) })), ...(items.length > max ? { more: items.length - max } : {}) };
  }

  /**
   * What a machine has (file -> { size, sha1 }, see parseSums) against what the bucket holds below
   * `path`: every file there, of the same size, and with the same SHA-1 where B2 keeps one (it
   * keeps none for a large file that came as a stream; those are checked by size).
   */
  async function verify(path, made) {
    const at = storePath(path);
    const on = `${config.bucket}/${at}`;
    if (made === undefined || made.size === 0) return { on_b2: on, files: 0, bytes: 0, verified: false, checked_by: 'b2', why: made === undefined ? 'the files could not be read where they were made' : 'there are no files' };
    let listed;
    try {
      listed = await list(at, { recursive: true, max: 2_000_000 });
    } catch (error) {
      return { on_b2: on, files: made.size, bytes: 0, verified: false, checked_by: 'b2', why: short(error.message, 200) };
    }
    const check = judgeSums(on, made, listed.items);
    if (listed.items.some((one) => one.path === 'RECEIPT.json')) {
      // Read up to three times: a bucket that is busy refuses a read for a moment or gives a part of it, and a receipt
      // that did not come is not a receipt that does not hold. What never came is said so, with what did come.
      let receipt;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) await pause(BUSY_WAITS[attempt]);
        receipt = await readText(`${at}/RECEIPT.json`).then(
          (text) => {
            const said = judgeReceipt(text, listed.items, made);
            return said.text === 'unreadable' ? { ok: false, unread: true, text: text.trim() === '' ? 'is there and came empty when read' : `is there and is no JSON as it was read (${Buffer.byteLength(text)} bytes)` } : said;
          },
          () => ({ ok: false, unread: true, text: 'is there and could not be read' }),
        );
        if (!receipt.unread) break;
      }
      check.receipt = receipt.text;
      if (!receipt.ok && check.verified) Object.assign(check, { verified: false, why: `the receipt of the run does not hold: ${receipt.text}` });
    }
    return check;
  }
  /** The text of one small file of the bucket (a list of checksums a machine put there). */
  async function readText(path) {
    const done = await local(['cat', root(path)], 10 * 60_000, 256_000_000);
    if (done.code !== 0) throw new B2Error('B2_FAILED', `${storePath(path)} could not be read: ${short(done.stderr, 200)}`, 502);
    return done.stdout;
  }
  /** Where a path is kept: in the bucket (counted), what AGORA sent there, and what others say (`others`). */
  let elsewhere = async () => [];
  let waiting = async () => [];
  async function where(path) {
    const at = storePath(path);
    if (at === '') throw new B2Error('INVALID_ARGUMENT', 'where needs a path, as below MyDrive');
    let bucket;
    if (set()) {
      const sized = await local(['size', root(at), '--json', '--fast-list'], 10 * 60_000);
      const value = sized.code === 0 ? JSON.parse(sized.stdout || '{}') : undefined;
      bucket = value === undefined ? { state: /not found/i.test(sized.stderr) ? 'none' : 'unread', ...(/not found/i.test(sized.stderr) ? {} : { why: short(sized.stderr, 160) }) } : { state: Number(value.count) > 0 ? 'there' : 'none', at: `${config.bucket}/${at}`, files: Number(value.count ?? 0), bytes: Number(value.bytes ?? 0) };
    }
    const sent = log.filter((one) => one.path !== undefined && (one.path === at || one.path.startsWith(`${at}/`) || at.startsWith(`${one.path}/`))).slice(-10);
    return { path: at, b2: bucket ?? { state: 'not_set_up' }, uploads: sent, elsewhere: await elsewhere(at).catch(() => []), note: 'Drive: the same path below MyDrive, where it was sent there (important data); hpc_call drive status lists what waits for Drive.' };
  }

  /**
   * Waste goes when whoever is responsible for it decides so, and not by itself: a folder of the
   * bucket, removed for good with its old versions. Never the bucket or a folder at its top, nothing
   * that work is writing to or reading from (a key is lent for it), nothing that still waits here
   * to be copied to Drive. Shown first; `files` must then be the number the preview showed, so that
   * what goes is what was looked at. Each removal is written down.
   */
  const removedLog = () => {
    try {
      const read = JSON.parse(readFileSync(files.removed, 'utf8'));
      return Array.isArray(read) ? read : [];
    } catch {
      return [];
    }
  };
  /**
   * Cancels uploads below one folder that began more than `olderThanMs` ago and were never
   * finished; gives their number. By the numbers B2 gives them, one by one: what came out whole,
   * older versions of it too, is not touched (rclone's own cleanup takes those along).
   */
  async function cancelUnfinished(folder, olderThanMs) {
    // An age that is no number would take along what is being sent just now.
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) throw new B2Error('INVALID_ARGUMENT', 'the age is a number of milliseconds');
    if (!set()) return 0;
    const namePrefix = `${storePath(folder)}/`;
    let startFileId;
    let gone = 0;
    for (let page = 0; page < 200; page += 1) {
      const found = await b2('b2_list_unfinished_large_files', { bucketId: config.bucket_id, namePrefix, maxFileCount: 100, ...(startFileId === undefined ? {} : { startFileId }) });
      for (const one of found.files ?? []) {
        if (!one.fileName.startsWith(namePrefix) || Date.now() - one.uploadTimestamp < olderThanMs) continue;
        await b2('b2_cancel_large_file', { fileId: one.fileId });
        gone += 1;
      }
      if (!found.nextFileId) break;
      startFileId = found.nextFileId;
    }
    return gone;
  }

  /**
   * What is asked before anything of the bucket goes for good (place-cloud.mjs, `removing`): whether it
   * may go at all, every file of it, and which of them Drive does not hold. It throws a refusal. Every
   * removal asks it, whoever orders it; `looked`: the register's own removal, which has asked all of it,
   * with the one question left: whether what lies there is still what was looked at, file by file, and `sure`,
   * which throws when it is not to go after all, asked as the very last thing.
   * `operator`: said by the entrance that knows it, the console; `by` is a name for the record and no right.
   * An error with `unsent` came before anything was asked to go.
   */
  let asking;
  // What is being removed just now, by its path: {at, by, since, files?, sent, told}.
  const removals = new Map();
  // How the last removals of each folder ended, the newest last. The question how it went is the same call as the
  // order: so an order needs a look at the folder first (`looks`: who saw which folder of which bucket, when, and the
  // print of every file in it), uses it up, and takes away those files only. A removal that begins there ends every
  // look at it, whoever orders it (`turns`). Whoever asks without one is told how it went, and nothing is begun.
  let ends;
  const looks = new Map();
  const turns = new Map();
  const begins = (at) => {
    const folder = `${config.bucket}/${at}`;
    turns.set(folder, (turns.get(folder) ?? 0) + 1);
    for (const key of looks.keys()) if (key.startsWith(`${folder}\n`)) looks.delete(key);
  };
  const nameOf = (asked) => String(asked.by ?? 'session').slice(0, 80);
  const whoOf = (asked) => String(asked.who ?? nameOf(asked));
  const endsAt = (at) => { ends ??= (() => { try { return JSON.parse(readFileSync(files.ended, 'utf8')) ?? {}; } catch { return {}; } })(); const all = ends[`${config.bucket}/${at}`]; return Array.isArray(all) ? all : []; };
  const ended = (at, who) => endsAt(at).findLast((each) => each.who === who) ?? endsAt(at).at(-1);
  function wrote(one, how) {
    // One that was refused at once, and nobody was told that it goes on, was no removal.
    if (!one.sent && one.told !== true) return;
    // The last of each who ordered one.
    const all = [...endsAt(one.at).filter((each) => each.who !== one.who), { at: iso(), since: one.since, by: one.by, who: one.who, ...how }].slice(-20);
    const key = `${config.bucket}/${one.at}`;
    const { [key]: old, ...others } = ends;
    ends = Object.fromEntries([...Object.entries(others).slice(-299), [key, all]]);
    write(files.ended, ends);
  }
  async function removeWaste(path, asked = {}) {
    if (saving) throw Object.assign(new B2Error('IN_USE', 'the key and the bucket are being saved just now: try again in a moment', 409), { unsent: true });
    const under = { sent: false, by: nameOf(asked), who: whoOf(asked), since: iso() };
    const at = storePath(path);
    const other = [...removals.values()].find((one) => within(one.at, at) || within(at, one.at));
    if (other !== undefined) throw new B2Error('IN_USE', `${await goingOn(other)}. Nothing else is done there meanwhile`, 409);
    if (asked.yes === true && at !== '') { removals.set(at, Object.assign(under, { at })); begins(at); }
    try {
      const result = await removal(path, asked, under);
      wrote(under, { result });
      return result;
    } catch (error) {
      if (!under.sent) error.unsent = true;
      if (at !== '') wrote(Object.assign(under, { at }), { error: { code: error.code ?? 'B2_FAILED', message: short(error.message, 400), status: error.status ?? 502 } });
      throw error;
    } finally { if (removals.get(at) === under) removals.delete(at); }
  }
  /**
   * Single files of a list the operator let go (place-release.mjs), old versions with them. `fits(path, {bytes, at})`
   * says why the file as it is now is not the one on the list: {code, why}; `sure(path)` is the last word before it
   * goes, and throws (with `stays`, {code, why}, where that is the answer). A file that was begun is seen to its end,
   * all its versions. `ended` is told of each as it ends, and all are given at the end: {path, removed} or
   * {path, code, why}: no_file, failed, or what was said. Where `ended` throws, no other file is begun.
   */
  async function removeFiles(paths, { fits, sure = () => undefined, ended = () => undefined, by = 'session', note }) {
    if (!set()) throw new B2Error('NOT_SET_UP', 'Backblaze B2 is not set up', 409);
    if (saving) throw new B2Error('IN_USE', 'the key and the bucket are being saved just now: try again in a moment', 409);
    const { bucket, bucket_id: bucketId } = config;
    let broken;
    const inUse = (at) => {
      const over = (place) => within(place, at) || within(at, place);
      if (lent.some((each) => over(each.prefix))) return { code: 'busy', why: 'a key is lent for it: work is writing or reading there' };
      return [...removals.values()].some((each) => over(each.at)) ? { code: 'busy', why: 'it is being removed already' } : undefined;
    };
    const one = async (at) => {
      if (at.split('/').length < 3) return { code: 'shallow', why: 'a file goes this way only from two levels down' };
      const used = inUse(at);
      if (used !== undefined) return used;
      const versions = [];
      for (let from = { startFileName: at }; from !== undefined;) {
        const part = await b2('b2_list_file_versions', { bucketId, prefix: at, maxFileCount: 100, ...from });
        const mine = part.files.filter((each) => each.fileName === at);
        versions.push(...mine.filter((each) => ['upload', 'hide'].includes(each.action)));
        from = mine.length === part.files.length && part.nextFileName === at ? { startFileName: at, startFileId: part.nextFileId } : undefined;
      }
      if (versions[0]?.action !== 'upload') return { code: 'no_file', why: 'no file has this name' };
      const why = fits(at, { bytes: versions[0].contentLength, at: new Date(versions[0].uploadTimestamp).toISOString() });
      if (why !== undefined) return why;
      // The oldest first: one that is broken off leaves the file as it was, and not an old version in its place.
      let begun = false;
      const before = async () => {
        if (begun) return;
        if (broken === undefined) await sure(at);
        if (broken !== undefined) throw Object.assign(new B2Error('FAILED', 'another file could not be written down, so nothing more was begun', 500), { stays: { code: 'later', why: 'nothing more was begun' } });
        const used_ = inUse(at);
        if (used_ !== undefined) throw Object.assign(new B2Error('IN_USE', used_.why, 409), { stays: used_ });
        if (config.bucket !== bucket) throw new B2Error('CHANGED', 'another bucket was set meanwhile', 409);
      };
      for (const each of versions.toReversed()) {
        await b2('b2_delete_file_version', { fileName: at, fileId: each.fileId }, { before });
        begun = true;
      }
      return { removed: true, bytes: versions[0].contentLength };
    };
    const ends = [];
    const queue = [...paths];
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, async () => {
      for (let path = queue.shift(); path !== undefined && broken === undefined; path = queue.shift()) {
        let end;
        try { end = { path, ...await one(storePath(path)) }; } catch (error) { end = { path, ...(error.stays ?? { code: 'failed', why: short(error.message, 200) }) }; }
        ends.push(end);
        // One that could not be written down is the last one; those under way are waited for.
        try { ended(end); } catch (error) { broken ??= error; }
      }
    }));
    const gone = ends.filter((each) => each.removed);
    if (gone.length > 0) {
      const names = gone.map((each) => each.path.split('/').slice(0, -1));
      const shared = names[0].filter((part, at) => names.every((each) => each.slice(0, at + 1).join('/') === names[0].slice(0, at + 1).join('/'))).join('/');
      const bytes = gone.reduce((sum, each) => sum + each.bytes, 0);
      write(files.removed, [...removedLog(), { at: iso(), path: shared, by: String(by).slice(0, 80), files: gone.length, bytes, some: true, ...(note ? { note: short(note, 200) } : {}) }].slice(-MOST_REMOVALS));
      say(`[INFO] B2: ${by} removed ${gone.length} file(s) in ${shared} (${bytes} bytes)${note ? `, ${note}` : ''}`);
    }
    if (broken !== undefined) throw broken;
    return ends;
  }
  /** How far it is, in words. */
  async function goingOn(one) {
    const left = one.sent ? (await filesBelow(one.at).catch(() => undefined))?.length : undefined;
    return `${one.at} is being ${one.sent ? 'removed' : 'looked at to be removed'} since ${one.since.slice(11, 16)} UTC by ${one.by}${left === undefined ? '' : `: ${left} of ${one.files} files are left`}`;
  }
  /**
   * The same for a session, which would take a long silence for a failure and order it again: after a
   * while it is told how far it is, and the work goes on. The same call then says how far it is, or how
   * it ended, and begins nothing. A new look at the folder (a call without `yes`) is where a new order starts.
   */
  const ANSWER_MS = Number(env.ACM_B2_ANSWER_MS) > 0 ? Number(env.ACM_B2_ANSWER_MS) : 90_000;
  async function removeTold(path, asked) {
    const at = storePath(path);
    const who = whoOf(asked);
    const over = (last) => {
      const when = `the removal by ${last.by} of ${last.since.slice(0, 16).replace('T', ' ')} UTC`;
      if (last.error !== undefined) throw new B2Error(last.error.code, `${when}: ${last.error.message}. To order it anew look at the folder first: the same call without yes`, last.error.status);
      return { ...last.result, note: `this is how ${when} ended, and nothing more was removed for this call. What lies there now is shown by the same call without yes` };
    };
    const told = async (one) => {
      one.told = true;
      const state = await goingOn(one);
      // It may have ended while the files were counted.
      if (removals.get(at) !== one) return over(ended(at, who));
      return { removing: { path: `${config.bucket}/${one.at}`, since: one.since, by: one.by, state }, note: 'it goes on by itself: the same call says how far it is, and in the end how it went. It is no failure, and needs no second order' };
    };
    const before = removals.get(at);
    if (before !== undefined) return told(before);
    const look = `${config.bucket}/${at}\n${who}`;
    const seen = looks.get(look);
    const last = ended(at, who);
    if (asked.yes !== true) {
      const folder = `${config.bucket}/${at}`;
      const asOf = [edition, turns.get(folder)];
      let print;
      const first = await removeWaste(path, { ...asked, shown: (each) => { print = each; } });
      if (asOf[0] !== edition) throw new B2Error('CHANGED', 'another bucket or key was set while the folder was looked at: look again', 409);
      if (asOf[1] !== turns.get(folder)) throw new B2Error('CHANGED', 'a removal began there while the folder was looked at: look again', 409);
      looks.delete(look);
      looks.set(look, { at: Date.now(), print });
      for (const each of looks.keys()) { if (looks.size <= 1000) break; looks.delete(each); }
      return last === undefined || seen?.at > Date.parse(last.at) ? first : { ...first, earlier: { by: last.by, since: last.since, ...(last.error === undefined ? { removed: last.result.removed?.files } : { failed: last.error.message }) } };
    }
    // What can be removed at all is said by the removal itself.
    if (at.includes('/') && !(Date.now() - seen?.at < 86_400_000)) {
      if (last !== undefined) return over(last);
      throw new B2Error('LOOK_FIRST', 'look at the folder first: the same call without yes shows what would go, and the number of files to order it with', 409);
    }
    looks.delete(look);
    const work = removeWaste(path, { ...asked, print: seen?.print });
    const one = removals.get(at);
    const turn = turns.get(`${config.bucket}/${at}`);
    // Refused at once, with nothing sent and the folder as it was seen: the look still counts.
    work.catch((error) => { if (error.unsent === true && error.code !== 'CHANGED' && one?.told !== true && look.startsWith(`${config.bucket}/`) && turn === turns.get(`${config.bucket}/${at}`) && !looks.has(look)) looks.set(look, seen); });
    let limit;
    const long = Symbol('long');
    const first = await Promise.race([work, new Promise((done) => { limit = setTimeout(done, ANSWER_MS, long); })]).finally(() => clearTimeout(limit));
    if (first !== long) return first;
    work.catch((error) => say(`[WARN] B2: the removal of ${short(path, 200)}: ${short(error.message, 200)}`));
    return one === undefined || removals.get(at) !== one ? work : told(one);
  }
  async function removal(path, { yes = false, files: expected, by = 'session', note, only_copy: alone, looked, sure = () => undefined, operator = false, shown, print }, under) {
    if (!set()) throw new B2Error('NOT_SET_UP', 'Backblaze B2 is not set up', 409);
    const at = storePath(path);
    const bucket = config.bucket;
    const where = root(at);
    // How low a folder has to lie the register asked already (`low` in place-cloud.mjs): one that was written beside the top by mistake goes by a plan.
    if (at === '' || (looked === undefined && at.split('/').length < 2)) throw new B2Error('INVALID_ARGUMENT', 'remove takes a folder at least two levels down (as WORK/runs/x): never the bucket or a folder at its top. One that lies there by mistake goes by place plan and clean');
    const busy = lent.find((one) => one.prefix === at || one.prefix.startsWith(`${at}/`) || at.startsWith(`${one.prefix}/`));
    if (busy !== undefined) throw new B2Error('IN_USE', `a key is lent for ${busy.prefix} (${busy.purpose}): work is writing or reading there`, 409);
    const waits = await waiting(at);
    if (waits.length > 0) throw new B2Error('ONLY_COPY', `${waits.length} item(s) at this path still wait to be copied to Drive from here`, 409);
    const size = async (purged = false) => {
      const quick = await filesBelow(at);
      if (quick?.length > 0 || (purged && quick !== undefined && await isFile(at) === false)) return { files: quick.length, bytes: quick.reduce((sum, each) => sum + each.size, 0) };
      const sized = await local(['size', where, '--json', '--fast-list'], 10 * 60_000);
      if (sized.code !== 0 && !/not found/i.test(sized.stderr)) throw new B2Error('B2_FAILED', `the folder could not be read: ${short(sized.stderr, 200)}`, 502);
      const value = sized.code === 0 ? JSON.parse(sized.stdout || '{}') : {};
      return { files: Number(value.count) || 0, bytes: Number(value.bytes) || 0 };
    };
    const now = await size();
    if (now.files === 0) {
      const last = removedLog().findLast((one) => one.path === at && one.some !== true);
      throw new B2Error('NOT_ON_B2', `B2 holds nothing at ${at}${last === undefined || last.left > 0 ? '' : ` any more: ${last.by} removed ${last.files} files there at ${last.at}`}`, 404);
    }
    under.files = now.files;
    if (yes === true && Number(expected) !== now.files) throw new B2Error('CHANGED', `the folder holds ${now.files} files, and files says ${expected ?? 'nothing'}: give the number the preview shows`, 409);
    let same = looked;
    let last = sure;
    let over = () => undefined;
    let proof;
    if (same === undefined) {
      if (asking === undefined) throw new B2Error('NOT_READY', 'whether it may go cannot be asked now (the register of folders is not running), so nothing was removed', 503);
      const found = await asking(at, { yes: yes === true, only_copy: alone, operator });
      ({ same, over = over, sure: last = last } = found);
      if (found.unread !== true && !(found.only_copy > 0)) proof = 'drive';
      // Counted here, and read file by file there: one that came in between was in no preview.
      if (yes === true && found.count !== undefined && found.count !== now.files) { over(); throw new B2Error('CHANGED', `the folder held ${now.files} files and then ${found.count}: something is being written there, so nothing was removed`, 409); }
      if (yes === true && print !== undefined && found.print !== print) { over(); throw new B2Error('CHANGED', 'what lies there is not what was looked at, so nothing was removed: look again', 409); }
      if (yes !== true) {
        shown?.(found.print);
        const only = found.unread === true ? { unread: true } : found.only_copy > 0 ? { only_copy: found.only_copy } : {};
        return { preview: { path: `${config.bucket}/${at}`, ...now, ...only, note: `removed for good, old versions too: it cannot be undone. ${found.note} To go on: the same call with yes true and files ${now.files}${found.unread === true ? '' : found.only_copy > 0 ? `, and only_copy ${found.only_copy}` : ''}` } };
      }
    }
    let gone;
    let left;
    try {
      // What was looked at is what goes: every file of it as it was then, and nothing that came in meanwhile.
      if (await same?.() !== true) throw new B2Error('CHANGED', 'the folder changed while it was looked at, so nothing was removed', 409);
      if (config.bucket !== bucket) throw new B2Error('CHANGED', 'another bucket was set while the folder was looked at, so nothing was removed', 409);
      // Each file is a request of its own: many at once, for it is B2 that works on them and not this computer.
      gone = await local(() => { last(); under.sent = true; return ['purge', where, '--transfers', '16', '--checkers', '16']; }, 6 * 60 * 60_000);
      left = await size(gone.code === 0).catch((error) => ({ unread: error }));
    } finally { over(); }
    const entry = { at: iso(), path: at, by: String(by).slice(0, 80), ...now, ...(note ? { note: short(note, 200) } : {}), ...(proof === undefined ? alone === undefined ? {} : { only_copy: short(alone, 20) } : { same_on: proof }), ...(left.unread !== undefined ? { left: 'not known' } : left.files > 0 ? { left: left.files } : {}) };
    const removed = removedLog();
    write(files.removed, [...removed, entry].slice(-MOST_REMOVALS));
    say(`[INFO] B2: ${by} removed ${at} (${now.files} files, ${now.bytes} bytes)${left.unread !== undefined ? '; what is left could not be read' : left.files > 0 ? `; ${left.files} files are still there` : ''}`);
    if (left.unread !== undefined) throw left.unread;
    if (left.files > 0) throw new B2Error('B2_FAILED', `${now.files - left.files} of ${now.files} files were removed, ${left.files} are still there: ${short(gone.stderr, 160)}`, 502);
    void count().catch(() => undefined);
    return { removed: { path: `${config.bucket}/${at}`, ...now }, record: `code_version {kind: "remove", target: "b2:${config.bucket}/${at}", size_gb: ${Math.round(now.bytes / 1e7) / 100}, note} keeps the account of it` };
  }

  /**
   * What the bucket holds, counted: everything, and each folder at its top. B2 has no totals, so
   * this lists it; done at most once an hour by itself, or when asked.
   */
  let counting;
  async function count() {
    if (!set()) return usage;
    counting ??= (async () => {
      // One listing of every file, read as it comes and never kept: a thousand names for each call of B2.
      const sizes = folderSizes();
      const listed = await local(['lsf', root(), '-R', '--files-only', '--fast-list', '--format', 'sp', '--separator', '\t'], 60 * 60_000, 0, sizes.add);
      // A listing cut short would say too little: what was counted before stays.
      if (listed.code !== 0) throw new B2Error('B2_FAILED', `the bucket could not be listed: ${short(listed.stderr, 200)}`, 502);
      const { total, folders, ...rest } = sizes.done();
      usage = { at: iso(), total, folders, ...rest };
      write(files.usage, usage);
      // A count in which a folder could not be read says too little: it is no point of the curve.
      if (!folders.some((one) => one.error)) {
        const last = history.at(-1);
        if (last && Date.parse(usage.at) - Date.parse(last.at) < 3300_000) history.pop();
        history.push({ at: usage.at, bytes: total.bytes, count: total.count });
        while (history.length > 0 && (history.length > 1500 || Date.parse(usage.at) - Date.parse(history[0].at) > 60 * 86400_000)) history.shift();
        write(files.history, history);
      }
      return usage;
    })().finally(() => { counting = undefined; });
    return counting;
  }

  /** What went into the bucket by AGORA: the last 300 uploads, newest last. */
  function noteUpload(item) {
    log.push({ at: iso(), ...item });
    if (log.length > 300) log.splice(0, log.length - 300);
    write(files.log, log);
  }

  function costs() {
    if (usage === undefined) return undefined;
    // The first 10 GB are not charged.
    const tb = Math.max(0, usage.total.bytes - FREE_BYTES) / 1e12;
    return { storage_usd_month: Math.round(tb * PRICE_TB_MONTH_USD * 100) / 100, free_egress_gb_month: Math.round(usage.total.bytes * 3 / 1e9), usd_per_tb: PRICE_TB_MONTH_USD, price: `${PRICE_TB_MONTH_USD} USD per TB and 30 days; the first 10 GB free; egress free up to 3 times what is stored` };
  }
  /** Where an upload came from, as a platform: thunder, colab, pi, siyuan. */
  const platformOf = (source) => {
    const head = String(source ?? '').split(':')[0];
    return /^(thunder|colab)$/.test(head) ? head : /^(pi|siyuan)(@|$)/.test(head) ? head.split('@')[0] : head === '' ? 'other' : head.replace(/^hpc$/, 'pi');
  };
  /** What went into the bucket, counted: the last day and week, each of the last 14 days, by platform and by who. */
  function stats(now = Date.now()) {
    const sum = (items) => ({ uploads: items.length, bytes: items.reduce((n, one) => n + Number(one.bytes ?? 0), 0), files: items.reduce((n, one) => n + Number(one.files ?? 0), 0), failed: items.filter((one) => one.state !== 'verified').length });
    const since = (ms) => log.filter((one) => now - Date.parse(one.at) < ms);
    // Days as this computer counts them: the operator reads the chart where the service runs.
    const dayOf = (time) => {
      const date = new Date(time);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    };
    const daily = Array.from({ length: 14 }, (_, back) => {
      const day = dayOf(now - (13 - back) * 86400_000);
      return { day, ...sum(log.filter((one) => dayOf(Date.parse(one.at)) === day)) };
    });
    const group = (key) => {
      const by = new Map();
      for (const one of since(30 * 86400_000)) {
        const name = key(one);
        by.set(name, [...(by.get(name) ?? []), one]);
      }
      return [...by].map(([name, items]) => ({ name, ...sum(items) })).sort((a, b) => b.bytes - a.bytes || b.uploads - a.uploads);
    };
    // The speed is that of uploads of 100 MB and more: a small one takes its time to connect and to be checked, not to be sent.
    const timed = since(7 * 86400_000).filter((one) => one.state === 'verified' && Number(one.seconds) > 0 && Number(one.bytes) >= 100e6);
    // How fast the bucket grows: between the oldest and the newest count of the last seven days.
    const span = history.filter((one) => now - Date.parse(one.at) < 7 * 86400_000);
    const days = span.length > 1 ? (Date.parse(span.at(-1).at) - Date.parse(span[0].at)) / 86400_000 : 0;
    const perDay = days >= 0.25 ? (span.at(-1).bytes - span[0].bytes) / days : undefined;
    return {
      day: sum(since(86400_000)),
      week: sum(since(7 * 86400_000)),
      daily,
      by_platform: group((one) => platformOf(one.source)).slice(0, 6),
      by_session: group((one) => String(one.by ?? 'agora')).slice(0, 6),
      ...(timed.length ? { bytes_per_second: Math.round(timed.reduce((n, one) => n + one.bytes, 0) / timed.reduce((n, one) => n + one.seconds, 0)) } : {}),
      ...(perDay !== undefined ? { growth_bytes_per_day: Math.round(perDay), ...(usage ? { in_30_days: { bytes: Math.max(0, Math.round(usage.total.bytes + perDay * 30)), storage_usd_month: Math.round(Math.max(0, usage.total.bytes + perDay * 30 - FREE_BYTES) / 1e12 * PRICE_TB_MONTH_USD * 100) / 100 } } : {}) } : {}),
    };
  }
  /** What is under way and what comes next: counts, copies to the bucket and on to Drive, what waits. */
  let flow = () => ({});
  let storesBrief;
  function schedule() {
    let other = {};
    try {
      other = flow() ?? {};
    } catch {
      other = {};
    }
    return {
      counting: counting !== undefined,
      ...(usage ? { counted_at: usage.at, next_count_at: new Date(Date.parse(usage.at) + 3600_000).toISOString() } : {}),
      keys: { lent: lent.length, ...(lent.length ? { next_expiry: lent.map((one) => one.expires_at).sort()[0] } : {}) },
      ...other,
    };
  }
  /** For the console and for sessions: states and names, never the key. */
  function view({ uploads = 20, full = false } = {}) {
    return {
      state: !set() ? 'not_set_up' : config.checked?.state ?? 'unchecked',
      ...(set() ? {
        bucket: config.bucket,
        key_id: `${config.key_id.slice(0, 6)}…${config.key_id.slice(-4)}`,
        endpoint: config.endpoint ?? null,
        saved_at: config.saved_at,
        checked: config.checked ?? null,
        bucket_info: config.bucket_info ?? null,
        lend_check: config.lend_check ?? null,
        usage: usage ?? null,
        costs: costs() ?? null,
        lent_keys: lent.map(({ id, ...one }) => ({ id: `${id.slice(0, 6)}…`, ...one })),
        // What was removed from the bucket lately, newest first.
        removed: removedLog().slice(-5).reverse(),
        uploads: log.slice(-uploads),
        uploaded: log.reduce((sum, one) => ({ count: sum.count + 1, bytes: sum.bytes + Number(one.bytes ?? 0) }), { count: 0, bytes: 0 }),
        ...(full ? { history: history.slice(-240), stats: stats(), schedule: schedule() } : {}),
      } : {}),
      rule: 'What the supercomputer computes stays on the supercomputer, recorded. Everything else goes to the bucket first, at the same path as below MyDrive. Core results, what a paper rests on and final data (important) are always kept in both, B2 and Drive. Nothing in the bucket is removed by AGORA.',
    };
  }

  // Lent keys past their time go; the bucket is counted once an hour.
  const timer = setInterval(() => {
    if (stopped || !set()) return;
    void sweep().catch(() => undefined);
    if (usage === undefined || Date.now() - Date.parse(usage.at) > 3600_000) void count().catch((error) => say(`[WARN] B2: ${short(error.message, 160)}`));
  }, 5 * 60_000);
  timer.unref();

  /** b2_call: what any session may ask. Nothing here writes to the bucket or shows a key. */
  let toDrive;
  async function handle(token, tool, args = {}, origin) {
    const op = String(args?.op ?? 'status');
    const given = args?.args !== null && typeof args?.args === 'object' && !Array.isArray(args.args) ? args.args : {};
    const who = await callCore(token, 'hpc_use', { tool: `b2_call:${short(op, 20)}`, changes: op === 'to_drive' || (op === 'remove' && given.yes === true), detail: short(given.path ?? '', 120) }, origin);
    if (!who.ok) return who;
    try {
      if (op === 'status') {
        if (given.fresh === true && set()) await count();
        // The figures and what is under way only when asked for: most callers need the state alone.
        // What was removed lately is for the console: a session asks code_version for the account of removals.
        const { lent_keys, history: _curve, removed: _removed, usage: counted, ...rest } = view({ uploads: given.stats === true ? 5 : 10, full: given.stats === true });
        const { tree, ...sized } = counted ?? {};
        return { status: 200, ok: true, result: { ...rest, ...(counted === undefined ? {} : { usage: counted && { ...sized, ...(given.stats === true && tree ? { below: tree.slice().sort((a, b) => b.bytes - a.bytes).slice(0, 40) } : {}) } }), lent_keys: lent_keys?.length ?? 0 } };
      }
      if (op === 'stores') {
        if (storesBrief === undefined) throw new B2Error('NOT_SET_UP', 'the storage view is not available', 409);
        return { status: 200, ok: true, result: await storesBrief() };
      }
      if (op === 'list') return { status: 200, ok: true, result: await list(given.path ?? '', { recursive: given.recursive === true, max: Math.min(2000, Number(given.max) || 500) }) };
      if (op === 'where') return { status: 200, ok: true, result: await where(given.path) };
      if (op === 'to_drive') {
        if (toDrive === undefined) throw new B2Error('NOT_SET_UP', 'from B2 to Drive is not served here', 409);
        if (storePath(given.path) === '') throw new B2Error('INVALID_ARGUMENT', 'to_drive needs a path, as below MyDrive');
        const there = await where(given.path);
        if (there.b2.state !== 'there') throw new B2Error('NOT_ON_B2', `B2 holds nothing at ${there.path}`, 404);
        return { status: 200, ok: true, result: { ...(await toDrive({ path: given.path, owner: who.result, by: who.result?.window ?? who.result?.label ?? 'session' })), files: there.b2.files, bytes: there.b2.bytes } };
      }
      if (op === 'remove') return { status: 200, ok: true, result: await removeTold(given.path, { yes: given.yes, files: given.files, note: given.note, only_copy: given.only_copy, by: who.result?.window ?? who.result?.label ?? 'session', who: `${who.result?.session_id ?? ''} ${who.result?.window ?? ''}` }) };
      throw new B2Error('INVALID_ARGUMENT', 'op is status, list, where, to_drive, stores or remove');
    } catch (error) {
      return { status: error.status ?? 500, ok: false, error: { code: error.code ?? 'INTERNAL', message: short(error.message, 300), details: error.details ?? {} } };
    }
  }
  /** The console: GET / is the view; POST save, check, remove, count, list. */
  async function console_({ method, path, body = {} }) {
    const action = `${method} ${path.replace(/^\/connectors\/b2/, '') || '/'}`;
    const actions = {
      'GET /': () => view({ uploads: 60, full: true }),
      'POST /save': () => save(body),
      'POST /check': async () => { await check(); await tryLend(); return view({ uploads: 60, full: true }); },
      'POST /remove': () => remove(),
      'POST /count': async () => { await count(); return view({ uploads: 60, full: true }); },
      'POST /list': () => list(body.path ?? '', { max: 300 }),
      'POST /keys/sweep': async () => { await sweep(); return view({ uploads: 60, full: true }); },
      // The operator removes waste from the bucket: shown first, then with the number of files that was shown.
      'POST /waste': () => removeWaste(body.path, { yes: body.yes, files: body.files, note: body.note, only_copy: body.only_copy, by: 'operator', operator: true }),
      // The operator sends a folder of the bucket to Drive as well (important data).
      'POST /to_drive': async () => {
        if (toDrive === undefined) throw new B2Error('NOT_SET_UP', 'from B2 to Drive is not served here', 409);
        const there = await where(body.path);
        if (there.b2.state !== 'there') throw new B2Error('NOT_ON_B2', `B2 holds nothing at ${there.path}`, 404);
        return toDrive({ path: body.path, owner: undefined, by: 'operator' });
      },
    };
    if (actions[action] === undefined) throw new B2Error('NOT_FOUND', 'no such endpoint', 404);
    return actions[action]();
  }

  return {
    handle,
    console: console_,
    set,
    view,
    save,
    remove,
    check: async () => {
      await check();
      return view();
    },
    lend,
    /** For the register of working places: rclone with the operator's key (it copies a backup there and reads it back), and the removal b2_call remove makes, with its rules. */
    local,
    removeWaste,
    removeFiles,
    beforeRemoving: (work) => { asking = work; },
    cancelUnfinished,
    /** The keys lent for a piece of work that are still out (one that runs on after this service stopped has its key). */
    lentFor: (purpose) => lent.filter((one) => one.purpose === String(purpose).slice(0, 120)).map((one) => one.id),
    /** What is lent now: id, what for and since when; never a key. */
    lentNow: () => lent.map((one) => ({ id: one.id, purpose: one.purpose, made_at: one.made_at, owner: one.owner })),
    giveBack,
    sweep,
    list,
    count,
    shape,
    verify,
    read: readText,
    where,
    others(fn, queued = fn) {
      elsewhere = fn;
      waiting = queued;
    },
    /** What was removed by itself at this path, around it or in it since a time; what the operator let go by a list does not count. */
    removedSince: (path, since) => { const at = storePath(path); return removedLog().findLast((one) => one.some !== true && one.at > since && !/^list rel_/.test(one.note ?? '') && (within(one.path, at) || within(at, one.path))); },
    /** What still waits to be copied to Drive from a folder: it does not go before. */
    waits: async (path) => waiting(storePath(path)),
    /** How what is on B2 gets to Drive as well (the supercomputer's upload server does it). */
    toDriveWith(fn) {
      toDrive = fn;
    },
    /** Every place data is kept, in a few lines (b2_call stores). */
    storesWith(fn) {
      storesBrief = fn;
    },
    /** What the other layers have under way for the bucket (jobs syncing, copies to Drive, what is kept elsewhere). */
    flowWith(fn) {
      flow = fn;
    },
    noteUpload,
    bucket: () => config.bucket,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
