#!/usr/bin/env python3
"""AGORA's own small client for Backblaze B2, standard library only: for machines where rclone
may not run (Colab takes a runtime back when it does). It takes the few commands AGORA and its
jobs use, written as for rclone, with --config <an rclone file that holds a b2 remote>:

  copy   <folder> NAME:bucket/path      what is new or changed goes up
  copy   NAME:bucket/path <folder>      ... or comes down
  copyto <file> NAME:bucket/path/file   one file under that name (or down, to that file)
  lsf    NAME:bucket/path [-R]          the names there
  cat    NAME:bucket/path/file

Nothing is ever deleted or mounted. Exit 0 when all of it was done, 1 otherwise.
"""
import base64
import configparser
import fnmatch
import hashlib
import http.client
import json
import os
import random
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

API = os.environ.get('AGORA_B2_API', 'https://api.backblazeb2.com')
VALUED = {'--config', '--transfers', '--checkers', '--b2-chunk-size', '--b2-upload-cutoff', '--retries', '--low-level-retries', '--exclude'}
PART = '.agora-part'
TRIES = [7]


class Fatal(Exception):
    pass


class Again(Exception):
    def __init__(self, why, wait=0.0):
        super().__init__(why)
        self.wait = wait


class Expired(Exception):
    pass


def say(line):
    sys.stderr.write(line + '\n')
    sys.stderr.flush()


def size_of(text, default):
    found = re.fullmatch(r'(\d+(?:\.\d+)?)([kKmMgG]?)[iI]?[bB]?', str(text or ''))
    return int(float(found.group(1)) * {'': 1, 'k': 1 << 10, 'm': 1 << 20, 'g': 1 << 30}[found.group(2).lower()]) if found else default


def quote(name):
    return urllib.parse.quote(name, safe='/')


def sha1_of(path):
    made = hashlib.sha1()
    with open(path, 'rb') as file:
        for block in iter(lambda: file.read(1 << 20), b''):
            made.update(block)
    return made.hexdigest()


def sums_of(path, part):
    """The check value of a file and of each of its parts, from one reading."""
    whole, parts, one, left = hashlib.sha1(), [], hashlib.sha1(), part
    with open(path, 'rb') as file:
        for block in iter(lambda: file.read(min(1 << 20, left)), b''):
            whole.update(block)
            one.update(block)
            left -= len(block)
            if left == 0:
                parts.append(one.hexdigest())
                one, left = hashlib.sha1(), part
    return whole.hexdigest(), parts + ([one.hexdigest()] if left < part else [])


def ask(method, url, headers, data=None, timeout=300):
    try:
        return urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers, method=method), timeout=timeout)
    except urllib.error.HTTPError as answer:
        return answer


def judge(answer):
    """The body of an answer that is 200; otherwise what to do about it."""
    code = getattr(answer, 'status', None) or getattr(answer, 'code', 0)
    body = answer.read()
    answer.close()
    if code == 200:
        return body
    try:
        said = json.loads(body)
    except ValueError:
        said = {}
    text = ('%s %s %s' % (code, said.get('code', ''), said.get('message', ''))).strip()
    if code == 401 and said.get('code') in ('expired_auth_token', 'bad_auth_token'):
        raise Expired(text)
    if code in (408, 429) or code >= 500:
        raise Again(text, float(answer.headers.get('Retry-After') or 0))
    raise Fatal(text)


def attempt(what, once, tries=None):
    """once() until it ends well: a busy or unreachable server is asked again, a refusal is not."""
    last, tries = 'not tried', tries or TRIES[0]
    for turn in range(tries):
        wait = 0.0
        try:
            return once()
        except Again as again:
            last, wait = str(again), again.wait
        except Fatal as refused:
            raise Fatal('%s: %s' % (what, refused))
        except FileNotFoundError as gone:
            raise Fatal('%s: %s' % (what, gone))
        except (urllib.error.URLError, http.client.HTTPException, OSError) as down:
            last = str(down) or type(down).__name__
        if turn < tries - 1:
            time.sleep(wait or min(60, 2 ** turn) + random.random())
    raise Fatal('%s: %s (after %d tries)' % (what, last, tries))


