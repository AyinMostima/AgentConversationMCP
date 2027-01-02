// Reads a command line well enough to know which folders it touches: which programs it starts,
// with which words, in which folder. Three dialects: bash, powershell, cmd. It is not a shell.
// What it cannot know (a value read from a file, a script's own work) it marks `unsure`, and the
// rules refuse nothing on that ground.
//
// commandsOf(text, {dialect, cwd, env, home, temp}) -> [{
//   name      the program, without folder and extension, in lower case
//   words     its words: {text, unsure, mangled, under}; `text` with variables filled in
//   writes    files it is redirected into, as words
//   cwd       the key of the folder it runs in, undefined when not known
//   env       what was set for it (AGORA_PLACE, TEMP ...)
//   from      the command before it in a pipe
//   stdin     a here-document's text
//   lost      an earlier cd went wrong, so where this runs is anybody's guess
//   dialect }]
import { localKey } from './place-paths.mjs';

const MOST_COMMANDS = 400;
const MOST_ALTERNATIVES = 40;
const MOST_DEPTH = 5;

export const baseName = (text) => String(text).replaceAll('\\', '/').split('/').pop().replace(/\.(exe|cmd|bat|ps1|com)$/i, '').toLowerCase();

// ------------------------------------------------------------------------- words in parts
// A word is a list of parts: {lit, quoted} | {name, quoted} (a variable) | {run, quoted} (the
// output of a command) | {group} (a PowerShell expression in parentheses).

/** From `at` (just behind the opening one) to the matching closing bracket. */
function balanced(src, at, open, close, escape) {
  let depth = 1;
  let quote;
  for (let i = at; i < src.length; i += 1) {
    const c = src[i];
    if (c === escape && quote !== "'") { i += 1; continue; }
    if (quote !== undefined) { if (c === quote) quote = undefined; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === open) depth += 1;
    else if (c === close && (depth -= 1) === 0) return i;
  }
  return src.length;
}

