import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readSaved, writeSaved } from '../../src/mcp/durable.mjs';

test('a file emptied by a crash is made good from the copy beside it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'acm-durable-'));
  try {
    const file = join(dir, 'jobs.json');
    const said = [];
    const read = () => readSaved(file, [], (line) => said.push(line));
    assert.deepEqual([read(), said.length], [[], 0], 'nothing yet is no damage');
    for (const value of [[1], [1, 2], [1, 2, 3]]) writeSaved(file, JSON.stringify(value), { earlier: true });
    assert.deepEqual([read(), JSON.parse(readFileSync(`${file}.last`, 'utf8'))], [[1, 2, 3], [1]], 'the copy is a few minutes old, not one per write');
    const zeros = () => writeFileSync(file, Buffer.alloc(400));
    zeros();
    assert.deepEqual(read(), [1]);
    assert.match(said.at(-1), /^\[WARN\] .*jobs\.json is damaged \([^\u0000]*\): the copy kept beside it is used/);
    // What is damaged never takes the place of the good copy.
    utimesSync(`${file}.last`, new Date(0), new Date(0));
    writeSaved(file, '[1,4]', { earlier: true });
    assert.deepEqual([read(), JSON.parse(readFileSync(`${file}.last`, 'utf8'))], [[1, 4], [1]]);
    writeSaved(file, '[1,4,5]', { earlier: true });
    assert.deepEqual(JSON.parse(readFileSync(`${file}.last`, 'utf8')), [1, 4]);
    rmSync(`${file}.last`);
    zeros();
    assert.deepEqual(read(), []);
    assert.match(said.at(-1), /there is no copy of it/);
    // A secret leaves no copy.
    writeSaved(join(dir, 'key.json'), '{"a":1}', { mode: 0o600 });
    writeSaved(join(dir, 'key.json'), '{"a":2}', { mode: 0o600 });
    assert.equal(existsSync(join(dir, 'key.json.last')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
