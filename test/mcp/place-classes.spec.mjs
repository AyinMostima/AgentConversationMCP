// The operator's list of cloud folders: what it says to a path, and that a list nobody can read holds nobody up.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { classFault, classesFrom, classesIn, nearest, table } from '../../src/mcp/place-classes.mjs';
import { compiled, policyOf } from '../../src/mcp/place-policy.mjs';
import { decide, effectsOf, judge } from '../../src/mcp/place-rules.mjs';

const base = mkdtempSync(join(process.env.ACM_TEST_ROOT ?? tmpdir(), 'acm-classes-'));
after(() => rmSync(base, { recursive: true, force: true }));
const LIST = `\ufefflevel,path,name,holds,stores,status
1,10_RAW,10_RAW,"raw, as it came",drive;b2,active
1,40_RUNS,40_RUNS,runs,drive;b2,active
1,80_SEALED,80_SEALED,"held ""out""",drive,active
1,95_OLD,95_OLD,,drive;b2,retired
1,99_INBOX,99_INBOX,,drive;b2,active
2,10_RAW/11_METEO,11_METEO,,drive;b2,active
2,10_RAW/12_SATELLITE_RS,12_SATELLITE_RS,,drive;b2,active
2,40_RUNS/run_a,run_a,Alpha,drive;b2,active
2,40_RUNS/run_b,run_b,Beta,drive;b2,active
`.replaceAll('\n', '\r\n');
const TOPS = ['b2:lab/TOP', 'drive:TOP'];
const classes = classesIn(LIST);
const says = (key) => classFault(key, TOPS, classes);

describe('the list of cloud folders', () => {
  it('is read as it is written, quotes and all', () => {
    assert.equal(table(LIST)[2].holds, 'held "out"');
    assert.deepEqual(Object.keys(classes.first), ['10_RAW', '40_RUNS', '80_SEALED', '99_INBOX']);
    assert.equal(classes.first['80_SEALED'], 'drive');
    assert.throws(() => classesIn('a,b\n1,2\n'), /no column "path"/);
    assert.throws(() => classesIn('path,status\n10_RAW,retired\n'), /no folder of the first level/);
  });
  it('lets through what it names, in either store, and what it says nothing of', () => {
    for (const key of ['b2:lab/TOP/10_RAW/11_METEO/era5/2020', 'drive:TOP/40_RUNS/run_a/20270101_a_fit_01', 'drive:TOP/99_INBOX/anything', 'drive:TOP', 'b2:other/x', 'drive:elsewhere/x', 'drive:TOP/.agora-probe', 'd:/work/10_raw/x', undefined]) assert.equal(says(key), undefined, key);
    assert.equal(classFault('drive:TOP/nowhere/x', TOPS, undefined), undefined);
  });
  it('names where something belongs', () => {
    assert.match(says('drive:TOP/40_RUNS/run_a_v5/r1'), /TOP\/40_RUNS\/run_a_v5 is not in the list.*Below 40_RUNS: run_a, run_b\. Nearest: TOP\/40_RUNS\/run_a\/…$/);
    assert.match(says('b2:lab/TOP/10_RAW/run_b_sup/x'), /Below 10_RAW: 11_METEO, 12_SATELLITE_RS\. What it is, is not clear yet: TOP\/99_INBOX/);
    assert.match(says('drive:TOP/10_raw/x'), /Nearest: TOP\/10_RAW\./);
    assert.match(says('drive:TOP/95_OLD/x'), /95_OLD is not in the list/);
    assert.match(says('b2:lab/TOP/80_SEALED/x'), /is kept on Drive only/);
    assert.equal(nearest('satellite', Object.keys(classes.second['10_RAW'])), '12_SATELLITE_RS');
    assert.equal(nearest('quux', ['11_METEO']), undefined);
  });
  it('is read again when it changed; a broken one leaves the last good one, and none says nothing', () => {
    const said = [];
    const read = classesFrom((line) => said.push(line));
    const file = join(base, 'list.csv');
    assert.equal(read(undefined), undefined);
    assert.equal(read(file), undefined);
    read(file);
    assert.equal(said.length, 1, 'told once');
    writeFileSync(file, LIST);
    assert.equal(read(file).second['40_RUNS'].ug, undefined);
    writeFileSync(file, `${LIST}2,40_RUNS/ug,ug,,drive;b2,active\r\n`);
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.equal(read(file).second['40_RUNS'].ug, 'b2 drive');
    writeFileSync(file, 'rubbish');
    assert.equal(read(file).second['40_RUNS'].ug, 'b2 drive');
    assert.match(said.at(-1), /the one read before stays/);
  });
  it('is asked for uploads from a shell: told at first, refused when the operator wants that', () => {
    const ask = (command, rules = {}) => {
      const policy = { ...compiled(policyOf({ cloud_tops: TOPS, rules }), { home: 'C:\\Users\\x', temp: 'C:\\Temp' }), classes };
      const disk = { exists: () => true, isDir: () => true, list: () => [], isLink: () => false };
      const effects = effectsOf({ tool: 'bash', input: { command }, cwd: 'D:\\work' }, { home: 'C:/Users/x', disk });
      return decide(judge(effects, { policy, places: [], caller: {}, cwd: 'd:/work', disk, now: Date.now() }), { policy });
    };
    const told = ask('rclone copy ./a b2:lab/TOP/40_RUNS/run_a_v5/r1');
    assert.deepEqual([told.act, told.findings[0].rule], ['warn', 'cloud-class']);
    assert.equal(ask('rclone copy ./a gdrive:TOP/10_RAW/run_a_w3').act, 'warn');
    assert.equal(ask('rclone copy ./a b2:lab/TOP/40_RUNS/run_a_v5/r1', { 'cloud-class': 'deny' }).act, 'deny');
    assert.equal(ask('rclone copy ./a b2:lab/TOP/40_RUNS/run_a/r1', { 'cloud-class': 'deny' }).act, 'allow');
    // To read from there is no fault.
    assert.equal(ask('rclone copy b2:lab/TOP/40_RUNS/run_a_v5/r1 ./a', { 'cloud-class': 'deny' }).findings.some((each) => each.rule === 'cloud-class'), false);
  });
});
