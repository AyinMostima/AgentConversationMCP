// The folders everything in the cloud is sorted into, two levels deep, as the operator keeps them
// in a list (a CSV file with the columns level, path, stores and status). AGORA holds no names of
// its own: a new kind of data is a new line there. What is in the list as `active` may be written
// into; what lies there from before stays readable. A list that cannot be read says nothing.
import { readFileSync, statSync } from 'node:fs';

const MOST_BYTES = 1024 * 1024;

/** Lines of a CSV text as objects; quotes may hold commas, quotes and line ends. */
export function table(text) {
  const rows = [[]];
  let cell = '';
  let quoted = false;
  for (let at = 0; at < text.length; at += 1) {
    const sign = text[at];
    if (quoted) { if (sign !== '"') cell += sign; else if (text[at + 1] === '"') { cell += '"'; at += 1; } else quoted = false; } else if (sign === '"') quoted = true;
    else if (sign === ',') { rows.at(-1).push(cell); cell = ''; } else if (sign === '\n') { rows.at(-1).push(cell.replace(/\r$/, '')); cell = ''; rows.push([]); } else cell += sign;
  }
  rows.at(-1).push(cell.replace(/\r$/, ''));
  const [head = [], ...rest] = rows;
  const names = head.map((name) => name.replace(/^\ufeff/, '').trim().toLowerCase());
  return rest.filter((row) => row.some((each) => each !== '')).map((row) => Object.fromEntries(names.map((name, at) => [name, (row[at] ?? '').trim()])));
}

/** The list as the rules use it: {first: {name: 'b2 drive'}, second: {name: {name: 'b2 drive'}}}; throws with what is wrong with it. */
export function classesIn(text) {
  const rows = table(text);
  if (rows.length === 0 || !('path' in rows[0])) throw new Error('it has no column "path"');
  const first = {};
  const second = {};
  for (const row of rows) {
    if (row.status !== undefined && row.status !== '' && row.status.toLowerCase() !== 'active') continue;
    const parts = row.path.replaceAll('\\', '/').split('/').filter(Boolean);
    const stores = (row.stores || 'drive;b2').toLowerCase().split(/[;,\s]+/).filter((each) => ['b2', 'drive'].includes(each)).sort().join(' ');
    if (parts.length === 1) first[parts[0]] = stores;
    else if (parts.length === 2) (second[parts[0]] ??= {})[parts[1]] = stores;
  }
  if (Object.keys(first).length === 0) throw new Error('it names no folder of the first level that is active');
  return { first, second };
}

/** The list in a file, for whoever names one: a CSV file of this computer, of a size a list has, and none that is protected (`may`). Throws with what is wrong. */
export function readClasses(path, may = () => true) {
  if (!/^[a-z]:[\\/].*\.csv$/i.test(path)) throw new Error('the list is a CSV file of this computer, its path written in full');
  if (!may(path)) throw new Error('it is protected: nobody reads it here');
  const about = statSync(path);
  if (!about.isFile()) throw new Error('it is no file');
  if (about.size > MOST_BYTES) throw new Error('it is larger than 1 MB');
  return classesIn(readFileSync(path, 'utf8'));
}

/** The list in a file, read again when the file changed; `say` is told once of one that cannot be read, and the last good one stays. */
export function classesFrom(say = () => undefined) {
  let held;
  return (path) => {
    if (path === undefined) { held = undefined; return undefined; }
    try {
      const { mtimeMs, size } = statSync(path);
      if (held?.path === path && held.mtimeMs === mtimeMs && held.size === size) return held.classes;
      if (size > MOST_BYTES) throw new Error('it is larger than 1 MB');
      held = { path, mtimeMs, size, classes: classesIn(readFileSync(path, 'utf8')) };
    } catch (error) {
      if (held?.path !== path) held = { path };
      if (held.told !== error.message) say(`[WARN] places: the list of cloud folders ${path}: ${error.message}${held.classes === undefined ? '; nothing is checked against it' : '; the one read before stays'}`);
      held.told = error.message;
    }
    return held.classes;
  };
}

/** The name in a list that one not in it was most likely meant to be. */
export function nearest(name, names) {
  const plain = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const asked = plain(name);
  const words = asked.split('_').filter((each) => each.length > 3);
  const score = (other) => {
    const own = plain(other);
    if (own === asked) return 100;
    if (asked.startsWith(own) && !/[a-z]/.test(asked[own.length] ?? '_')) return 50 + own.length;
    if (own.startsWith(asked)) return 50;
    const shared = own.split('_').filter((each) => words.includes(each)).length * 10;
    return shared + (/^\d\d/.test(own) && own.slice(0, 2) === asked.slice(0, 2) ? 15 : 0);
  };
  const best = names.map((other) => [score(other), other]).sort((left, right) => right[0] - left[0])[0];
  return best === undefined || best[0] === 0 ? undefined : best[1];
}

/**
 * What is wrong with where something would be written in the cloud, and where it belongs, or undefined.
 * `key` is a location (b2:bucket/... or drive:...); only what lies in one of `tops` is looked at.
 */
export function classFault(key, tops, classes) {
  if (classes === undefined || key === undefined) return undefined;
  const top = (tops ?? []).find((each) => key.startsWith(`${each}/`));
  if (top === undefined) return undefined;
  const store = key.startsWith('b2:') ? 'b2' : 'drive';
  const [one, two] = key.slice(top.length + 1).split('/').filter(Boolean);
  const under = top.slice(top.search(/[:/][^:/]*$/) + 1);
  const unsure = '99_INBOX' in classes.first ? ` What it is, is not clear yet: ${under}/99_INBOX/{batch}.` : '';
  const only = (stores) => (stores === '' || stores.includes(store) ? undefined : `is kept on ${stores === 'drive' ? 'Drive' : 'B2'} only`);
  if (one === undefined || /^\.agora/.test(one)) return undefined;
  if (classes.first[one] === undefined) {
    const meant = nearest(one, Object.keys(classes.first));
    return `${under}/${one} is not in the list of cloud folders.${meant === undefined ? ` There are ${Object.keys(classes.first).join(', ')}.` : ` Nearest: ${under}/${meant}.`}${unsure}`;
  }
  const elsewhere = only(classes.first[one]);
  if (elsewhere !== undefined) return `${under}/${one} ${elsewhere}.`;
  const below = classes.second[one];
  if (below === undefined || two === undefined) return undefined;
  if (below[two] === undefined) {
    const names = Object.keys(below);
    const meant = nearest(two, names);
    return `${under}/${one}/${two} is not in the list of cloud folders. Below ${one}: ${names.slice(0, 20).join(', ')}${names.length > 20 ? ', …' : ''}.${meant === undefined ? '' : ` Nearest: ${under}/${one}/${meant}/…`}${meant === undefined ? unsure : ''}`;
  }
  const apart = only(below[two]);
  return apart === undefined ? undefined : `${under}/${one}/${two} ${apart}.`;
}
