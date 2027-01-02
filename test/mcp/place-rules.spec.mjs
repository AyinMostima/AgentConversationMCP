// The rules of the register of places, each with what it refuses and what it must let through.
// Nothing here touches a disk: `disk` says what would be there.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { confined, firstMissing, localKey, locationKey, shown, touches, within } from '../../src/mcp/place-paths.mjs';
import { compiled, policyOf } from '../../src/mcp/place-policy.mjs';
import { cloudPathFault, decide, effectsOf, judge } from '../../src/mcp/place-rules.mjs';
import { commandsOf } from '../../src/mcp/place-shell.mjs';

const HOME = 'C:\\Users\\me';
const TEMP = 'C:\\Users\\me\\AppData\\Local\\Temp';
const TEST_POLICY = {
  work_roots: ['D:\\work\\_work'],
  projects: [
    { name: 'proj_a', path: 'D:\\work\\code\\proj_a' },
    { name: 'core', path: 'D:\\work\\code\\core' },
    { name: 'dataset', path: 'D:\\work\\code\\dataset' },
  ],
  protected: [
    { path: 'D:\\keys_private', level: 'all', note: 'keys' },
    { path: 'D:\\work\\code\\dataset', level: 'keep', note: 'research data' },
    { path: 'D:\\work\\code\\core', level: 'tree', note: 'main repo' },
    { path: 'drive:team_share', level: 'all', note: 'operator folder' },
  ],
  cloud_tops: ['b2:demo_bucket/WORK_DRIVE', 'drive:WORK_DRIVE'],
};
const policy = compiled(policyOf(TEST_POLICY), { home: HOME, temp: TEMP });
const NOW = Date.parse('2027-01-01T00:00:00Z');
const PAPER = 'D:\\work\\code\\proj_a';
const DIRS = ['d:/work/_work', 'd:/work/_work/proj_a', 'd:/work/_work/proj_a/mine', 'd:/work/_work/proj_a/mine/code', 'd:/work/_work/proj_a/theirs', 'd:/work/code/proj_a', 'd:/work/code/proj_a/figs', 'd:/work/code/core', 'd:/work/code/core/.git', 'd:/work/code/core/tests', 'd:/work/code/dataset', 'd:/work/code/dataset/data', 'd:/work/code/dataset/scripts', 'd:/work/code', 'd:/work/docs/docs_a', 'd:/work', 'd:/legacy_dir', 'e:/legacy_dir', 'd:/games', 'd:/games/repo', 'd:/games/repo/.git', 'd:/paper/final', 'd:/paper', 'c:/users/me', 'c:/users/me/appdata/local/temp', 'd:/keys_private', 'd:/sets/80_sealed_hold'];
const FILES = ['d:/work/code/proj_a/notes.md', 'd:/work/code/dataset/data/x.csv', 'd:/work/code/dataset/scripts/run.py', 'd:/keys_private/k.json', 'd:/paper/final/main.docx', 'd:/games/save.dat', 'd:/work/code/core/tests/a.py', 'd:/work/code/core/.git/index.lock', 'd:/sets/80_sealed_hold/a.nc', 'c:/users/me/.ssh/config', 'c:/users/me/.claude/settings.json', 'd:/there.txt'];
const disk = {
  exists: (key) => /^[a-z]:$/.test(key) || DIRS.some((dir) => within(dir, key)) || FILES.some((file) => within(file, key)),
  isDir: (key) => /^[a-z]:$/.test(key) || DIRS.some((dir) => within(dir, key)) || FILES.some((file) => file !== key && within(file, key)),
};
const PLACES = [
  { id: 'plc_aaaaaaaaaa', key: 'd:/work/_work/proj_a/mine', kind: 'work', state: 'open', session: 'me', owner: 'my window' },
  { id: 'plc_bbbbbbbbbb', key: 'd:/work/_work/proj_a/theirs', kind: 'worktree', state: 'open', session: 'them', owner: 'their window' },
  { id: 'plc_cccccccccc', key: 'd:/paper/final', kind: 'final', state: 'kept', session: 'me', owner: 'my window' },
  { id: 'plc_dddddddddd', key: 'd:/legacy_dir', kind: 'work', state: 'open', transition: true },
];

function look(tool, input, { client = 'claude', cwd = PAPER, places = PLACES, caller = { session: 'me' }, rules = policy, now = NOW } = {}) {
  const effects = effectsOf({ client, tool, input, cwd }, { home: HOME, temp: TEMP, env: { TEMP, USERPROFILE: HOME }, disk });
  return judge(effects, { policy: rules, places, caller, cwd: localKey(cwd).key, disk, now });
}
const bash = (command, options) => look('Bash', { command }, options);
const power = (command, options) => look('PowerShell', { command }, options);
const sure = (findings) => findings.filter((finding) => finding.sure).map((finding) => finding.rule).sort();
const refuses = (findings, rule, text) => assert.ok(sure(findings).includes(rule), `${rule} should refuse ${text ?? ''}: ${JSON.stringify(findings)}`);
const allows = (findings, text) => assert.deepEqual(sure(findings), [], `should pass: ${text ?? ''} ${JSON.stringify(findings)}`);

test('one folder has one key however it is written', () => {
  for (const path of ['D:\\Work\\A', 'D:/work/a/', '/d/Work/a', '/mnt/d/work/a', '/cygdrive/d/work/a', '\\\\?\\D:\\work\\a', 'D:\\work\\x\\..\\a', 'D:\\work\\a.', 'D:\\work\\\\a ', 'file:///D:/work/a', 'D:\\work\\a:stream']) {
    assert.equal(localKey(path, { posix: true }).key, 'd:/work/a', path);
  }
  assert.equal(localKey('sub/../x', { cwd: 'd:/w' }).key, 'd:/w/x');
  assert.equal(localKey('../../../../x', { cwd: 'd:/w' }).key, 'd:/x');
  assert.equal(localKey('~/.ssh', { home: HOME }).key, 'c:/users/me/.ssh');
  assert.equal(localKey('E:proj_tmp').bad, 'drive-relative');
  assert.equal(localKey('/usr/bin/x', { posix: true }).bad, 'elsewhere');
  assert.equal(localKey('/dev/null', { posix: true }).bad, 'elsewhere');
  assert.equal(localKey('\\x', { cwd: 'd:/w' }).key, 'd:/x');
  assert.equal(localKey('中文\\目录', { cwd: 'd:/w' }).key, 'd:/w/中文/目录');
  assert.deepEqual(locationKey('b2:demo_bucket/40_RUNS/RUN_B/'), { store: 'b2', key: 'b2:demo_bucket/40_RUNS/RUN_B' });
  assert.equal(shown('d:/work/a'), 'D:\\work\\a');
  assert.ok(touches('d:/proj_*', 'd:/proj_tmp/x') && !touches('d:/proj_*', 'd:/games') && touches('d:/a', 'd:/a/b') && touches('d:/a/b/*', 'd:/a/b/c/d'));
  assert.ok(confined('d:/a/b/*', 'd:/a/b') && !confined('d:/a/*', 'd:/a/b') && !confined('d:/ab', 'd:/a'));
  assert.equal(firstMissing('d:/new/a/b', (key) => key === 'd:'), 'd:/new');
});