function lexBash(src) {
  const out = [];
  const heredocs = [];
  let parts;
  let mangled = false;
  const add = (part) => { (parts ??= []).push(part); };
  const text = (value, quoted) => {
    parts ??= [];
    const last = parts.at(-1);
    if (last?.lit !== undefined && last.quoted === quoted) last.lit += value;
    else parts.push({ lit: value, quoted });
  };
  const end = () => {
    if (parts !== undefined) out.push({ word: parts, mangled });
    parts = undefined;
    mangled = false;
  };
  const op = (value) => { end(); out.push({ op: value }); };
  const dollar = (at, quoted) => {
    if (src[at + 1] === '(') {
      if (src[at + 2] === '(') {
        const close = src.indexOf('))', at);
        add({ run: '', quoted });
        return close === -1 ? src.length : close + 1;
      }
      const close = balanced(src, at + 2, '(', ')', '\\');
      add({ run: src.slice(at + 2, close), quoted });
      return close;
    }
    if (src[at + 1] === '{') {
      const close = balanced(src, at + 2, '{', '}', '\\');
      const inner = src.slice(at + 2, close);
      const plain = /^(\w+)(?:(:?[-=])(.*))?$/s.exec(inner);
      add(plain === null ? { run: '', quoted } : { name: plain[1], quoted, otherwise: plain[2] === undefined ? undefined : plain[3].replace(/^["']|["']$/g, '') });
      return close;
    }
    const name = /^(\w+|[?#@*!$-])/.exec(src.slice(at + 1, at + 80));
    if (name === null) { text('$', quoted); return at; }
    add({ name: name[1], quoted });
    return at + name[1].length;
  };
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === '\\') {
      const next = src[i + 1];
      if (next === '\n') { i += 1; continue; }
      if (next === '\r' && src[i + 2] === '\n') { i += 2; continue; }
      const before = (parts ?? []).filter((part) => !part.quoted).map((part) => part.lit ?? '').join('');
      // F:\work without quotes: the shell takes the backslash away and F:work is left.
      if (next !== '\\' && next !== undefined && /(^|[=,:("'])[A-Za-z]:([\w.-]*)$/.test(before) && /[\w.\u0080-\uffff$-]/.test(next)) mangled = true;
      if (next !== undefined) text(next, false);
      i += 1;
    } else if (c === "'") {
      const close = src.indexOf("'", i + 1);
      text(src.slice(i + 1, close === -1 ? src.length : close), true);
      i = close === -1 ? src.length : close;
    } else if (c === '"') {
      parts ??= [];
      text('', true);
      for (i += 1; i < src.length && src[i] !== '"'; i += 1) {
        if (src[i] === '\\' && /["\\$`\n]/.test(src[i + 1] ?? '')) { if (src[i + 1] !== '\n') text(src[i + 1], true); i += 1; }
        else if (src[i] === '$') i = dollar(i, true);
        else if (src[i] === '`') { const close = src.indexOf('`', i + 1); add({ run: src.slice(i + 1, close === -1 ? src.length : close), quoted: true }); i = close === -1 ? src.length : close; }
        else text(src[i], true);
      }
    } else if (c === '$') {
      if (src[i + 1] === "'") {
        const close = src.indexOf("'", i + 2);
        text(src.slice(i + 2, close === -1 ? src.length : close), true);
        i = close === -1 ? src.length : close;
      } else i = dollar(i, false);
    } else if (c === '`') {
      const close = src.indexOf('`', i + 1);
      add({ run: src.slice(i + 1, close === -1 ? src.length : close), quoted: false });
      i = close === -1 ? src.length : close;
    } else if (c === '#' && parts === undefined) {
      const close = src.indexOf('\n', i);
      i = close === -1 ? src.length : close - 1;
    } else if (c === '\n') {
      op(';');
      // Here-documents begun on this line: their text comes now.
      while (heredocs.length > 0) {
        const doc = heredocs.shift();
        const lines = [];
        let from = i + 1;
        for (;;) {
          const close = src.indexOf('\n', from);
          const line = src.slice(from, close === -1 ? src.length : close).replace(/\r$/, '');
          const done = (doc.tabs ? line.replace(/^\t+/, '') : line) === doc.mark;
          if (!done) lines.push(line);
          i = close === -1 ? src.length : close;
          from = i + 1;
          if (done || close === -1) break;
        }
        doc.token.text = lines.join('\n');
      }
    } else if (c === ' ' || c === '\t' || c === '\r') end();
    else if (c === '<' && src.startsWith('<<<', i)) { op('<'); i += 2; }
    else if (c === '<' && src[i + 1] === '<') {
      end();
      const mark = /^<<(-?)\s*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;|&<>()]+))/.exec(src.slice(i, i + 200));
      if (mark === null) { op('<'); i += 1; continue; }
      const token = { heredoc: true, text: '' };
      heredocs.push({ mark: mark[2] ?? mark[3] ?? mark[4], tabs: mark[1] === '-', token });
      out.push(token);
      i += mark[0].length - 1;
    } else if (c === '>' || c === '<' || (c === '&' && src[i + 1] === '>')) {
      // A number right before it names the stream.
      if (parts?.length === 1 && /^\d$/.test(parts[0].lit ?? '') && !parts[0].quoted) parts = undefined;
      end();
      const sign = /^(&>>?|>>|>\||>&|<&|<\(|>\(|<>|>|<)/.exec(src.slice(i, i + 3))[0];
      if (sign.endsWith('(')) { const close = balanced(src, i + 2, '(', ')', '\\'); add({ run: src.slice(i + 2, close), quoted: false }); i = close; continue; }
      const duplicate = sign.endsWith('&') && /^\d|^-/.test(src.slice(i + sign.length));
      if (duplicate) { i += sign.length; continue; }
      out.push({ op: sign.includes('<') ? '<' : '>' });
      i += sign.length - 1;
    } else if (c === '&' || c === '|' || c === ';') {
      const sign = /^(&&|\|\||\|&|;;|[&|;])/.exec(src.slice(i, i + 2))[0];
      op(sign.startsWith('|') && sign !== '||' ? '|' : sign === '&' ? ';' : sign === ';;' ? ';' : sign);
      i += sign.length - 1;
    } else if (c === '(' || c === ')') {
      // An array, x=(a b): its words are values, not commands.
      if (c === '(' && parts !== undefined && /=$/.test(parts.at(-1)?.lit ?? '')) {
        const close = balanced(src, i + 1, '(', ')', '\\');
        add({ list: src.slice(i + 1, close), quoted: false });
        i = close;
      } else op(c);
    } else text(c, false);
  }
  end();
  return out;
}

function lexPowerShell(src) {
  const out = [];
  let parts;
  const add = (part) => { (parts ??= []).push(part); };
  const text = (value, quoted) => {
    parts ??= [];
    const last = parts.at(-1);
    if (last?.lit !== undefined && last.quoted === quoted) last.lit += value;
    else parts.push({ lit: value, quoted });
  };
  const end = () => { if (parts !== undefined) out.push({ word: parts }); parts = undefined; };
  const op = (value) => { end(); out.push({ op: value }); };
  const dollar = (at, quoted) => {
    if (src[at + 1] === '(') {
      const close = balanced(src, at + 2, '(', ')', '`');
      add({ group: src.slice(at + 2, close), quoted });
      return close;
    }
    if (src[at + 1] === '{') {
      const close = src.indexOf('}', at);
      add({ name: src.slice(at + 2, close === -1 ? src.length : close), quoted });
      return close === -1 ? src.length : close;
    }
    const name = /^((?:env|global|script|local|private|using):)?(\w+|[?$^])/i.exec(src.slice(at + 1, at + 120));
    if (name === null) { text('$', quoted); return at; }
    let to = at + name[0].length;
    let member;
    if (!quoted) {
      // $x.FullName, $x[0], $x.Replace(...): something made of it.
      const more = /^(?:\.\w+|\[[^\]\n]*\]|::\w+)+/.exec(src.slice(to + 1, to + 200));
      if (more !== null) {
        member = more[0];
        to += more[0].length;
        if (src[to + 1] === '(') to = balanced(src, to + 2, '(', ')', '`');
      }
    }
    add({ name: name[0], quoted, member });
    return to;
  };
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === '`') {
      if (src[i + 1] === '\n') { i += 1; continue; }
      if (src[i + 1] === '\r' && src[i + 2] === '\n') { i += 2; continue; }
      if (src[i + 1] !== undefined) text(src[i + 1], false);
      i += 1;
    } else if (c === '@' && (src[i + 1] === "'" || src[i + 1] === '"') && /^\r?\n/.test(src.slice(i + 2, i + 4))) {
      const close = src.indexOf(`\n${src[i + 1]}@`, i + 2);
      add({ lit: src.slice(src.indexOf('\n', i) + 1, close === -1 ? src.length : close), quoted: true });
      i = close === -1 ? src.length : close + 2;
    } else if (c === "'") {
      parts ??= [];
      text('', true);
      for (i += 1; i < src.length; i += 1) {
        if (src[i] === "'") { if (src[i + 1] === "'") { text("'", true); i += 1; continue; } break; }
        text(src[i], true);
      }
    } else if (c === '"') {
      parts ??= [];
      text('', true);
      for (i += 1; i < src.length; i += 1) {
        if (src[i] === '"') { if (src[i + 1] === '"') { text('"', true); i += 1; continue; } break; }
        if (src[i] === '`') { if (src[i + 1] !== undefined) text(src[i + 1], true); i += 1; }
        else if (src[i] === '$') i = dollar(i, true);
        else text(src[i], true);
      }
    } else if (c === '$') i = dollar(i, false);
    else if (c === '<' && src[i + 1] === '#') { const close = src.indexOf('#>', i); i = close === -1 ? src.length : close + 1; }
    else if (c === '#' && parts === undefined) { const close = src.indexOf('\n', i); i = close === -1 ? src.length : close - 1; }
    else if (c === '\n') op(';');
    else if (c === ' ' || c === '\t' || c === '\r') end();
    else if (c === '(' || (c === '@' && src[i + 1] === '(')) {
      const from = c === '@' ? i + 2 : i + 1;
      const close = balanced(src, from, '(', ')', '`');
      add({ group: src.slice(from, close), quoted: false });
      // (...).FullName
      const more = /^(?:\.\w+|\[[^\]\n]*\])+/.exec(src.slice(close + 1, close + 200));
      i = close + (more === null ? 0 : more[0].length);
      if (more !== null) parts.at(-1).member = more[0];
    } else if (c === '{') op('{');
    else if (c === '}') op('}');
    else if (c === ',') { end(); out.push({ comma: true }); }
    else if (c === '>' || (/[1-6*]/.test(c) && src[i + 1] === '>' && parts === undefined)) {
      end();
      const sign = /^[1-6*]?>>?(&\d)?/.exec(src.slice(i, i + 5))[0];
      if (!sign.includes('&')) out.push({ op: '>' });
      i += sign.length - 1;
    } else if (src.startsWith('&&', i) || src.startsWith('||', i)) { op(src.slice(i, i + 2)); i += 1; }
    else if (c === '|') op('|');
    else if (c === ';') op(';');
    else if (c === '&') { end(); out.push({ call: true }); }
    else text(c, false);
  }
  end();
  return out;
}

function lexCmd(src) {
  const out = [];
  let parts;
  const text = (value, quoted) => { (parts ??= []).push({ lit: value, quoted }); };
  const end = () => { if (parts !== undefined) out.push({ word: parts }); parts = undefined; };
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === '^') { i += 1; if (src[i] !== undefined) text(src[i], false); }
    else if (c === '"') { const close = src.indexOf('"', i + 1); text(src.slice(i + 1, close === -1 ? src.length : close), true); i = close === -1 ? src.length : close; }
    else if (c === '%') {
      const name = /^%([\w()]+)%/.exec(src.slice(i, i + 80));
      if (name === null) text('%', false);
      else { (parts ??= []).push({ name: name[1], quoted: false }); i += name[0].length - 1; }
    } else if (/[\s]/.test(c)) { end(); if (c === '\n') out.push({ op: ';' }); }
    else if (src.startsWith('&&', i) || src.startsWith('||', i)) { end(); out.push({ op: src.slice(i, i + 2) }); i += 1; }
    else if (c === '&') { end(); out.push({ op: ';' }); }
    else if (c === '|') { end(); out.push({ op: '|' }); }
    else if (c === '(' || c === ')') end();
    else if (c === '>') {
      if (parts?.length === 1 && /^\d$/.test(parts[0].lit ?? '')) parts = undefined;
      end();
      if (src[i + 1] === '>') i += 1;
      if (src[i + 1] === '&') { i += 2; continue; }
      out.push({ op: '>' });
    } else if (c === '<') end();
    else text(c, false);
  }
  end();
  return out;
}

// ------------------------------------------------------------------------- what the words say
// A value is a list of alternatives: [{text, unsure, under}]. `under`: not known, but one of
// the things in that folder (what a listing hands on).

const UNKNOWN = Object.freeze({ text: '', unsure: true });

// What of a client's environment says where something lies. Nothing else of it is looked at: it may hold keys.
const PATH_VARIABLES = ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PUBLIC', 'SYSTEMDRIVE', 'SYSTEMROOT', 'WINDIR', 'ONEDRIVE', 'AGORA_PLACE', 'PYTHONPYCACHEPREFIX', 'PIP_CACHE_DIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'CONDA_PREFIX', 'VIRTUAL_ENV', 'CODEX_HOME', 'CLAUDE_PROJECT_DIR'];

class Scope {
  constructor({ env = {}, cwd, home, temp, dialect, depth = 0, out }) {
    this.vars = new Map(PATH_VARIABLES.filter((name) => typeof env[name] === 'string').map((name) => [name.toLowerCase(), [{ text: env[name] }]]));
    // The folders pushd left, and the one before the last cd.
    this.dirs = [];
    this.before = undefined;
    this.braces = true;
    this.set = {};
    this.cwd = cwd;
    this.home = home;
    this.temp = temp;
    this.dialect = dialect;
    this.depth = depth;
    this.out = out;
    this.lost = false;
  }

  inner(dialect) {
    const scope = new Scope({ cwd: this.cwd, home: this.home, temp: this.temp, dialect, depth: this.depth + 1, out: this.out });
    scope.vars = new Map(this.vars);
    scope.set = { ...this.set };
    Object.assign(scope, { lost: this.lost, dirs: [...this.dirs], before: this.before, braces: this.braces });
    return scope;
  }

  lookup(name) {
    const plain = name.toLowerCase().replace(/^(env|global|script|local|private|using):/, '');
    if (this.dialect === 'powershell' && (plain === 'true' || plain === 'false')) return [{ text: `$${plain}` }];
    if (plain === 'pwd') return this.cwd === undefined ? [UNKNOWN] : [{ text: this.cwd.length === 2 ? `${this.cwd}/` : this.cwd }];
    if (plain === 'home' && !this.vars.has('home')) return this.home === undefined ? [UNKNOWN] : [{ text: this.home }];
    return this.vars.get(plain);
  }

  assign(name, value, forCommand) {
    const plain = name.toLowerCase().replace(/^(env|global|script|local|private):/, '');
    this.vars.set(plain, value);
    if (forCommand && value.length > 0 && !value[0].unsure) this.set[plain.toUpperCase()] = value[0].text;
  }
}

/** {a,b} and {1..5} written out, one after the other and no more than are looked at; what is left over is not known. */
const braces = (text) => {
  const made = [];
  const todo = [text];
  while (todo.length > 0 && made.length < MOST_ALTERNATIVES) {
    const next = todo.pop();
    const found = /^(.*?)\{([^{}]*,[^{}]*|-?\d{1,9}\.\.-?\d{1,9})\}(.*)$/s.exec(next);
    if (found === null) { made.push({ text: next }); continue; }
    const range = /^(-?\d+)\.\.(-?\d+)$/.exec(found[2]);
    const choices = [];
    if (range === null) choices.push(...found[2].split(',', MOST_ALTERNATIVES + 1));
    else for (let at = Number(range[1]), to = Number(range[2]), step = to < at ? -1 : 1; choices.length <= MOST_ALTERNATIVES; at += step) { choices.push(String(at)); if (at === to) break; }
    for (const choice of choices.reverse()) todo.push(`${found[1]}${choice}${found[3]}`);
  }
  return todo.length === 0 ? made : [...made.slice(0, MOST_ALTERNATIVES - 1), UNKNOWN];
};

function valueOf(token, scope) {
  let values = [{ text: '', unsure: false }];
  const extend = (choices) => {
    values = values.flatMap((value) => choices.map((choice) => ({
      text: value.text + choice.text,
      unsure: value.unsure || choice.unsure === true,
      under: value.under ?? (value.text === '' ? choice.under : undefined),
      made: value.made ?? (value.text === '' ? choice.made : undefined),
    }))).slice(0, MOST_ALTERNATIVES);
  };
  for (const part of token.word) {
    if (part.lit !== undefined) extend(part.quoted || scope.dialect !== 'bash' || !scope.braces ? [{ text: part.lit }] : braces(part.lit));
    else if (part.name !== undefined) {
      const known = scope.lookup(part.name);
      if (known === undefined) extend([part.otherwise === undefined ? UNKNOWN : { text: part.otherwise }]);
      else if (part.member !== undefined && !/^\.(FullName|Path|ProviderPath)$/i.test(part.member)) extend([UNKNOWN]);
      else extend(known.length === 0 ? [{ text: '' }] : known);
    } else if (part.list !== undefined) extend([UNKNOWN]);
    else if (part.group !== undefined) extend(groupValue(part, scope));
    else {
      // The output of a command: the command itself counts, its output is known only for mktemp and pwd.
      const before = scope.out.length;
      run(part.run, scope.inner('bash'));
      const made = scope.out.slice(before);
      if (made.length === 1 && made[0].name === 'mktemp') extend([{ text: '', unsure: true, made: 'temp' }]);
      else if (made.length === 1 && made[0].name === 'pwd' && scope.cwd !== undefined) extend([{ text: scope.cwd }]);
      else if (made.length === 1 && made[0].name === 'cygpath') extend([made[0].words.at(-1) ?? UNKNOWN]);
      else extend([UNKNOWN]);
    }
  }
  return values.map((value) => ({ ...value, mangled: token.mangled === true }));
}

// (Join-Path $a 'b'), ("x"), (Get-Item x).FullName, @('a','b')
function groupValue(part, scope) {
  const tokens = lexPowerShell(part.group);
  if (tokens.length > 0 && tokens.every((token) => token.comma || (token.word !== undefined && (token.word[0].quoted || token.word[0].name !== undefined || token.word[0].group !== undefined)))) {
    return tokens.filter((token) => token.word !== undefined).flatMap((token) => valueOf(token, scope));
  }
  const before = scope.out.length;
  run(part.group, scope.inner('powershell'));
  const made = scope.out.slice(before);
  const last = made.at(-1);
  if (made.length === 1 && last.name === 'join-path') return [joinPath(last)];
  if (made.length === 1 && ['get-item', 'gi', 'resolve-path', 'rvpa', 'convert-path'].includes(last.name)) {
    const word = last.words.find((each) => !/^-\w/.test(each.text));
    return word === undefined ? [UNKNOWN] : [word];
  }
  if (made.length === 1 && ['get-location', 'gl', 'pwd'].includes(last.name) && scope.cwd !== undefined) return [{ text: scope.cwd }];
  if (made.length > 0 && LISTERS.has(made[0].name)) return [{ ...UNKNOWN, under: listed(made[0]) }];
  return [UNKNOWN];
}

function joinPath(command) {
  const words = command.words.filter((word) => !/^-\w/.test(word.text));
  return { text: words.map((word) => word.text).join('/'), unsure: words.some((word) => word.unsure) || words.length < 2 };
}

const LISTERS = new Set(['get-childitem', 'gci', 'ls', 'dir', 'find']);
/** The folder a listing looks into, as its words say it. */
function listed(command) {
  const words = command.words;
  for (let at = 0; at < words.length; at += 1) {
    if (/^-(path|literalpath|lp)$/i.test(words[at].text)) return words[at + 1];
  }
  const first = words.find((word, at) => !/^-/.test(word.text) && !/^-(filter|include|exclude|name|depth|attributes|erroraction|ea)$/i.test(words[at - 1]?.text ?? ''));
  return first ?? { text: '.' };
}

// ------------------------------------------------------------------------- commands
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'case', 'esac', '!', '{', '}', 'time', 'begin', 'process', 'try', 'catch', 'finally', 'elseif', 'function', 'param', 'return', 'select', 'in']);
const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'nice', 'stdbuf', 'winpty', 'doas', 'setsid']);

