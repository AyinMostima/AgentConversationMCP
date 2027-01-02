// What git says of a folder: whether a file needs no backup because it is committed, and whether
// a checkout can go without losing anything. Branches are never removed, and no worktree is
// removed by force.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const native = (path) => path.replaceAll('/', '\\');

/** Runs git without asking anybody anything: {code, out, err}. */
export function git(cwd, args, { timeout = 120_000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((done) => {
    execFile('git', ['-c', 'core.quotepath=off', '-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false', ...args], { cwd: native(cwd), timeout, maxBuffer, windowsHide: true, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } }, (error, out, err) => {
      done({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, out: String(out), err: String(err).trim() });
    });
  });
}
const lines = (text) => text.split('\0').filter((line) => line !== '');

/**
 * The commit that holds `path` exactly as it is on the disk: {commit, repo, path}, or undefined
 * when any of it is changed, untracked or ignored, or in no repository.
 */
export async function committed(path) {
  const at = native(path);
  if (!existsSync(at)) return undefined;
  const from = statSync(at).isDirectory() ? at : dirname(at);
  const top = await git(from, ['rev-parse', '--show-toplevel', 'HEAD']);
  if (top.code !== 0) return undefined;
  const [repo, commit] = top.out.trim().split(/\r?\n/);
  const inside = relative(native(repo), at).replaceAll('\\', '/');
  if (inside.startsWith('..') || isAbsolute(inside)) return undefined;
  const spec = inside === '' ? '.' : inside;
  const [changed, tracked] = [await git(repo, ['status', '--porcelain', '-z', '--ignored', '--untracked-files=all', '--', `:(top,literal)${spec}`]), await git(repo, ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', spec])];
  if (changed.code !== 0 || changed.out !== '' || tracked.code !== 0 || tracked.out === '') return undefined;
  return { commit, repo: repo.replaceAll('/', '\\'), path: inside };
}

/**
 * A checkout: {kind: 'worktree' | 'clone', main?, head, branch?, changed, untracked, ignored: [paths],
 * safe, merged, why?, hangs: [other worktrees on it]}.
 * `safe`: every commit in it is also elsewhere (a branch of the main repository; for a clone, a
 * remote). `merged`: it is in the main line.
 */
export async function checkout(root) {
  const at = native(root);
  const own = join(at, '.git');
  const inside = await git(at, ['rev-parse', '--git-common-dir', '--git-dir', '--show-toplevel']);
  if (inside.code !== 0) return { kind: 'broken', safe: false, why: `git cannot read it: ${inside.err.slice(0, 160)}`, hangs: [], ignored: [], changed: 0, untracked: 0 };
  const [common, gitDir] = inside.out.trim().split(/\r?\n/).map((each) => resolve(at, each));
  const worktree = common.toLowerCase() !== gitDir.toLowerCase();
  const head = (await git(at, ['rev-parse', '--verify', '-q', 'HEAD'])).out.trim();
  const branch = (await git(at, ['symbolic-ref', '-q', '--short', 'HEAD'])).out.trim() || undefined;
  const state = await git(at, ['status', '--porcelain', '-z', '--ignored', '--untracked-files=all']);
  const listed = [];
  const parts = lines(state.out);
  for (let index = 0; index < parts.length; index += 1) { listed.push([parts[index].slice(0, 2), parts[index].slice(3)]); if (/[RC]/.test(parts[index].slice(0, 2))) index += 1; }
  const found = {
    kind: worktree ? 'worktree' : 'clone',
    head, branch,
    changed: listed.filter(([mark]) => mark !== '??' && mark !== '!!').length,
    untracked: listed.filter(([mark]) => mark === '??').length,
    loose: listed.filter(([mark]) => mark === '??' || mark === '!!').map(([, path]) => path.replace(/\/$/, '')),
    edited: listed.filter(([mark]) => mark !== '??' && mark !== '!!').map(([, path]) => path),
    hangs: [],
  };
  // Files git was told to take no notice of do not show as changed: what is in them is not known to be committed.
  const marked = await git(at, ['ls-files', '-v', '-z']);
  found.edited.push(...lines(marked.out).filter((line) => /^[a-zS] /.test(line)).map((line) => line.slice(2)));
  if (state.code !== 0) return { ...found, safe: false, merged: false, why: `git status failed: ${state.err.slice(0, 160)}` };
  if (worktree) {
    found.main = dirname(common);
    const held = head === '' ? '' : (await git(common, ['for-each-ref', '--count=1', '--contains', head, 'refs/heads', 'refs/remotes', 'refs/tags'])).out;
    found.safe = held.trim() !== '';
    if (!found.safe) found.why = `its commit ${head.slice(0, 10)} is on no branch: give it one first (git branch NAME ${head.slice(0, 10)})`;
    const line = await mainLine(common);
    found.merged = found.safe && line !== undefined && (await git(common, ['merge-base', '--is-ancestor', head, line])).code === 0;
    return found;
  }
  // A repository of its own: what is only in it is lost with it.
  const list = await git(at, ['worktree', 'list', '--porcelain']);
  found.hangs = list.out.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => resolve(line.slice(9))).filter((each) => each.toLowerCase() !== at.toLowerCase() && existsSync(each));
  // Every branch, tag and stash is asked about, whatever is checked out: also a branch without a first commit says nothing about the others.
  const refs = await git(at, ['for-each-ref', '--count=1']);
  const none = refs.code === 0 && refs.out.trim() === '' && head === '';
  const only = none ? { code: 0, out: '', err: '' } : await git(at, ['log', '--branches', '--tags', ...(head === '' ? [] : ['HEAD']), '--not', '--remotes', '--oneline', '-n', '3']);
  const kept = await git(at, ['stash', 'list']);
  const stash = kept.out.trim();
  const remotes = (await git(at, ['remote'])).out.trim();
  found.safe = refs.code === 0 && kept.code === 0 && remotes !== '' && only.code === 0 && only.out.trim() === '' && stash === '';
  if (!found.safe) found.why = refs.code !== 0 || kept.code !== 0 || only.code !== 0 ? `git could not say what is only here: ${(refs.err || kept.err || only.err).slice(0, 120)}` : remotes === '' ? 'the repository has no remote: its commits are only here' : stash !== '' ? 'it holds stashed changes' : `commits that are on no remote: ${only.out.trim().split(/\r?\n/)[0]?.slice(0, 80)}`;
  found.merged = found.safe;
  return found;
}

async function mainLine(common) {
  for (const name of ['refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master', 'refs/remotes/origin/main']) {
    if ((await git(common, ['rev-parse', '--verify', '-q', name])).code === 0) return name;
  }
  return undefined;
}

/** Takes a worktree away the way git does, never by force: {ok, error?}. Its branch stays. */
export async function removeWorktree(main, root) {
  const done = await git(main, ['worktree', 'remove', native(root)], { timeout: 10 * 60_000 });
  return done.code === 0 ? { ok: true } : { ok: false, error: done.err.slice(0, 300) };
}

/** Forgets the worktrees whose folders are gone; their branches stay. */
export const pruneWorktrees = (main) => git(main, ['worktree', 'prune']);

/** Whether a commit is in a repository on this computer. */
export const holdsCommit = async (repo, commit) => /^[0-9a-f]{7,40}$/i.test(commit) && existsSync(native(repo)) && (await git(repo, ['cat-file', '-e', `${commit}^{commit}`])).code === 0;

/** Where a worktree's .git file points, without running git: for the rounds. */
export function gitFileOf(root) {
  try {
    const file = join(native(root), '.git');
    return statSync(file).isFile() ? /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(file, 'utf8'))?.[1] : undefined;
  } catch {
    return undefined;
  }
}