test('C1: nothing new in the root of a drive, by any way of making it', () => {
  for (const command of ['mkdir -p D:/proj_fx_tmp/run', 'mkdir "/e/proj_tmp_x"', 'touch D:/note.txt', 'echo hi > D:/out.txt', 'cp notes.md D:/', 'cp -r figs D:/figs_copy', 'mv notes.md /d/notes2.md', 'git clone https://github.com/example-org/demo-repo D:/b', 'git worktree add D:/wt_new main', 'python -m venv D:/venv', 'pytest --basetemp=D:/proj_pt tests', 'python -m pytest --basetemp D:/proj_pt tests', 'tar -xf a.tar -C D:/unpacked', 'curl -o D:/x.zip https://example.org/x.zip', "python -c \"import os; os.makedirs(r'D:\\proj_py_tmp\\a')\"", "python - <<'EOF'\nfrom pathlib import Path\nOUT = Path('D:/proj_py2')\nOUT.mkdir(parents=True)\nEOF", "node -e \"require('fs').mkdirSync('D:/js_tmp',{recursive:true})\"", 'cmd //c "mkdir D:\\from_cmd"', "powershell -Command \"New-Item -ItemType Directory D:\\from_ps\"", 'D=D:/proj_var; mkdir -p "$D/x"', 'for d in a b; do mkdir D:/loop_$d; done', 'cd /e && mkdir here', 'sudo env X=1 timeout 5 mkdir D:/wrapped', 'bash -c "mkdir /d/nested"', 'echo D:/piped | xargs mkdir D:/given']) {
    refuses(bash(command), 'root', command);
  }
  for (const command of ['New-Item -ItemType Directory -Force D:\\proj_x | Out-Null', 'ni D:\\x.txt', 'mkdir D:\\a1', 'Set-Content D:\\x.txt hi', '"x" | Out-File -FilePath D:\\y.txt', "$d = Join-Path 'D:\\' 'joined'; New-Item -ItemType Directory $d", "[IO.Directory]::CreateDirectory('D:\\net')", 'Copy-Item notes.md -Destination D:\\', 'robocopy figs D:\\figs_rc /E', "Expand-Archive a.zip -DestinationPath D:\\zip", "foreach ($d in 'a','b') { mkdir \"D:\\fe_$d\" }", "Start-Process cmd -ArgumentList '/c','mkdir D:\\sp'"]) {
    refuses(power(command), 'root', command);
  }
  refuses(look('Write', { file_path: 'D:\\new.md', content: '' }), 'root');
  refuses(look('apply_patch', { command: '*** Begin Patch\n*** Add File: D:\\proj_cx\\a.py\n+x\n*** End Patch' }, { client: 'codex' }), 'root');
  refuses(look('run_command', { CommandLine: 'mkdir D:\\agy_tmp' }, { client: 'antigravity' }), 'root');
  refuses(look('run_terminal_command', { command: 'mkdir D:\\grok_tmp' }, { client: 'grok-build' }), 'root');
  refuses(look('Shell', { command: 'mkdir D:\\grok_tmp', cwd: PAPER }, { client: 'grok-build' }), 'root');
  refuses(look('mcp__plugin_desktop-commander_desktop-commander__create_directory', { path: 'D:\\dc_tmp' }), 'root');
  refuses(look('mcp__plugin_desktop-commander_desktop-commander__start_process', { command: 'mkdir D:\\dc2', timeout_ms: 1 }), 'root');
  // The rule holds for everybody, not only for the papers.
  refuses(bash('mkdir D:/new_game', { cwd: 'D:\\games' }), 'root');
});
test('C1: what is there already, and everything below it, can be used', () => {
  allows(bash('mkdir -p D:/games/new', { cwd: 'D:\\games' }));
  for (const command of ['echo hi > D:/there.txt', 'ls D:/', 'ls D:/nothing_here', 'cat D:/nope.txt', 'du -sh /d/*', 'mkdir -p "$TEMP/work"', 'mkdir -p /tmp/x && echo a > /tmp/x/y', 'echo x > /dev/null 2>&1', 'grep -rn "mkdir D:/foo" .', "git commit -m 'mkdir D:/foo no more'", 'echo "rm -rf D:/"', "cat > a.sh <<'EOF'\nmkdir D:/later\nEOF", 'mkdir -p D:/work/_work/proj_a/mine/code/a/b', 'cd "D:/work/_work/proj_a/mine" && mkdir tmp2', 'docker run -v a:b image', 'ffmpeg -map v:0 -i a.mp4 b.mp4', "sed -i 's:foo:bar:' notes.md", 'sed -i "s/a/b/" D:/gone/x.txt']) {
    allows(bash(command), command);
  }
  for (const command of ['Get-ChildItem D:\\', "Get-Content D:\\nope.txt -Tail 3", "Write-Output 'mkdir D:\\x'", 'Test-Path D:\\zzz', '$x = "D:\\new"; $x.Length', 'Get-Process > $null', 'Remove-Item D:\\gone.txt -WhatIf']) allows(power(command), command);
});