class B2:
    def __init__(self, key_id, key, bucket):
        self.basic = 'Basic ' + base64.b64encode(('%s:%s' % (key_id, key)).encode()).decode()
        self.bucket = bucket
        self.lock = threading.Lock()
        self.own = threading.local()
        self.token = None
        self.sign_in(None)

    def sign_in(self, stale):
        with self.lock:
            if self.token is not None and self.token != stale:
                return  # another thread has done it
            said = json.loads(attempt('sign in to B2', lambda: self.signed()))
            storage = (said.get('apiInfo') or {}).get('storageApi') or said
            self.api_url, self.download_url = storage['apiUrl'], storage['downloadUrl']
            allowed = storage.get('allowed') or {}
            names = {one.get('name'): one.get('id') for one in allowed.get('buckets') or []}
            if storage.get('bucketName'):
                names[storage['bucketName']] = storage.get('bucketId')
            if allowed.get('bucketName'):
                names[allowed['bucketName']] = allowed.get('bucketId')
            self.account = said.get('accountId')
            self.token = said['authorizationToken']
            self.bucket_id = names.get(self.bucket)
        if self.bucket_id is None:
            found = self.api('b2_list_buckets', {'accountId': self.account, 'bucketName': self.bucket}).get('buckets') or []
            if not found:
                raise Fatal('this key does not open the bucket %s' % self.bucket)
            self.bucket_id = found[0]['bucketId']

    def signed(self):
        try:
            return judge(ask('GET', API + '/b2api/v4/b2_authorize_account', {'Authorization': self.basic}, timeout=60))
        except Expired as refused:
            raise Fatal('B2 refused the key: %s' % refused)

    def api(self, name, body):
        def once():
            token = self.token
            try:
                return json.loads(judge(ask('POST', '%s/b2api/v3/%s' % (self.api_url, name), {'Authorization': token, 'Content-Type': 'application/json'}, json.dumps(body).encode(), timeout=120)))
            except Expired as old:
                self.sign_in(token)
                raise Again(str(old), 0.1)
        return attempt(name, once)

    def names(self, prefix, delimiter=None):
        start = None
        while True:
            body = {'bucketId': self.bucket_id, 'prefix': prefix, 'maxFileCount': 1000}
            if start:
                body['startFileName'] = start
            if delimiter:
                body['delimiter'] = delimiter
            said = self.api('b2_list_file_names', body)
            for one in said.get('files') or []:
                yield one
            start = said.get('nextFileName')
            if not start:
                return

    def put(self, path, name, size, mtime):
        sha = sha1_of(path)

        def once():
            url = getattr(self.own, 'url', None) or self.api('b2_get_upload_url', {'bucketId': self.bucket_id})
            self.own.url = None
            head = {'Authorization': url['authorizationToken'], 'X-Bz-File-Name': quote(name), 'Content-Type': 'b2/x-auto', 'Content-Length': str(size), 'X-Bz-Content-Sha1': sha, 'X-Bz-Info-src_last_modified_millis': str(mtime)}
            with open(path, 'rb') as file:
                try:
                    judge(ask('POST', url['uploadUrl'], head, file if size else b''))
                except Expired as old:
                    raise Again(str(old), 0.1)
            self.own.url = url
        attempt('upload %s' % name, once)

    def put_large(self, path, name, size, mtime, part):
        was = os.stat(path)
        sha, parts = sums_of(path, part)
        made = self.api('b2_start_large_file', {'bucketId': self.bucket_id, 'fileName': name, 'contentType': 'b2/x-auto', 'fileInfo': {'src_last_modified_millis': str(mtime), 'large_file_sha1': sha}})['fileId']
        count = (size + part - 1) // part

        def one(index):
            def once():
                with open(path, 'rb') as file:
                    file.seek(index * part)
                    data = file.read(part)
                mine = hashlib.sha1(data).hexdigest()
                # B2 checks each part, and nobody the whole: written to meanwhile, it would lie there under the check value of what it was.
                if len(parts) != count or mine != parts[index]:
                    raise Fatal('upload %s: the file was changed while it went up' % name)
                url = self.api('b2_get_upload_part_url', {'fileId': made})
                try:
                    judge(ask('POST', url['uploadUrl'], {'Authorization': url['authorizationToken'], 'X-Bz-Part-Number': str(index + 1), 'Content-Length': str(len(data)), 'X-Bz-Content-Sha1': mine}, data, timeout=900))
                except Expired as old:
                    raise Again(str(old), 0.1)
            attempt('upload %s, part %d of %d' % (name, index + 1, count), once)
        try:
            with ThreadPoolExecutor(4) as pool:
                list(pool.map(one, range(count)))
            # What went up is whole and the same all through; it is not what lies here any more.
            now = os.stat(path)
            if (now.st_size, now.st_mtime_ns) != (was.st_size, was.st_mtime_ns):
                raise Fatal('upload %s: the file was changed while it went up' % name)
            self.api('b2_finish_large_file', {'fileId': made, 'partSha1Array': parts})
        except Exception:
            try:  # what was begun is not left to be paid for
                self.api('b2_cancel_large_file', {'fileId': made})
            except Exception:
                pass
            raise

    def get(self, name, to, size=None, sha=None, mtime=None, out=None):
        sha = (sha or '').replace('unverified:', '')

        def once():
            token = self.token
            answer = ask('GET', '%s/file/%s/%s' % (self.download_url, quote(self.bucket), quote(name)), {'Authorization': token})
            if (getattr(answer, 'status', None) or getattr(answer, 'code', 0)) != 200:
                try:
                    judge(answer)
                except Expired as old:
                    self.sign_in(token)
                    raise Again(str(old), 0.1)
            made, came = hashlib.sha1(), 0
            if out is None:
                os.makedirs(os.path.dirname(to) or '.', exist_ok=True)
            file = out if out is not None else open(to + PART, 'wb')
            try:
                for block in iter(lambda: answer.read(1 << 20), b''):
                    file.write(block)
                    made.update(block)
                    came += len(block)
            finally:
                answer.close()
                if out is None:
                    file.close()
            if out is not None:
                return
            if size is not None and came != size:
                raise Again('%d of %d bytes came' % (came, size))
            if re.fullmatch(r'[0-9a-f]{40}', sha) and made.hexdigest() != sha:
                raise Again('what came has another SHA-1')
            os.replace(to + PART, to)
            if mtime:
                os.utime(to, (mtime / 1000.0, mtime / 1000.0))
        attempt('download %s' % name, once)


