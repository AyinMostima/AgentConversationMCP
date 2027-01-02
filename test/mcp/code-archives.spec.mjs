// The archives of code on Drive: under the folder everything lies in, and gone when nobody asks for them.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';
import { startExec } from '../../src/mcp/exec.mjs';

const base = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-archives-'));
after(() => rmSync(base, { recursive: true, force: true }));
const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

function begin(name, shipped, { left = '', fails = false } = {}) {
  const dataDir = join(base, name);
  mkdirSync(join(dataDir, 'exec'), { recursive: true });
  writeFileSync(join(dataDir, 'exec', 'shipped.json'), JSON.stringify(shipped));
  const asked = [];
  const exec = startExec({
    dataDir, callCore: async () => ({ ok: false }), code: {}, github: {}, tickMs: 3_600_000,
    driveSide: async (args) => { asked.push(args); if (args[0] === 'deletefile' && fails) return { code: 1, stdout: '', stderr: 'quota' }; return { code: 0, stdout: args[0] === 'lsf' ? left : '', stderr: '' }; },
  });
  exec.registerWith?.({ codeFolder: () => 'TOP/70_COORDINATION/agora_code' });
  return { exec, asked, kept: () => Object.keys(JSON.parse(readFileSync(join(dataDir, 'exec', 'shipped.json'), 'utf8'))) };
}

it('the old place is cleared, and what was not used for a month; what is used stays', async () => {
  const { exec, asked, kept } = begin('one', {
    'paper/aaaaaaaaaaaa': { sha256: 'x', at: ago(2) },
    'paper/bbbbbbbbbbbb': { sha256: 'x', at: ago(50), path: 'TOP/70_COORDINATION/agora_code/paper/bbbbbbbbbbbb.tar.gz' },
    'paper/cccccccccccc': { sha256: 'x', at: ago(50), used: ago(1), path: 'TOP/70_COORDINATION/agora_code/paper/cccccccccccc.tar.gz' },
  });
  await exec.tidyArchives();
  assert.deepEqual(asked.filter((each) => each[0] === 'deletefile').map((each) => [each[1], each[2]]), [
    ['gdrive:.agora/code/paper/aaaaaaaaaaaa.tar.gz', '--drive-use-trash=true'], ['gdrive:TOP/70_COORDINATION/agora_code/paper/bbbbbbbbbbbb.tar.gz', '--drive-use-trash=true'],
  ]);
  // The folder they lay in goes only when nothing is in it.
  assert.deepEqual(asked.slice(-2).map((each) => each.slice(0, 2)), [['lsf', 'gdrive:.agora'], ['rmdirs', 'gdrive:.agora']]);
  await exec.stop();
  assert.deepEqual(kept(), ['paper/cccccccccccc']);
});
it('what something else put there keeps the old folder, and what could not go is asked about again', async () => {
  const other = begin('two', {}, { left: 'notes.txt\n' });
  await other.exec.tidyArchives();
  assert.deepEqual(other.asked.map((each) => each[0]), ['lsf']);
  await other.exec.stop();
  // A line that names something else than an archive of this layer's own is no order to remove it.
  const odd = begin('four', { 'paper/dddddddddddd': { sha256: 'x', at: ago(90), path: 'TOP/40_RUNS/paper/result.csv' }, '../x/eeeeeeeeeeee': { sha256: 'x', at: ago(90) } });
  await odd.exec.tidyArchives();
  assert.deepEqual(odd.asked.filter((each) => each[0] === 'deletefile'), []);
  await odd.exec.stop();
  const stuck = begin('three', { 'paper/aaaaaaaaaaaa': { sha256: 'x', at: ago(2) } }, { fails: true });
  await stuck.exec.tidyArchives();
  assert.deepEqual(stuck.asked.map((each) => each[0]), ['deletefile'], 'the old folder is not touched while one is left in it');
  await stuck.exec.stop();
  assert.deepEqual(stuck.kept(), ['paper/aaaaaaaaaaaa']);
});