test('C2: a path that lost its backslashes in bash', () => {
  refuses(bash('mkdir -p E:\\proj_tmp_run\\review_x\\pytest'), 'bash-path');
  // On another drive than the working folder's it lands in that drive's root.
  refuses(bash('mkdir -p E:\\proj_tmp_run\\review_x\\pytest'), 'root');
  refuses(bash('pytest --basetemp=E:\\legacy_dir\\pytest tests'), 'bash-path');
  refuses(bash('python run.py --out D:\\work\\x'), 'bash-path');
  refuses(bash('mkdir E:proj_tmp'), 'bash-path');
  refuses(bash('cd D:\\legacy_dir\\x; rm -rf *'), 'bash-path');
  for (const command of ['python run.py --out "D:\\work\\code"', 'echo E:\\proj_tmp\\x', 'ls D:\\work\\code']) allows(bash(command), command);
  for (const command of ['mkdir -p "D:\\games\\n"', "mkdir -p 'D:\\games\\n'", 'mkdir -p D:\\\\games\\\\n', 'mkdir -p D:/games/n']) allows(bash(command, { cwd: 'D:\\games' }), command);
  allows(power('mkdir D:\\games\\n', { cwd: 'D:\\games' }));
});

test('C4: no temporary folders and no renamed copies in a project root', () => {
  for (const command of ['mkdir _prev_20260101', 'cp notes.md notes_bak.md', 'cp -r figs figs_backup', 'mv figs figs_old', 'mkdir tmp_pytest', 'mkdir -p proj_tmp/x', 'cp notes.md notes.md.bak', 'pytest --basetemp=pytest_tmp_1']) refuses(bash(command), 'project-root', command);
  refuses(power('Copy-Item figs figs_prev_2 -Recurse'), 'project-root');
  refuses(look('Write', { file_path: `${PAPER}\\notes_old.md`, content: '' }), 'project-root');
  for (const command of ['mkdir figs/new', 'mkdir template', 'mkdir folder_x', 'cp notes.md threshold.md', 'cp notes.md summary.md', 'mkdir results']) allows(bash(command), command);
  // A script about backups is not a copy of anything.
  allows(look('Write', { file_path: `${PAPER}\\make_backup.py`, content: '' }));
  allows(bash('mkdir tmp_x', { cwd: 'D:\\games' }), 'not a managed project');
});

test('4: a command-line worker is started in a registered folder', () => {
  for (const command of ['codex exec -C D:/work/code/proj_a "do it"', 'codex exec --full-auto - < card.md', 'agy -p "do it"', 'grok --prompt-file x.md', 'cat card.md | codex.cmd exec -', 'nohup codex exec "x" > log 2>&1 &']) refuses(bash(command), 'launch', command);
  refuses(power('& codex exec -C D:\\work\\code\\proj_a "do it"'), 'launch');
  for (const command of ['codex exec -C D:/work/_work/proj_a/mine "do it"', 'cd D:/work/_work/proj_a/mine/code && agy -p "x"', 'AGORA_PLACE=plc_aaaaaaaaaa codex exec "x"', 'export AGORA_PLACE=plc_aaaaaaaaaa; grok -p "x"', 'codex --version', 'codex login status', 'agy models', 'codex exec --help']) allows(bash(command), command);
  allows(power("$env:AGORA_PLACE = 'plc_aaaaaaaaaa'; codex exec 'x'"));
  allows(bash('codex exec "x"', { cwd: 'D:\\games' }), 'not a managed project');
});

test('5: a recursive removal stays in the caller own places', () => {
  for (const command of ['rm -rf figs', 'rm -r ./figs/*', 'rm -rf D:/work/_work/proj_a/theirs', 'rm -rf D:/work/_work/*', 'rm -rf D:/work/_work/proj_a', 'git clean -fdx', 'git worktree remove --force D:/work/_work/proj_a/theirs', 'rclone purge b2:demo_bucket/40_RUNS/x', 'rclone sync ./x b2:demo_bucket/40_RUNS/x', 'rsync -a --delete a/ figs/', "python -c \"import shutil; shutil.rmtree('figs')\"", 'find figs -delete', 'find figs -type f -exec rm -rf {} +', 'bash -lc "rm -rf figs"', 'cmd //c "rmdir /s /q figs"', 'X=figs; rm -rf "$X"']) refuses(bash(command), 'bulk-delete', command);
  for (const command of ['Remove-Item -Recurse -Force figs', 'rd figs -r', 'Get-ChildItem figs | Remove-Item -Recurse -Force', 'robocopy empty figs /MIR', "[IO.Directory]::Delete('figs', $true)", 'Get-ChildItem figs | ForEach-Object { Remove-Item $_.FullName -Recurse }']) refuses(power(command), 'bulk-delete', command);
  for (const command of ['rm -rf D:/work/_work/proj_a/mine/tmp', 'rm -rf "D:/work/_work/proj_a/mine/tmp/"*', 'cd D:/work/_work/proj_a/mine && rm -rf tmp out/x', 'rm notes.md', 'rm -rf __pycache__ .pytest_cache', 'find . -name __pycache__ -exec rm -rf {} +', 'D=$(mktemp -d); rm -rf "$D"', 'rm -rf "$TEMP/x"', 'rm -rf /tmp/x', 'git clean -n', 'git worktree remove ../gone', 'git worktree prune', 'rclone purge b2:x/y --dry-run', 'git rm -r figs', 'rm -f figs/a.png']) allows(bash(command), command);
  allows(power('Get-ChildItem -Recurse -Filter __pycache__ | Remove-Item -Recurse -Force'));
  allows(bash('rm -rf save', { cwd: 'D:\\games' }), 'operator games folder is unmanaged');
  // Not to be told from the text: noted, not refused.
  assert.deepEqual(bash('rm -rf "$UNKNOWN/x"').map((finding) => [finding.rule, finding.sure]), [['bulk-delete', false]]);
});
test('A1: another window worktree is not removed, with or without --force', () => {
  refuses(bash('git worktree remove D:/work/_work/proj_a/theirs'), 'bulk-delete');
  refuses(bash('git -C D:/work/code/core worktree remove D:/work/_work/proj_a/theirs'), 'bulk-delete');
  // A worker under the place, and the one who handed it out, may.
  allows(bash('rm -rf D:/work/_work/proj_a/theirs/tmp', { caller: { session: 'worker', place: 'plc_bbbbbbbbbb' } }));
  const child = { id: 'plc_eeeeeeeeee', parent: 'plc_aaaaaaaaaa', key: 'd:/work/_work/proj_a/mine/c', kind: 'work', state: 'open', session: 'worker' };
  allows(bash('rm -rf D:/work/_work/proj_a/mine/c/tmp', { places: [...PLACES, child] }));
  refuses(bash('rm -rf D:/work/_work/proj_a/mine/code', { places: [...PLACES, child], caller: { session: 'worker' } }), 'bulk-delete');
});