def exact(b2, path):
    """The file of just that name, or nothing; a key for a folder may not ask for the folder's own name."""
    try:
        return [one for one in b2.names(path) if one['fileName'] == path][:1] if path else []
    except Fatal:
        return []


def is_remote(text):
    return re.match(r'^[A-Za-z0-9_][\w.+@ -]+:', text) is not None


def facts(one):
    """Of a listed file: size, the time its source was written (ms), its SHA-1 where B2 keeps one."""
    info = one.get('fileInfo') or {}
    sha = one.get('contentSha1') or ''
    stamp = info.get('src_last_modified_millis')
    return one.get('contentLength', one.get('size')), int(stamp) if str(stamp or '').isdigit() else one.get('uploadTimestamp'), info.get('large_file_sha1') if sha in ('', 'none') else sha


class Tool:
    def __init__(self, options, flags):
        self.options, self.flags, self.sessions, self.failed, self.done, self.same = options, flags, {}, 0, 0, 0
        self.lock = threading.Lock()

    def at(self, spec):
        """NAME:bucket/path, as (session, path in the bucket)."""
        name, rest = spec.split(':', 1)
        bucket, _, path = rest.strip('/').partition('/')
        if not bucket:
            raise Fatal('%s names no bucket (NAME:bucket/path)' % spec)
        if (name, bucket) not in self.sessions:
            file = self.options.get('--config') or os.environ.get('RCLONE_CONFIG')
            read = configparser.ConfigParser(interpolation=None)
            if not file or not read.read(file, encoding='utf-8') or name not in read:
                raise Fatal('no remote %s in %s' % (name, file or 'a --config file'))
            if read[name].get('type') != 'b2' or not read[name].get('account') or not read[name].get('key'):
                raise Fatal('the remote %s is not a b2 remote with account and key' % name)
            self.sessions[(name, bucket)] = B2(read[name]['account'], read[name]['key'], bucket)
        return self.sessions[(name, bucket)], path.strip('/')

    def each(self, work, items, threads):
        def one(item):
            try:
                work(item)
                with self.lock:
                    self.done += 1
            except Exception as failed:  # one file that fails does not stop the others
                with self.lock:
                    self.failed += 1
                say('ERROR : %s' % failed)
        with ThreadPoolExecutor(max(1, threads)) as pool:
            list(pool.map(one, items))

    def skipped(self, name):
        patterns = self.options.get('--exclude', [])
        return any(fnmatch.fnmatch(name, one) or fnmatch.fnmatch(name.rsplit('/', 1)[-1], one) for one in patterns)

    def up(self, files, b2, there):
        """files: (path, name in the bucket). What the bucket has, as made here, is left alone."""
        cutoff = size_of(self.options.get('--b2-upload-cutoff'), 200 * 1000 * 1000)
        part = size_of(self.options.get('--b2-chunk-size'), 64 << 20)
        small, large = [], []
        for path, name in files:
            try:
                seen = os.stat(path)
            except OSError as gone:
                self.failed += 1
                say('ERROR : %s' % gone)
                continue
            size, mtime = seen.st_size, int(seen.st_mtime * 1000)
            has = there.get(name)
            if has and has[0] == size and (has[1] == mtime or (has[2] and has[2] == sha1_of(path))):
                self.same += 1
                continue
            (large if size > cutoff else small).append((path, name, size, mtime))
        self.each(lambda one: b2.put(*one), small, int(self.options.get('--transfers') or 4))
        self.each(lambda one: b2.put_large(*one, part), large, 1)

    def copy(self, source, target):
        if is_remote(source) and is_remote(target):
            raise Fatal('from one remote to another is not done here')
        if is_remote(target):
            b2, path = self.at(target)
            if os.path.isfile(source):
                files = [(source, '/'.join(filter(None, [path, os.path.basename(source)])))]
            elif os.path.isdir(source):
                files = []
                for folder, _, names in os.walk(source):
                    for name in names:
                        own = os.path.relpath(os.path.join(folder, name), source).replace(os.sep, '/')
                        if not self.skipped(own) and not own.endswith(PART):
                            files.append((os.path.join(folder, name), '/'.join(filter(None, [path, own]))))
            else:
                raise Fatal('%s is not there' % source)
            there = {one['fileName']: facts(one) for one in b2.names(path + '/' if path else '')} if files else {}
            return self.up(files, b2, there)
        if not is_remote(source):
            raise Fatal('one of the two is a remote (NAME:bucket/path)')
        b2, path = self.at(source)
        prefix = path + '/' if path else ''
        found = [(one, one['fileName'][len(prefix):]) for one in b2.names(prefix) if one.get('action', 'upload') == 'upload']
        if not found:
            found = [(one, path.rsplit('/', 1)[-1]) for one in exact(b2, path)]
        self.down(b2, [(one, own, os.path.join(target, *own.split('/'))) for one, own in found if not self.skipped(own)])

    def down(self, b2, items):
        def one(item):
            listed, own, to = item
            if own.endswith('/') or any(part in ('', '.', '..') for part in own.split('/')):
                raise Fatal('%s: not a name a file here can have' % listed['fileName'])
            size, mtime, sha = facts(listed)
            if os.path.isfile(to) and os.path.getsize(to) == size and mtime and abs(os.path.getmtime(to) * 1000 - mtime) < 1000:
                with self.lock:
                    self.same += 1
                    self.done -= 1
                return
            b2.get(listed['fileName'], to, size, sha, mtime)
        self.each(one, items, int(self.options.get('--transfers') or 4))

    def copyto(self, source, target):
        if is_remote(target) and not is_remote(source):
            b2, path = self.at(target)
            if not path or not os.path.isfile(source):
                raise Fatal('copyto takes a file and the name it gets in the bucket')
            return self.up([(source, path)], b2, {})
        if is_remote(source) and not is_remote(target):
            b2, path = self.at(source)
            found = exact(b2, path)
            if not found:
                raise Fatal('%s is not in the bucket' % source)
            return self.down(b2, [(found[0], path.rsplit('/', 1)[-1], target)])
        raise Fatal('copyto: one of the two is a remote, the other a file here')

    def lsf(self, source):
        b2, path = self.at(source)
        prefix = path + '/' if path else ''
        deep = '-R' in self.flags or '--recursive' in self.flags
        seen = False
        for one in b2.names(prefix, None if deep else '/'):
            seen = True
            sys.stdout.write(one['fileName'][len(prefix):] + '\n')
        if not seen and exact(b2, path):
            sys.stdout.write(path.rsplit('/', 1)[-1] + '\n')

    def cat(self, source):
        b2, path = self.at(source)
        b2.get(path, None, out=sys.stdout.buffer)
        sys.stdout.buffer.flush()


