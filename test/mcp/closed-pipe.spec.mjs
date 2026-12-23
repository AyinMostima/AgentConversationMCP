import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDefault } from '../../src/mcp/thunder.mjs';

test('a program that ends before it reads its input gives its exit code, and nothing else ends with it', async () => {
  const input = 'x'.repeat(8_000_000);
  const done = await Promise.all([1, 2, 3].map(() => runDefault(process.execPath, ['-e', 'process.exit(7)'], { input })));
  assert.deepEqual(done.map((one) => one.code), [7, 7, 7]);
  assert.equal((await runDefault(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'as given' })).stdout, 'as given');
});