test('6: what is protected is not removed, moved or overwritten, whoever asks', () => {
  for (const command of ['rm D:/keys_private/k.json', 'rm -rf D:/keys_private', 'mv D:/keys_private D:/work/keys', 'cp notes.md D:/keys_private/k.json', 'echo x > D:/keys_private/k.json', 'rm -rf ~/.ssh', 'echo x >> ~/.ssh/config', 'rm -rf D:/work/code', 'rm -rf D:/work', 'rm -rf /d/work/code/*', 'rm -rf D:/work*', 'rm -rf D:/work/code/core', 'rm -rf D:/work/code/core/tests', 'rm D:/work/code/dataset/data/x.csv', 'mv D:/work/code/dataset/data D:/work/_work/proj_a/mine/', 'rm -rf D:/work/code/core/.git/worktrees/a', 'rm -rf .git', 'rm -rf D:/games/repo', 'rm -rf D:/sets/80_SEALED_hold', 'rm D:/sets/80_SEALED_hold/a.nc', 'rm -rf "C:\\Users\\me\\.claude"', 'cd D:/work/code && rm -rf dataset', 'rm -rf D:/work/code/../code/dataset', 'rm -rf "\\\\?\\D:\\work\\code\\dataset"', "rm -rf '\\\\?\\D:\\work\\code\\dataset'", 'rm -rf //localhost/d$/work/code/dataset', 'rm -rf /mnt/d/work/code/dataset', "python -c \"import shutil; shutil.rmtree(r'D:\\work\\code\\dataset')\"", 'git -C D:/work/code/dataset clean -fdx', 'cmd //c "rd /s /q D:\\work\\code\\dataset"', 'find D:/work/code/dataset/data -delete']) refuses(bash(command), 'protected', command);
  for (const command of ['Remove-Item D:\\work\\code\\dataset -Recurse -Force', 'ri D:\\work\\code\\dataset\\data\\x.csv', "Move-Item -Path D:\\work\\code\\dataset\\data -Destination D:\\games", 'Rename-Item D:\\work\\code\\dataset dataset2', "Set-Content -Path D:\\keys_private\\k.json -Value ''", 'robocopy D:\\games D:\\work\\code\\dataset\\data /MIR', '$p = "D:\\work\\code"; Remove-Item "$p\\dataset" -Recurse', "Get-ChildItem D:\\work\\code\\dataset\\data | Remove-Item"]) refuses(power(command), 'protected', command);
  refuses(look('Write', { file_path: 'D:\\keys_private\\k.json', content: '' }), 'protected');
  refuses(look('Delete', { path: 'D:\\work\\code\\dataset\\data\\x.csv' }, { client: 'grok-build' }), 'protected');
  refuses(look('apply_patch', { command: '*** Begin Patch\n*** Delete File: D:\\work\\code\\dataset\\data\\x.csv\n*** End Patch' }, { client: 'codex' }), 'protected');
  // Under somebody's place too, and for its owner.
  refuses(bash('rm -rf D:/work/code/dataset', { places: [{ id: 'plc_ffffffffff', key: 'd:/work/code/dataset', kind: 'final', state: 'open', session: 'me' }] }), 'protected');
});
test('6: what a program leaves for a moment goes by itself, and only that', () => {
  for (const command of ['rm D:/work/code/dataset/build/word_process_id.txt', 'rm -f D:/work/code/dataset/data/run.pid', 'rm "D:/work/code/dataset/data/~$main.docx"', 'rm -f ~/.claude/projects/x/memory/a.md.tmp', 'echo a > ~/.claude/projects/x/memory/a.md.tmp && mv -f ~/.claude/projects/x/memory/a.md.tmp ~/.claude/projects/x/memory/a.md']) allows(bash(command), command);
  for (const command of ['rm -rf D:/work/code/dataset/data/tmp/', 'rm D:/work/code/dataset/data/x.csv', 'rm -f D:/work/code/dataset/data/tmp_results.csv', 'rm D:/keys_private/k.tmp', 'rm -rf ~/.claude/*', 'rm -rf ~/.claude/projects']) refuses(bash(command), 'protected', command);
});
test('6: reading and ordinary work in protected folders go on', () => {
  for (const command of ['cat D:/keys_private/k.json', 'ls -la ~/.ssh', 'cp D:/work/code/dataset/data/x.csv D:/work/_work/proj_a/mine/', 'git -C D:/work/code/core status', 'git -C D:/work/code/core commit -am x', 'rm D:/work/code/core/.git/index.lock', 'rm D:/work/code/core/tests/a.py', 'sed -i s/a/b/ D:/work/code/core/tests/a.py', 'python D:/work/code/dataset/scripts/run.py > log.txt', 'rm -rf D:/work/code/dataset/scripts/__pycache__', 'find D:/work/code/dataset -name __pycache__ -exec rm -rf {} +', 'echo a > D:/work/code/dataset/data/new.csv', 'rm -rf "$TEMP/repo/.git"', 'rm -rf "C:/Users/me/AppData/Local/Temp/claude/s1/x"', 'rclone copy b2:demo_bucket/10_RAW/x ./figs']) allows(bash(command), command);
  allows(look('Edit', { file_path: 'D:\\work\\code\\dataset\\scripts\\run.py', old_string: 'a', new_string: 'b' }));
  allows(look('Edit', { file_path: 'C:\\Users\\me\\.claude\\settings.json', old_string: 'a', new_string: 'b' }));
  allows(look('Write', { file_path: 'C:\\Users\\me\\.claude\\projects\\x\\memory\\a.md', content: '' }));
  allows(look('Read', { file_path: 'D:\\keys_private\\k.json' }));
});

