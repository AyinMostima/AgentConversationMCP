// The Thunder Compute setup the operator enters once: token, Drive credential, one consent.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { classifyDrive, confOnly, driveUsable, httpCall, parseRcloneConf, scrub, thunderSetup, usableState } from '../../src/mcp/thunder-setup.mjs';

const TOKEN = 'tnr_test_token_0123456789abcdef';
const SECRET = 'GOCSPX-test-secret-abcdef';
const CLIENT_JSON = JSON.stringify({ installed: { client_id: '1234-test.apps.googleusercontent.com', client_secret: SECRET, redirect_uris: ['http://localhost'] } });
const REFRESH = '1//test-refresh-token-value';
const CONF = `[gdrive]\ntype = drive\nscope = drive\ntoken = {"access_token":"ya29.test","token_type":"Bearer","refresh_token":"${REFRESH}","expiry":"2026-12-19T00:00:00Z"}\n`;

const base = mkdtempSync(join(tmpdir(), 'acm-thunder-setup-'));
after(() => rmSync(base, { recursive: true, force: true }));

/** A setup whose network and programs are stand-ins; `answers` decides what they say. */
function setup(name, answers = {}) {
  const dataDir = join(base, name);
  const calls = [];
  // The browser automation: a stand-in file where the test wants it, else a path that is not there.
  const script = join(base, `${name}-connect-once.ps1`);
  if (answers.click !== undefined) {
    writeFileSync(script, '');
  }
  const env = { ACM_THUNDER_API: 'https://thunder.test/v1', ACM_WAKE_PROXY: 'off', ACM_THUNDER_AUTH_SCRIPT: script, ACM_THUNDER_WORK_FOLDER: 'WORK_DRIVE' };
  const clicked = [];
  let waitingChild;
  const paste = (child) => {
    child.stdout.emit('data', `Paste the following into your remote machine --->\n{"access_token":"ya29.new","token_type":"Bearer","refresh_token":"${REFRESH}","expiry":"2026-12-19T01:00:00Z"}\n<---End paste\n`);
    child.emit('close', 0);
  };
  const call = async (url, options) => {
    if (url.startsWith('http://127.0.0.1:53682/auth')) {
      return { status: 307, text: '', location: answers.google ?? 'https://accounts.google.com/o/oauth2/auth?client_id=1234&state=abc123' };
    }
    calls.push({ url, authorization: options.headers.authorization });
    if (answers.network === 'down') {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    }
    return options.headers.authorization === `Bearer ${TOKEN}` ? { status: 200, text: JSON.stringify({ a: {}, b: {} }) } : { status: 401, text: '{"error":"unauthorized"}' };
  };
  const run = async (path, args) => {
    if (args[0] === 'version') {
      return { code: 0, out: 'rclone v1.76.1\n- os/version: windows' };
    }
    if (args[0] === '--version') {
      return { code: 0, out: 'tnr version 2.0.48' };
    }
    if (path === 'powershell') {
      const file = args[args.indexOf('auth-flow') + 1];
      clicked.push({ args, link: readFileSync(file, 'utf8').trim() });
      if (answers.click === 'SUCCESS' && waitingChild !== undefined) {
        const child = waitingChild;
        // The first token fetch fails on the network where the test says so; later ones work.
        if (answers.dropFirst === true && clicked.length === 1) {
          setTimeout(() => {
            child.stderr.emit('data', 'NOTICE: Fatal error: failed to get token: Post "https://oauth2.googleapis.com/token": EOF\n');
            child.emit('close', 1);
          }, 50);
        } else {
          setTimeout(() => paste(child), 50);
        }
      }
      return { code: 0, out: `[auth-flow] start\nRESULT=${answers.click}\n` };
    }
    if (args[0] === 'lsf') {
      return answers.drive === 'revoked' ? { code: 1, out: 'Failed to lsf: couldn\'t fetch token: invalid_grant: maybe token expired?' } : { code: 0, out: 'WORK_DRIVE/\nPapers/\n' };
    }
    return { code: 1, out: 'unexpected' };
  };
  const spawned = [];
  const spawnAuth = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => setImmediate(() => child.emit('close', 1));
    spawned.push({ command, args });
    waitingChild = child;
    setImmediate(() => {
      child.stderr.emit('data', 'NOTICE: If your browser doesn\'t open automatically go to the following link: http://127.0.0.1:53682/auth?state=abc123\nNOTICE: Waiting for code...\n');
      // Without the automation the operator agrees in the browser rclone opened.
      if (answers.click === undefined && answers.consent !== 'never') {
        setTimeout(() => paste(child), 150);
      }
    });
    return child;
  };
  // rclone is "installed" in the data folder, as the console's install puts it there.
  const bin = join(dataDir, 'thunder', 'bin');
  mkdirSync(bin, { recursive: true });
  for (const tool of ['rclone', 'tnr']) {
    writeFileSync(join(bin, process.platform === 'win32' ? `${tool}.exe` : tool), '');
  }
  return { dataDir, calls, spawned, clicked, bin, thunder: thunderSetup({ dataDir, env, call, run, spawnAuth }) };
}

