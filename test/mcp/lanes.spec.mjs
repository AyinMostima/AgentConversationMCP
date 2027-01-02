import assert from 'node:assert/strict';
import test from 'node:test';
import { startLanes } from '../../src/mcp/lanes.mjs';

/** Things that end when they are told to. */
function queue(items, lanes) {
  let waiting = [...items];
  const began = [];
  const ends = new Map();
  const row = startLanes({
    take: () => waiting.map(([id, key, store]) => ({ id, key, store })),
    begin: (id) => { waiting = waiting.filter((each) => each[0] !== id); began.push(id); return new Promise((done) => { ends.set(id, done); }); },
    ...(lanes === undefined ? {} : { lanes }),
  });
  const soon = () => new Promise((done) => { setTimeout(done, 5); });
  return { row, began, soon, end: async (id) => { ends.get(id)(); await soon(); await soon(); }, add: (...more) => { waiting.push(...more); row.start(); } };
}

test('some removals in the cloud run side by side, those of this computer and of a machine one at a time', async () => {
  const all = [...Array(6)].map((_, i) => [`b${i}`, `b2:lab/x/${i}`, 'b2']);
  const one = queue([...all, ['l1', 'f:/work/a', 'local'], ['l2', 'f:/work/b', 'local'], ['h1', 'hpc:pi:/a', 'hpc'], ['h2', 'hpc:pi:/b', 'hpc']]);
  const over = one.row.over();
  await one.soon();
  assert.deepEqual(one.began, ['b0', 'b1', 'b2', 'b3', 'l1', 'h1']);
  await one.end('b2');
  assert.deepEqual(one.began.slice(6), ['b4']);
  await one.end('l1');
  assert.deepEqual(one.began.slice(7), ['l2']);
  for (const id of ['b0', 'b1', 'b3', 'b4', 'h1']) await one.end(id);
  for (const id of ['b5', 'l2', 'h2']) await one.end(id);
  await over;
  assert.deepEqual([one.began.length, one.row.going()], [10, []]);
});

test('what is added while something long is being done goes on by itself, each as another ends', async () => {
  const one = queue([['long', 'b2:lab/x/long', 'b2']]);
  const over = one.row.over();
  await one.soon();
  one.add(...['b', 'c', 'd', 'e', 'f'].map((name) => [name, `b2:lab/x/${name}`, 'b2']));
  await one.soon();
  assert.deepEqual(one.began, ['long', 'b', 'c', 'd']);
  await one.end('c');
  await one.end('b');
  assert.deepEqual(one.began, ['long', 'b', 'c', 'd', 'e', 'f']);
  for (const id of ['d', 'e', 'f', 'long']) await one.end(id);
  await over;
});

test('one place in the bucket written in two ways is one', async () => {
  const one = queue([['a', 'b2:lab/x/a', 'b2'], ['again', 'b2:lab/content/drive/MyDrive/x/a/in', 'b2']]);
  const over = one.row.over();
  await one.soon();
  assert.deepEqual(one.began, ['a']);
  await one.end('a');
  await one.end('again');
  await over;
});

test('one that fails takes nothing with it', async () => {
  let waiting = ['a', 'b'];
  const began = [];
  const row = startLanes({ take: () => waiting.map((id) => ({ id, key: `f:/${id}`, store: 'local' })), begin: async (id) => { waiting = waiting.filter((each) => each !== id); began.push(id); throw new Error('no'); } });
  await row.over();
  assert.deepEqual([began, row.going()], [['a', 'b'], []]);
});

test('of two folders where one lies in the other the second waits, and what comes later goes on', async () => {
  const one = queue([['in', 'b2:lab/x/a', 'b2'], ['around', 'b2:lab/x', 'b2'], ['beside', 'b2:lab/xy', 'b2']]);
  const over = one.row.over();
  await one.soon();
  assert.deepEqual(one.began, ['in', 'beside']);
  // Said again while it is being done: once more, and only after it.
  one.add(['in', 'b2:lab/x/a', 'b2']);
  await one.soon();
  assert.deepEqual(one.began, ['in', 'beside']);
  await one.end('in');
  assert.deepEqual(one.began, ['in', 'beside', 'around']);
  await one.end('around');
  assert.deepEqual(one.began, ['in', 'beside', 'around', 'in']);
  await one.end('in'); await one.end('beside');
  await over;
});