function run(src, scope) {
  if (scope.depth > MOST_DEPTH || typeof src !== 'string') return;
  const tokens = scope.dialect === 'powershell' ? lexPowerShell(src) : scope.dialect === 'cmd' ? lexCmd(src) : lexBash(src);
  const stack = [];
  let words = [];
  let writes = [];
  let stdin;
  let redirect;
  let previous;
  const finish = (sign) => {
    const done = words.length > 0 || writes.length > 0 ? command(words, writes, stdin, previous, scope) : undefined;
    words = [];
    writes = [];
    stdin = undefined;
    redirect = undefined;
    previous = sign === '|' ? done : sign === '{' ? previous ?? done : undefined;
  };
  for (const token of tokens) {
    if (scope.out.length > MOST_COMMANDS) return;
    if (token.heredoc) stdin = token.text;
    else if (token.op === '>' || token.op === '<') redirect = token.op;
    else if (token.op === '(') { finish(); stack.push({ cwd: scope.cwd, lost: scope.lost, dirs: [...scope.dirs], before: scope.before, vars: new Map(scope.vars) }); }
    else if (token.op === ')') { finish(); const kept = stack.pop(); if (kept !== undefined) Object.assign(scope, kept); }
    else if (token.op === '{' || token.op === '}') {
      const from = previous ?? (words.length > 0 ? undefined : previous);
      finish(token.op);
      // ForEach-Object { ... }: what runs inside is handed what came before it.
      if (token.op === '{') { stack.push({ feed: scope.vars.get('_') }); const feed = (from ?? previous)?.feeds; if (feed !== undefined) scope.vars.set('_', [feed]); previous = undefined; }
      else { const kept = stack.pop(); if (kept !== undefined && 'feed' in kept && kept.feed !== undefined) scope.vars.set('_', kept.feed); }
    } else if (token.op !== undefined) finish(token.op);
    else if (token.call) { if (words.length > 0) finish(); } else if (token.comma) { /* the next word is another value of the same argument */ }
    else if (redirect !== undefined) { if (redirect === '>') writes.push(token); redirect = undefined; } else words.push(token);
  }
  finish();
}