const noSecret = (value) => {
  const text = JSON.stringify(value);
  for (const secret of [TOKEN, SECRET, REFRESH, 'ya29']) {
    assert.ok(!text.includes(secret), `the answer carries a secret: ${secret.slice(0, 6)}...`);
  }
};

describe('Thunder Compute setup', () => {
  it('tells what is missing before anything is entered', async () => {
    const { thunder } = setup('empty');
    const state = await thunder.state();
    assert.equal(state.ready, false);
    assert.deepEqual(state.missing, ['token']);
    assert.equal(state.token.state, 'missing');
    assert.equal(state.drive.state, 'none');
    assert.match(state.dir, /thunder$/);
  });

  it('keeps the token in the data folder, checks it live and never shows it', async () => {
    const { thunder, dataDir, calls } = setup('token');
    const state = await thunder.saveToken(`  ${TOKEN}\n`);
    assert.equal(state.ready, true);
    assert.equal(state.token.state, 'ok');
    assert.equal(state.token.instances, 2);
    assert.equal(readFileSync(join(dataDir, 'thunder', 'token'), 'utf8'), TOKEN);
    assert.equal(calls[0].url, 'https://thunder.test/v1/instances/list');
    noSecret(state);
    assert.ok(!readFileSync(join(dataDir, 'thunder', 'setup.json'), 'utf8').includes(TOKEN));

    const wrong = await thunder.saveToken('tnr_wrong_token_value');
    assert.equal(wrong.token.state, 'invalid');
    assert.equal(wrong.ready, false);
    const removed = await thunder.removeToken();
    assert.equal(removed.token.state, 'missing');
    assert.ok(!existsSync(join(dataDir, 'thunder', 'token')));
    await assert.rejects(thunder.saveToken('two words'), { code: 'INVALID_ARGUMENT' });
  });

  it('says the service could not be reached rather than that the token is wrong', async () => {
    const { thunder } = setup('down', { network: 'down' });
    const state = await thunder.saveToken(TOKEN);
    assert.equal(state.token.state, 'unreachable');
    assert.match(state.token.detail, /ECONNREFUSED/);
    noSecret(state);
  });

  it('takes an rclone.conf as it is and proves it reaches Drive', async () => {
    const { thunder, dataDir } = setup('conf');
    const state = await thunder.saveDrive(CONF);
    assert.equal(state.drive.state, 'ok');
    assert.equal(state.drive.remote, 'gdrive');
    assert.equal(state.drive.work_folder, true);
    assert.equal(state.drive.folders, 2);
    assert.ok(readFileSync(join(dataDir, 'thunder', 'rclone.conf'), 'utf8').includes(REFRESH));
    noSecret(state);
  });

  it('asks to authorise again when Google no longer takes the refresh token', async () => {
    const { thunder } = setup('revoked', { drive: 'revoked' });
    const state = await thunder.saveDrive(CONF);
    assert.equal(state.drive.state, 'reauthorise');
    noSecret(state);
  });

  it('turns a client JSON into a Drive remote with one consent, and keeps other remotes', async () => {
    const { thunder, dataDir, spawned } = setup('client');
    writeFileSync(join(dataDir, 'thunder', 'rclone.conf'), '[backup]\ntype = s3\nprovider = AWS\n');
    const saved = await thunder.saveDrive(CLIENT_JSON);
    assert.equal(saved.drive.state, 'client');
    assert.equal(saved.drive.client_kind, 'installed');
    noSecret(saved);
    const started = await thunder.authorise();
    assert.equal(started.authorising.state, 'waiting');
    assert.equal(started.authorising.url, 'http://127.0.0.1:53682/auth?state=abc123');
    assert.deepEqual(spawned[0].args.slice(0, 2), ['authorize', 'drive']);
    await new Promise((done) => setTimeout(done, 400));
    const done = await thunder.state();
    assert.equal(done.authorising.state, 'done');
    assert.equal(done.drive.remote, 'gdrive');
    assert.deepEqual(done.drive.remotes, ['gdrive']);
    assert.equal(done.drive.state, 'ok');
    const conf = readFileSync(join(dataDir, 'thunder', 'rclone.conf'), 'utf8');
    assert.match(conf, /\[backup\]\ntype = s3/);
    assert.match(conf, /\[gdrive\]\ntype = drive\nclient_id = 1234-test\.apps\.googleusercontent\.com\nclient_secret = GOCSPX-test-secret-abcdef\nscope = drive\ntoken = \{"access_token"/);
    noSecret(done);
  });

  it('gives the consent by itself through the browser automation, in one click', async () => {
    const { thunder, dataDir, spawned, clicked } = setup('auto', { click: 'SUCCESS' });
    await thunder.saveDrive(CLIENT_JSON);
    const started = await thunder.authorise();
    assert.equal(started.auto_consent, true);
    assert.equal(started.authorising.mode, 'auto');
    assert.ok(spawned[0].args.includes('--auth-no-open-browser'), 'rclone does not open a second browser tab');
    await new Promise((done) => setTimeout(done, 400));
    // The automation was handed Google's consent page (not rclone's local address), asked to tick Drive.
    assert.equal(clicked.length, 1);
    assert.match(clicked[0].link, /^https:\/\/accounts\.google\.com\//);
    assert.ok(clicked[0].args.includes('grant=drive'));
    assert.ok(!existsSync(join(dataDir, 'thunder', 'auth.url')), 'the link file is removed after use');
    const done = await thunder.state();
    assert.equal(done.authorising.state, 'done');
    assert.equal(done.drive.state, 'ok');
    noSecret(done);
  });

  it('tries again by itself when the token fetch drops on the network', async () => {
    const { thunder, spawned, clicked } = setup('drop', { click: 'SUCCESS', dropFirst: true });
    await thunder.saveDrive(CLIENT_JSON);
    await thunder.authorise();
    await new Promise((done) => setTimeout(done, 3000));
    const state = await thunder.state();
    assert.equal(spawned.length, 2);
    assert.equal(clicked.length, 2);
    assert.equal(state.authorising.state, 'done');
    assert.equal(state.authorising.attempt, 2);
    assert.equal(state.drive.state, 'ok');
  });

  it('hands over to the operator when Google wants them, and keeps waiting', async () => {
    const { thunder } = setup('phone', { click: 'NEED_REAUTH_PHONE' });
    await thunder.saveDrive(CLIENT_JSON);
    await thunder.authorise();
    await new Promise((done) => setTimeout(done, 300));
    const state = await thunder.state();
    assert.equal(state.authorising.state, 'waiting');
    assert.equal(state.authorising.step, 'needs_user');
    assert.equal(state.authorising.result, 'NEED_REAUTH_PHONE');
    assert.equal(state.authorising.url, 'http://127.0.0.1:53682/auth?state=abc123');
    await thunder.cancelAuthorise();
  });

  it('does not hand the automation anything but a Google address', async () => {
    const { thunder, clicked } = setup('odd', { click: 'SUCCESS', google: 'https://example.test/phish' });
    await thunder.saveDrive(CLIENT_JSON);
    await thunder.authorise();
    await new Promise((done) => setTimeout(done, 300));
    const state = await thunder.state();
    assert.equal(clicked.length, 0);
    assert.equal(state.authorising.step, 'needs_user');
    await thunder.cancelAuthorise();
  });

  it('authorises again by itself when Google no longer takes the refresh token', async () => {
    const { thunder, spawned, clicked } = setup('again', { click: 'NEED_REAUTH_PHONE', drive: 'revoked' });
    await thunder.saveDrive(CLIENT_JSON);
    const state = await thunder.saveDrive(CONF);
    assert.equal(state.drive.state, 'reauthorise');
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(spawned.length, 1, 'one new consent was started without a click');
    assert.equal(clicked.length, 1);
    // Not again and again: once an hour at most.
    await thunder.check();
    assert.equal(spawned.length, 1);
    await thunder.cancelAuthorise();
  });

  it('can be cancelled while it waits for the consent', async () => {
    const { thunder } = setup('cancel', { consent: 'never' });
    await thunder.saveDrive(CLIENT_JSON);
    assert.equal((await thunder.authorise()).authorising.state, 'waiting');
    const cancelled = await thunder.cancelAuthorise();
    assert.equal(cancelled.authorising.state, 'cancelled');
    assert.equal(cancelled.drive.state, 'client');
  });

  it('refuses what is neither kind, and needs the client before the consent', async () => {
    const { thunder } = setup('refuse');
    await assert.rejects(thunder.saveDrive('{"type":"service_account"}'), { code: 'NOT_RECOGNISED' });
    await assert.rejects(thunder.saveDrive('[s3]\ntype = s3\n'), { code: 'NOT_RECOGNISED' });
    await assert.rejects(thunder.authorise(), { code: 'NO_CLIENT' });
  });

  it('tells a request that went out from one that never left', async () => {
    let seen = 0;
    const server = createServer((request) => { seen += 1; request.socket.destroy(); });
    await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
    const url = `http://127.0.0.1:${server.address().port}/v1/instances/create`;
    await assert.rejects(httpCall(url, { method: 'POST', body: '{}' }), (error) => error.sent === true);
    assert.equal(seen, 1);
    await new Promise((done) => { server.close(done); });
    await assert.rejects(httpCall(url, { method: 'POST', body: '{}' }), (error) => error.sent === false);
  });

  it('reads the pieces it is given', () => {
    assert.deepEqual(parseRcloneConf('[a]\ntype = drive\nshared_with_me = true\n[b]\ntype = s3\n').map((section) => [section.name, section.type, section.elsewhere]), [['a', 'drive', true], ['b', 's3', false]]);
    assert.equal(classifyDrive(CLIENT_JSON).kind, 'client');
    assert.equal(classifyDrive(CONF).kind, 'rclone');
    assert.equal(scrub(`failed with ${TOKEN}`, [TOKEN]), 'failed with ***');
  });
});

describe('what of the Drive settings goes to a machine', () => {
  const conf = ['[Team Drive]', 'type = drive', 'token = TEAM', '', '[Drive]', 'type = drive', 'token = PLAIN', '', '[sec]', 'type = crypt', 'remote = Team Drive:data', 'password = P', '',
    '[b2]', 'type = b2', 'key = SECRET', '', '[u]', 'type = union', 'upstreams = sec:a "Team Drive:x y":ro', '', '[c]', 'type = combine', 'upstreams = docs=Drive:d "my files=sec:f"', '',
    '[w]', 'type = crypt', 'remote = sec:folder b2:archive', '', '[local]', 'type = alias', 'remote = /data/b2:x', ''].join('\n');
  const names = (text) => [...(text ?? '').matchAll(/^\[(.+)\]$/gm)].map((found) => found[1]);
  it('is the remote that is mounted and what it is built on, by name even with spaces, and nothing else', () => {
    assert.deepEqual(names(confOnly(conf, 'Drive:')), ['Drive']);
    assert.deepEqual(names(confOnly(conf, 'Team Drive:folder')), ['Team Drive']);
    // Built on "Team Drive", not on the remote whose name ends the same way.
    assert.deepEqual(names(confOnly(conf, 'sec:')), ['sec', 'Team Drive']);
    assert.deepEqual(names(confOnly(conf, 'u:')), ['u', 'sec', 'Team Drive']);
    assert.deepEqual(names(confOnly(conf, 'c:')), ['c', 'Drive', 'sec', 'Team Drive']);
    // A path that looks like another remote names none: the bucket's key stays here.
    assert.deepEqual(names(confOnly(conf, 'w:')), ['w', 'sec', 'Team Drive']);
    assert.deepEqual(names(confOnly(conf, 'local:')), ['local']);
    for (const one of ['Drive:', 'sec:', 'u:', 'c:', 'w:', 'local:']) assert.ok(!confOnly(conf, one).includes('SECRET'), one);
    assert.ok(confOnly(conf, 'sec:').includes('password = P') && confOnly(conf, 'sec:').includes('token = TEAM'));
    assert.equal(confOnly(conf, 'gone:'), undefined);
  });
});

describe('a look that did not get through', () => {
  it('stops nothing: only a missing, refused or lapsed grant does', () => {
    assert.deepEqual(['ok', 'unreachable', 'unchecked', 'invalid', 'missing', 'reauthorise'].map(usableState), [true, true, true, false, false, false]);
    assert.equal(driveUsable({ state: 'unreachable', remote: 'gdrive' }), true);
    assert.equal(driveUsable({ state: 'unreachable', remote: null }), false, 'no remote is no setup');
    assert.equal(driveUsable({ state: 'reauthorise', remote: 'gdrive' }), false);
    assert.equal(driveUsable({ state: 'client', remote: null }), false);
  });
});