test('A9, 7: finished results are written only after a new version was declared', () => {
  refuses(bash('python build.py > D:/paper/final/main.docx'), 'final');
  refuses(bash('cp notes.md D:/paper/final/'), 'final');
  refuses(look('Write', { file_path: 'D:\\paper\\final\\new.docx', content: '' }), 'final');
  const revised = PLACES.map((place) => (place.kind === 'final' ? { ...place, revise: NOW + 3_600_000 } : place));
  allows(bash('cp notes.md D:/paper/final/', { places: revised }));
  refuses(bash('cp notes.md D:/paper/final/', { places: revised, caller: { session: 'them' } }), 'final');
  refuses(bash('cp notes.md D:/paper/final/', { places: revised, now: NOW + 7_200_000 }), 'final');
  allows(bash('cp D:/paper/final/main.docx figs/'));
  // A finished folder on the operator's list: overwriting needs the declaration, removing is never allowed.
  const listed = compiled(policyOf({ ...TEST_POLICY, protected: [...TEST_POLICY.protected, { path: 'D:\\paper\\final', level: 'final' }] }), { home: HOME, temp: TEMP });
  refuses(bash('cp notes.md D:/paper/final/main.docx', { rules: listed }), 'final');
  allows(bash('cp notes.md D:/paper/final/main.docx', { rules: listed, places: revised }));
  refuses(bash('rm D:/paper/final/main.docx', { rules: listed, places: revised }), 'protected');
  for (const path of ['~/.acm/admin-token.txt', '~/.acm/identities/claude.json', '~/.config/colab-cli/token.json', '~/AppData/Roaming/Mozilla/Firefox/Profiles']) refuses(bash(`rm -rf ${path}`), 'protected', path);
  refuses(bash('rm -rf ~/AppData/Local/Packages/Claude_abc123/LocalCache'), 'protected');
});