def main(argv):
    options, flags, words = {'--exclude': []}, set(), []
    rest = iter(argv)
    for word in rest:
        name, joined, value = word.partition('=')
        if name in VALUED:
            value = value if joined else next(rest, '')
            if name == '--exclude':
                options[name].append(value)
            else:
                options[name] = value
        elif word.startswith('-') and len(word) > 1:
            flags.add(word)
        else:
            words.append(word)
    takes = {'copy': 2, 'copyto': 2, 'lsf': 1, 'cat': 1}
    if not words or words[0] not in takes or len(words) - 1 != takes[words[0]]:
        say('ERROR : %s' % ('there is no mount here (Colab takes back a runtime that runs rclone): copy what the job reads, b2_in copy "$B2_IN/sub" data/' if words[:1] == ['mount'] else 'this takes copy <from> <to>, copyto <file> <to>, lsf <remote> [-R], cat <remote>, each with --config <file>; one of <from>, <to> is NAME:bucket/path'))
        return 2
    if str(options.get('--low-level-retries', '')).isdigit():
        TRIES[0] = min(12, max(2, int(options['--low-level-retries'])))
    tool = Tool(options, flags)
    try:
        getattr(tool, words[0])(*words[1:])
    except Fatal as failed:
        say('ERROR : %s' % failed)
        return 1
    if words[0] in ('copy', 'copyto'):
        say('%s: %d copied, %d already there, %d failed' % (words[0], tool.done, tool.same, tool.failed))
    return 1 if tool.failed else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