// What PowerShell itself reads the parameters of: -LiteralPath:x is -LiteralPath x.
const CMDLET = /^([a-z]+-[a-z]+|rm|ri|del|erase|rd|rmdir|mi|mv|move|cp|cpi|copy|ni|md|mkdir|sc|ac|clc|tee|ren|rni|saps|start|iwr|irm|epcsv|cd|sl|chdir|pushd|gci|ls|dir|gi|rvpa)$/;
const bound = (words) => words.flatMap((word) => {
  const given = /^-([a-z]\w*):(.+)$/is.exec(word.text);
  return given === null || /^\$(true|false)$/i.test(given[2]) ? [word] : [{ ...word, text: `-${given[1]}` }, { ...word, text: given[2] }];
});

function command(tokens, writes, stdin, from, scope) {
  // A for loop's variable takes each of its values.
  const plain = (token) => (token?.word?.length === 1 && token.word[0].lit !== undefined && !token.word[0].quoted ? token.word[0].lit : undefined);
  let at = 0;
  while (KEYWORDS.has(plain(tokens[at])?.toLowerCase())) at += 1;
  if (scope.dialect === 'bash' && plain(tokens[at]) === 'for' && plain(tokens[at + 2]) === 'in') {
    const values = tokens.slice(at + 3).flatMap((token) => valueOf(token, scope));
    scope.assign(plain(tokens[at + 1]), values.slice(0, MOST_ALTERNATIVES).map((value) => (/[*?[]/.test(value.text) ? { ...value, glob: true } : value)));
    return undefined;
  }
  if (scope.dialect === 'powershell' && /^foreach$/i.test(plain(tokens[at]) ?? '') && tokens[at + 1]?.word?.[0]?.group !== undefined) {
    const inner = /^\s*\$(\w+)\s+in\s+(.*)$/is.exec(tokens[at + 1].word[0].group);
    if (inner !== null) scope.assign(inner[1], groupValue({ group: inner[2] }, scope).slice(0, MOST_ALTERNATIVES));
    return undefined;
  }
  // Assignments before it, or alone.
  const own = {};
  let assigned = false;
  while (at < tokens.length) {
    const first = tokens[at].word?.[0];
    if (scope.dialect === 'bash') {
      const named = first?.lit !== undefined && !first.quoted ? /^(\w+)\+?=(.*)$/s.exec(first.lit) : null;
      if (named === null) break;
      const value = valueOf({ ...tokens[at], word: [{ lit: named[2], quoted: false }, ...tokens[at].word.slice(1)] }, scope);
      own[named[1]] = value;
      at += 1;
      assigned = true;
    } else if (scope.dialect === 'powershell' && first?.name !== undefined && !first.quoted && first.member === undefined) {
      const glued = tokens[at].word[1]?.lit;
      const sign = glued?.startsWith('=') ? glued : plain(tokens[at + 1]);
      if (sign === undefined || !/^[+]?=/.test(sign)) break;
      const rest = glued?.startsWith('=') ? [{ word: [{ ...tokens[at].word[1], lit: glued.slice(1) }, ...tokens[at].word.slice(2)].filter((part, index) => index > 0 || part.lit !== '') }, ...tokens.slice(at + 1)] : [...(sign.length > 1 ? [{ word: [{ lit: sign.slice(1), quoted: false }, ...tokens[at + 1].word.slice(1)] }] : []), ...tokens.slice(at + 2)];
      const right = rest.filter((token) => token.word !== undefined && token.word.length > 0);
      const isEnv = /^env:/i.test(first.name);
      if (right.length > 0 && right.every((token) => token.word[0].quoted || token.word[0].name !== undefined || token.word[0].group !== undefined || /^\d/.test(token.word[0].lit ?? ''))) {
        scope.assign(first.name, right.flatMap((token) => valueOf(token, scope)).slice(0, MOST_ALTERNATIVES), isEnv);
        return undefined;
      }
      // $x = Get-Item ...: the command on the right runs.
      const done = command(right, writes, stdin, from, scope);
      scope.assign(first.name, [done?.name === 'new-item' || done?.name === 'get-item' || done?.name === 'resolve-path' ? (argument(done, ['path', 'literalpath'], true) ?? UNKNOWN) : done?.name === 'join-path' ? joinPath(done) : done?.feeds ?? UNKNOWN], isEnv);
      return done;
    } else if (scope.dialect === 'cmd' && plain(tokens[at])?.toLowerCase() === 'set') {
      const words = tokens.slice(at + 1).flatMap((token) => valueOf(token, scope)).map((word) => word.text).join(' ');
      const named = /^\s*(\w+)=(.*)$/s.exec(words);
      if (named !== null) scope.assign(named[1], [{ text: named[2] }], true);
      return undefined;
    } else break;
  }
  if (at >= tokens.length && writes.length === 0) {
    // Alone, they stay for what follows.
    if (assigned) for (const [name, value] of Object.entries(own)) scope.assign(name, value, true);
    return undefined;
  }
  // [IO.Directory]::Delete('x', $true): named ::delete, with its arguments as words.
  const call = scope.dialect === 'powershell' ? /^(?:\[void\])?\[(?:System\.)?([\w.]+)\]::(\w+)$/i.exec(tokens[at]?.word?.[0]?.lit ?? '') : null;
  if (call !== null && tokens[at].word[1]?.group !== undefined) {
    const entry = { name: `${call[1].toLowerCase()}::${call[2].toLowerCase()}`, words: groupValue(tokens[at].word[1], scope), writes: [], cwd: scope.cwd, env: { ...scope.set }, lost: scope.lost, dialect: scope.dialect };
    scope.out.push(entry);
    return entry;
  }
  let words = tokens.slice(at).flatMap((token) => {
    const values = valueOf(token, scope);
    // An unquoted word that came out empty is no word.
    return values.filter((value) => value.text !== '' || value.unsure || token.word.some((part) => part.quoted));
  });
  const env = { ...scope.set };
  for (const [name, value] of Object.entries(own)) if (value[0] !== undefined && !value[0].unsure) env[name.toUpperCase()] = value[0].text;
  // What only carries another command.
  for (;;) {
    const name = baseName(words[0]?.text ?? '');
    if (WRAPPERS.has(name)) words = words.slice(1);
    else if (name === 'env') {
      words = words.slice(1);
      while (words.length > 0 && (/^\w+=/.test(words[0].text) || words[0].text.startsWith('-'))) {
        const named = /^(\w+)=(.*)$/s.exec(words[0].text);
        if (named !== null && !words[0].unsure) env[named[1].toUpperCase()] = named[2];
        words = words.slice(1);
      }
    } else if (name === 'timeout' && words.length > 2) {
      words = words.slice(1);
      while (words[0]?.text.startsWith('-')) words = words.slice(/^-[ks]$/.test(words[0].text) ? 2 : 1);
      words = words.slice(1);
    } else break;
    while (words[0]?.text.startsWith('-') && words.length > 1) words = words.slice(1);
  }
  const entry = {
    name: words[0]?.unsure ? '' : baseName(words[0]?.text ?? ''),
    words: scope.dialect === 'powershell' && (words[0]?.text ?? '') !== '' && CMDLET.test(baseName(words[0].text)) ? bound(words.slice(1)) : words.slice(1),
    writes: writes.flatMap((token) => valueOf(token, scope)),
    cwd: scope.cwd,
    env,
    from,
    stdin,
    lost: scope.lost,
    dialect: scope.dialect,
    mangledName: words[0]?.mangled === true,
  };
  if (from?.stdout !== undefined && stdin === undefined) entry.stdin = from.stdout;
  if (['echo', 'printf', 'write-output'].includes(entry.name) && entry.words.every((word) => !word.unsure)) entry.stdout = entry.words.map((word) => word.text).join(' ');
  if (LISTERS.has(entry.name)) entry.feeds = { ...UNKNOWN, under: listed(entry) };
  else if (from?.feeds !== undefined && ['where-object', 'where', '?', 'sort-object', 'sort', 'select-object', 'select', 'foreach-object', '%', 'grep', 'head', 'tail', 'xargs', ''].includes(entry.name)) entry.feeds = from.feeds;
  if (['get-content', 'gc', 'cat'].includes(entry.name)) entry.feeds = { ...UNKNOWN };
  scope.out.push(entry);
  if (scope.dialect === 'bash' && ['export', 'declare', 'typeset', 'readonly', 'local'].includes(entry.name)) {
    for (const word of entry.words) {
      const named = /^(\w+)=(.*)$/s.exec(word.text);
      if (named !== null) scope.assign(named[1], [{ ...word, text: named[2] }], true);
    }
  }
  descend(entry, scope);
  move(entry, scope);
  return entry;
}

/** A PowerShell parameter's value by its names, or the first word that belongs to none. */
export function argument(command, names, positional = false) {
  const { words } = command;
  for (let at = 0; at < words.length; at += 1) {
    const given = /^-(\w+)(?::(.*))?$/s.exec(words[at].text);
    if (given !== null && names.some((name) => name.startsWith(given[1].toLowerCase()) && given[1].length > 1)) return given[2] !== undefined && given[2] !== '' ? { ...words[at], text: given[2] } : words[at + 1];
  }
  return positional ? words.find((word, at) => !word.text.startsWith('-') && !/^-(itemtype|type|name|value|filter|include|exclude|encoding|erroraction|ea|inputobject|variable|width|delimiter|stream|newname|destination)$/i.test(words[at - 1]?.text ?? '')) : undefined;
}

// cd and its kin change where the rest runs, popd takes it back.
function move(entry, scope) {
  const bash = entry.dialect === 'bash';
  if (bash && entry.name === 'set' && entry.words.some((word, at) => /^[+-]\w*B$/.test(word.text) || (word.text === 'braceexpand' && /^[+-]o$/.test(entry.words[at - 1]?.text)))) { scope.braces = entry.words[0].text.startsWith('-'); return; }
  const here = { cwd: scope.cwd, lost: scope.lost };
  const go = (to) => { scope.before = here; Object.assign(scope, to); };
  if (['popd', 'pop-location'].includes(entry.name)) {
    if (entry.words.some((word) => /^[-+]\d/.test(word.text))) go({ cwd: undefined, dirs: [] });
    else if (scope.dirs.length > 0) go(scope.dirs.pop());
    return;
  }
  const pushes = ['pushd', 'push-location'].includes(entry.name);
  if (!pushes && !['cd', 'set-location', 'sl', 'chdir'].includes(entry.name)) return;
  const target = entry.words.find((word, at) => !/^(-\w+|\/d|--)$/i.test(word.text) && !/^-stackname$/i.test(entry.words[at - 1]?.text ?? ''));
  if (target === undefined) {
    if (pushes && bash) { const top = scope.dirs.pop(); if (top !== undefined) { scope.dirs.push(here); go(top); } }
    else if (pushes) scope.dirs.push(here);
    else if (bash) go({ cwd: scope.home === undefined ? undefined : localKey(scope.home).key, lost: false });
    return;
  }
  if (target.text === '-' && !target.unsure) { go(scope.before ?? { cwd: undefined }); return; }
  if (pushes) scope.dirs.push(here);
  scope.before = here;
  if (pushes && /^[-+]\d+$/.test(target.text)) { go({ cwd: undefined, dirs: [] }); return; }
  const at = target.unsure ? { bad: 'unresolved' } : localKey(target.text, { cwd: scope.cwd, home: scope.home, temp: scope.temp, posix: entry.dialect === 'bash' });
  if (target.mangled || at.bad === 'drive-relative') {
    scope.lost = true;
    scope.cwd = undefined;
  } else scope.cwd = at.key;
}

// A command that runs another text: bash -c, powershell -Command, cmd /c, eval, xargs, a here-document.
function descend(entry, scope) {
  const { name, words } = entry;
  const nested = (src, dialect) => {
    const inner = scope.inner(dialect);
    Object.assign(inner.set, entry.env);
    run(src, inner);
  };
  const textAfter = (test) => {
    const at = words.findIndex((word) => test.test(word.text));
    return at === -1 ? undefined : { first: words[at + 1], all: words.slice(at + 1).map((word) => word.text).join(' ') };
  };
  if (['bash', 'sh', 'zsh', 'dash'].includes(name)) {
    const given = textAfter(/^-\w*c$/);
    if (given?.first !== undefined) nested(given.first.text, 'bash');
    else if (entry.stdin !== undefined && !words.some((word) => !word.text.startsWith('-'))) nested(entry.stdin, 'bash');
  } else if (name === 'powershell' || name === 'pwsh') {
    const given = textAfter(/^-(c|command)$/i);
    if (given !== undefined) nested(given.all === '-' ? entry.stdin ?? '' : given.all, 'powershell');
    else if (!words.some((word) => /^-(file|f|encodedcommand|e|ec|enc)$/i.test(word.text))) {
      const first = words.findIndex((word, at) => !word.text.startsWith('-') && !/^-(executionpolicy|ep|ex|outputformat|windowstyle|version|configurationname)$/i.test(words[at - 1]?.text ?? ''));
      if (first !== -1 && name === 'powershell') nested(words.slice(first).map((word) => word.text).join(' '), 'powershell');
      else if (entry.stdin !== undefined) nested(entry.stdin, 'powershell');
    }
  } else if (name === 'cmd') {
    // Git Bash turns /c into a drive, so it is written //c there.
    const given = textAfter(/^\/{1,2}[ckr]$/i);
    if (given !== undefined) nested(given.all, 'cmd');
  } else if (name === 'eval' || name === 'invoke-expression' || name === 'iex') nested(words.map((word) => word.text).join(' '), scope.dialect);
  else if (name === 'wsl') {
    const given = words.findIndex((word) => /^(-e|--exec|--)$/.test(word.text));
    const rest = words.slice(given === -1 ? words.findIndex((word, at) => !word.text.startsWith('-') && !/^(-d|-u|--distribution|--user|--cd)$/.test(words[at - 1]?.text ?? '')) : given + 1);
    if (rest.length > 0 && rest[0] !== undefined) {
      // Linux has a home, a /tmp and an environment of its own.
      const inner = scope.inner('bash');
      Object.assign(inner, { home: undefined, temp: undefined, vars: new Map(), set: {}, dirs: [] });
      const there = words.slice(0, words.indexOf(rest[0])).findIndex((word) => word.text === '--cd');
      if (there !== -1) inner.cwd = words[there + 1].unsure ? undefined : localKey(words[there + 1].text, { cwd: scope.cwd, posix: true }).key;
      const text = rest.length === 1 ? rest[0].text : undefined;
      if (text !== undefined && /\s/.test(text)) run(text, inner);
      else command(rest.map((word) => ({ word: [{ lit: word.text, quoted: true }] })), [], entry.stdin, undefined, inner);
    }
  } else if (name === 'xargs') {
    let at = 0;
    while (at < words.length && words[at].text.startsWith('-')) at += /^-[IndPLsE]$/.test(words[at].text) ? 2 : 1;
    if (at < words.length) {
      const inner = scope.inner(scope.dialect);
      const handed = entry.from?.feeds ?? entry.from?.from?.feeds ?? UNKNOWN;
      const start = scope.out.length;
      command(words.slice(at).map((word) => ({ word: [{ lit: word.text, quoted: true }] })), [], undefined, undefined, inner);
      if (scope.out[start] !== undefined) scope.out[start].words.push(handed);
    }
  } else if (name === 'start-process' || name === 'start' || name === 'saps') {
    const program = argument(entry, ['filepath'], true);
    const given = argument(entry, ['argumentlist', 'args']);
    const where = argument(entry, ['workingdirectory']);
    if (program !== undefined && !program.unsure) {
      const inner = scope.inner(scope.dialect);
      if (where !== undefined && !where.unsure) inner.cwd = localKey(where.text, { cwd: scope.cwd, home: scope.home, temp: scope.temp }).key;
      const from = given === undefined ? -1 : words.indexOf(given);
      const rest = from === -1 ? [] : words.slice(from).filter((word, at, all) => all.slice(0, at + 1).every((each) => !/^-(workingdirectory|windowstyle|redirectstandard\w+|nonewwindow|passthru|wait|verb)$/i.test(each.text)));
      const texts = rest.length === 1 ? rest[0].text.split(/\s+/) : rest.map((word) => word.text);
      command([program.text, ...texts].map((text) => ({ word: [{ lit: text, quoted: true }] })), [], undefined, undefined, inner);
    }
  }
}

/** Every command of `text`, in order, those inside others included. */
export function commandsOf(text, options) {
  const out = [];
  run(String(text), new Scope({ ...options, out }));
  return out;
}

/**
 * Which dialect a client's shell tool takes, and where that is not certain what the text looks like.
 * On Windows Codex, Antigravity and Grok Build hand their commands to PowerShell.
 */
export function dialectOf(text, { tool, client, windows = true }) {
  if (tool === 'PowerShell') return 'powershell';
  if (client === 'claude') return 'bash';
  if (!windows) return 'bash';
  if (/^\s*(?:bash|sh)\b/.test(text) || /^\s*(?:export \w+=|set -[eux]|source )/m.test(text) || /<<-?\s*['"]?\w+['"]?\s*(?:\n|$)/.test(text) || /;\s*(?:then|do|done|fi)\b/.test(text)) return 'bash';
  return 'powershell';
}