// Edge cases around protection rules, each paired with cases it must not stop.
const DATA = 'D:\\work\\code\\dataset';
test('a registered result is not removed or moved, by nobody and with no declaration', () => {
  for (const kind of ['final', 'support']) for (const state of ['open', 'kept', 'closed']) {
    const places = PLACES.map((place) => (place.kind === 'final' ? { ...place, kind, state, revise: NOW + 3_600_000 } : place));
    for (const command of ['rm D:/paper/final/main.docx', 'rm -rf D:/paper/final', 'rm -rf D:/paper', 'mv D:/paper/final/main.docx figs/', 'mv D:/paper D:/work/x']) refuses(bash(command, { places }), 'protected', `${kind} ${command}`);
  }
  for (const command of ['rm "D:/paper/final/~$main.docx"', 'rm -f D:/paper/final/main.aux D:/paper/final/main.synctex.gz', 'rm -rf D:/paper/final/__pycache__', 'rm D:/paper/final/word_process_id.txt', 'cp D:/paper/final/main.docx figs/', 'rm -rf D:/work/_work/proj_a/mine/tmp']) allows(bash(command), command);
  // The list of versions a result was made with is no lock of a running program.
  for (const name of ['Cargo.lock', 'poetry.lock', 'uv.lock', 'release.part.csv', 'results_lock.json']) refuses(bash(`rm D:/paper/final/${name}`), 'protected', name);
  for (const name of ['Cargo.lock', 'package-lock.json', 'environment.lock.yml', 'table.part.csv']) refuses(bash(`rm data/${name}`, { cwd: DATA }), 'protected', name);
});
test('what was there before the register was called supporting by nobody: only the standard folders stay whole', () => {
  const places = ['b2:demo_bucket/WORK_DRIVE/40_RUNS', 'b2:demo_bucket/dryrun_a_08', 'd:/before'].map((key, at) => ({ id: `plc_999999999${at}`, key, kind: 'support', state: 'open', transition: true }));
  for (const command of ['rclone purge b2:demo_bucket/WORK_DRIVE/40_RUNS', 'rclone purge b2:demo_bucket/WORK_DRIVE', 'rclone delete b2:demo_bucket', 'rclone purge b2:']) refuses(bash(command, { places }), 'protected', command);
  for (const command of ['rclone purge b2:demo_bucket/WORK_DRIVE/40_RUNS/RUN_B/trial', 'rclone purge b2:demo_bucket/dryrun_a_08', 'rm -rf D:/before/x']) assert.ok(!sure(bash(command, { places })).includes('protected'), command);
});
test('what lies some levels below is seen: sealed data, a repository of its own', () => {
  const sealed = 'd:/sets/a/80_sealed_hold';
  const looking = { ...disk, exists: (key) => disk.exists(key) || within(sealed, key) || within('d:/sets/b/repo/.git', key), isDir: (key) => disk.isDir(key) || within(sealed, key) || within('d:/sets/b/repo/.git', key), holds: (key, test) => [sealed, 'd:/sets/b/repo/.git'].find((at) => within(at, key) && at !== key && test(at.split('/').pop(), at)) };
  const see = (command, places = PLACES) => judge(effectsOf({ client: 'claude', tool: 'Bash', input: { command }, cwd: PAPER }, { home: HOME, temp: TEMP, env: {}, disk: looking }), { policy, places, caller: { session: 'me' }, cwd: localKey(PAPER).key, disk: looking, now: NOW });
  for (const command of ['rm -rf D:/sets', 'rm -rf D:/sets/*', 'rm -rf D:/sets/a', 'mv D:/sets/a D:/work/', 'rm -rf D:/sets/b']) refuses(see(command), 'protected', command);
  for (const command of ['rm -rf D:/sets/c', 'rm D:/sets/a/x.txt']) allows(see(command), command);
  allows(see('rm -rf D:/sets/b', [{ id: 'plc_1111111111', key: 'd:/sets/b', kind: 'work', state: 'open', session: 'me' }]), 'the repository of own place');
});
test('rclone: folders on this computer, the whole of a store, and options that take no value', () => {
  for (const command of ['rclone purge data', 'rclone sync scripts data', 'rclone move data b2:demo_bucket/WORK_DRIVE/40_RUNS/new', 'rclone --transfers 4 moveto data/x.csv b2:demo_bucket/WORK_DRIVE/40_RUNS/x.csv', 'rclone delete drive:', 'rclone purge drive:/', 'rclone purge --b2-hard-delete b2:demo_bucket/WORK_DRIVE/80_SEALED', 'rclone purge b2:demo_bucket/WORK_DRIVE/80_SEALED --b2-hard-delete', 'rclone move --drive-server-side-across-configs drive:team_share drive:x', 'rclone --config=c.conf purge --checkers 8 data', 'rclone purge --drive-chunk-size 64M data']) refuses(bash(command, { cwd: DATA }), 'protected', command);
  refuses(bash('rclone copy b2:demo_bucket/WORK_DRIVE/40_RUNS/x D:/fetched'), 'root');
  for (const command of ['rclone copy data b2:demo_bucket/WORK_DRIVE/40_RUNS/RUN_B/x', 'rclone purge data --dry-run', 'rclone -n sync scripts data', 'rclone check data b2:demo_bucket/WORK_DRIVE/40_RUNS/x', 'rclone lsjson drive:', 'rclone size --fast-list data', 'rclone copy --max-age 2d data D:/work/_work/proj_a/mine/out']) assert.ok(!sure(bash(command, { cwd: DATA })).includes('protected') && !sure(bash(command, { cwd: DATA })).includes('root'), command);
});
test('a patch that moves a file takes it away where it was', () => {
  const patch = (...lines) => look('apply_patch', { command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') }, { client: 'codex', cwd: DATA });
  refuses(patch('*** Update File: data/x.csv', '*** Move to: ../proj_a/figs/x.csv', '@@', '-a', '+b'), 'protected');
  allows(patch('*** Update File: data/x.csv', '@@', '-a', '+b'));
});
test('every tool the hooks are set up for is read', () => {
  const source = readFileSync(new URL('../../scripts/install-clients.mjs', import.meta.url), 'utf8');
  const files = /MCP_FILE_TOOLS = 'mcp__\.\+__\(([^)]+)\)'/.exec(source)[1].split('|');
  const asked = (client) => new RegExp(`^  '?${client}'?: ['\`]\\^\\((.+)\\)\\$`, 'm').exec(source)[1].replace('${MCP_FILE_TOOLS}', files.map((name) => `mcp__desktop__${name}`).join('|')).split('|');
  const input = { command: 'Remove-Item D:\\work\\code\\dataset\\data -Recurse', path: 'D:\\paper\\final\\main.docx', source: 'D:\\work\\code\\dataset\\data', destination: 'D:\\d', prompt: 'x', input: 'rm -rf D:/work/code/dataset/data' };
  const own = (client, tool) => {
    const args = { ...input };
    if (/create_directory$/.test(tool)) args.path = 'D:\\root';
    if (/apply_patch$/.test(tool)) args.command = '*** Delete File: D:\\work\\code\\dataset\\data\\x.csv';
    if (client === 'antigravity') return { ...args, CommandLine: input.command, TargetFile: input.path };
    if (client === 'claude' && /^(Bash|Monitor)$/.test(tool)) args.command = input.input;
    if (/interact/.test(tool)) delete args.command;
    if (tool === 'exec') { delete args.command; args.input = 'const r = await tools.exec_command({ cmd: "Remove-Item D:\\\\work\\\\code\\\\dataset\\\\data -Recurse" });'; }
    return args;
  };
  let count = 0;
  for (const [client, tools] of ['claude', 'codex', 'grok-build', 'antigravity'].map((each) => [each, asked(each)])) for (const named of tools) {
    const tool = named.replace('.*', 'collaboration.');
    count += 1;
    assert.ok(sure(look(tool, own(client, tool), { client })).length > 0, `${client} ${tool}`);
  }
  assert.ok(count > 45, String(count));
  refuses(look('shell', { command: ['bash', '-lc', 'rm -rf D:/work/code/dataset/data'] }, { client: 'codex' }), 'protected');
  refuses(look('mcp__d__interact_with_process', { pid: 1, input: "import shutil; shutil.rmtree('D:/work/code/dataset/data')" }), 'protected');
  allows(look('mcp__d__interact_with_process', { pid: 1, input: 'rm -rf data' }, { cwd: DATA }), 'where that terminal is, is not known');
});
test('git: what it removes and moves, and a clean of one folder is one of that folder', () => {
  for (const command of ['git rm -- data/x.csv', 'git rm -rf data', 'git mv data/x.csv data/y.csv', 'git clean -fdx', 'git clean -fdx -- data']) refuses(bash(command, { cwd: DATA }), 'protected', command);
  for (const command of ['git clean -fdx -- scripts/__pycache__/', 'git clean -ndx', 'git rm --cached data/x.csv', 'git rm -n data/x.csv', 'git clean -n -- data']) allows(bash(command, { cwd: DATA }), command);
  for (const command of ['git -C D:/work/code/core rm tests/a.py', 'git -C D:/work/code/core mv tests/a.py tests/b.py', 'git rm notes.md', 'git clean -fd -- D:/work/_work/proj_a/mine/tmp']) allows(bash(command), command);
});
test('what goes into an archive and is taken away where it was; what only says what it would do', () => {
  for (const command of ['7z a -sdel out.7z data/x.csv', 'tar --remove-files -cf out.tar data/x.csv', 'tar czf out.tgz --remove-files data', 'tar -C .. --remove-files -cf out.tar dataset/data', 'zip -rm out.zip data', 'gzip data/x.csv', 'xz -9 data/x.csv', 'zstd --rm data/x.csv', 'rsync -a --remove-source-files data/x.csv scripts/', 'rsync -a --delete scripts/ data/']) refuses(bash(command, { cwd: DATA }), 'protected', command);
  for (const command of ['7z a D:/work/_work/proj_a/mine/o.7z data/x.csv', 'tar -cf D:/work/_work/proj_a/mine/o.tar data', 'gzip -k data/x.csv', 'gzip -c data/x.csv > D:/work/_work/proj_a/mine/x.gz', 'zstd data/x.csv', 'rsync -a --dry-run --delete scripts/ data/', 'rsync -an --delete scripts/ data/']) allows(bash(command, { cwd: DATA }), command);
  for (const command of ["Remove-Item -LiteralPath:'data\\x.csv' -Force", 'Remove-Item -Path:data -Recurse:$true', 'Remove-Item data\\x.csv -WhatIf:$false', 'Move-Item -Path:data\\x.csv -Destination:D:\\games']) refuses(power(command, { cwd: DATA }), 'protected', command);
  for (const command of ['Move-Item data\\x.csv data\\y.csv -WhatIf', 'Remove-Item data\\x.csv -WhatIf:$true', 'Remove-Item data -Recurse -wi', 'New-Item D:\\out -ItemType Directory -WhatIf']) allows(power(command, { cwd: DATA }), command);
  refuses(bash('rm -f -- --help data/x.csv', { cwd: DATA }), 'protected');
  allows(bash('rm --help', { cwd: DATA }));
});
test('find removes down the whole tree, by whatever name the program is called', () => {
  for (const command of ['find D:/work/code/core/tests -delete', 'find D:/work/code/dataset/data -type f -exec /usr/bin/rm {} +', 'find D:/work/code/dataset/data -name "*.csv" -ok rm {} \\;', "find D:/work/code/dataset/data -type f -exec sh -c 'rm \"$1\"' _ {} \\;", 'find D:/work/code/dataset/data -name "*.csv" -exec mv {} D:/games/ \\;']) refuses(bash(command), 'protected', command);
  for (const command of ['find D:/work/code/core -name "*.pyc" -delete', 'find D:/work/code/core/tests -maxdepth 1 -name "*.log" -delete', 'find D:/work/code/dataset/data -type f -exec wc -l {} +', 'find . -name __pycache__ -exec rm -rf {} +']) assert.ok(!sure(bash(command)).includes('protected'), command);
});
test('the folder a command runs in: pushd and popd, cd -, and the one wsl is given', () => {
  const at = (cwd) => ({ cwd });
  for (const [command, cwd] of [['pushd ../proj_a; popd; rm data/x.csv', DATA], ['pushd ../proj_a && ls && popd && rm -rf data', DATA], ['cd ../proj_a; cd -; rm data/x.csv', DATA], ['wsl --cd /mnt/d/work/code/dataset --exec rm data/x.csv', PAPER], ['(cd ../proj_a; ls); rm data/x.csv', DATA]]) refuses(bash(command, at(cwd)), 'protected', command);
  for (const [command, cwd] of [['pushd ../dataset; popd; rm notes.md', PAPER], ['cd ../dataset; cd -; rm notes.md', PAPER], ['cd ../dataset; cd; rm data/x.csv', PAPER], ['wsl -e rm -rf /tmp/x ~/y', DATA]]) allows(bash(command, at(cwd)), command);
  refuses(power('Push-Location ..\\proj_a; Pop-Location; Remove-Item data\\x.csv', at(DATA)), 'protected');
  allows(power('Push-Location ..\\dataset; Pop-Location; Remove-Item notes.md', at(PAPER)));
});
test('only what says where things lie is taken from the environment', () => {
  const asked = [];
  const env = new Proxy({ TEMP, HOME, SYNTH_PATH: 'demo_value_42' }, { get: (all, name) => { asked.push(name); return all[name]; }, ownKeys: () => { throw new Error('all of it was listed'); } });
  const seen = (tool, command) => effectsOf({ client: 'claude', tool, input: { command }, cwd: PAPER }, { home: HOME, temp: TEMP, env, disk });
  assert.deepEqual(seen('PowerShell', 'tee -FilePath notes.md -InputObject $env:SYNTH_PATH').map((each) => each.key), ['d:/work/code/proj_a/notes.md']);
  assert.deepEqual(seen('Bash', 'echo x > "$SYNTH_PATH"'), []);
  assert.ok(!asked.includes('SYNTH_PATH') && asked.includes('TEMP'), asked.join());
});
test('one word that cannot be read does not hide the others, and no word takes long', () => {
  refuses(bash('rm -f data/x.csv file:///D:/%', { cwd: DATA }), 'protected');
  const many = '{a,b}'.repeat(40);
  const started = performance.now();
  for (const command of [`echo x${many}`, `set +B; echo x${many}`, `rm ${'{1..999999999}'.repeat(6)}`, `echo ${'{'.repeat(4000)}a,b`]) bash(command);
  assert.ok(performance.now() - started < 1500, `${Math.round(performance.now() - started)} ms`);
  for (const command of ['rm data/{x,y}.csv', 'rm -rf D:/work/code/{dataset,other}']) refuses(bash(command, { cwd: DATA }), 'protected', command);
  allows(bash('set +B; rm data/{x,y}.csv', { cwd: PAPER }));
  refuses(bash('mkdir D:/part{1..3}'), 'root');
});

test('a sub-agent is told its folder; one that only reads needs none', () => {
  refuses(look('Agent', { prompt: 'build the figures', subagent_type: 'general-purpose' }), 'subagent');
  refuses(look('spawn_agent', { message: 'x', task_name: 'y' }, { client: 'codex' }), 'subagent');
  allows(look('Agent', { prompt: 'work in plc_aaaaaaaaaa, D:/work/_work/proj_a/mine/a', subagent_type: 'general-purpose' }));
  allows(look('Agent', { prompt: 'find x', subagent_type: 'Explore' }));
  allows(look('Agent', { prompt: 'x' }, { cwd: 'D:\\games' }));
});

test('C1, 3.2: new working folders go to the work area; what was there before is let be', () => {
  refuses(bash('mkdir -p D:/games/proj_card_1'), 'area');
  refuses(bash('mkdir -p D:/work/_work/proj_a/nobody'), 'area');
  allows(bash('mkdir -p D:/legacy_dir/card_2'), 'registered as from before');
  allows(bash('mkdir -p D:/games/x', { cwd: 'D:\\games' }));
});

test('C10: a bucket is not named twice and its root stays clean', () => {
  for (const wrong of ['demo_bucket/WORK_DRIVE/40_RUNS/x', 'run_a5/run1', '40_RUNS/RUN_B/run1', 'WORK_DRIVE/tmp/x']) refuses(bash(`rclone copy ./x b2:demo_bucket/${wrong}`), 'cloud-path', wrong);
  refuses(bash('rclone copy ./x b2:demo_bucket/dryrun_1'), 'cloud-path');
  for (const right of ['demo_bucket/WORK_DRIVE/40_RUNS/RUN_B/run1', 'demo_bucket/WORK_DRIVE/90_ARCHIVE', 'demo_bucket/.agora-probe/x', 'another/40_RUNS/x', 'another/some/folder']) allows(bash(`rclone copy ./x b2:${right}`), right);
  // Without a folder of its own in the bucket: only the root is kept clean.
  assert.match(cloudPathFault('b2:lab/dryrun_1'), /root of the bucket/);
  assert.match(cloudPathFault('b2:lab/lab/x'), /named twice/);
  assert.equal(cloudPathFault('b2:lab/40_RUNS/x'), undefined);
});

test('C11: a scheduled task is registered', () => {
  refuses(bash('schtasks //create //tn proj_poll //tr x //sc minute'), 'schedule');
  refuses(power("Register-ScheduledTask -TaskName 'proj_poll' -Action $a"), 'schedule');
  allows(power("Get-ScheduledTask -TaskName 'proj_poll'"));
  allows(bash('schtasks //create //tn proj_poll //tr x', { places: [...PLACES, { id: 'plc_9999999999', key: 'd:/tasks/proj_poll', kind: 'task', state: 'open' }] }));
});

test('each rule has its mode; the switch and a stopped service only record', () => {
  const findings = [{ rule: 'root', sure: true }, { rule: 'launch', sure: true }, { rule: 'bulk-delete', sure: false }];
  const acts = (stored, alive) => decide(findings, { policy: policyOf(stored), alive }).findings.map((finding) => finding.act);
  assert.deepEqual(acts(null), ['deny', 'record', 'record']);
  assert.deepEqual(acts({ rules: { launch: 'deny', 'bulk-delete': 'deny' } }), ['deny', 'deny', 'warn']);
  assert.deepEqual(acts({ rules: { launch: 'deny' } }, false), ['deny', 'record', 'record']);
  assert.deepEqual(acts({ record_only: true, rules: { launch: 'deny' } }), ['record', 'record', 'record']);
  assert.deepEqual(acts({ rules: { root: 'off', launch: 'nonsense' } }), ['allow', 'record', 'record']);
});

test('a program that is only written out does nothing here', () => {
  const py = (...lines) => bash(["python - <<'EOF'", ...lines, 'EOF'].join('\n'));
  // A remote script written as a string literal by a local helper program.
  allows(py('open("colab/state.py","w").write(\'\'\'import gzip', 'with open("/content/cl/state.tsv","w") as o: o.write("x")', "shutil.rmtree('/content/old')", "\'\'\')"), 'a script in quotes');
  allows(py("# shutil.rmtree('D:/work/code/dataset/data') was how it was done", 'print(1)'), 'a comment');
  refuses(py('note = \'\'\'a text', '\'\'\'', "shutil.rmtree('D:/work/code/dataset/data')"), 'protected', 'what stands after a text');
  refuses(py("print('it''s'); shutil.rmtree('D:/work/code/dataset/data')"), 'protected', 'on the same line as a text');
  refuses(py("exec('shutil.rmtree(\\'D:/work/code/dataset/data\\')'); shutil.rmtree('D:/work/code/dataset/data')"), 'protected', 'run from a text');
  const js = (...lines) => bash(["node - <<'EOF'", ...lines, 'EOF'].join('\n'));
  allows(js("fs.writeFileSync('a.mjs', `fs.rmSync('D:/work/code/dataset/data', { recursive: true })`)"), 'a script in a template');
  refuses(js("s = s.replace(/'/g, ''); fs.rmSync('D:/work/code/dataset/data', { recursive: true })"), 'protected', 'after a quote in a pattern');
  refuses(js("console.log(`${a.map((x) => { return `${x}`; })} done`); fs.rmSync('D:/work/code/dataset/data', { recursive: true })"), 'protected', 'after templates in a template');
  refuses(js("console.log(`${fs.rmSync('D:/work/code/dataset/data', { recursive: true })}`)"), 'protected', 'inside a template');
});

test('what a command makes and takes away again was nobody own', () => {
  const made = 'd:/work/code/dataset/data/try';
  allows(bash(`mkdir -p ${made} && python run.py && rm -rf ${made}`));
  allows(bash(`mkdir -p ${made}/a && rm -rf ${made}`), 'with what is above it');
  allows(bash(['mkdir -p ' + made + " && python - <<'EOF'", `shutil.rmtree("${made}")`, 'EOF'].join('\n')), 'by a program');
  refuses(bash(`rm -rf ${made}`), 'protected', 'when nothing says that it was made here');
  refuses(bash('mkdir -p d:/work/code/dataset/data && rm -rf d:/work/code/dataset/data'), 'protected', 'what was there before');
  refuses(bash(`mkdir -p ${made} && rm -rf d:/work/code/dataset/data`), 'protected', 'the folder around it');
  refuses(bash(`mkdir -p ${made} && mv D:/work/code/proj_a/results ${made}/ && rm -rf ${made}`), 'protected', 'when something was moved in');
  refuses(bash(`ln -s D:/paper/final ${made} && rm -rf ${made}/`), 'protected', 'when it is a link');
  refuses(power(`New-Item -ItemType Junction -Path ${made} -Target D:\\paper\\final; Remove-Item ${made} -Recurse -Force`), 'protected', 'when it is a junction');
});

test('the reader of command lines survives whatever it is given', () => {
  const pieces = ['rm -rf ', '"', "'", '$(', ')', '`', '\\', '{', '}', '<<EOF\n', '\n', '|', '&&', '$x', 'D:\\a', '中文', '@"\n', '; ', '(', '>', '2>&1', '${', '%T%', '\u0000'];
  let seed = 11;
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let round = 0; round < 3000; round += 1) {
    const text = Array.from({ length: 1 + Math.floor(next() * 14) }, () => pieces[Math.floor(next() * pieces.length)]).join('');
    for (const dialect of ['bash', 'powershell', 'cmd']) assert.ok(Array.isArray(commandsOf(text, { dialect, cwd: 'd:/w', env: {} })));
  }
  const long = 'rm -rf a; '.repeat(20000);
  const began = process.hrtime.bigint();
  commandsOf(long, { dialect: 'bash', cwd: 'd:/w', env: {} });
  assert.ok(Number(process.hrtime.bigint() - began) / 1e6 < 2000);
});
