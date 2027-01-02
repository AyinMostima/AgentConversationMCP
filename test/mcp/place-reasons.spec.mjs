// The console says in Chinese why a folder waits for the operator: they decide by it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { standing } from '../../src/mcp/place-check.mjs';
import { placeReason } from '../../ui/src/placeReasons.ts';

const place = { id: 'plc_a', owner: 'w1', state: 'closed', kind: 'work', session_id: 's' };
test('every answer about whose a folder is has its Chinese, and the English stays as it is', () => {
  const said = [[undefined, false], [{ ...place, state: 'open' }, true], [{ ...place, state: 'open' }, false], [place, false], [{ ...place, transition: true }, true], [{ ...place, adopted: 'found' }, true], [{ ...place, state: 'kept' }, true], [{ ...place, state: 'open', session_id: undefined }, true], [{ ...place, kind: 'final' }, true]].map(([one, mine]) => standing(one, mine)[1]);
  for (const text of said) { assert.match(placeReason(text, 'zh-CN'), /\p{Script=Han}/u, text); assert.equal(placeReason(text, 'en-US'), text); }
});
test('every note of a check that did not pass has its Chinese', () => {
  let seen = 0;
  for (const name of ['place-check.mjs', 'place-cloud.mjs']) {
    const source = readFileSync(new URL(`../../src/mcp/${name}`, import.meta.url), 'utf8');
    for (const [, head] of source.matchAll(/\bcheck\(\d+, false, (.*)/g)) {
      // The texts of the call, with a word or a number where the source puts one in.
      for (const [, plain, filled] of head.matchAll(/^(?:'([^']+)'|`((?:[^`$]|\$\{(?:[^{}`]|\{[^{}]*\}|`(?:[^`$]|\$\{[^{}]*\})*`)*\})*)`)|[?:] '([^']+)'/g)) {
        const text = plain ?? filled;
        if (text === undefined) continue;
        seen += 1;
        const said = text.replace('${what}', '1 file(s), 1 GB, are only here').replace('${place.superseded_by}', 'plc_0123456789').replace(/\$\{(?:[^{}`]|\{[^{}]*\}|`(?:[^`$]|\$\{[^{}]*\})*`)*\}/g, '7');
        assert.match(placeReason(said, 'zh-CN'), /\p{Script=Han}/u, `${name}: ${said}`);
      }
    }
  }
  assert.ok(seen >= 28, `${seen} found`);
});
test('every outcome that leaves something has its Chinese', () => {
  let seen = 0;
  for (const name of ['place-clean.mjs', 'place-cloud.mjs', 'place-console.mjs']) {
    const source = readFileSync(new URL(`../../src/mcp/${name}`, import.meta.url), 'utf8');
    for (const [, ...texts] of source.matchAll(/\bholds: \[(?:'([^']+)'|`((?:[^`$]|\$\{(?:[^{}`]|`(?:[^`$]|\$\{[^{}]*\})*`)*\})*)`|\w+ === undefined \? '([^']+)' : '([^']+)')\]/g)) {
      for (const text of texts.filter((each) => each !== undefined)) {
        seen += 1;
        const said = text.replace(/\$\{after\.files === undefined.*$/, '; 7 file(s) are there').replace(/\$\{(?:[^{}`]|`(?:[^`$]|\$\{[^{}]*\})*`)*\}/g, '7');
        assert.match(placeReason(said, 'zh-CN'), /\p{Script=Han}/u, `${name}: ${said}`);
      }
    }
  }
  assert.ok(seen >= 11, `${seen} found`);
});
test('numbers and names come over', () => {
  for (const [text, zh] of [
    ['14 file(s), 1.20 GB, are only here: out/a.nc, b.csv. Say where the same files are (copies), what makes them again (rebuild), keep them, or back them up', '有 14 个文件（1.20 GB）只在这里有：out/a.nc, b.csv'],
    ['2 file(s), 3 MB, are only here, as far as is known: o.nc. Say where the same files are (copies), or ask the operator', '就目前所知，有 2 个文件（3 MB）只在这里有：o.nc'],
    ['1 file(s), 0.10 GB, are only here: a.nc. plc_0123456789 took their place', '有 1 个文件（0.10 GB）只在这里有：a.nc；已被 plc_0123456789 取代'],
    ['14 file(s), 1.2 GB, are only here', '有 14 个文件（1.2 GB）只在这里有'],
    ['written 3.5 h ago, less than 24 h', '3.5 小时前还有写入，不足 24 小时'],
    ['read or named by finished work: F:/p/make.py. Move the files there first', '最终成果里的脚本或报告还在引用它：F:/p/make.py'],
    ['job(s) read or write it: reader (run-9)', '有作业在读写：reader (run-9)'],
    ['the removal failed: 10 item(s) at this path still wait to be copied to Drive from here; 42 file(s) are there', '没有清成：里面还有 10 项在等着复制到 Drive，复制完才能清；那里还有 42 个文件'],
    ['something new', 'something new'],
  ]) assert.equal(placeReason(text, 'zh-CN'), zh);
});
