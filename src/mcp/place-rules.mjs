// The rules of the register of places, as pure functions: what a tool call would do to which
// folders (effectsOf), and what the rules say to that (judge). The hook asks before a tool runs,
// the gateway before it removes or uploads, the rounds about what they find; all three ask here.
//
// A finding is `sure` only when the command's text leaves no doubt. Only sure findings refuse
// a call: a wrong refusal stops work, and what slips through is seen by the rounds.
import { argument, baseName, commandsOf, dialectOf } from './place-shell.mjs';
import { classFault } from './place-classes.mjs';
import { confined, firstMissing, inDriveRoot, isDriveRoot, localKey, locationKey, nameOf, parentOf, shown, touches, within } from './place-paths.mjs';
import { ALWAYS, CACHE_NAMES, SEALED_NAME } from './place-policy.mjs';

// ------------------------------------------------------------------------- what a call does
// An effect: {kind: 'make' | 'write' | 'delete' | 'move' | 'broken' | 'launch' | 'schedule' | 'spawn',
//   key, via, tree?, dir?, copy?, edit?, some?, filter?, gentle?, unsure?, ...}

const READERS = new Set(['ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'rg', 'find', 'echo', 'printf', 'wc', 'stat', 'file', 'du', 'df', 'diff', 'cmp', 'sort', 'uniq', 'cut', 'awk', 'sed', 'pwd', 'which', 'type', 'test', '[', '[[', 'realpath', 'readlink', 'git', 'sha256sum', 'md5sum', 'tree', 'less', 'more', 'jq', 'basename', 'dirname', 'true', 'false', 'sleep', 'date', 'ps', 'tasklist', 'cygpath', 'export', 'set', 'unset', 'local', 'read', 'xxd', 'od', 'nl', 'tac', 'strings', 'hostname', 'whoami', 'env', 'printenv', 'explorer', 'cd']);
const LAUNCHED = new Map([['codex', 'codex'], ['agy', 'antigravity'], ['antigravity', 'antigravity'], ['grok', 'grok-build']]);
const REMOVERS = new Set(['rm', 'del', 'erase', 'ri', 'rd', 'rmdir', 'remove-item', 'unlink', 'shred']);

/** The words up to a lone --, behind which nothing is an option any more. */
const optionsOf = (command) => { const at = command.words.findIndex((word) => word.text === '--'); return at === -1 ? command.words : command.words.slice(0, at); };
const plainWords = (command, takesValue = /(?!)/) => {
  const options = optionsOf(command);
  return [...options.filter((word, at) => !word.text.startsWith('-') && !takesValue.test(options[at - 1]?.text ?? '')), ...command.words.slice(options.length + 1)];
};
const flagged = (command, test) => optionsOf(command).some((word) => test.test(word.text));

/** What one command of a command line does. */
function ofCommand(command, context, effects) {
  const { name, words, dialect } = command;
  const posix = dialect === 'bash';
  const power = dialect === 'powershell';
  const place = { cwd: command.cwd, home: context.home, temp: context.temp, posix };
  const push = (kind, word, more = {}) => {
    if (word === undefined) return undefined;
    // One of what a listing hands on: something in that folder, which one is not known.
    if (word.under !== undefined) {
      const at = word.under.unsure ? {} : localKey(word.under.text, place);
      if (at.key !== undefined) effects.push({ kind, key: `${at.key.replace(/\/[^/]*[*?][^/]*$/, '')}/*`, via: name, some: true, ...more });
      return at.key;
    }
    if (word.mangled) { effects.push({ kind: 'broken', text: word.text, via: name, makes: kind !== 'delete' }); return undefined; }
    if (word.unsure) {
      if (word.made !== 'temp' && kind === 'delete' && more.tree) effects.push({ kind, unsure: true, via: name, ...more });
      return undefined;
    }
    const at = posix || /^[a-z]{2,}:/i.test(word.text) === false ? localKey(word.text, place) : locationKey(word.text, place);
    if (at.bad === 'drive-relative') effects.push({ kind: 'broken', text: word.text, via: name, makes: kind !== 'delete', drive: word.text[0].toLowerCase() });
    else if (at.bad === 'unresolved' && command.lost) effects.push({ kind: 'broken', text: word.text, via: name, makes: kind !== 'delete', astray: true });
    else if (at.key !== undefined) effects.push({ kind, key: at.key, via: name, ...more });
    return at.key;
  };
  const into = (word, source, more) => {
    // Copied or moved into a folder that is there: what arrives is named like its source.
    if (word === undefined || word.unsure || word.mangled) return push('write', word, more);
    const at = localKey(word.text, place);
    const folder = at.key !== undefined && (/[\\/]$/.test(word.text) || isDriveRoot(at.key) || context.disk.isDir(at.key));
    if (!folder || source === undefined || source.unsure || source.under !== undefined) return push('write', word, more);
    const from = localKey(source.text, place).key;
    if (from === undefined || /[*?]$/.test(from)) return push('write', word, { ...more, inside: true });
    return push('write', { ...word, text: `${word.text}/${nameOf(from)}` }, { ...more, like: from });
  };
  for (const word of command.writes) push('write', word, { redirect: true });
  if (command.writes.some((word) => posix && /^nul$/i.test(word.text))) effects.push({ kind: 'broken', text: 'NUL', via: name, nul: true });
  if (power && flagged(command, /^-(wh?|wha|what|whati|whatif|wi)(:\$true)?$/i) && (/-/.test(name) || REMOVERS.has(name) || ['mi', 'mv', 'move', 'cp', 'cpi', 'copy', 'ni', 'md', 'mkdir', 'ren', 'rni', 'sc', 'ac', 'clc', 'tee'].includes(name))) return;
  // A path that lost its backslashes, wherever it stands.
  const broken = words.filter((word) => word.mangled);
  const reads = READERS.has(name) && !(name === 'sed' && flagged(command, /^-\w*i/)) && !(name === 'find' && flagged(command, /^-(delete|exec|ok)/));
  if (broken.length > 0 && name !== 'cd' && !effects.some((effect) => effect.kind === 'broken' && effect.via === name)) {
    effects.push({ kind: 'broken', text: broken[0].text, via: name, reads, makes: ['mkdir', 'touch', 'cp', 'mv', 'tee'].includes(name) });
  }
  const values = (names) => {
    const found = [];
    for (let at = 0; at < words.length; at += 1) {
      const given = /^(-{1,2}[\w-]+)(?:=(.*))?$/s.exec(words[at].text);
      if (given === null || !names.test(given[1])) continue;
      if (given[2] !== undefined) found.push({ ...words[at], text: given[2] });
      else if (words[at + 1] !== undefined) found.push(words[at + 1]);
    }
    return found;
  };
  const one = (names) => values(names)[0];
  // A file that goes into an archive and is taken away where it was.
  const gone = (word, base = command.cwd) => {
    if (word === undefined || word.unsure || word.mangled || word.under !== undefined) return;
    const at = localKey(word.text, { ...place, cwd: base });
    if (at.key !== undefined) effects.push({ kind: 'move', key: at.key, tree: true, via: name });
  };
  const targetsOfPower = (names = ['path', 'literalpath', 'pspath', 'lp']) => {
    // -Path a,b or the bare words; -Path takes every word up to the next parameter.
    const at = words.findIndex((word) => { const given = /^-(\w+)$/.exec(word.text); return given !== null && names.some((each) => each.startsWith(given[1].toLowerCase())) && given[1].length > 1; });
    if (at !== -1) {
      const rest = words.slice(at + 1);
      const stop = rest.findIndex((word) => /^-[a-z]\w*/i.test(word.text));
      return stop === -1 ? rest : rest.slice(0, stop);
    }
    return plainWords(command, /^-(itemtype|type|name|value|filter|include|exclude|encoding|erroraction|ea|errorvariable|ev|warningaction|wa|destination|newname|target|inputobject|totalcount|tail|depth|stream|width)$/i);
  };

  if (['mkdir', 'md'].includes(name)) {
    for (const word of power ? [...targetsOfPower()] : plainWords(command, /^(-m|--mode)$/)) push('make', word, { dir: true });
  } else if (name === 'new-item' || name === 'ni') {
    const type = argument(command, ['itemtype', 'type'])?.text.toLowerCase() ?? 'file';
    const leaf = argument(command, ['name']);
    for (const word of targetsOfPower()) push(type.startsWith('d') || ['junction', 'symboliclink'].includes(type) ? 'make' : 'write', leaf === undefined ? word : { ...word, text: `${word.text}/${leaf.text}`, unsure: word.unsure || leaf.unsure }, { dir: type !== 'file', ...(type.endsWith('link') || type === 'junction' ? { link: true } : {}) });
  } else if (name === 'touch') for (const word of plainWords(command, /^-[dtr]$/)) push('write', word);
  else if (name === 'tee' && !power) for (const word of plainWords(command)) push('write', word, { redirect: true });
  else if (power && ['out-file', 'set-content', 'sc', 'add-content', 'ac', 'clear-content', 'clc', 'tee-object', 'tee', 'export-csv', 'epcsv', 'export-clixml'].includes(name)) {
    push('write', argument(command, ['filepath', 'path', 'literalpath'], true), { redirect: true });
  } else if (REMOVERS.has(name)) {
    if (!power && flagged(command, /^(--dry-run|--help)$/i)) return;
    const tree = power ? flagged(command, /^-r(e|ec|ecu|ecur|ecurs|ecurse)?(:\$true)?$/i) : dialect === 'cmd' ? flagged(command, /^\/s$/i) : flagged(command, /^(-\w*[rR]\w*|--recursive)$/);
    const targets = power ? targetsOfPower() : dialect === 'cmd' ? words.filter((word) => !/^\/\w+(:.*)?$/.test(word.text)) : plainWords(command);
    if (targets.length === 0 && command.from?.feeds !== undefined && power) push('delete', command.from.feeds, { tree, filter: filterOf(command.from) });
    for (const word of targets) push('delete', word, { tree: tree && !(name === 'rmdir' && posix), ...(word.under === undefined ? {} : { filter: filterOf(command.from) }) });
  } else if (name === 'find') {
    const from = words.findIndex((word) => /^[-(!]/.test(word.text));
    const starts = (from === -1 ? words : words.slice(0, from));
    const exec = words.findIndex((word) => /^-(exec|execdir|ok)$/.test(word.text));
    const program = exec === -1 ? '' : baseName(words[exec + 1]?.text ?? '');
    const text = ['sh', 'bash', 'dash', 'zsh'].includes(program) ? words.slice(exec).map((word) => word.text).join(' ') : '';
    const deletes = words.some((word) => word.text === '-delete');
    const removes = deletes || REMOVERS.has(program) || /(^|[\s;&|/])(rm|unlink|shred|rmdir)\s/.test(text);
    const moves = program === 'mv' || /(^|[\s;&|/])mv\s/.test(text);
    // -delete goes down the whole tree by itself.
    const tree = (deletes && one(/^-maxdepth$/)?.text !== '1') || (exec !== -1 && words.slice(exec).some((each) => /^-\w*[rR]|\s-\w*[rR]/.test(each.text))) ? true : undefined;
    const filter = one(/^-i?(name|path|wholename|regex)$/)?.text ?? (words.some((word) => /^-(empty|[acm]time|[acm]min|a?newer\w*|size|user|perm|inum|links)$/.test(word.text)) ? 'some' : undefined);
    if (removes || moves) for (const word of starts.length === 0 ? [{ text: '.' }] : starts) push(removes ? 'delete' : 'move', { text: '', unsure: true, under: word }, { tree, filter, bulk: true });
  } else if (['mv', 'move', 'move-item', 'mi'].includes(name)) {
    const given = power ? powerPair(command) : pair(command);
    for (const word of given.from) push('move', word, { tree: true });
    for (const word of given.from.length === 0 ? [undefined] : given.from) into(given.to, word, { copy: true });
  } else if (['rename-item', 'ren', 'rni', 'rename'].includes(name) && !posix) {
    const target = power ? argument(command, ['path', 'literalpath'], true) : plainWords(command)[0];
    const renamed = power ? argument(command, ['newname']) ?? plainWords(command)[1] : plainWords(command)[1];
    const at = push('move', target, { tree: true });
    if (at !== undefined && renamed !== undefined && !renamed.unsure) effects.push({ kind: 'write', key: `${parentOf(at)}/${nameOf(localKey(renamed.text, { cwd: parentOf(at) }).key ?? renamed.text.toLowerCase())}`, via: name, copy: true, like: at });
  } else if (['cp', 'copy', 'copy-item', 'cpi', 'xcopy', 'install', 'rsync', 'ln', 'scp'].includes(name)) {
    const given = power ? powerPair(command) : pair(command);
    if (given.to === undefined || (name === 'rsync' && flagged(command, /^(-[a-zA-Z]*n[a-zA-Z]*|--dry-run|--list-only)$/))) return;
    if (name === 'rsync' && flagged(command, /^--remove-(source|sent)-files$/)) for (const word of given.from) if (!/^[\w.-]+@|^[\w.-]{2,}:/.test(word.text)) push('move', word, { tree: true });
    if (/^[\w.-]+@|^[\w.-]{2,}:/.test(given.to.text)) return;
    for (const word of given.from.length === 0 ? [undefined] : given.from) into(given.to, word, { copy: true });
    if (name === 'rsync' && flagged(command, /^--delete/)) push('delete', given.to, { tree: true, some: true });
  } else if (name === 'robocopy') {
    const [from, to] = words.filter((word) => !/^\/\w/.test(word.text) || /^\/[a-z]\//i.test(word.text));
    if (flagged(command, /^\/l$/i)) return;
    push('write', to, { copy: true, dir: true, like: from === undefined || from.unsure ? undefined : localKey(from.text, place).key });
    if (flagged(command, /^\/{1,2}(mir|purge)$/i)) push('delete', to, { tree: true });
    if (flagged(command, /^\/{1,2}mov[e]?$/i)) push('move', from, { tree: true });
  } else if (name === 'mklink') push('make', words.filter((word) => !/^\/\w$/.test(word.text))[0], { dir: true, link: true });
  else if (name === 'git') ofGit(command, context, effects, push, place);
  else if (name === 'tar') {
    const into_ = one(/^(-C|--directory)$/);
    // What is unpacked goes there; what is packed comes from there, and only the archive is written.
    const packs = flagged(command, /^-?[a-zA-Z]*[cru][a-zA-Z]*f?$|^--(create|append|update)$/) || /^(?=.*[cru])[cruvzjJafpk]{1,8}$/.test(words[0]?.text ?? '');
    const looks = flagged(command, /^-[a-zA-Z]*t[a-zA-Z]*$|^--(list|compare|diff)$/);
    if (!packs && !looks) push('make', into_, { dir: true });
    const file = one(/^(-\w*f|--file)$/) ?? (/^[a-z]*f$/.test(words[0]?.text ?? '') ? words[1] : undefined);
    if (flagged(command, /^-?\w*c\w*f$|^-c$|^--create$/)) push('write', file);
    if (flagged(command, /^--remove-files$/)) {
      const base = into_ === undefined ? command.cwd : into_.unsure ? undefined : localKey(into_.text, place).key;
      for (const word of plainWords(command, /^(-\w*f|--file|-C|--directory|--exclude|-X|-T|--files-from)$/)) if (word !== file && !(word === words[0] && /^[a-z]+f?$/.test(word.text) && !flagged(command, /^-c/))) gone(word, base);
    }
  } else if (name === 'unzip') push('make', one(/^-d$/), { dir: true });
  else if (name === '7z' || name === '7za') {
    const to = words.find((word) => /^-o./.test(word.text));
    if (to !== undefined) push('make', { ...to, text: to.text.slice(2) }, { dir: true });
    if (words[0]?.text === 'a') push('write', plainWords(command)[1]);
    if (flagged(command, /^-sdel$/i)) for (const word of plainWords(command).slice(2)) gone(word);
  } else if (name === 'zip') {
    const given = plainWords(command, /^(-x|-i|-b|-t|-tt)$/);
    push('write', given[0]);
    if (flagged(command, /^(-[a-zA-Z]*m[a-zA-Z]*|--move)$/)) for (const word of given.slice(1)) gone(word);
  } else if (['gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'lzma', 'zstd'].includes(name)) {
    // The file is replaced by its packed or unpacked form, unless it is told to keep it.
    if (name === 'zstd' ? flagged(command, /^--rm$/) : !flagged(command, /^(-[a-zA-Z0-9]*[cklt][a-zA-Z0-9]*|--(stdout|to-stdout|keep|list|test|help|version))$/)) for (const word of plainWords(command)) gone(word);
  } else if (name === 'expand-archive' || name === 'compress-archive') push(name.startsWith('e') ? 'make' : 'write', argument(command, ['destinationpath']), { dir: name.startsWith('e') });
  else if (name === 'curl') push('write', one(/^(-o|--output)$/));
  else if (name === 'wget' && posix) { push('write', one(/^(-O|--output-document)$/)); push('make', one(/^(-P|--directory-prefix)$/), { dir: true }); }
  else if (['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'wget'].includes(name)) push('write', argument(command, ['outfile']));
  else if (name === 'dd') { const to = words.find((word) => word.text.startsWith('of=')); if (to !== undefined) push('write', { ...to, text: to.text.slice(3) }); }
  else if (name === 'sed' && flagged(command, /^-\w*i|^--in-place/)) { for (const word of plainWords(command, /^(-e|-f)$/).slice(flagged(command, /^-e$/) ? 0 : 1)) push('write', word, { edit: true, existing: true }); }
  else if (/^(python\d?(\.\d+)?|py|pytest|uv|conda|mamba|node|deno|bun)$/.test(name)) ofRuntime(command, context, effects, push, one, place);
  else if (name === 'rclone') ofRclone(command, effects, place);
  else if (name === 'schtasks') { if (flagged(command, /^\/{1,2}create$/i)) effects.push({ kind: 'schedule', name: words[words.findIndex((word) => /^\/{1,2}tn$/i.test(word.text)) + 1]?.text, via: name }); }
  else if (name === 'register-scheduledtask' || name === 'register-scheduledjob') effects.push({ kind: 'schedule', name: argument(command, ['taskname', 'name'], true)?.text, via: name });
  else if (/::/.test(name)) ofDotNet(command, push);
  else if (LAUNCHED.has(name) || (name === 'npx' && /codex|grok/.test(words[0]?.text ?? ''))) ofLaunch(command, context, effects, one, place);
  else if (name !== '' && !reads) {
    // Another program told where to put what it makes. Not certain that it makes the folder.
    for (const word of values(/^--?(out(put)?([-_]?(dir|path|root|folder))?|[\w-]*(tmp|temp|scratch|work|cache|log)[-_]?(dir|path|root)|dest(ination)?|prefix|root|basetemp)$/i)) push('make', word, { dir: true, guess: true });
  }
}

function pair(command) {
  const to = command.words.findIndex((word) => /^(-t|--target-directory)(=|$)/.test(word.text));
  const words = command.dialect === 'cmd' ? command.words.filter((word) => !/^\/[-\w]+(:.*)?$/.test(word.text)) : plainWords(command, /^(-t|--target-directory|-S|--suffix|-m|--mode|-o|-g|-e|--exclude|--include|--rsh|--filter)$/);
  if (to !== -1) return { from: words, to: command.words[to].text.includes('=') ? { ...command.words[to], text: command.words[to].text.replace(/^[^=]*=/, '') } : command.words[to + 1] };
  return { from: words.slice(0, -1), to: words.length > 1 ? words.at(-1) : undefined };
}
function powerPair(command) {
  const named = argument(command, ['destination']);
  const plain = plainWords(command, /^-(destination|filter|include|exclude|erroraction|ea|path|literalpath|lp|dest)$/i);
  const path = argument(command, ['path', 'literalpath', 'lp']);
  const from = path !== undefined ? [path, ...plain.slice(0, named === undefined ? -1 : undefined)] : named === undefined ? plain.slice(0, -1) : plain;
  const to = named ?? (path !== undefined ? plain[0] : plain.length > 1 ? plain.at(-1) : undefined);
  return { from: (path !== undefined && named === undefined ? [path] : from).concat(from.length === 0 && command.from?.feeds !== undefined ? [command.from.feeds] : []), to };
}
function filterOf(from) {
  let command = from;
  while (command !== undefined && !['get-childitem', 'gci', 'ls', 'dir', 'find'].includes(command.name)) command = command.from;
  return command === undefined ? undefined : (argument(command, ['filter', 'include', 'name'])?.text ?? undefined);
}

function ofGit(command, context, effects, push, place) {
  const { words } = command;
  let at = 0;
  let cwd = command.cwd;
  while (at < words.length && words[at].text.startsWith('-')) {
    if (words[at].text === '-C' && words[at + 1] !== undefined) { cwd = words[at + 1].unsure || words[at + 1].mangled ? undefined : localKey(words[at + 1].text, { ...place, cwd }).key; at += 2; } else at += /^(-c|--git-dir|--work-tree)$/.test(words[at].text) ? 2 : 1;
  }
  const sub = words[at]?.text;
  const rest = { ...command, words: words.slice(at + 1), cwd };
  const there = (kind, word, more) => {
    if (word === undefined || word.unsure || word.mangled) return push(kind, word, more);
    const found = localKey(word.text, { ...place, cwd });
    if (found.key !== undefined) effects.push({ kind, key: found.key, via: `git ${sub}`, ...more });
    return found.key;
  };
  if (sub === 'clone') {
    const given = plainWords(rest, /^(-b|--branch|-o|--origin|--depth|-c|--config|--reference|--filter|-j|--jobs|--separate-git-dir)$/);
    const named = given[1] ?? (given[0] === undefined || given[0].unsure ? undefined : { text: given[0].text.replace(/[\\/]+$/, '').split(/[\\/:]/).pop().replace(/\.git$/, '') });
    there('make', named, { dir: true, clone: true });
  } else if (sub === 'init') there('make', plainWords(rest, /^(-b|--initial-branch|--template)$/)[0], { dir: true });
  else if (sub === 'worktree') {
    const what = rest.words[0]?.text;
    const inner = { ...rest, words: rest.words.slice(1) };
    if (what === 'add') there('make', plainWords(inner, /^(-b|-B|--reason|--orphan)$/)[0], { dir: true, worktree: true });
    else if (what === 'remove') there('delete', plainWords(inner)[0], { tree: true, worktree: true, gentle: !flagged(inner, /^(-f|--force|-ff)$/) });
    else if (what === 'move') there('move', plainWords(inner)[0], { tree: true, worktree: true });
  } else if (sub === 'clean') {
    if (!flagged(rest, /^(-\w*f\w*|--force)$/) || flagged(rest, /^(-\w*n\w*|--dry-run)$/)) return;
    const named = plainWords(rest, /^(-e|--exclude)$/);
    for (const word of named.length === 0 ? [{ text: '.' }] : named) {
      const at = word.unsure || word.mangled || word.text.startsWith(':') ? {} : localKey(word.text, { ...place, cwd });
      if (at.key === undefined) effects.push({ kind: 'delete', unsure: true, tree: true, via: 'git clean' });
      else effects.push({ kind: 'delete', key: named.length === 0 || context.disk.isDir(at.key) ? `${at.key}/*` : at.key, tree: true, some: true, via: 'git clean', untracked: true });
    }
  } else if (sub === 'rm' || sub === 'mv') {
    // git keeps what was committed and refuses what was not, unless it is forced.
    if (flagged(rest, /^(--cached|-\w*n\w*|--dry-run|--help|-h)$/)) return;
    const given = plainWords(rest, /^--pathspec-from-file$/);
    const gentle = !flagged(rest, /^(-\w*f\w*|--force)$/);
    for (const word of sub === 'rm' ? given : given.slice(0, -1)) if (!word.text.startsWith(':')) there(sub === 'rm' ? 'delete' : 'move', word, { tree: sub === 'mv' || flagged(rest, /^-\w*r\w*$/), gentle, git: true });
    if (sub === 'mv' && given.length > 1) there('write', given.at(-1), { copy: true });
  }
}

function ofRuntime(command, context, effects, push, one, place) {
  const { name, words, stdin } = command;
  push('make', one(/^--basetemp$/), { dir: true });
  const module = words.findIndex((word) => word.text === '-m');
  if (module !== -1 && words[module + 1]?.text === 'venv') push('make', plainWords({ words: words.slice(module + 2) })[0], { dir: true });
  if (name === 'uv' && words[0]?.text === 'venv') push('make', plainWords({ words: words.slice(1) }, /^(-p|--python)$/)[0], { dir: true });
  if ((name === 'conda' || name === 'mamba') && words.some((word) => word.text === 'create')) push('make', one(/^(-p|--prefix)$/), { dir: true });
  for (const word of (/^(python|py)/.test(name) && words.some((each) => /^[^-].*\.py$/.test(each.text)) ? [one(/^--?(out(put)?([-_]?(dir|path|root|folder))?|[\w-]*(tmp|temp|scratch|work)[-_]?(dir|path|root))$/i)] : [])) push('make', word, { dir: true, guess: true });
  const inline = words.findIndex((word) => (/^(node|deno|bun)$/.test(name) ? /^(-e|--eval|-p|--print)$/ : /^-c$/).test(word.text));
  const code = inline !== -1 ? words[inline + 1]?.text : stdin;
  if (code !== undefined && name !== 'pytest') ofCode(code, /^(node|deno|bun)$/.test(name) ? 'js' : 'py', name, effects, { ...place, posix: false });
}

/**
 * Which characters of a program are not run where they stand: in quotes, in a comment. A program
 * written out by another one, for a machine in the cloud perhaps, does nothing here.
 */
function asText(text, js) {
  const mark = new Uint8Array(text.length);
  const braces = [];
  let before = '';
  const from = (pattern, at) => { pattern.lastIndex = at; return pattern.exec(text)?.[0].length; };
  const template = (at) => from(/(?:[^`\\$]|\\[\s\S]|\$(?!\{))*(?:`|\$\{|$)/y, at);
  for (let at = 0; at < text.length;) {
    const letter = text[at];
    let length;
    let plain = false;
    if (js ? text.startsWith('//', at) : letter === '#') length = from(/[^\n]*/y, at);
    else if (js && text.startsWith('/*', at)) length = from(/\/\*[\s\S]*?(?:\*\/|$)/y, at);
    else if (js && letter === '/' && (before === '' || /[(,=:[!&|?{};+\-*%~^<>]/.test(before) || /\b(?:return|typeof|case)\s*$/.test(text.slice(Math.max(0, at - 12), at)))) length = from(/\/(?:[^\\/\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/\w*/y, at);
    else if (js && letter === '`') { length = 1 + template(at + 1); if (text.startsWith('${', at + length - 2)) braces.push(0); }
    else if (js && letter === '}' && braces.at(-1) === 0) { length = 1 + template(at + 1); if (!text.startsWith('${', at + length - 2)) braces.pop(); }
    else if (letter === '"' || letter === "'") {
      length = (js ? undefined : from(/'''[\s\S]*?(?:'''|$)|"""[\s\S]*?(?:"""|$)/y, at)) ?? from(/'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*"/y, at);
      // exec('...') runs what it is given.
      plain = /\b(?:exec|eval|compile|Function)\(\s*[rRbBuUfF]{0,2}$/.test(text.slice(Math.max(0, at - 24), at));
    } else if (braces.length > 0 && (letter === '{' || letter === '}')) braces[braces.length - 1] += letter === '{' ? 1 : -1;
    if (length === undefined || length === 0) { if (/\S/.test(letter)) before = letter; at += 1; continue; }
    if (!plain) mark.fill(1, at, at + length);
    if (!/^[#/]/.test(letter) || !js && letter !== '#') before = letter;
    at += length;
  }
  return mark;
}

/** Folders a short program names outright: shutil.rmtree(r'D:\x'), os.makedirs(P), fs.rmSync('x'). */
function ofCode(code, language, via, effects, place) {
  const text = String(code).slice(0, 200_000);
  const quoted = asText(text, language === 'js');
  const values = new Map();
  const QUOTED = String.raw`[rRbBuUfF]{0,2}(?:'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|` + '`(?:[^`\\\\]|\\\\.)*`)';
  const literal = (source) => {
    const found = new RegExp(`^(${QUOTED})$`).exec(source.trim());
    if (found === null) return undefined;
    const [, prefix, body] = /^([rRbBuUfF]{0,2})(?:'''|"""|['"`])([\s\S]*?)(?:'''|"""|['"`])$/.exec(found[1]);
    if (/f/i.test(prefix) && /\{/.test(body)) return undefined;
    if (found[1].includes('${')) return undefined;
    return /r/i.test(prefix) ? body : body.replace(/\\(.)/gs, (_, letter) => ({ n: '\n', t: '\t', r: '\r' }[letter] ?? letter));
  };
  const read = (source) => {
    let expression = source.trim().replace(/^(?:pathlib\.)?(?:Path|str|os\.fspath|os\.path\.abspath)\(([\s\S]*)\)$/, '$1').trim();
    const join = /^(?:os\.path|path|posixpath)\.(?:join|resolve)\(([\s\S]*)\)$/.exec(expression);
    const pieces = join === null ? expression.split(/\s\/\s/) : join[1].split(',');
    const parts = pieces.map((piece) => literal(piece) ?? values.get(piece.trim().replace(/^(?:pathlib\.)?Path\((.*)\)$/, '$1')) ?? literal(piece.trim().replace(/^(?:pathlib\.)?Path\((.*)\)$/, '$1')));
    return parts.some((part) => part === undefined) ? undefined : parts.join('/');
  };
  for (const { 1: name, 2: source, index } of text.matchAll(/^[ \t]*(?:const |let |var )?([A-Za-z_]\w*)\s*=\s*([^\n=][^\n]*?);?[ \t]*(?:#.*)?$/gm)) {
    if (quoted[index + 1] && quoted[index]) continue;
    const value = read(source);
    if (value !== undefined && /[\\/]|^[A-Za-z]:/.test(value)) values.set(name, value);
  }
  const see = (kind, source, more = {}) => {
    const value = read(source);
    if (value === undefined) { if (kind === 'delete' && more.tree) effects.push({ kind, unsure: true, via, code: true, ...more }); return; }
    const at = localKey(value, place);
    if (at.key !== undefined) effects.push({ kind, key: at.key, via, code: true, ...more });
  };
  const ARGUMENT = String.raw`((?:${QUOTED}|[^(),'"]|\((?:${QUOTED}|[^()'"])*\))+)`;
  const each = (head, act) => { for (const found of text.matchAll(new RegExp(`${head}\\(\\s*${ARGUMENT}(?:,\\s*${ARGUMENT})?`, 'g'))) if (!quoted[found.index]) act(found[1], found[2] ?? ''); };
  if (language === 'py') {
    each(String.raw`\brmtree`, (first) => see('delete', first, { tree: true }));
    each(String.raw`\bos\.(?:remove|unlink|rmdir|removedirs)`, (first) => see('delete', first));
    each(String.raw`\bos\.(?:mkdir|makedirs)`, (first) => see('make', first, { dir: true }));
    each(String.raw`\bshutil\.(?:copy2?|copyfile|copytree)`, (first, second) => see('write', second, { copy: true }));
    each(String.raw`\b(?:shutil\.move|os\.rename|os\.replace)`, (first, second) => { see('move', first, { tree: true }); see('write', second, { copy: true }); });
    each(String.raw`(?<![\w.])open`, (first, second) => { if (/^\s*(?:mode\s*=\s*)?['"][wax]/.test(second)) see('write', first, { edit: true }); });
    for (const found of text.matchAll(new RegExp(`(?:\\bPath\\(${ARGUMENT}\\)|\\b([A-Za-z_]\\w*))\\.(mkdir|write_text|write_bytes|unlink|rmdir)\\(`, 'g'))) {
      const source = found[1] ?? found[2];
      if (quoted[found.index]) continue;
      if (found[1] === undefined && !values.has(source)) continue;
      see(found[3] === 'mkdir' ? 'make' : /^write/.test(found[3]) ? 'write' : 'delete', source, found[3] === 'mkdir' ? { dir: true } : /^write/.test(found[3]) ? { edit: true } : {});
    }
  } else {
    each(String.raw`\b(?:rmSync|rmdirSync|rm|rmdir)`, (first, second) => see('delete', first, { tree: /recursive\s*:\s*true/.test(second) }));
    each(String.raw`\b(?:unlinkSync|unlink)`, (first) => see('delete', first));
    each(String.raw`\b(?:mkdirSync|mkdir)`, (first) => see('make', first, { dir: true }));
    each(String.raw`\b(?:writeFileSync|writeFile|appendFileSync)`, (first) => see('write', first, { edit: true }));
    each(String.raw`\b(?:renameSync|rename)`, (first, second) => { see('move', first, { tree: true }); see('write', second, { copy: true }); });
    each(String.raw`\b(?:cpSync|copyFileSync)`, (first, second) => see('write', second, { copy: true }));
  }
}

function ofDotNet(command, push) {
  const [type, act] = command.name.split('::');
  const [first, second] = command.words;
  if (!/(^|\.)(file|directory|fileinfo|directoryinfo)$/.test(type)) return;
  if (act === 'createdirectory') push('make', first, { dir: true });
  else if (/^(writeall|appendall|create|openwrite)/.test(act)) push('write', first, { edit: true });
  else if (act === 'delete') push('delete', first, { tree: /directory/.test(type) && second !== undefined });
  else if (act === 'move') { push('move', first, { tree: true }); push('write', second, { copy: true }); } else if (act === 'copy') push('write', second, { copy: true });
}

const remoteOf = (text) => {
  const found = /^([\w.-]{2,}):(.*)$/s.exec(text);
  if (found === null) return undefined;
  const store = /b2|backblaze/i.test(found[1]) ? 'b2' : /drive|^gd/i.test(found[1]) ? 'drive' : undefined;
  // The whole of a store: everything in it.
  if (store !== undefined && /^[\\/]*$/.test(found[2])) return { store, key: `${store}:*`, root: true };
  return store === undefined ? { store: 'other', key: `${found[1].toLowerCase()}:${found[2].replace(/^\/+/, '')}` } : locationKey(`${store}:${found[2]}`);
};
// The options of rclone that are followed by a value; of a store's own ones, those that are not.
const RCLONE_VALUE = /^(-[fo]|--(config|transfers|checkers|(in|ex)clude(-from|-if-present)?|filter(-from)?|files-from(-raw)?|bwlimit(-file)?|retries(-sleep)?|low-level-retries|log-(file|level|format)|syslog-facility|stats(-(log-level|unit|file-name-length))?|(max|min)-(age|depth|size|duration|delete|delete-size|transfer|backlog|stats-groups)|cutoff-mode|tpslimit(-burst)?|buffer-size|order-by|multi-thread-(streams|cutoff|chunk-size|write-buffer-size)|(con|expect-continue-)?timeout|backup-dir|suffix|(compare|copy)-dest|header(-(up|down)load)?|user-agent|bind|(cache|temp)-dir|partial-suffix|password-command|dump|modify-window|hash|ca-cert|client-(cert|key)|disable|fs-cache-expire-(duration|interval)|kv-lock-time|metadata-(set|mapper|include|exclude|filter)|delete-(age|depth)|rc-[\w-]+|name-transform|order|color))$/;
const RCLONE_SWITCH = /^--(b2-(hard-delete|versions|disable-checksum|download-auth-duration-off)|drive-(skip-(gdocs|shortcuts|dangling-shortcuts|checksum-gphotos)|(trashed|starred)-only|shared-with-me|server-side-across-configs|acknowledge-abuse|keep-revision-forever|use-trash|(use-)?(created|shared)-date|allow-import-name-change|auth-owner-only|size-as-quota|stop-on-(up|down)load-limit|disable-http2|copy-shortcut-content|show-all-gdocs|env-auth|fast-list-bug-fix|alternate-export|no-[\w-]+|metadata-enforce-expansive-access))$/;
function ofRclone(command, effects, place) {
  if (flagged(command, /^(--dry-run(=true)?|-[a-zA-Z]*n[a-zA-Z]*|--help|-h)$/)) return;
  const takes = { test: (text) => RCLONE_VALUE.test(text) || (/^--(b2|drive|s3|sftp|local|crypt|chunker|union|combine|webdav|ftp|http)-[\w-]+$/.test(text) && !RCLONE_SWITCH.test(text)) };
  const [sub, first, second] = plainWords(command, takes);
  const act = sub?.text;
  const via = `rclone ${act}`;
  const see = (kind, word, more = {}) => {
    if (word === undefined || word.mangled) return;
    if (word.unsure) { if (kind === 'delete' && more.tree) effects.push({ kind, unsure: true, via, ...more }); return; }
    const remote = remoteOf(word.text);
    // Moved out of a store is removed there.
    if (remote?.key !== undefined) effects.push({ kind: kind === 'move' ? 'delete' : kind === 'make' || kind === 'write' ? 'upload' : kind, key: remote.key, store: remote.store, via, ...more });
    if (remote !== undefined) return;
    const local = localKey(word.text, place);
    if (local.key !== undefined) effects.push({ kind, key: local.key, via, ...more });
  };
  if (['purge', 'delete', 'rmdirs', 'deletefile', 'cleanup', 'rmdir', 'dedupe'].includes(act)) {
    const at = act === 'dedupe' && /^(interactive|skip|first|newest|oldest|largest|smallest|rename|list)$/.test(first?.text ?? '') ? second : first;
    see('delete', at, { tree: act !== 'deletefile' && act !== 'rmdir', ...(act === 'dedupe' ? { some: true } : {}) });
  }
  if (act === 'sync' || act === 'bisync') see('delete', second, { tree: true, some: true });
  if (act === 'bisync') see('delete', first, { tree: true, some: true });
  if (act === 'move' || act === 'moveto') see('move', first, { tree: act === 'move' });
  if (['copy', 'sync', 'move'].includes(act)) see('make', second, { dir: true });
  if (['copyto', 'moveto', 'copyurl'].includes(act)) see('write', second, { copy: true });
  if (act === 'rcat') see('write', first);
  if (act === 'mkdir') see('make', first, { dir: true });
}

function ofLaunch(command, context, effects, one, place) {
  const npx = command.name === 'npx';
  const words = npx ? command.words.slice(1) : command.words;
  const app = npx ? (/codex/.test(command.words[0].text) ? 'codex' : 'grok-build') : LAUNCHED.get(command.name);
  const has = (test) => words.some((word) => test.test(word.text));
  if (has(/^(--help|-h|--version|-V|help)$/)) return;
  const first = words.find((word, at) => !word.text.startsWith('-') && !/^(-c|-C|--cd|--config|-m|--model|-p|--profile|-s|--sandbox|--cwd|--output-format)$/.test(words[at - 1]?.text ?? ''))?.text;
  const works = app === 'codex' ? ['exec', 'e', 'resume'].includes(first) || (first !== undefined && /\s/.test(first))
    : has(/^(-p|--print|--prompt|--single|--prompt-file|--prompt-interactive|-i)(=|$)/) || (first !== undefined && /\s/.test(first));
  if (!works) return;
  const given = one(/^(-C|--cd|--cwd|--workspace|--add-dir)$/);
  const at = given === undefined ? { key: command.cwd } : given.unsure || given.mangled ? {} : localKey(given.text, place);
  effects.push({ kind: 'launch', app, key: at.key, place: command.env.AGORA_PLACE, via: command.name, unsure: at.key === undefined });
}

const FILE_TOOLS = {
  write: 'write', edit: 'write', multiedit: 'write', notebookedit: 'write', search_replace: 'write', write_file: 'write', edit_file: 'write', create_file: 'write', write_to_file: 'write', replace_file_content: 'write', multi_replace_file_content: 'write',
  delete: 'delete', delete_file: 'delete',
};
// They change a file that is there and make none.
const EDITS_ONLY = ['edit', 'multiedit', 'notebookedit', 'search_replace', 'edit_file', 'edit_block', 'replace_file_content', 'multi_replace_file_content'];
// What the applications call the tool that runs a command. The hooks are set up for these names (scripts/install-clients.mjs).
export const SHELL_TOOLS = ['bash', 'powershell', 'monitor', 'shell', 'shell_command', 'local_shell', 'run_terminal_command', 'run_command', 'exec_command', 'start_process', 'run_in_terminal', 'run_terminal_cmd', 'interact_with_process'];
const SPAWN_TOOLS = /^(agent|task|spawn_subagent|invoke_subagent|(collaboration[._]?)?spawn_agent)$/;

/** The folders a patch of Codex names. */
function patched(text) {
  const changes = [];
  for (const [, act, path, moved] of String(text).matchAll(/^\*\*\* (Add|Update|Delete) File: (.+?)\s*$|^\*\*\* Move to: (.+?)\s*$/gm)) {
    if (moved === undefined) changes.push({ kind: act === 'Delete' ? 'delete' : 'write', path, add: act === 'Add' });
    else {
      // The file named just before goes from where it is.
      if (changes.at(-1)?.kind === 'write') changes.at(-1).kind = 'move';
      changes.push({ kind: 'write', path: moved });
    }
  }
  return changes;
}

/**
 * What a tool call would do. `call`: {client, tool, input, cwd}; `context`: {home, temp (keys or
 * paths), env, disk: {exists, isDir}, windows}. Tools it does not know do nothing here.
 */
/** Programs that write without saying where: what is known is the folder they were started in. */
const BUILDERS = /^(cmake|ctest|ninja|msbuild|n?make|mingw32-make|cl|gcc|g\+\+|clang(\+\+)?|cargo|go|gradlew?|mvn|dotnet|npm|pnpm|yarn|npx|bunx?|deno|node|python\d?(\.\d+)?|py|pytest|uvx?|conda|mamba|pip\d?|rscript|r|matlab|julia|quarto|latexmk|(xe|pdf|lua)?latex|tectonic|pandoc|snakemake|docker|codex|grok|agy|gams|octave|gdal\w*|ogr2ogr|cdo|nco|ncl|stata\w*|colab|sbatch|bash|sh|pwsh|powershell|blender|ffmpeg|magick)$/;
/** The script a program was given, by its name alone. */
// What follows -c, -e or -Command is the program itself: nothing of it is a name.
const INLINE = /^(-[a-z]{0,2}[ce]|-p|--(eval|print|command)|-(encoded)?command|-enc|\/[ck])$/i;
const scriptOf = (command) => {
  const last = (each) => each.text.split(/[\\/]/).at(-1);
  const code = command.words.findIndex((each) => INLINE.test(each.text));
  const word = (code === -1 ? command.words : command.words.slice(0, code)).find((each) => !each.unsure && !each.text.startsWith('-') && /^[^\s'"`;|&<>$(){}]+\.(py|m?js|cjs|ts|sh|ps1|r|jl|m|smk)$/i.test(last(each)));
  return word === undefined ? undefined : last(word).slice(0, 60);
};

export function effectsOf(call, context) {
  const tool = String(call.tool ?? '').replace(/^.*(__|:)/, '').toLowerCase();
  const input = call.input !== null && typeof call.input === 'object' ? call.input : {};
  const cwdText = input.cwd ?? input.Cwd ?? input.working_directory ?? input.workdir ?? call.cwd;
  const cwd = cwdText === undefined ? undefined : localKey(cwdText, { home: context.home, posix: true }).key;
  const effects = [];
  if (tool === 'apply_patch') {
    for (const change of patched(input.command ?? input.input ?? input.patch ?? '')) {
      const at = localKey(change.path, { cwd, home: context.home });
      if (at.key !== undefined) effects.push({ kind: change.kind, key: at.key, via: tool, edit: change.kind === 'write', existing: change.add === false });
    }
    return effects;
  }
  if (tool === 'create_directory') {
    const at = localKey(input.path ?? '', { cwd, home: context.home });
    return at.key === undefined ? effects : [{ kind: 'make', key: at.key, dir: true, via: tool }];
  }
  if (tool === 'move_file') {
    const from = localKey(input.source ?? '', { cwd, home: context.home });
    const to = localKey(input.destination ?? '', { cwd, home: context.home });
    return [...(from.key === undefined ? [] : [{ kind: 'move', key: from.key, tree: true, via: tool }]), ...(to.key === undefined ? [] : [{ kind: 'write', key: to.key, copy: true, like: from.key, via: tool }])];
  }
  if (tool === 'edit_block' || tool in FILE_TOOLS) {
    const path = input.file_path ?? input.path ?? input.notebook_path ?? input.Path ?? input.TargetFile ?? input.target_file;
    const at = typeof path === 'string' ? localKey(path, { cwd, home: context.home }) : {};
    if (at.bad === 'drive-relative') effects.push({ kind: 'broken', text: path, via: tool, makes: true, drive: path[0].toLowerCase() });
    if (at.key !== undefined) effects.push({ kind: FILE_TOOLS[tool] ?? 'write', key: at.key, via: tool, edit: true, existing: EDITS_ONLY.includes(tool) });
    return effects;
  }
  if (SPAWN_TOOLS.test(tool)) {
    const listed = Array.isArray(input.Subagents) ? input.Subagents : [input];
    for (const each of listed) effects.push({ kind: 'spawn', via: tool, text: String(each.prompt ?? each.Prompt ?? each.message ?? each.task ?? ''), type: String(each.subagent_type ?? each.TypeName ?? each.agent_type ?? ''), isolated: each.isolation === 'worktree' || each.isolation === 'remote' });
    return effects;
  }
  // Codex's exec is a short program that calls its other tools: the commands written out in it.
  if (tool === 'exec') {
    const code = [input.input, input.code, input.command, input.cmd].find((one) => typeof one === 'string') ?? '';
    const named = [...code.matchAll(/\b(?:cmd|command)["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\$]|\\.)*`)/g)].map(([, quoted]) => quoted.slice(1, -1).replace(/\\(.)/gs, (_, letter) => ({ n: '\n', t: '\t', r: '\r' }[letter] ?? letter)));
    for (const text of named.length > 0 || /\btools\./.test(code) ? named : [code]) effects.push(...effectsOf({ ...call, tool: 'exec_command', input: { ...input, input: undefined, code: undefined, cmd: undefined, command: text } }, context));
    return effects;
  }
  if (!SHELL_TOOLS.includes(tool)) return effects;
  let text = input.command ?? input.CommandLine ?? input.cmd ?? input.text ?? (tool === 'interact_with_process' ? input.input : undefined);
  // ["bash", "-lc", "..."]: the words of a program, the last of which is the text of a shell.
  let named;
  if (Array.isArray(text) && text.every((word) => typeof word === 'string')) {
    const shell = baseName(text[0] ?? '');
    if (text.length === 3 && ['bash', 'sh', 'zsh', 'powershell', 'pwsh', 'cmd'].includes(shell)) { named = shell === 'cmd' ? 'cmd' : /^p/.test(shell) ? 'powershell' : 'bash'; text = text[2]; } else text = text.map((word) => (/^[\w./:\\=@-]+$/.test(word) ? word : `'${word}'`)).join(' ');
  }
  if (typeof text !== 'string' || text === '') return effects;
  // A process of Desktop Commander runs in a folder of its own, which is not the session's.
  const where = tool === 'interact_with_process' || (tool === 'start_process' && input.cwd === undefined) ? undefined : cwd;
  if (tool === 'interact_with_process') ofCode(text, /\bSync\(|\brequire\(/.test(text) ? 'js' : 'py', tool, effects, { home: context.home, temp: context.temp });
  const dialect = named ?? (input.shell !== undefined && /bash|sh$/i.test(input.shell) && !/powershell|pwsh/i.test(input.shell) ? 'bash' : input.shell !== undefined && /cmd/i.test(input.shell) ? 'cmd' : dialectOf(text, { tool: call.tool, client: ['start_process', 'run_in_terminal', 'interact_with_process'].includes(tool) ? 'other' : call.client, windows: context.windows !== false }));
  for (const command of commandsOf(text, { dialect, cwd: where, env: context.env, home: context.home, temp: context.temp })) {
    if (context.runs !== undefined && command.cwd !== undefined && BUILDERS.test(command.name)) context.runs.push({ cwd: command.cwd, name: [command.name, /^(python|py|node|bash|sh|pwsh|powershell|rscript|matlab|julia|snakemake)/.test(command.name) ? scriptOf(command) : undefined].filter(Boolean).join(' ') });
    ofCommand(command, context, effects);
  }
  return effects;
}

// ------------------------------------------------------------------------- what the rules say
export const COPY_NAME = /(^|[._-])(prev|bak|old|backup|backups|orig|superseded)(?=[._\-\d]|$)/i;
export const TEMP_NAME = /^(_?te?mp|te?mp[._-].*|.*[._-]te?mp(\d*|[._-].*)?|_?scratch|_work|basetemp.*|pytest[._-]?(of|tmp|temp|iso|basetemp).*|_?archive.*superseded.*)$/i;
const inside = (key, list) => list.find((each) => within(key, each.key ?? each));

/** The register as the rules use it: the places in force, the innermost one of a key first. */
export function placesAt(key, places) {
  return places.filter((place) => within(key, place.key)).sort((left, right) => right.key.length - left.key.length);
}
/** Whether the caller answers for a place: its window made it, or one above it, or it works under it (AGORA_PLACE). */
export function answersFor(place, caller, places) {
  const byId = new Map(places.map((each) => [each.id, each]));
  for (let current = place, level = 0; current !== undefined && level < 32; current = byId.get(current.parent), level += 1) {
    if (caller.session !== undefined && current.session === caller.session) return true;
    if (caller.place !== undefined && current.id === caller.place) return true;
  }
  return false;
}

/** What protects a key: {key, level, note} or undefined. `above`: it is below what would go. */
/** What is protected below a folder: removing it would take that along. */
export const protectedIn = (key, policy) => policy.protected.filter((each) => each.key !== key && within(each.key.replace(/\/[^/]*[*?].*$/, ''), key));
/** What the user let go by name that a key lies in, the nearest, as long as that holds: {key, until, by}. */
export const openedAt = (key, policy) => (policy.opened ?? []).filter((each) => each.until > Date.now() && within(key, each.key)).sort((left, right) => right.key.length - left.key.length)[0];
const guarding = (key, policy) => policy.protected.filter((each) => (each.level !== 'itself' || each.key === key) && touches(each.key, key) && each.key.split('/').length <= key.split('/').length);
// An entry by its level and its key: raised or made anew it is another one, and protects again.
const entryOf = (guard) => `${guard.level} ${guard.key}`;
/** The entries over a key that a word of the user lifts: not keys, what AGORA protects by itself, or registered results. */
export const liftable = (key, policy) => guarding(key, policy).filter((each) => each.level !== 'all' && each.fixed !== true && each.place === undefined).map(entryOf);
const lifted = (guard, key, policy) => policy.opened?.length > 0 && guard.level !== 'all' && guard.fixed !== true && guard.place === undefined
  && policy.opened.some((each) => each.until > Date.now() && within(key, each.key) && each.over?.includes(entryOf(guard)));
export function protectionOf(key, policy) {
  const names = key.toLowerCase().split('/');
  if (names.some((name) => name.includes(SEALED_NAME))) return { key, level: 'all', note: 'sealed data' };
  return guarding(key, policy).sort((left, right) => right.key.length - left.key.length).find((each) => !lifted(each, key, policy));
}

const FINISHED_KINDS = ['final', 'support'];
const PASSING = /(^|[_.-])(pid|process_id|lock)(\.\w{1,4})?$|\.(tmp|part|partial)$|^~\$/i;
// Lock files that are no sign of a program at work: they say which versions a result was made with.
const PINNED = /^(cargo|poetry|uv|yarn|gemfile|pipfile|composer|flake|mix|pdm|conda|bun|podfile|package|requirements|environment|renv|pixi|manifest|julia\w*)([._-][\w.-]*)?\.lock(b|\.\w{1,4})?$|^package-lock\.json$/i;
// Beside finished results less goes by itself: what Word, LaTeX and Python leave there and make again.
const PASSING_FINAL = /^~\$|(^|[_.-])(pid|process_id)(\.\w{1,4})?$|\.(tmp|pid|aux|fls|fdb_latexmk|synctex|synctex\.gz)$/i;
/** The finished and supporting results of the register, as something protected: no one's own session removes them. */
export const registered = (places, tops = []) => places.filter((place) => ['final', 'support'].includes(place.kind) && place.state !== 'removed').flatMap((place) => {
  if (!place.transition) return [asProtected(place)];
  // From before: nobody said what it is. The standard's own folders (10_RAW ... 90_ARCHIVE) do not go as a whole; what is in them is their owners'.
  return tops.includes(parentOf(place.key)) && /^\d\d_/.test(nameOf(place.key)) ? [{ key: place.key, level: 'itself', note: 'one of the standard’s folders' }] : [];
});
const asProtected = (place) => ({ key: place.key, level: place.kind === 'final' ? 'final' : 'keep', note: `${place.kind === 'final' ? 'finished results' : 'supporting results'} in ${place.id}`, place: place.id });
function protectedBy(effect, ctx) {
  const { key } = effect;
  const { policy, disk } = ctx;
  const names = key.split('/');
  const last = names.at(-1);
  const removes = effect.kind === 'delete' || effect.kind === 'move';
  const own = protectionOf(key.replace(/\/\*$/, '/x'), policy);
  const say = (found, what, sure = true) => ({ rule: 'protected', key, sure, reason: `${shown(key)} ${what} (${found.note ?? 'protected'}, level ${found.level})`, level: found.level, place: found.place });
  const isCache = names.some((name) => CACHE_NAMES.includes(name)) || (effect.filter !== undefined && CACHE_NAMES.includes(effect.filter.toLowerCase()));
  if (removes) {
    // What a program writes for a moment beside its work (a lock, a process number, a half-written file), named as such and removed by itself.
    const strict = own?.level === 'final';
    const passing = (strict ? PASSING_FINAL.test(last) : PASSING.test(last) && !PINNED.test(last)) && (disk.exists(key) ? !disk.isDir(key) : effect.tree !== true || effect.kind === 'move');
    if (own !== undefined && !((isCache || passing) && own.level !== 'all' && own.key !== key)) {
      const itself = !key.endsWith('/*') && key.split('/').length === own.key.split('/').length && own.note !== 'sealed data';
      if (itself || own.level !== 'tree' || (effect.tree && !effect.gentle && !(disk.exists(key) && !disk.isDir(key)))) return say(own, itself ? 'is protected' : 'lies in a protected folder', !(effect.some && effect.filter !== undefined && own.level === 'tree'));
    }
    // What would go holds something protected.
    const held = policy.protected.find((each) => !/[*?]/.test(each.key) && each.key !== key && touches(key, each.key) && each.key.split('/').length >= names.length);
    if (held !== undefined && (effect.tree || effect.kind === 'move' || !/[*?]/.test(last))) return say(held, `holds ${shown(held.key)}, which is protected`, !effect.some || effect.untracked === undefined && effect.filter === undefined && effect.tree === true);
    // Sealed data, and whole repositories, in what would go: looked for a few levels down.
    if (effect.tree && !effect.gentle && !effect.untracked && /^[a-z]:\/./.test(key) && !isCache && disk.holds !== undefined && !inside(key, policy.temp)) {
      const top = key.replace(/\/[^/]*[*?][^/]*$/, '');
      if (!isDriveRoot(top) && disk.isDir(top)) {
        const sealed = disk.holds(top, (name, at) => name.includes(SEALED_NAME) && touches(key, at));
        if (sealed !== undefined) return say({ level: 'all', note: 'sealed data' }, `holds ${shown(sealed)}`);
        const own_ = placesAt(key, ctx.places).some((place) => answersFor(place, ctx.caller, ctx.places));
        if (effect.kind === 'delete' && !own_ && effect.filter === undefined && !inRepository(top, disk)) {
          const repository = disk.holds(top, (name, at) => name === '.git' && at !== `${top}/.git` && touches(key, at));
          if (repository !== undefined) return say({ level: 'tree', note: 'a repository with its history' }, `holds the repository ${shown(parentOf(repository))}`);
        }
      }
    }
    const git = names.indexOf('.git');
    if (git !== -1 && !inside(key, policy.temp)) {
      const ownPlace = placesAt(key, ctx.places).some((place) => answersFor(place, ctx.caller, ctx.places));
      const lock = /\.lock$/.test(last) && !effect.tree;
      if (!lock && !ownPlace) return say({ level: 'tree', note: 'a repository’s history' }, 'is part of a repository’s .git');
    } else if (effect.tree && /^[a-z]:/.test(key) && !/[*?]/.test(key) && !inside(key, policy.temp) && disk.isDir(`${key}/.git`)) {
      const ownPlace = placesAt(key, ctx.places).some((place) => answersFor(place, ctx.caller, ctx.places));
      if (!ownPlace && effect.kind === 'delete') return say({ level: 'tree', note: 'a repository with its history' }, 'is a whole repository');
    }
    return undefined;
  }
  if (effect.kind === 'write' && own !== undefined && disk.exists(key) && !disk.isDir(key)) {
    if (own.level === 'all') return say(own, 'is protected and would be overwritten');
    if (own.level === 'final' && !revising(key, ctx)) return { ...say(own, 'belongs to a finished version and would be overwritten'), revise: true };
  }
  return undefined;
}

const inRepository = (key, disk) => { for (let at = key; /\//.test(at); at = parentOf(at)) if (disk.exists(`${at}/.git`)) return true; return false; };

/** A new version was declared for the finished place a key lies in, by the one who writes. */
function revising(key, ctx) {
  return placesAt(key, ctx.places).some((place) => place.kind === 'final' && place.revise !== undefined && place.revise > ctx.now && answersFor(place, ctx.caller, ctx.places));
}

const HOW_TO_OPEN = 'Register a folder first: acm tool place {op:"open", args:{project, task}} (or: node src/mcp/cli.mjs place open …) and work in the one it returns. Folders in a drive’s root are made by the operator only.';
const HOW_TO_REVISE = 'Try things out on a copy. For a new version its owner says so first: place {op:"revise", args:{path: the folder, reason}}.';
const HOW_TO_REPLACE = 'No session removes finished results. Put the new version in and say so: place {op:"supersede", args:{new, old, evidence}}; the operator lets the old one go.';
const HOW_TO_OPEN_UP = 'It is on the list of what stays. Leave it, or ask the user in this conversation: with their yes, place {op:"config", args:{unprotect:[the folders], user_said:"their words"}}.';
const HOW_TO_CLASS = 'The same path on Drive and B2. A new kind is a new line in the list (place config: cloud_classes), before its folder is made.';
const HOW_TO_CLEAN = 'Use acm tool place: close it, then {op:"plan"} and {op:"clean"}. What is not yours goes to its owner or the operator.';

/** The drive or folder the operator named that `key` lies in, the nearest: a work root and a project are written in. */
export function areaOf(key, policy) {
  const named = [...(policy.areas ?? []), ...policy.work_roots.map((root) => ({ key: root, mode: 'write' })), ...policy.projects.map((each) => ({ key: each.key, mode: 'write' }))];
  return named.filter((each) => within(key, each.key)).sort((left, right) => right.key.length - left.key.length)[0];
}

/**
 * What the rules say to the effects of one call.
 * ctx: {policy (compiled), places, caller: {session, place}, cwd (key), disk, now (ms), alive}
 * -> findings [{rule, key, sure, reason, hint}], each rule once
 */
export function judge(effects, ctx) {
  const { places, disk } = ctx;
  const policy = { ...ctx.policy, protected: [...ctx.policy.protected, ...registered(places, ctx.policy.cloud_tops)] };
  const guards = { ...ctx, policy };
  const findings = [];
  const say = (rule, key, reason, hint, sure = true) => findings.push({ rule, key, sure, reason, hint });
  const projectOf = (key) => (key === undefined ? undefined : inside(key, policy.projects));
  const managedCwd = projectOf(ctx.cwd) !== undefined || (ctx.cwd !== undefined && inside(ctx.cwd, policy.work_roots) !== undefined) || ctx.caller.place !== undefined;
  const mine = (key) => placesAt(key, places).find((place) => answersFor(place, ctx.caller, places));
  // A folder to work in that was opened there: finished results are registered where they lie, and that opens nothing.
  const working = (key) => placesAt(key, places).some((place) => !FINISHED_KINDS.includes(place.kind) && answersFor(place, ctx.caller, places));
  const made = [];
  const alone = !effects.some((each) => each.kind === 'move' || each.link === true || /^(ln|mklink|link)$/.test(each.via ?? ''));
  for (const effect of effects) {
    const { kind, key } = effect;
    if (kind === 'broken') {
      const sure = effect.reads !== true && effect.nul !== true;
      if (effect.nul) say('bash-path', undefined, '> NUL makes a file named NUL in bash, which Windows cannot remove the usual way', 'Write > /dev/null.', false);
      else say('bash-path', undefined, effect.astray ? 'an earlier cd in this command went to a path without its slashes, so this would run in the wrong folder' : `"${effect.text.slice(0, 120)}" is a path that lost its slashes: bash takes an unquoted backslash away, and E:name means a name in whatever folder drive E is at`, 'Write paths with forward slashes and in quotes: "F:/work/x".', sure);
      const drive = /^(?:.*[=,:])?([a-z]):/i.exec(effect.text ?? '')?.[1].toLowerCase();
      // On another drive than the one it runs on, the name lands in that drive's root.
      if (effect.makes && sure && !effect.astray && drive !== undefined && drive !== ctx.cwd?.[0]) say('root', `${drive}:/${effect.text.replace(/^.*?[a-z]:/i, '').toLowerCase()}`, `this makes ${effect.text.slice(0, 120)} in the root of drive ${drive.toUpperCase()}`, `Write the path with forward slashes and in quotes. ${HOW_TO_OPEN}`);
      continue;
    }
    if (kind === 'launch') {
      const scoped = managedCwd || projectOf(key) !== undefined || (key !== undefined && inside(key, policy.work_roots) !== undefined);
      if (!scoped) continue;
      const named = effect.place !== undefined && places.some((place) => place.id === effect.place);
      const held = key !== undefined && placesAt(key, places).some((place) => place.state === 'open' || place.state === 'kept');
      if (!named && !held) say('launch', key, `${effect.app} would be started ${key === undefined ? 'in a folder that is not known' : `in ${shown(key)}`}, which no open place covers`, `Give it a folder: place {op:"child"} or {op:"open"}, then start it with the env lines that returns (AGORA_PLACE, TEMP …) and that folder.`, effect.unsure !== true);
      continue;
    }
    if (kind === 'spawn') {
      if (!managedCwd || /plc_[0-9a-f]{6,}/.test(effect.text) || effect.isolated || /^(explore|plan|claude-code-guide|statusline-setup|web-fetch)$/i.test(effect.type)) continue;
      say('subagent', undefined, 'this sub-agent is not told which folder it works in', 'Put a place id and its folder into the task: place {op:"child", args:{parent, task}}.');
      continue;
    }
    if (kind === 'schedule') {
      if (managedCwd && !places.some((place) => place.kind === 'task' && nameOf(place.key) === String(effect.name ?? '').replace(/^\\+/, '').toLowerCase())) say('schedule', undefined, `the scheduled task ${effect.name ?? '(name not known)'} is not registered, so nobody will take it away again`, 'Register it: place {op:"open", args:{kind:"task", name, project, expires}}.');
      continue;
    }
    if (kind === 'upload') {
      const wrong = cloudPathFault(key, policy.cloud_tops);
      if (wrong !== undefined) say('cloud-path', key, wrong, `Name it as on Drive: ${policy.cloud_tops?.find((top) => top.startsWith('b2:')) ?? 'b2:<bucket>'}/40_RUNS/<paper>/<run>.`);
      const class_ = wrong === undefined ? classFault(key, policy.cloud_tops, policy.classes) : undefined;
      if (class_ !== undefined) say('cloud-class', key, class_, HOW_TO_CLASS);
      continue;
    }
    // What this very command makes and takes away again was nobody's before. Not so when it also
    // moves something, which may have gone in there, or makes a link, which leads out of it.
    if (kind === 'make' && key !== undefined && !effect.unsure && !effect.guess) { const missing = firstMissing(key, disk.exists); if (missing !== undefined) made.push(missing); }
    if (kind === 'delete' && key !== undefined && !effect.unsure && alone && !/[*?]/.test(key) && !disk.exists(key) && made.some((each) => within(key, each))) continue;
    if (effect.unsure || key === undefined) {
      if (kind === 'delete' && managedCwd) say('bulk-delete', undefined, `${effect.via} removes a folder whose path cannot be told from the command`, 'Write the path out. An empty variable here would name another folder.', false);
      continue;
    }
    // ---- what is protected
    // Through a junction or a short name the folder behind it is what counts.
    const behind = disk.real?.(key);
    const guarded = protectedBy(effect, guards) ?? (behind === undefined || behind === key ? undefined : protectedBy({ ...effect, key: behind }, guards));
    if (guarded !== undefined) {
      // Removing it is refused at once; writing over it is the rule for finished results.
      say(guarded.revise ? 'final' : 'protected', key, guarded.reason, guarded.revise ? HOW_TO_REVISE : guarded.place !== undefined ? HOW_TO_REPLACE : guarded.level === 'all' ? 'Leave it: this is the operator’s alone.' : HOW_TO_OPEN_UP, guarded.sure);
    }
    // ---- what the operator named as only read; the nearest folder they named decides
    // Where it really lies counts as well, and for what goes as a whole what lies in it.
    const reads = guarded === undefined && ['make', 'write', 'delete', 'move'].includes(kind) ? [key, ...(behind === undefined || behind === key ? [] : [behind])].filter((each) => areaOf(each, policy)?.mode === 'read' && !working(each)) : [];
    const below_ = guarded === undefined && reads.length === 0 && ['delete', 'move'].includes(kind) && (effect.tree || effect.dir || kind === 'move') ? (policy.areas ?? []).find((each) => each.mode === 'read' && each.key !== key && within(each.key, key)) : undefined;
    const area = reads.length > 0 ? areaOf(reads[0], policy) : below_;
    if (area !== undefined) {
      say('read-only', key, below_ === undefined ? `${shown(key)} lies in ${shown(area.key)}, which the operator opened for reading only` : `${shown(area.key)}, which the operator opened for reading only, lies in ${shown(key)}`, `${HOW_TO_OPEN} If it has to be written there, ask for it: place {op:"config", args:{areas: …, reason}}.`, effect.guess !== true);
      continue;
    }
    if (kind === 'make' || kind === 'write') {
      const missing = effect.existing ? undefined : firstMissing(key, disk.exists);
      const sure = effect.guess !== true;
      const name = missing === undefined ? '' : nameOf(missing);
      if (missing !== undefined && inDriveRoot(missing) && /^[a-z]:/.test(missing)) {
        say('root', missing, `${shown(missing)} would be new in the root of drive ${missing[0].toUpperCase()}`, HOW_TO_OPEN, sure);
        continue;
      }
      // ---- finished results
      const finished = placesAt(key, places).find((place) => place.kind === 'final');
      if (finished !== undefined && !revising(key, ctx) && guarded === undefined) say('final', key, `${shown(key)} lies in ${finished.id}, the finished results of ${finished.owner ?? 'another window'}`, HOW_TO_REVISE);
      if (missing === undefined) continue;
      const project = policy.projects.find((each) => parentOf(missing) === each.key);
      const folder = effect.dir || missing !== key;
      const copied = COPY_NAME.test(name.replace(/^\./, ''));
      if (project !== undefined && (copied || (folder && TEMP_NAME.test(name)))) {
        // A script may well be called make_backup.py: a copy is a folder, was copied, or stands beside what it is a copy of.
        const original = `${parentOf(missing)}/${name.replace(COPY_NAME, '').replace(/^[._-]+/, '')}`;
        say('project-root', missing, `${shown(missing)} is a ${copied ? 'renamed copy' : 'temporary folder'} in the root of ${project.name}`, copied ? 'What git holds needs no copy; for the rest use place {op:"backup"}, which keeps one, in the cloud.' : HOW_TO_OPEN, sure && (folder || effect.copy === true || disk.exists(original)));
        continue;
      }
      // What was there before the register goes on being used until its owner is done with it.
      if (!folder || mine(missing) !== undefined || inside(missing, policy.temp) !== undefined || placesAt(missing, places).some((place) => place.transition)) continue;
      if (inside(missing, policy.work_roots) !== undefined && placesAt(missing, places).length === 0) say('area', missing, `${shown(missing)} lies in the work area but is not registered`, HOW_TO_OPEN, sure);
      else if (managedCwd && projectOf(missing) === undefined && area?.mode !== 'write' && inside(missing, policy.work_roots) === undefined && !within(missing, policy.home) && /^[a-z]:/.test(missing)) say('area', missing, `${shown(missing)} is outside the work area (${policy.work_roots.map(shown).join(', ')})`, HOW_TO_OPEN, sure);
      continue;
    }
    // ---- removing and moving
    if (guarded !== undefined) continue;
    if (kind === 'delete' && !effect.tree && !effect.bulk && !effect.worktree) continue;
    if (kind === 'move' && !disk.isDir(key)) continue;
    if (key.split('/').some((name) => CACHE_NAMES.includes(name)) || (effect.filter !== undefined && CACHE_NAMES.includes(effect.filter.toLowerCase()))) continue;
    if (inside(key, policy.temp) !== undefined && !policy.temp.includes(key)) continue;
    const cloud = effect.store !== undefined;
    const above = key.replace(/\/\*$/, '');
    const covering = placesAt(above, places);
    const own = mine(above);
    const others = places.filter((place) => place !== own && place.state !== 'removed' && touches(key, place.key) && place.key.split('/').length >= key.split('/').length && !answersFor(place, ctx.caller, places));
    if (others.length > 0) {
      say('bulk-delete', key, `${shown(key)} holds ${others.length === 1 ? `${others[0].id} of ${others[0].owner ?? 'nobody'}` : `${others.length} places of others`}`, HOW_TO_CLEAN);
      continue;
    }
    if (own !== undefined && confined(key, own.key)) continue;
    const foreign = covering.find((place) => place.state !== 'removed');
    if (effect.gentle) {
      // git itself checks for changes; only somebody else's is not to be taken away.
      if (foreign !== undefined) say('bulk-delete', key, `${shown(key)} is ${foreign.id} of ${foreign.owner ?? 'nobody'}`, HOW_TO_CLEAN);
      continue;
    }
    const scoped = cloud || foreign !== undefined || projectOf(above) !== undefined || inside(above, policy.work_roots) !== undefined || policy.projects.some((each) => touches(key, each.key)) || policy.work_roots.some((each) => touches(key, each));
    if (!scoped || kind === 'move') continue;
    say('bulk-delete', key, foreign !== undefined ? `${shown(key)} lies in ${foreign.id} of ${foreign.owner ?? 'nobody'}` : `${shown(key)} lies in no place of yours, and ${effect.via} removes it without a check`, HOW_TO_CLEAN, !(effect.some && effect.filter !== undefined));
  }
  // Each rule once, the certain ones first.
  const first = new Map();
  for (const finding of findings) if (!first.has(finding.rule) || (finding.sure && !first.get(finding.rule).sure)) first.set(finding.rule, finding);
  return [...first.values()];
}

/** What is wrong with a path in a bucket, or undefined. `isDir`: whether the last part is known to be a folder. */
export function cloudPathFault(key, tops = []) {
  const found = /^b2:([^/]+)(?:\/(.*))?$/s.exec(key ?? '');
  if (found === null) return undefined;
  const [, bucket, rest = ''] = found;
  const parts = rest.split('/').filter(Boolean);
  if (parts[0] === bucket) return `the bucket ${bucket} is named twice`;
  const own = tops.filter((top) => top.startsWith(`b2:${bucket}/`));
  // AGORA's own marks lie at the root.
  if (own.length > 0 && !/^\.agora/.test(parts[0] ?? '')) {
    const top = own.find((each) => within(key, each));
    if (top === undefined) return `${parts[0] ?? 'this'} would lie beside ${own[0].slice(own[0].lastIndexOf('/') + 1)} in the bucket, not in it`;
    const below = key.slice(top.length + 1).split('/').filter(Boolean)[0];
    return below === undefined || /^\d\d_/.test(below) ? undefined : `${below} is none of the standard’s folders (10_RAW … 90_ARCHIVE)`;
  }
  if (parts.length < 2 && !/^\d\d_/.test(parts[0] ?? '')) return `${parts[0] === undefined ? 'this' : parts[0]} would lie in the root of the bucket`;
  return undefined;
}

/** What happens to a call: {act: 'allow' | 'record' | 'warn' | 'deny', findings with the act of each}. */
export function decide(findings, { policy, alive = true }) {
  const rank = { allow: 0, record: 1, warn: 2, deny: 3 };
  let act = 'allow';
  const judged = [];
  for (const finding of findings) {
    const mode = policy.rules[finding.rule];
    // Without the service only the two rules that hurt most go on; the rest is let through and noted.
    let does = mode === 'off' ? 'allow' : policy.record_only ? 'record' : !alive && !ALWAYS.includes(finding.rule) ? 'record' : mode;
    if (does === 'deny' && !finding.sure) does = 'warn';
    if (does === 'warn' && !finding.sure && finding.rule === 'protected') does = 'record';
    judged.push({ ...finding, act: does });
    if (rank[does] > rank[act]) act = does;
  }
  return { act, findings: judged };
}
