// What was written down before the register existed, taken over: which paths, at which level.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csv, ledgerPlaces, protections, windowNamed } from '../../scripts/place-import.mjs';
import { compiled, policyOf } from '../../src/mcp/place-policy.mjs';
import { decide, effectsOf, judge, protectionOf } from '../../src/mcp/place-rules.mjs';

const HEAD = 'paper,item_type,local_path,b2_path,drive_path,hpc_path,bytes,files,checksum_basis,evidence_file,notes\r\n';
const TOPS = ['b2:lab/WORK_DRIVE', 'drive:WORK_DRIVE'];
const read = (text, there) => protections(csv(`\uFEFF${HEAD}${text}`), { exists: (path) => there.some((each) => path.toLowerCase() === each.toLowerCase()), tops: TOPS, projects: [{ name: 'P', path: 'D:\\P' }] });

test('a keep list: quotes and line ends in notes, nested paths once, what is gone or unclear said', () => {
  const { add, missing, unread } = read([
    'PA,final_package,D:\\Docs\\PA,,WORK_DRIVE/50_RESULTS/PA/final (folder id 1a),,1,1,,,"says ""keep"", and',
    'goes on here"', 'PA,script,D:\\Docs\\PA\\figs\\a.py,unknown,none found,,,,,,', 'P,final_workdir,D:\\P,,,,,,,,', 'P,final_result,D:\\P\\out,,,,,,,,',
    'PB,evidence_result,D:\\repo,WORK_DRIVE/40_RUNS/pb/run_1; WORK_DRIVE/40_RUNS/pb/run_2,,,,,,,', 'PB,final_result,none,WORK_DRIVE/40_RUNS/pb/run_1,?/OTHER/x/y,,,,,,', 'PB,input_data,D:\\gone,,,,,,,,', 'PC,final_workdir,D:\\PC,,,,,,,,three papers in progress',
  ].join('\n'), ['D:\\Docs\\PA', 'D:\\Docs\\PA\\figs\\a.py', 'D:\\P', 'D:\\P\\out', 'D:\\repo', 'D:\\repo\\.git', 'D:\\PC']);
  assert.deepEqual(add.map((each) => `${each.level} ${each.path}`).sort(), ['final D:\\Docs\\PA', 'final D:\\P\\out', 'final b2:lab/WORK_DRIVE/40_RUNS/pb/run_1', 'final drive:WORK_DRIVE/50_RESULTS/PA/final', 'keep D:\\PC', 'keep b2:lab/WORK_DRIVE/40_RUNS/pb/run_2', 'tree D:\\P', 'tree D:\\repo']);
  assert.deepEqual(missing, ['D:\\gone']);
  assert.equal(unread.length, 1);
});

test('what was imported is protected at once, and the work beside it is not', () => {
  const { add } = read('P,final_workdir,D:\\P,,,,,,,,\nP,final_result,D:\\P\\out,,,,,,,,\n', ['D:\\P', 'D:\\P\\out']);
  const policy = compiled(policyOf({ imported: add, projects: [{ name: 'P', path: 'D:\\P' }], cloud_tops: TOPS }), { home: 'C:\\Users\\me', temp: 'C:\\T' });
  assert.equal(protectionOf('d:/p/out/a.csv', policy).level, 'final');
  const disk = { exists: () => true, isDir: (key) => !/\.\w+$/.test(key) };
  const look = (command) => decide(judge(effectsOf({ client: 'claude', tool: 'Bash', input: { command }, cwd: 'D:\\P' }, { home: 'C:\\Users\\me', temp: 'C:\\T', env: {}, disk }), { policy, places: [], caller: {}, cwd: 'd:/p', disk, now: 0 }), { policy, alive: true }).act;
  // Only removing is refused from the first day; writing over a finished file is noted until that rule is set to refuse.
  assert.equal(look('cp b.csv out/a.csv'), 'record');
  for (const command of ['rm -rf out', 'rm out/a.csv', 'mv out out_old', 'rm -rf D:/P', 'rm -rf .']) assert.equal(look(command), 'deny', command);
  for (const command of ['rm notes.txt', 'python run.py', 'cat out/a.csv', 'cp out/a.csv D:/P/figs/']) assert.notEqual(look(command), 'deny', command);
});

test('the owner of a ledger is found by the name of the window, where the service lists its windows', () => {
  const state = { sessions: [{ session_id: 'ses_a' }], client_hooks: [{ session_id: 'ses_c', windows: [] }, { session_id: 'ses_a', windows: [{ window_id: 'win_1', name: 'claude-lead' }] }, { session_id: 'ses_b' }] };
  assert.deepEqual(windowNamed(state, 'claude-lead'), { session_id: 'ses_a', window_id: 'win_1', name: 'claude-lead' });
  assert.equal(windowNamed(state, 'nobody'), undefined);
});
test('a ledger of worktrees: only those below the folder agreed on, each from before', () => {
  const rows = csv('path,name,branch,head,commits_ahead_of_main,status\nD:/w/core/wt/a,a,b/a,1cf,4,accepted\nD:/w/core,main,main,2,0,x\nE:/other,o,o,3,0,x\n');
  const places = ledgerPlaces(rows, { under: 'D:\\w\\core', owner: { name: 'w1' } });
  assert.deepEqual(places.map((each) => [each.location, each.transition, each.state, each.kind, each.project]), [['D:\\w\\core\\wt\\a', true, 'open', 'worktree', 'core']]);
});
